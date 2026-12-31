//! Project-owned OPC UA export rules and the active controller's live tag directory.
//! A peer's samples are visible, never re-exported as local tags.
use super::{project_at_door, telemetry, ApiState, Refused, CONFIG_SAVES};
use crate::namespace::{TagCommunicationScope, TagUri};
use crate::tag::AccessMode;
use axum::{
    extract::{Path, State},
    http::StatusCode,
    Json,
};
use mythos_pal::PlatformShm;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;

const FILE: &str = "tag-exports.json";
type Rules = BTreeMap<String, Rule>;

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
pub enum Access {
    R,
    W,
    RW,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Rule {
    #[serde(default, skip_serializing_if = "Mode::cyclic")]
    mode: Mode,
    access: Access,
    interval_ms: u64,
}

#[derive(Default, Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum Mode {
    #[default]
    Cyclic,
    OnChange,
    OnDemand,
}

impl Mode {
    fn cyclic(&self) -> bool {
        *self == Mode::Cyclic
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Edit {
    uri: String,
    // Explicit "off" is required for removal. A missing property is a bad request.
    access: String,
    interval_ms: Option<u64>,
    #[serde(default)]
    mode: Mode,
}

fn refused(status: StatusCode, message: impl ToString) -> Refused {
    (status, Json(json!({"error":message.to_string()})))
}

pub(super) fn public(uri: &str) -> bool {
    TagUri::parse(uri).is_ok_and(|u| u.communication_scope() == TagCommunicationScope::Public)
}

fn load<S: PlatformShm>(state: &ApiState<S>, project: &str) -> Result<Rules, Refused> {
    let file = state.storage.root_dir().join(project).join(FILE);
    let bytes = match std::fs::read(file) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Rules::new()),
        Err(e) => return Err(refused(StatusCode::INTERNAL_SERVER_ERROR, e)),
    };
    let rules: Rules = serde_json::from_slice(&bytes)
        .map_err(|e| refused(StatusCode::UNPROCESSABLE_ENTITY, format!("{FILE}: {e}")))?;
    if rules
        .iter()
        .any(|(uri, r)| !public(uri) || !(100..=60000).contains(&r.interval_ms))
    {
        return Err(refused(
            StatusCode::UNPROCESSABLE_ENTITY,
            "invalid OPC UA export rules",
        ));
    }
    Ok(rules)
}

pub async fn rules<S: PlatformShm>(
    State(state): State<ApiState<S>>,
    Path(id): Path<String>,
) -> Result<Json<Rules>, Refused> {
    let _read = CONFIG_SAVES.read().await;
    let project = project_at_door(&state.storage, &id)?;
    load(&state, &project).map(Json)
}

pub async fn edit<S: PlatformShm>(
    State(state): State<ApiState<S>>,
    Path(id): Path<String>,
    Json(edit): Json<Edit>,
) -> Result<Json<Rules>, Refused> {
    let _save = CONFIG_SAVES.write().await;
    let project = project_at_door(&state.storage, &id)?;
    let mut rules = load(&state, &project)?;
    if !public(&edit.uri) {
        return Err(refused(
            StatusCode::UNPROCESSABLE_ENTITY,
            "select a local public tag",
        ));
    }
    if edit.access == "off" {
        rules.remove(&edit.uri);
    } else {
        let access = match edit.access.as_str() {
            "R" => Access::R,
            "W" => Access::W,
            "RW" => Access::RW,
            _ => {
                return Err(refused(
                    StatusCode::UNPROCESSABLE_ENTITY,
                    "choose R, W, RW or off",
                ))
            }
        };
        let interval_ms = edit
            .interval_ms
            .filter(|ms| (100..=60000).contains(ms))
            .ok_or_else(|| {
                refused(
                    StatusCode::UNPROCESSABLE_ENTITY,
                    "use an interval of 100 to 60000 ms",
                )
            })?;
        if state
            .storage
            .is_active_project(&project)
            .map_err(|e| refused(StatusCode::CONFLICT, e))?
        {
            let catalog = state.tag_catalog.read().await;
            if let Some(tag) = catalog.get_by_uri(&edit.uri) {
                if !permitted(access, tag.access_mode) {
                    return Err(refused(
                        StatusCode::CONFLICT,
                        "the source does not permit that access",
                    ));
                }
            }
        }
        let policy = mythos_module::symbols::policies(&state.storage.root_dir().join(&project))
            .map_err(|e| refused(StatusCode::CONFLICT, e))?;
        if !mythos_module::symbols::allows(&policy, &edit.uri, None) {
            return Err(refused(
                StatusCode::CONFLICT,
                "Runtime-only symbols cannot be exported",
            ));
        }
        rules.insert(
            edit.uri,
            Rule {
                mode: edit.mode,
                access,
                interval_ms,
            },
        );
    }
    let bytes = serde_json::to_vec_pretty(&rules)
        .map_err(|e| refused(StatusCode::INTERNAL_SERVER_ERROR, e))?;
    state
        .storage
        .write_project_file(&project, FILE, &bytes)
        .map_err(|e| super::write_failed(&project, e))?;
    Ok(Json(rules))
}

