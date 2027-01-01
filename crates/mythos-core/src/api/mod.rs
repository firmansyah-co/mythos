//! # MythOS Axum REST and SSE API Gateway
//!
//! REST endpoints for health, tags (read-only), projects and their data-type and I/O
//! configuration, the routes of service modules (the HMI among them), and the SSE telemetry stream (`/api/v1/telemetry/stream`, one batch
//! every 100 ms).

pub mod alarms;
pub mod artifacts;
pub mod auth;
pub mod datatypes;
pub mod deployment;
mod embedded;
mod fleet;
mod global_tags;
pub mod historian;
mod hmi;
mod io;
pub mod modules;
mod node;
mod pairing;
mod plant;
pub mod raw_value;
mod recovery;
mod refactor;
pub mod remote;
mod runtime_links;
mod runtimes;
mod services;
pub mod state;
mod symbols;
pub mod telemetry;
mod updates;
pub mod web;

use crate::storage::StorageError;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::routing::{get, post, put};
use axum::{Json, Router};
use mythos_pal::PlatformShm;
use serde::{Deserialize, Serialize};
use serde_json::json;

pub use state::ApiState;
pub use telemetry::{telemetry_stream_handler, TagValueUpdate, TelemetryBatch};
pub use web::{
    asset_handler, index_handler, mime_type_for_path, sanitize_relative_path, spa_fallback_handler,
    web_router, DEFAULT_INDEX_HTML, EMBEDDED_BANNER_SVG,
};

/// Health response schema
#[derive(Debug, Serialize, Deserialize)]
pub struct HealthResponse {
    pub status: String,
    pub service: String,
    pub timestamp_ms: u64,
}

#[derive(Debug, Deserialize)]
pub struct AuditQuery {
    pub limit: Option<usize>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct AuditRotateRequest {
    reason: String,
    expected_hash: String,
}

type AuditFailure = (StatusCode, Json<serde_json::Value>);

async fn audit_operation<T: Send + 'static>(
    operation: impl FnOnce() -> Result<T, crate::audit::AuditError> + Send + 'static,
) -> Result<T, AuditFailure> {
    use crate::audit::AuditError;
    let failure = |status, message: String| (status, Json(json!({"error": message})));
    tokio::task::spawn_blocking(operation)
        .await
        .map_err(|err| failure(StatusCode::SERVICE_UNAVAILABLE, err.to_string()))?
        .map_err(|error| {
            let status = match error {
                AuditError::InvalidReason => StatusCode::UNPROCESSABLE_ENTITY,
                AuditError::Changed | AuditError::NoRecords => StatusCode::CONFLICT,
                _ => StatusCode::SERVICE_UNAVAILABLE,
            };
            failure(status, error.to_string())
        })
}

/// Archive the reviewed ledger and begin a linked segment on the controller.
async fn audit_rotate_handler<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
    identity: Option<axum::Extension<crate::auth::Identity>>,
    Json(request): Json<AuditRotateRequest>,
) -> Result<Json<serde_json::Value>, AuditFailure> {
    let Some(axum::Extension(identity)) = identity else {
        return Err((
            StatusCode::UNAUTHORIZED,
            Json(json!({"error": "sign in to rotate the audit ledger"})),
        ));
    };
    let actor = format!("{} ({})", identity.username, identity.via);
    let archive = audit_operation(move || {
        state
            .audit
            .rotate(actor, &request.reason, &request.expected_hash)
    })
    .await?;
    Ok(Json(json!({"archive": archive})))
}

/// GET /api/v1/system/audit returns the newest active records.
pub async fn audit_handler<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
    axum::extract::Query(query): axum::extract::Query<AuditQuery>,
) -> Result<Json<Vec<crate::audit::AuditRecord>>, AuditFailure> {
    audit_operation(move || state.audit.read(query.limit.unwrap_or(100)))
        .await
        .map(Json)
}

/// Project creation schema for POST /api/v1/projects
#[derive(Debug, Serialize, Deserialize)]
pub struct CreateProjectRequest {
    pub id: String,
    pub name: String,
    pub description: String,
    pub author: String,
}

/// Construct the complete Axum Router: the REST and SSE API, its MCP endpoint (`/mcp`), and the
/// web workbench.
pub fn create_router<S: PlatformShm + 'static>(state: ApiState<S>) -> Router {
    let mut routes = api_routes::<S>();
    if let Some(accounts) = state.auth.clone() {
        // A route layer, so the matched route pattern is known when the policy is looked up.
        routes = routes.route_layer(axum::middleware::from_fn_with_state(
            accounts,
            auth::enforce,
        ));
    }
    let api: Router = routes.with_state(state.clone());
    Router::new()
        .merge(api.clone())
        .merge(crate::mcp::router(
            api,
            state.auth.clone(),
            state.services.clone(),
        ))
        // Web HMI Static Asset Serving & SPA Routing
        .merge(web::web_router::<S>().with_state(state))
        // Every request body, of every route above and of what is forwarded to a module: one
        // that holds the key serde_json keeps for itself is refused before a route reads it.
        .layer(axum::middleware::from_fn(raw_value::refuse))
}

