//! A project's field I/O configuration: read it, check it, save it, and apply it.

use crate::api::state::ApiState;
use crate::io::{ConfigProblem, DriverRegistry, IoConfig, IoManager, IO_CONFIG_FILE};
use crate::storage::StorageError;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::Json;
use mythos_pal::PlatformShm;
use mythos_plugin_sdk::SampleValue;
use serde::Deserialize;
use serde_json::{json, Value};
use std::path::PathBuf;

type ApiError = (StatusCode, Json<Value>);

fn failure(status: StatusCode, message: impl ToString) -> ApiError {
    (status, Json(json!({ "error": message.to_string() })))
}

#[derive(Debug, Deserialize)]
pub struct SimulationSampleRequest {
    /// Canonical tag URI declared by the selected connection.
    pub uri: String,
    /// Explicit SDK type. This prevents a JSON number from silently changing its width or sign.
    pub type_name: String,
    /// JSON bool or number. The JSON representation is converted to a typed SDK sample without
    /// a floating-point fallback for integer values.
    pub value: Value,
}

fn sample_value(type_name: &str, value: &Value) -> Result<SampleValue, String> {
    if type_name == "BOOL" {
        return value
            .as_bool()
            .map(SampleValue::Bool)
            .ok_or_else(|| "BOOL simulation value must be a boolean".to_string());
    }
    let Some(number) = value.as_number() else {
        return Err("numeric simulation value must be a JSON number".to_string());
    };
    let signed = || {
        number
            .as_i64()
            .ok_or_else(|| "value is outside the signed integer range".to_string())
    };
    let unsigned = || {
        number
            .as_u64()
            .ok_or_else(|| "value must be a non-negative integer".to_string())
    };
    let float = || {
        number
            .as_f64()
            .filter(|value| value.is_finite())
            .ok_or_else(|| "simulation number must be finite".to_string())
    };
    match type_name {
        "U8" => u8::try_from(unsigned()?)
            .map(SampleValue::U8)
            .map_err(|_| "value is outside U8 range".to_string()),
        "U16" => u16::try_from(unsigned()?)
            .map(SampleValue::U16)
            .map_err(|_| "value is outside U16 range".to_string()),
        "U32" => u32::try_from(unsigned()?)
            .map(SampleValue::U32)
            .map_err(|_| "value is outside U32 range".to_string()),
        "U64" => Ok(SampleValue::U64(unsigned()?)),
        "I16" => i16::try_from(signed()?)
            .map(SampleValue::I16)
            .map_err(|_| "value is outside I16 range".to_string()),
        "I32" => i32::try_from(signed()?)
            .map(SampleValue::I32)
            .map_err(|_| "value is outside I32 range".to_string()),
        "I64" => Ok(SampleValue::I64(signed()?)),
        "F32" => {
            let value = float()?;
            let narrowed = value as f32;
            if !narrowed.is_finite() {
                return Err("value is outside F32 range".to_string());
            }
            Ok(SampleValue::F32(narrowed))
        }
        "F64" => Ok(SampleValue::F64(float()?)),
        _ => {
            Err("type_name must be BOOL, U8, U16, U32, U64, I16, I32, I64, F32 or F64".to_string())
        }
    }
}

/// `POST /api/v1/io/simulation/:connection` — inject one typed sample into a manual simulation.
/// This route never starts simulation by itself and never writes a physical device.
pub async fn simulate<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
    Path(connection): Path<String>,
    identity: Option<axum::Extension<crate::auth::Identity>>,
    Json(request): Json<SimulationSampleRequest>,
) -> Result<Json<Value>, ApiError> {
    let actor = identity
        .map(|axum::Extension(i)| format!("{} ({})", i.username, i.via))
        .unwrap_or_else(|| "an unauthenticated caller".to_string());
    let value = sample_value(&request.type_name, &request.value)
        .map_err(|e| failure(StatusCode::UNPROCESSABLE_ENTITY, e))?;
    let audit_value = json!({ "connection": connection, "uri": request.uri, "type": request.type_name, "value": request.value });
    if let Err(error) = state.audit.append(
        &actor,
        "simulation_sample_attempt",
        &request.uri,
        Some(audit_value.clone()),
        "pending",
    ) {
        return Err(failure(
            StatusCode::SERVICE_UNAVAILABLE,
            format!("manual simulation refused: audit ledger unavailable: {error}"),
        ));
    }
    let Some(manager) = &state.io_manager else {
        let _ = state.audit.append(
            &actor,
            "simulation_sample_result",
            &request.uri,
            Some(audit_value),
            "refused",
        );
        return Err(failure(
            StatusCode::SERVICE_UNAVAILABLE,
            "field I/O is not running",
        ));
    };
    match manager.simulate_tag(&connection, &request.uri, value).await {
        Ok(()) => {
            state
                .audit
                .append(
                    &actor,
                    "simulation_sample_result",
                    &request.uri,
                    Some(audit_value),
                    "accepted",
                )
                .map_err(|error| {
                    failure(
                        StatusCode::SERVICE_UNAVAILABLE,
                        format!("sample accepted but audit result unavailable: {error}"),
                    )
                })?;
            Ok(Json(
                json!({ "connection": connection, "uri": request.uri, "accepted": true }),
            ))
        }
        Err(error) => {
            state
                .audit
                .append(
                    &actor,
                    "simulation_sample_result",
                    &request.uri,
                    Some(audit_value),
                    "refused",
                )
                .map_err(|audit_error| {
                    failure(
                        StatusCode::SERVICE_UNAVAILABLE,
                        format!("{error}; audit result unavailable: {audit_error}"),
                    )
                })?;
            Err(failure(StatusCode::CONFLICT, error))
        }
    }
}