fn permitted(access: Access, owner: AccessMode) -> bool {
    owner == AccessMode::ReadWrite || (access == Access::R && owner == AccessMode::ReadOnly)
}

pub(super) fn authorize_write<S: PlatformShm>(
    state: &ApiState<S>,
    project: &str,
    uri: &str,
) -> Result<(), (StatusCode, String)> {
    if project.is_empty()
        || state.storage.get_active_project().ok().flatten().as_deref() != Some(project)
    {
        return Err((
            StatusCode::CONFLICT,
            "the OPC UA project is not active".into(),
        ));
    }
    let project = project_at_door(&state.storage, project)
        .map_err(|_| (StatusCode::CONFLICT, "unknown project".to_string()))?;
    let rules = load(state, &project).map_err(|_| {
        (
            StatusCode::CONFLICT,
            "cannot verify OPC UA access".to_string(),
        )
    })?;
    if super::symbols::active_policies(state)
        .is_some_and(|policies| mythos_module::symbols::allows(&policies, uri, None))
        && rules
            .get(uri)
            .is_some_and(|r| matches!(r.access, Access::W | Access::RW))
    {
        Ok(())
    } else {
        Err((
            StatusCode::FORBIDDEN,
            "OPC UA write is disabled for this tag".into(),
        ))
    }
}

pub async fn directory<S: PlatformShm>(
    State(state): State<ApiState<S>>,
    identity: Option<axum::Extension<crate::auth::Identity>>,
) -> Result<Json<Value>, Refused> {
    let _read = CONFIG_SAVES.read().await;
    let active = state
        .storage
        .get_active_project()
        .map_err(|e| refused(StatusCode::CONFLICT, e))?;
    let rules = match active.as_deref() {
        Some(id) => load(&state, &project_at_door(&state.storage, id)?)?,
        None => Rules::new(),
    };
    let peer = identity
        .as_ref()
        .and_then(|i| i.via.strip_prefix("pairing:"));
    let policies = super::symbols::active_policies(&state)
        .ok_or_else(|| refused(StatusCode::CONFLICT, "Cannot verify symbol policies"))?;
    let batch = telemetry::snapshot_batch(&state).await;
    let io = state.io_status.snapshot();
    let owners = io
        .connections
        .iter()
        .flat_map(|c| c.tags.iter().map(move |t| (t.as_str(), c)))
        .collect::<BTreeMap<_, _>>();
    let catalog = state.tag_catalog.read().await;
    let mut rows = BTreeMap::new();
    for tag in catalog
        .iter()
        .filter(|tag| tag.communication_scope() == TagCommunicationScope::Public)
    {
        let source = owners.get(tag.uri.as_str());
        let rule = rules.get(&tag.uri).filter(|r| {
            permitted(r.access, tag.access_mode)
                && mythos_module::symbols::allows(&policies, &tag.uri, None)
        });
        rows.insert(
            tag.uri.clone(),
            json!({
                "uri": tag.uri, "access_mode": tag.access_mode,
                "source": source.map(|c| &c.id),
                "source_ms": source.map(|c| c.poll_interval_ms),
                "units": tag.engineering_units, "description": tag.description,
                "export": rule, "sample": null
            }),
        );
    }
    for sample in batch.updates {
        let uri = sample.uri.clone();
        let (device, local) = uri
            .split_once(':')
            .map_or((None, uri.as_str()), |(d, u)| (Some(d), u));
        if !public(local) {
            continue;
        }
        // Published text lives beside the numeric catalog. It is readable only here.
        if device.is_none() && sample.slot_id.is_some() && !rows.contains_key(&uri) {
            continue;
        }
        let row = rows.entry(uri.clone()).or_insert_with(|| {
            let rule = rules.get(&uri).filter(|r| {
                device.is_none()
                    && r.access == Access::R
                    && mythos_module::symbols::allows(&policies, &uri, None)
            });
            json!({
                "uri": uri, "device": device, "access_mode": "READ_ONLY",
                "source": device, "export": rule
            })
        });
        if row["access_mode"] != "WRITE_ONLY" {
            row["sample"] = json!(sample);
        }
    }
    drop(catalog);
    if let Some(id) = peer {
        rows.retain(|uri, _| mythos_module::symbols::allows(&policies, uri, Some(id)));
    }
    for (uri, row) in &mut rows {
        row["name"] = json!(policies.get(uri).map_or(uri.as_str(), |p| p.name.as_str()));
    }
    let links = state.remote.as_ref().map(|remote| {
        let devices = remote.devices(|| crate::remote::devices_of_running_plant(&state));
        remote.links(&devices)
    });
    Ok(Json(
        json!({"project_id":active,"tags":rows.into_values().collect::<Vec<_>>(),"links":links,"batch_ms":batch.batch_window_ms}),
    ))
}