/// Every `/api/v1` route. Each one has an MCP tool or a stated reason not to (`crate::mcp`).
fn api_routes<S: PlatformShm + 'static>() -> Router<ApiState<S>> {
    Router::new()
        // Health
        .route("/api/v1/health", get(health_handler))
        .route("/api/v1/system/audit", get(audit_handler::<S>))
        .route(
            "/api/v1/system/audit/rotate",
            post(audit_rotate_handler::<S>),
        )
        .route(
            "/api/v1/system/artifact-security",
            get(artifacts::get::<S>).post(artifacts::edit::<S>),
        )
        // Signing in, and one's own account
        .route("/api/v1/auth/status", get(auth::status::<S>))
        .route("/api/v1/auth/setup", post(auth::setup::<S>))
        .route("/api/v1/auth/login", post(auth::login::<S>))
        .route("/api/v1/auth/logout", post(auth::logout::<S>))
        .route("/api/v1/auth/lock", post(auth::lock::<S>))
        .route("/api/v1/auth/me", get(auth::me))
        .route("/api/v1/auth/me/password", put(auth::change_password::<S>))
        .route(
            "/api/v1/auth/me/tokens",
            get(auth::list_tokens::<S>).post(auth::create_token::<S>),
        )
        .route(
            "/api/v1/auth/me/tokens/:token",
            axum::routing::delete(auth::revoke_token::<S>),
        )
        // Settings → Updates
        // This installation as a node (ADR-012)
        .route("/api/v1/node", get(node::get::<S>).put(node::update::<S>))
        // Plant projects: devices, download, compare (ADR-012 §2.4, §2.5)
        .route(
            "/api/v1/recovery",
            post(recovery::handle::<S>)
                .layer(axum::extract::DefaultBodyLimit::max(64 * 1024 * 1024)),
        )
        .route(
            "/api/v1/vcs/github/callback",
            get(recovery::github_callback),
        )
        .route(
            "/api/v1/vcs",
            get(recovery::vcs_read::<S>)
                .post(recovery::vcs_handle::<S>)
                .layer(axum::extract::DefaultBodyLimit::max(16384)),
        )
        .route(
            "/api/v1/recovery/git",
            post(recovery::git_handle::<S>).layer(axum::extract::DefaultBodyLimit::max(16 * 1024)),
        )
        .route(
            "/api/v1/recovery/archives",
            post(recovery::exchange::<S>)
                .layer(axum::extract::DefaultBodyLimit::max(64 * 1024 * 1024)),
        )
        .route("/api/v1/projects/:id/plant", get(plant::get::<S>))
        .route(
            "/api/v1/projects/:id/plant/devices/:device",
            put(plant::set_device::<S>).delete(plant::remove_device::<S>),
        )
        .route(
            "/api/v1/projects/:id/plant/devices/:device/compare",
            get(plant::compare::<S>),
        )
        .route(
            "/api/v1/projects/:id/plant/devices/:device/download",
            post(plant::download::<S>),
        )
        .route(
            "/api/v1/projects/:id/plant/connect",
            post(runtime_links::connect::<S>),
        )
        .route(
            "/api/v1/projects/:id/plant/download",
            post(plant::download_all::<S>),
        )
        .route(
            "/api/v1/slices/:project",
            get(plant::get_slice::<S>)
                .put(plant::put_slice::<S>)
                // A device's files, base64 in JSON: more than the default limit allows.
                .layer(axum::extract::DefaultBodyLimit::max(256 * 1024 * 1024)),
        )
        // Pairing with other nodes (ADR-012 §2.3)
        .route("/api/v1/pairing/code", post(pairing::make_code::<S>))
        .route("/api/v1/pairing/accept", post(pairing::accept::<S>))
        .route(
            "/api/v1/pairing/peers/:node",
            axum::routing::delete(pairing::peer_left::<S>),
        )
        .route(
            "/api/v1/pairings",
            get(pairing::list::<S>).post(pairing::pair::<S>),
        )
        .route(
            "/api/v1/pairings/:node",
            axum::routing::delete(pairing::unpair::<S>).put(pairing::change::<S>),
        )
        .route("/api/v1/pairings/:node/status", get(pairing::status::<S>))
        // The fleet and call home (ADR-012 §2.6). A poll brings an answer, which may be large.
        .route("/api/v1/fleet", get(fleet::fleet::<S>))
        .route(
            "/api/v1/callhome",
            post(fleet::poll::<S>).layer(axum::extract::DefaultBodyLimit::max(
                crate::callhome::ANSWER_LIMIT + 1024 * 1024,
            )),
        )
        .route("/api/v1/updates", get(updates::status::<S>))
        .route("/api/v1/updates/releases", get(updates::releases::<S>))
        .route("/api/v1/updates/follow", put(updates::follow::<S>))
        .route("/api/v1/updates/install", post(updates::install::<S>))
        .route("/api/v1/updates/rollback", post(updates::rollback::<S>))
        // Deployment Center inventory and signed profile hand-off
        .route(
            "/api/v1/deployment/profiles",
            get(deployment::profiles::<S>),
        )
        .route(
            "/api/v1/deployment/discovery",
            get(deployment::discovery::<S>),
        )
        .route("/api/v1/deployment/runtime", post(deployment::runtime::<S>))
        .route("/api/v1/deployment/peer", post(deployment::peer::<S>))
        .route("/api/v1/deployment/install", post(deployment::install::<S>))
        // Accounts (administrators)
        .route(
            "/api/v1/users",
            get(auth::list_users::<S>).post(auth::create_user::<S>),
        )
        .route(
            "/api/v1/users/:username",
            put(auth::update_user::<S>).delete(auth::delete_user::<S>),
        )
        // Tags
        // Read-only. A tag exists because the field I/O runtime registered it and feeds it;
        // there is no route to create one, because nothing would feed it.
        .route(
            "/api/v1/projects/:id/symbols",
            get(symbols::list::<S>).put(symbols::edit::<S>),
        )
        .route("/api/v1/global-tags", get(global_tags::directory::<S>))
        .route(
            "/api/v1/projects/:id/tag-exports",
            get(global_tags::rules::<S>).put(global_tags::edit::<S>),
        )
        .route("/api/v1/tags", get(list_tags_handler::<S>))
        // The plant's other devices whose tags are read here, and their links.
        .route("/api/v1/remote", get(remote::links::<S>))
        .route(
            "/api/v1/tags/values",
            get(telemetry::tag_values_handler::<S>),
        )
        .route("/api/v1/history", get(historian::query::<S>))
        .route("/api/v1/history/status", get(historian::status::<S>))
        .route("/api/v1/tags/:uri", get(get_tag_handler::<S>))
        // The one way to command a field device: an operator writes a value to a tag.
        .route("/api/v1/tags/:uri/value", put(write_tag_handler::<S>))
        .route(
            "/api/v1/hmi/tags/:uri/value",
            put(hmi_write_tag_handler::<S>).layer(axum::extract::DefaultBodyLimit::max(8192)),
        )
        .route(
            "/api/v1/alarms",
            get(alarms::list::<S>).post(alarms::create::<S>),
        )
        .route("/api/v1/alarm-events", get(alarms::events::<S>))
        .route(
            "/api/v1/alarm-runtime/status",
            get(alarms::runtime_status::<S>),
        )
        .route(
            "/api/v1/alarms/:id",
            put(alarms::update::<S>).delete(alarms::delete::<S>),
        )
        .route(
            "/api/v1/alarms/:id/acknowledge",
            post(alarms::acknowledge::<S>),
        )
        .route("/api/v1/alarms/:id/shelve", post(alarms::shelve::<S>))
        .route("/api/v1/alarms/:id/unshelve", post(alarms::unshelve::<S>))
        // Projects
        .route(
            "/api/v1/projects",
            get(list_projects_handler::<S>).post(create_project_handler::<S>),
        )
        .route("/api/v1/projects/active", get(active_project_handler::<S>))
        .route("/api/v1/projects/:id", get(get_project_handler::<S>))
        .route(
            "/api/v1/projects/:id/activate",
            post(activate_project_handler::<S>),
        )
        // Project-scoped DUT/UDT registry (logic editor data types)
        .route(
            "/api/v1/projects/:id/datatypes",
            get(datatypes::list::<S>).post(datatypes::create::<S>),
        )
        .route(
            "/api/v1/projects/:id/datatypes/:dut",
            get(datatypes::get::<S>).delete(datatypes::delete::<S>),
        )
        .route(
            "/api/v1/projects/:id/datatypes/:dut/draft",
            put(datatypes::save_draft::<S>),
        )
        .route(
            "/api/v1/projects/:id/datatypes/:dut/release",
            post(datatypes::release::<S>),
        )
        // Telemetry Stream (100ms batched SSE)
        .route(
            "/api/v1/telemetry/stream",
            get(telemetry_stream_handler::<S>),
        )
        // Field I/O runtime status
        .route("/api/v1/io/status", get(io_status_handler::<S>))
        .route("/api/v1/io/drivers", get(io::drivers::<S>))
        .route("/api/v1/io/simulation/:connection", post(io::simulate::<S>))
        .route("/api/v1/modules", get(io::modules::<S>))
        .route("/api/v1/modules/rescan", post(io::rescan_modules::<S>))
        // A module's workbench UI (ADR-011 §2.3)
        .route("/modules/:module/ui/*path", get(modules::ui_file::<S>))
        // Settings → Modules (administrators)
        .route(
            "/api/v1/modules/install",
            post(modules::install::<S>)
                // A package carries an executable per platform: allow far more than the default.
                .layer(axum::extract::DefaultBodyLimit::max(
                    crate::modules::MAX_PACKAGE_BYTES,
                )),
        )
        .route(
            "/api/v1/modules/install-url",
            post(modules::install_url::<S>),
        )
        .route(
            "/api/v1/modules/:module/enabled",
            put(modules::set_enabled::<S>),
        )
        .route(
            "/api/v1/modules/:module",
            axum::routing::delete(modules::remove::<S>),
        )
        // A project's field I/O configuration
        .route(
            "/api/v1/projects/:id/io",
            get(io::get_config::<S>).put(io::put_config::<S>),
        )
        // Runtimes (ADR-013): what this node executes, and a project's programs for it
        .route("/api/v1/runtimes", get(runtimes::list::<S>))
        .route("/api/v1/runtimes/:runtime/run", post(runtimes::run::<S>))
        .route("/api/v1/runtimes/:runtime/stop", post(runtimes::stop::<S>))
        .route(
            "/api/v1/runtimes/:runtime/cold-start",
            post(runtimes::cold_start::<S>),
        )
        .route(
            "/api/v1/runtimes/:runtime/force",
            post(runtimes::force::<S>),
        )
        .route(
            "/api/v1/runtimes/:runtime/release",
            post(runtimes::release::<S>),
        )
        .route(
            "/api/v1/runtimes/:runtime/watch",
            post(runtimes::watch::<S>),
        )
        .route(
            "/api/v1/projects/:id/runtimes",
            get(runtimes::get_config::<S>).put(runtimes::put_config::<S>),
        )
        .route(
            "/api/v1/projects/:id/runtimes/sign",
            post(runtimes::sign::<S>),
        )
        .route(
            "/api/v1/projects/:id/embedded/:target",
            get(embedded::status::<S>).post(embedded::manage::<S>),
        )
        // Every route of a service module (ADR-011), forwarded to its process
        .route(
            "/api/v1/projects/:id/:module/*rest",
            get(services::project_route::<S>)
                .post(services::project_route::<S>)
                .put(services::project_route::<S>)
                .delete(services::project_route::<S>),
        )
        .route(
            "/api/v1/m/:module/*rest",
            get(services::global_route::<S>)
                .post(services::global_route::<S>)
                .put(services::global_route::<S>)
                .delete(services::global_route::<S>),
        )
}