/// The path of an existing project's `io.json`.
///
/// The id is resolved at the door ([`super::project_at_door`]): the path is the directory's,
/// however the request spelled it.
fn config_path<S: PlatformShm>(
    state: &ApiState<S>,
    project: &str,
) -> Result<(String, PathBuf), ApiError> {
    let project = &super::project_at_door(&state.storage, project)?;
    let dir = state
        .storage
        .project_dir(project)
        .map_err(|e| failure(StatusCode::BAD_REQUEST, e))?;
    state.storage.get_project(project).map_err(|e| match e {
        StorageError::InvalidProjectId(_) => failure(StatusCode::BAD_REQUEST, e),
        _ => failure(
            StatusCode::NOT_FOUND,
            format!("Project '{project}' not found"),
        ),
    })?;
    Ok((project.clone(), dir.join(IO_CONFIG_FILE)))
}

/// `GET /api/v1/io/drivers` — the driver names a configuration may use.
pub async fn drivers<S: PlatformShm + 'static>(State(state): State<ApiState<S>>) -> Json<Value> {
    let names = match &state.io_manager {
        Some(io) => io.driver_names(),
        None => Vec::new(),
    };
    Json(json!(names))
}

/// `POST /api/v1/modules/rescan` — look for modules again and swap every running connection
/// whose driver changed to what is installed now. The server also does this by itself when a
/// module executable is added, removed or replaced.
pub async fn rescan_modules<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
) -> Result<Json<Value>, ApiError> {
    match &state.io_manager {
        Some(io) => Ok(Json(json!(io.rescan().await))),
        None => Err(failure(
            StatusCode::SERVICE_UNAVAILABLE,
            "this server runs no field I/O",
        )),
    }
}

/// `GET /api/v1/modules` — the modules this server found, what each provides, the schema of
/// the configuration it accepts, and the executables that could not be used as modules.
pub async fn modules<S: PlatformShm + 'static>(State(state): State<ApiState<S>>) -> Json<Value> {
    let services = match &state.services {
        Some(host) => json!(host.statuses().await),
        None => json!([]),
    };
    let modules = super::modules::rows(&state);
    let install_dir = state
        .modules
        .as_ref()
        .map(|m| m.install_dir().display().to_string());
    match &state.io_manager {
        Some(io) => Json(json!({
            "modules": modules,
            "drivers": io.drivers(),
            "services": services,
            "problems": io.module_problems(),
            "install_dir": install_dir,
            "target": crate::modules::TARGET,
        })),
        None => Json(json!({
            "modules": modules,
            "drivers": [],
            "services": services,
            "problems": [],
            "install_dir": install_dir,
            "target": crate::modules::TARGET,
        })),
    }
}

/// `GET /api/v1/projects/:id/io` — the project's configuration, or `null` when it has none.
pub async fn get_config<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
    Path(project): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let (_, path) = config_path(&state, &project)?;
    let config =
        IoConfig::load(&path).map_err(|e| failure(StatusCode::INTERNAL_SERVER_ERROR, e))?;
    Ok(Json(json!({ "config": config })))
}

/// `PUT /api/v1/projects/:id/io` — check, save and, for the active project, apply.
///
/// A configuration with any problem is refused whole and nothing is written: a file that the
/// runtime would reject at start is not something to store. On success `applied` says whether
/// the running field I/O was replaced, which happens only when the project is the active one
/// (by the one rule for ids, [`crate::storage::ControllerStorage::same_project`]) and the
/// reload put a configuration in force; when it was not, `why_not_applied` says why: another
/// project runs or none does, this server has no I/O manager, or the reload left field I/O idle
/// (switched off on this node, the tag bus unavailable), in the words the status gives.
pub async fn put_config<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
    Path(project): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    // Refused at the door before anything is read; resolved again where it is written.
    let (project, _) = config_path(&state, &project)?;

    let config: IoConfig = serde_json::from_value(body).map_err(|e| {
        failure(
            StatusCode::BAD_REQUEST,
            format!("not an I/O configuration: {e}"),
        )
    })?;

    let problems: Vec<ConfigProblem> = match &state.io_manager {
        Some(io) => io.check(&config).await,
        None => IoManager::<S>::check_with(&DriverRegistry::empty(), &config).await,
    };
    if !problems.is_empty() {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(json!({
                "error": "the I/O configuration has problems and was not saved",
                "problems": problems,
            })),
        ));
    }

    let bytes = serde_json::to_vec_pretty(&config)
        .map_err(|e| failure(StatusCode::INTERNAL_SERVER_ERROR, e))?;
    // The write and the reload as one step among the configuration saves; the write under the
    // project's edit lock, so a slice installed over the project is never written into.
    let _saving = super::CONFIG_SAVES.write().await;
    state
        .storage
        .write_project_file(&project, IO_CONFIG_FILE, &bytes)
        .map_err(|e| super::write_failed(&project, e))?;

    let why_not = match (
        &state.io_manager,
        super::not_active_because(&state.storage, &project),
    ) {
        (_, Some(why)) => Some(why),
        (None, None) => Some(
            "this server has no field I/O manager, so what was saved is not put in force"
                .to_string(),
        ),
        (Some(_), None) => None,
    };
    // Applied only when a configuration was put in force: a reload that leaves field I/O idle
    // (off on this node, the tag bus unavailable…) is not, and says why in the status's words.
    let (applied, changes, why_not) = match (&state.io_manager, why_not) {
        (Some(io), None) => match io.reload_or_why(false).await {
            Ok(report) => (true, report, None),
            Err(why) => (false, None, Some(why)),
        },
        (_, why) => (false, None, why),
    };

    let mut answer = json!({ "config": config, "applied": applied, "changes": changes });
    if let Some(why) = why_not {
        answer["why_not_applied"] = json!(why);
    }
    Ok(Json(answer))
}