// -----------------------------------------------------------------------------
// Route Handlers
// -----------------------------------------------------------------------------

async fn health_handler() -> impl IntoResponse {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;

    Json(HealthResponse {
        status: "HEALTHY".to_string(),
        service: "mythos-microkernel".to_string(),
        timestamp_ms: now,
    })
}

/// `GET /api/v1/io/status` — the connections feeding the tag bus and how their last poll went.
async fn io_status_handler<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
) -> impl IntoResponse {
    // A runtime is hosted as a connection, but it is not field I/O: what it does is at
    // `GET /api/v1/runtimes`, and a field I/O view listing it would offer to edit it as one.
    let mut status = state.io_status.snapshot();
    status
        .connections
        .retain(|c| !crate::runtimes::is_runtime_connection(&c.id));
    Json(status)
}

async fn list_tags_handler<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
) -> impl IntoResponse {
    let catalog = state.tag_catalog.read().await;
    let io = state.io_status.snapshot();
    let runtime_tags: std::collections::HashSet<_> = io
        .connections
        .iter()
        .filter(|c| crate::runtimes::is_runtime_connection(&c.id))
        .flat_map(|c| c.tags.iter())
        .collect();
    let tags: Vec<_> = catalog
        .iter()
        .map(|tag| {
            let mut row = json!(tag);
            if runtime_tags.contains(&tag.uri) {
                row["runtime_source"] = json!(true);
            }
            row
        })
        .collect();
    Json(tags)
}

async fn get_tag_handler<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
    Path(uri): Path<String>,
) -> Result<impl IntoResponse, StatusCode> {
    let catalog = state.tag_catalog.read().await;
    let meta = catalog.get_by_uri(&uri).ok_or(StatusCode::NOT_FOUND)?;
    Ok(Json(meta.clone()))
}

/// The body of `PUT /api/v1/tags/:uri/value`.
#[derive(Debug, Deserialize)]
struct WriteTagRequest {
    /// The OPC UA bridge always names the project it was commissioned for.
    opcua_project: Option<String>,
    /// The value in engineering units, as the tag is read: a number or a boolean; for a text
    /// tag (a STRING a program publishes as a setpoint), a text.
    value: serde_json::Value,
}

/// The HMI boundary carries the operator's reason and the released element that produced the
/// intent. The core still owns role checks, tag ownership and device confirmation.
#[derive(Debug, Deserialize)]
struct HmiWriteTagRequest {
    value: serde_json::Value,
    #[serde(flatten)]
    context: hmi::Context,
}

/// `PUT /api/v1/tags/:uri/value` — write a value to the field device behind a tag.
///
/// `200` means the device confirmed the write. It does not change what the tag reads: the
/// next poll does, by reading the device. Every refusal says whether anything reached the
/// device: `written` is `false` when nothing did, and `"unknown"` when a request went out and
/// no confirmation came back.
async fn write_tag_handler<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
    Path(uri): Path<String>,
    identity: Option<axum::Extension<crate::auth::Identity>>,
    Json(request): Json<WriteTagRequest>,
) -> (StatusCode, Json<serde_json::Value>) {
    tokio::spawn(write_tag_for_source(state, uri, identity, request, None))
        .await.unwrap_or_else(|_| (StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({"written":"unknown","error":"command interrupted, verify the device before retrying"}))))
}

async fn hmi_write_tag_handler<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
    Path(uri): Path<String>,
    identity: Option<axum::Extension<crate::auth::Identity>>,
    Json(request): Json<HmiWriteTagRequest>,
) -> (StatusCode, Json<serde_json::Value>) {
    // A caller losing its connection must not drop the audit result or configuration
    // guards while the driver can still act on an accepted command.
    tokio::spawn(write_tag_for_source(
        state,
        uri,
        identity,
        WriteTagRequest {
            opcua_project: None,
            value: request.value,
        },
        Some(request.context),
    )).await.unwrap_or_else(|_| (
        StatusCode::SERVICE_UNAVAILABLE,
        Json(json!({"written":"unknown","error":"HMI command interrupted, verify the device before retrying"})),
    ))
}

async fn write_tag_for_source<S: PlatformShm + 'static>(
    state: ApiState<S>,
    uri: String,
    identity: Option<axum::Extension<crate::auth::Identity>>,
    request: WriteTagRequest,
    hmi_context: Option<hmi::Context>,
) -> (StatusCode, Json<serde_json::Value>) {
    use crate::io::WriteError;
    let who = identity
        .as_ref()
        .map(|axum::Extension(i)| format!("{} ({})", i.username, i.via))
        .unwrap_or_else(|| "an unauthenticated caller".to_string());
    let refuse = |status: StatusCode, written: serde_json::Value, error: String| {
        tracing::warn!(target: "mythos::audit", "{who} could not write {} to '{uri}': {error}", request.value);
        (
            status,
            Json(json!({ "uri": uri, "written": written, "error": error })),
        )
    };
    let audit_payload = hmi_context
        .as_ref()
        .map(|context| {
            json!({
                "value": request.value.clone(),
                "source": "hmi",
                "project_id": context.project_id,
                "screen_id": context.screen_id,
                "element_id": context.element_id,
                "reason": context.reason.trim(),
            })
        })
        .unwrap_or_else(|| match &request.opcua_project {
            Some(project) => json!({"value":request.value,"source":"opcua","project_id":project}),
            None => request.value.clone(),
        });
    let audit_result = |outcome: &str| {
        state.audit.append(
            &who,
            if hmi_context.is_some() {
                "hmi_write_result"
            } else {
                "tag_write_result"
            },
            &uri,
            Some(audit_payload.clone()),
            outcome,
        )
    };
    // Record every request before validating its target or value. That keeps rejected remote,
    // malformed and unsupported writes visible in the same durable ledger as device outcomes.
    if let Err(error) = state.audit.append(
        &who,
        if hmi_context.is_some() {
            "hmi_write_attempt"
        } else {
            "tag_write_attempt"
        },
        &uri,
        Some(audit_payload.clone()),
        "pending",
    ) {
        return refuse(
            StatusCode::SERVICE_UNAVAILABLE,
            json!(false),
            format!("nothing was written: audit ledger unavailable: {error}"),
        );
    }
    let refuse_after_audit =
        |status: StatusCode, written: serde_json::Value, error: String| match audit_result(
            "refused",
        ) {
            Ok(_) => refuse(status, written, error),
            Err(audit_error) => refuse(
                StatusCode::SERVICE_UNAVAILABLE,
                written,
                format!("{error}; audit result unavailable: {audit_error}"),
            ),
        };
    // A tag of another device of the plant is read here over the pairing; this node has no
    // driver for it, and commanding another controller's outputs from here is not built.
    if uri.contains(':') {
        return refuse_after_audit(
            StatusCode::CONFLICT,
            json!(false),
            "this is another device's tag, read here over the pairing; write it on the device that owns it".to_string(),
        );
    }
    // Which of them a tag takes is told where the tag is found: a text tag takes a text, a tag
    // of the bus a number or a boolean.
    if !(request.value.is_number() || request.value.is_boolean() || request.value.is_string()) {
        return refuse_after_audit(
            StatusCode::UNPROCESSABLE_ENTITY,
            json!(false),
            "nothing was written: the value must be a number, a boolean or a text".to_string(),
        );
    }
    // Pin the project, release and force state through the driver's confirmation. The
    // command shares these locks with other commands, never with configuration changes.
    let (_guards, check) = if let Some(context) = &hmi_context {
        let config = CONFIG_SAVES.read().await;
        let release = state.hmi_commands.read().await;
        let check = match hmi::validate(
            &state,
            identity.map(|axum::Extension(i)| i),
            context,
            &uri,
            &request.value,
        )
        .await
        {
            Ok(check) => check,
            Err((status, reason)) => return refuse_after_audit(status, json!(false), reason),
        };
        (Some((config, release)), Some(check))
    } else if let Some(project) = &request.opcua_project {
        let config = CONFIG_SAVES.read().await;
        let release = state.hmi_commands.read().await;
        if let Err((status, reason)) = global_tags::authorize_write(&state, project, &uri) {
            return refuse_after_audit(status, json!(false), reason);
        }
        let check = match hmi::dispatch_check(&state, project, &uri, &request.value).await {
            Ok(check) => check,
            Err((status, reason)) => return refuse_after_audit(status, json!(false), reason),
        };
        (Some((config, release)), Some(check))
    } else {
        (None, None)
    };
    match state
        .io_status
        .write_checked(&uri, request.value.clone(), None, check)
        .await
    {
        Ok(()) => {
            if let Err(error) = audit_result("confirmed") {
                tracing::error!(target: "mythos::audit", "tag write to '{uri}' was confirmed but its result could not be recorded: {error}");
                return refuse(
                    StatusCode::SERVICE_UNAVAILABLE,
                    json!("unknown"),
                    format!(
                        "device confirmed the write, but the audit result is unavailable: {error}"
                    ),
                );
            }
            tracing::info!(target: "mythos::audit", "{who} wrote {} to '{uri}'", request.value);
            (StatusCode::OK, Json(json!({ "uri": uri, "written": true })))
        }
        Err(e) => {
            let outcome = if matches!(&e, WriteError::NotConfirmed(_)) {
                "unknown"
            } else {
                "refused"
            };
            let (status, written) = match &e {
                WriteError::UnknownTag => (StatusCode::NOT_FOUND, json!(false)),
                WriteError::ReadOnly | WriteError::Owned(_) => (StatusCode::CONFLICT, json!(false)),
                WriteError::Stopped => (StatusCode::SERVICE_UNAVAILABLE, json!(false)),
                WriteError::Refused(_) => (StatusCode::UNPROCESSABLE_ENTITY, json!(false)),
                WriteError::NotConfirmed(_) => (StatusCode::BAD_GATEWAY, json!("unknown")),
            };
            let reason = e.to_string();
            if let Err(audit_error) = audit_result(outcome) {
                return refuse(
                    StatusCode::SERVICE_UNAVAILABLE,
                    written,
                    format!("{reason}; audit result unavailable: {audit_error}"),
                );
            }
            refuse(status, written, reason)
        }
    }
}

async fn list_projects_handler<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
) -> Result<impl IntoResponse, (StatusCode, Json<serde_json::Value>)> {
    let projects = state.storage.list_projects().map_err(|e| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({"error": e.to_string()})),
        )
    })?;
    Ok(Json(projects))
}

async fn create_project_handler<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
    Json(payload): Json<CreateProjectRequest>,
) -> Result<impl IntoResponse, (StatusCode, Json<serde_json::Value>)> {
    let mut config = crate::storage::ProjectConfig::new(&payload.id, &payload.name);
    config.description = payload.description;
    config.author = payload.author;

    state.storage.create_project(&config).map_err(|e| {
        (
            StatusCode::BAD_REQUEST,
            Json(json!({"error": e.to_string()})),
        )
    })?;

    Ok((StatusCode::CREATED, Json(config)))
}

/// Why a configuration just saved into `project` was not put in force: `None` when `project` is
/// the active one (by [`crate::storage::ControllerStorage::same_project`], the one rule for
/// ids), else words saying which project runs instead, that none does (none is active, the
/// marker names a project not stored, or it matches two only by letter case), or that the marker
/// could not be read. A save answering `applied: false` carries these as `why_not_applied`.
pub(crate) fn not_active_because(
    storage: &crate::storage::ControllerStorage,
    project: &str,
) -> Option<String> {
    let project = storage
        .resolve_project_id(project)
        .unwrap_or_else(|_| project.to_string());
    match storage.get_active_project() {
        Ok(Some(active)) if storage.same_project(&active, &project) => None,
        // A marker naming a project no longer stored: the I/O manager finds nothing to run.
        Ok(Some(active))
            if matches!(
                storage.resolve_project_id(&active),
                Err(StorageError::ProjectNotFound(_))
            ) =>
        {
            Some(format!(
                "the active-project marker names project '{active}', which is not stored on \
                 this controller, so no project runs; what was saved is not put in force until \
                 '{project}' is activated"
            ))
        }
        Ok(Some(active)) => Some(format!(
            "the controller runs project '{active}', not '{project}', so what was saved is not \
             put in force until '{project}' is activated"
        )),
        Ok(None) => Some(format!(
            "no project is active on this controller, so what was saved is not put in force \
             until '{project}' is activated"
        )),
        // The marker was read; it names two projects only by folding case, so neither runs.
        Err(StorageError::ProjectIdAmbiguous { id, matches }) => Some(format!(
            "the active-project marker names '{id}', which matches {} only by letter case, so \
             no project runs; what was saved is not put in force until '{project}' is activated",
            matches
                .iter()
                .map(|m| format!("'{m}'"))
                .collect::<Vec<_>>()
                .join(", ")
        )),
        Err(e) => Some(format!(
            "which project is active could not be read ({e}), so what was saved was not put \
             in force"
        )),
    }
}

/// Held by a save of a project's I/O configuration and of its runtimes from writing the file
/// to the I/O manager having been made to match it: of two such saves at once, each answer's
/// `changes` are its own save's, and a save of one file never reloads between the other's write
/// and its reload. Held as well by every change of which project this node runs, from reading
/// what ran before to the I/O manager matching what runs now: an activation, a download to this
/// node (`plant::download`) and a slice installed here (`plant::put_slice`), whose return to what
/// ran before is inside it too. Those hold it for writing: one at a time.
///
/// Held for reading, any number at once, by every other change of a project's files that a
/// request makes: a changing request forwarded to a service module (`services::project_route`;
/// the module writes the project's files from its own process, outside the edit lock) and a
/// change of the data types (`datatypes`). Such a change waits for a slice being installed to
/// run or to be taken away again, so it is never written into a slice that is then taken away
/// and answered as made. An install waits for the changes this server is still waiting on, no
/// longer: a module's change whose caller went away, or that the server stopped waiting for
/// (answered 502), may still be written after the install began, and was not answered as
/// made. None of the service modules of this repository calls this server back, so nothing
/// that holds the lock for reading waits for a holder for writing; a module that did would
/// stall its own request until the server stopped waiting for it.
///
/// The write itself is under the project's edit lock
/// ([`crate::storage::ControllerStorage::write_project_file`]), taken inside this one and
/// released before the reload: this lock is never taken while an edit lock is held.
pub(crate) static CONFIG_SAVES: tokio::sync::RwLock<()> = tokio::sync::RwLock::const_new(());

/// A project file write ([`crate::storage::ControllerStorage::write_project_file`]) that
/// failed, as a save answers it: the project gone since the door is 404 as at the door.
pub(crate) fn write_failed(id: &str, e: StorageError) -> Refused {
    refused(id, e)
}

/// The status a project id that could not be resolved is answered with.
pub(crate) fn unresolved_status(e: &StorageError) -> StatusCode {
    match e {
        StorageError::InvalidProjectId(_) | StorageError::WindowsDeviceName(_) => {
            StatusCode::BAD_REQUEST
        }
        StorageError::ProjectNotFound(_) | StorageError::NotAProjectDirectory(_) => {
            StatusCode::NOT_FOUND
        }
        StorageError::ProjectIdAmbiguous { .. } => StatusCode::CONFLICT,
        _ => StatusCode::INTERNAL_SERVER_ERROR,
    }
}

/// A project id refused at a route's door, as every project route answers it.
pub(crate) type Refused = (StatusCode, Json<serde_json::Value>);

fn refused(id: &str, e: StorageError) -> Refused {
    let words = match &e {
        StorageError::ProjectNotFound(_) => format!("there is no project '{id}'"),
        _ => e.to_string(),
    };
    (unresolved_status(&e), Json(json!({ "error": words })))
}

/// The project a route's `:id` names, resolved once at the route's door by the one rule for ids
/// ([`crate::storage::ControllerStorage::resolve_project_id`]): its directory name, which the
/// route then uses for every path, every value it stores and every `project` it answers,
/// however the request spelled it. Refused the same on every project route: 400 for an id that
/// cannot be one, 404 for one naming no project, 409 for one matching two directories only by
/// folding case (the words name both).
pub(crate) fn project_at_door(
    storage: &crate::storage::ControllerStorage,
    id: &str,
) -> Result<String, Refused> {
    storage.resolve_project_id(id).map_err(|e| refused(id, e))
}

/// [`project_at_door`] for a route that may be given a project not stored here: a slice
/// installed under a new name, or asked for by a node that does not know whether this one holds
/// it (`GET /api/v1/slices/:project` then answers 404 itself). An id naming no project passes as
/// it was asked; the other refusals are the same.
pub(crate) fn project_at_door_or_new(
    storage: &crate::storage::ControllerStorage,
    id: &str,
) -> Result<String, Refused> {
    match storage.resolve_project_id(id) {
        Ok(dir) => Ok(dir),
        Err(StorageError::ProjectNotFound(_)) => Ok(id.to_string()),
        Err(e) => Err(refused(id, e)),
    }
}

/// `GET /api/v1/projects/:id` — the project's stored configuration, unchanged, plus
/// `project_id`: the directory it is stored as, which is the id every other route addresses it
/// by. When the file's own `id` says something else (a copied folder, a file edited by hand),
/// `id_problem` says so. Nothing is renamed or rewritten, and no id is made up.
async fn get_project_handler<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
    Path(id): Path<String>,
) -> Result<impl IntoResponse, (StatusCode, Json<serde_json::Value>)> {
    let dir = project_at_door(&state.storage, &id)?;
    let config = state.storage.get_project(&dir).map_err(|e| match e {
        StorageError::ProjectNotFound(_) => {
            (StatusCode::NOT_FOUND, Json(json!({"error": e.to_string()})))
        }
        e => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({"error": e.to_string()})),
        ),
    })?;
    let answer = project_answer(&config, &dir).map_err(|e| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({"error": e.to_string()})),
        )
    })?;
    Ok(Json(answer))
}

/// A project's configuration as `GET /api/v1/projects/:id` answers it.
fn project_answer(
    config: &crate::storage::ProjectConfig,
    dir: &str,
) -> Result<serde_json::Value, serde_json::Error> {
    let mut answer = serde_json::to_value(config)?;
    answer["project_id"] = json!(dir);
    if let Some(problem) = id_problem(&config.id, dir) {
        answer["id_problem"] = json!(problem);
    }
    Ok(answer)
}

/// What is wrong when a project's file says id `file_id` and the project is stored as `dir`:
/// `None` when they are the same. The directory name is the id; the file is reported, never
/// renamed or rewritten.
pub(crate) fn id_problem(file_id: &str, dir: &str) -> Option<String> {
    (file_id != dir).then(|| {
        format!(
            "the project file says id '{file_id}', but the project is stored as '{dir}' and is \
             addressed by that"
        )
    })
}

/// [`id_problem`] of the project stored as `dir`, as its file reads; when the file cannot be
/// read, that it cannot, so whether it says `dir` is not known.
pub(crate) fn id_problem_of(
    storage: &crate::storage::ControllerStorage,
    dir: &str,
) -> Option<String> {
    match storage.get_project(dir) {
        Ok(config) => id_problem(&config.id, dir),
        Err(e) => Some(format!(
            "the project file of '{dir}' could not be read ({e}), so which id it says is UNKNOWN"
        )),
    }
}

/// `GET /api/v1/projects/active` — which project the controller runs, or `null` when none is.
///
/// The field I/O runtime serves the active project only, so a client needs this to know whether
/// the live tags it sees belong to the project it has open.
async fn active_project_handler<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
) -> Result<impl IntoResponse, (StatusCode, Json<serde_json::Value>)> {
    let active = state.storage.get_active_project().map_err(|e| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({"error": e.to_string()})),
        )
    })?;
    Ok(Json(json!({ "project_id": active })))
}

async fn activate_project_handler<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
    Path(id): Path<String>,
) -> Result<impl IntoResponse, (StatusCode, Json<serde_json::Value>)> {
    // The marker holds the directory the id resolves to, and the answer names it.
    let id = project_at_door(&state.storage, &id)?;
    // One change of what this node runs at a time: a download that does not run returns to the
    // project it found active, which must not be one activated since.
    let _changing = CONFIG_SAVES.write().await;
    let id = state
        .storage
        .activate_project(&id)
        .map_err(|e| (unresolved_status(&e), Json(json!({"error": e.to_string()}))))?;

    // The controller now runs a different project, so it runs that project's field I/O.
    if let Some(io) = &state.io_manager {
        io.reload().await;
    }

    Ok(Json(json!({"status": "activated", "project_id": id})))
}
