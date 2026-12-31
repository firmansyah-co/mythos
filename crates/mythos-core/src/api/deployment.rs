//! Deployment Center contracts shared by the IDE, CLI and MCP clients.
//!
//! The endpoint deliberately reports capability and support state as data. A workstation can
//! discover what is already attached without pretending that an OS installer or an embedded
//! device transport exists on every platform.

use super::ApiState;
use crate::auth::Identity;
use axum::extract::State;
use axum::http::StatusCode;
use axum::{Extension, Json};
use mythos_pal::PlatformShm;
use mythos_update::profile::is_runtime;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Debug, Clone, Serialize)]
pub struct ProductProfile {
    pub id: &'static str,
    pub title: &'static str,
    pub description: &'static str,
    pub kind: &'static str,
    /// `support` is consumed directly by the Deployment Center. `ready` means the profile is
    /// emitted by the current release packager. `planned` is an
    /// explicit state so clients never show a control for a capability that is not implemented.
    pub support: &'static str,
    pub components: &'static [&'static str],
    pub targets: &'static [&'static str],
}

const IDE_COMPONENTS: &[&str] = &["mythos"];
const LOGIC_COMPONENTS: &[&str] = &[
    "mythos-server",
    "mythos-module-runtime-vm",
    "mythos-module-logic",
    "mythos-module-discovery",
];
const HMI_COMPONENTS: &[&str] = &[
    "mythos-server",
    "mythos-module-hmi",
    "mythos-module-discovery",
    "mythos-module-data",
];
const CONTROLLER_COMPONENTS: &[&str] = &[
    "mythos-server",
    "mythos-module-modbus",
    "mythos-module-hmi",
    "mythos-module-discovery",
    "mythos-module-runtime-vm",
    "mythos-module-logic",
    "mythos-module-data",
];
const MODBUS_COMPONENTS: &[&str] = &["mythos-module-modbus"];
const EMPTY_COMPONENTS: &[&str] = &[];
const DESKTOP_TARGETS: &[&str] = &["linux", "windows", "macos"];
const EMBEDDED_TARGETS: &[&str] = &["rp2040", "esp32"];

pub const PROFILES: &[ProductProfile] = &[
    ProductProfile {
        id: "ide",
        title: "MythOS IDE",
        description: "Engineering workbench and Deployment Center",
        kind: "ide",
        support: "unavailable",
        components: IDE_COMPONENTS,
        targets: DESKTOP_TARGETS,
    },
    ProductProfile {
        id: "logic-runtime",
        title: "MythOS Logic Runtime",
        description: "PLC logic runtime service for a target node",
        kind: "runtime",
        support: "ready",
        components: LOGIC_COMPONENTS,
        targets: DESKTOP_TARGETS,
    },
    ProductProfile {
        id: "hmi-runtime",
        title: "MythOS HMI Runtime",
        description: "HMI and visualization runtime service",
        kind: "runtime",
        support: "ready",
        components: HMI_COMPONENTS,
        targets: DESKTOP_TARGETS,
    },
    ProductProfile {
        id: "controller",
        title: "MythOS Controller",
        description: "Combined logic and HMI runtime for a controller node",
        kind: "runtime",
        support: "ready",
        components: CONTROLLER_COMPONENTS,
        targets: DESKTOP_TARGETS,
    },
    ProductProfile {
        id: "connector-modbus",
        title: "Modbus connector",
        description: "Modbus TCP connector module",
        kind: "connector",
        support: "ready",
        components: MODBUS_COMPONENTS,
        targets: DESKTOP_TARGETS,
    },
    ProductProfile {
        id: "connector-mqtt",
        title: "MQTT connector",
        description: "MQTT 5 and Sparkplug connector",
        kind: "connector",
        support: "planned",
        components: EMPTY_COMPONENTS,
        targets: DESKTOP_TARGETS,
    },
    ProductProfile {
        id: "connector-opcua",
        title: "OPC UA connector",
        description: "Packaged OPC UA connector. The standalone server is available separately.",
        kind: "connector",
        support: "planned",
        components: EMPTY_COMPONENTS,
        targets: DESKTOP_TARGETS,
    },
    ProductProfile {
        id: "device-tools",
        title: "Device tools",
        description: "MCU provisioning and firmware transport tools",
        kind: "device_tools",
        support: "planned",
        components: EMPTY_COMPONENTS,
        targets: EMBEDDED_TARGETS,
    },
];

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct InstallRequest {
    pub profile: String,
    pub target: Option<String>,
    pub source: Option<String>,
    pub sha256: Option<String>,
}

/// `GET /api/v1/deployment/profiles` — profiles the current release knows about.
pub async fn profiles<S: PlatformShm + 'static>() -> Json<Value> {
    Json(json!({
        "profiles": PROFILES,
        "installer": {
            "one_line": true,
            "command": "curl -fsSL https://get.mythos.firmansyah.co/install.sh | sh -s -- --profile <profile>",
            "profile_flag": "--profile",
            "source": "release_manifest_and_sha256"
        }
    }))
}

/// `GET /api/v1/deployment/discovery` — a single inventory for the Deployment Center.
pub async fn discovery<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
    identity: Option<Extension<Identity>>,
) -> Json<Value> {
    let network = network_inventory(&state, identity.map(|Extension(i)| i)).await;
    let peers: Vec<_> = state
        .pairings
        .as_ref()
        .map(|p| {
            p.peers()
                .iter()
                .map(crate::pairing::PeerView::from)
                .collect()
        })
        .unwrap_or_default();
    let mut managed = Vec::new();
    let can_manage = std::env::var_os(crate::managed::MANAGED_ENV).is_none();
    if can_manage {
        let mut manager = state.managed.lock().await;
        for profile in PROFILES.iter().filter(|p| is_runtime(p.id)) {
            match manager
                .inventory(&state.storage.system_dir(), profile.id)
                .await
            {
                Ok(Some(row)) => managed.push(row),
                Ok(None) => {}
                Err(e) => {
                    managed.push(json!({"profile": profile.id, "state":"unknown", "problem": e}))
                }
            }
        }
    }
    let node = state.node.as_ref().map(|node| node.identity());
    let modules = super::modules::rows(&state);
    let drivers = state
        .io_manager
        .as_ref()
        .map(|io| io.driver_names())
        .unwrap_or_default();
    let io = state.io_status.snapshot();
    let runtimes = state
        .io_manager
        .as_ref()
        .map(|manager| {
            manager
                .runtime_modules()
                .into_iter()
                .map(|module| {
                    json!({
                        "id": module.manifest.id,
                        "name": module.manifest.name,
                        "version": module.manifest.version,
                        "state": "discovered"
                    })
                })
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let connectors = state
        .io_manager
        .as_ref()
        .map(|manager| {
            manager
                .drivers()
                .into_iter()
                .map(|driver| {
                    json!({
                        "id": driver.name.clone(),
                        "name": driver.name.clone(),
                        "version": Value::Null,
                        "state": "discovered",
                        "protocol": driver.name
                    })
                })
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let target = node.as_ref().map(|identity| {
        json!({
            "id": identity.id,
            "name": identity.name,
            "role": identity.role.as_str(),
            "version": env!("CARGO_PKG_VERSION"),
            "platform": std::env::consts::OS,
            "architecture": std::env::consts::ARCH,
            "reachable": true
        })
    });
    Json(json!({
        "target": target,
        "profiles": PROFILES,
        "runtimes": runtimes,
        "connectors": connectors,
        "capabilities": ["local_inventory", "release_profile_checksum", "mdns_dns_sd"],
        "problem": if node.is_none() { Some("node identity is unavailable") } else { None::<&str> },
        "node": node,
        "modules": modules,
        "drivers": drivers,
        "connections": io.connections,
        "io": io,
        "discovery": network,
        "peers": peers,
        "managed": managed,
        "can_manage": can_manage
    }))
}

async fn network_inventory<S: PlatformShm + 'static>(
    state: &ApiState<S>,
    identity: Option<Identity>,
) -> Value {
    let mut inventory = json!({"local": true, "protocol":"mdns_dns_sd", "network":"unsupported",
        "reason":"Discovery module is not running on this node.", "nodes":[]});
    let Some(service) = state.services.as_ref().and_then(|s| s.get("discovery")) else {
        return inventory;
    };
    let reply = crate::services::forward(
        &service,
        crate::services::Forward {
            scope: mythos_module::protocol::RouteScope::Global,
            method: "GET".into(),
            rest: "/nodes".into(),
            query: Default::default(),
            body: None,
            identity,
            project: None,
            catalog: None,
        },
    )
    .await;
    if reply.status == 200 && reply.body["listening"] == true && reply.body["nodes"].is_array() {
        inventory["network"] = json!("listening");
        inventory["nodes"] = reply.body["nodes"].clone();
        inventory["reason"] = reply.body["error"].clone();
    } else {
        inventory["network"] = json!("unavailable");
        inventory["reason"] = json!(reply.body["error"]
            .as_str()
            .unwrap_or("mDNS listener is unavailable"));
    }
    inventory
}

type DeploymentError = (StatusCode, Json<Value>);
fn refusal(status: StatusCode, error: impl ToString) -> DeploymentError {
    (status, Json(json!({"error":error.to_string()})))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RuntimeRequest {
    target: String,
    profile: String,
    action: String,
}

pub async fn runtime<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
    Json(request): Json<RuntimeRequest>,
) -> Result<Json<Value>, DeploymentError> {
    if !state
        .node
        .as_ref()
        .is_some_and(|n| n.identity().id == request.target)
    {
        return Err(refusal(
            StatusCode::CONFLICT,
            "runtime target is not this node",
        ));
    }
    let root = state.storage.system_dir();
    let result = state
        .managed
        .lock()
        .await
        .change(&root, &request.profile, &request.action, &request.target)
        .await;
    result
        .map(Json)
        .map_err(|e| refusal(StatusCode::CONFLICT, e))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PeerRequest {
    target: String,
    action: String,
    profile: Option<String>,
    source: Option<String>,
    sha256: Option<String>,
}

/// Fixed, single-hop operations only. Never accept a path, bearer or destination
/// supplied by a discovery announcement. The peer applies its own access policy.
pub async fn peer<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
    identity: Option<Extension<Identity>>,
    Json(request): Json<PeerRequest>,
) -> Result<Json<Value>, DeploymentError> {
    if identity.is_some_and(|i| i.via.starts_with("pairing:")) {
        return Err(refusal(
            StatusCode::FORBIDDEN,
            "paired nodes cannot relay operations",
        ));
    }
    let peer = state
        .pairings
        .as_ref()
        .and_then(|p| p.peer(&request.target))
        .ok_or_else(|| refusal(StatusCode::CONFLICT, "target is not paired"))?;
    let (method, path, body) = match request.action.as_str() {
        "status" => ("GET", "/api/v1/deployment/discovery", None),
        "install" => {
            if !request.source.as_deref().is_some_and(web_source) {
                return Err(refusal(
                    StatusCode::BAD_REQUEST,
                    "remote packages require an HTTP(S) URL reachable from the target",
                ));
            }
            (
                "POST",
                "/api/v1/deployment/install",
                Some(
                    json!({"target":request.target, "source":request.source, "sha256":request.sha256,"profile":request.profile}),
                ),
            )
        }
        "start" | "stop" | "restart" | "rollback" | "uninstall" => (
            "POST",
            "/api/v1/deployment/runtime",
            Some(
                json!({"target":request.target, "action":request.action, "profile":request.profile}),
            ),
        ),
        _ => {
            return Err(refusal(
                StatusCode::BAD_REQUEST,
                "unknown deployment action",
            ))
        }
    };
    let reply = crate::callhome::ask(state.call_home.as_deref(), &peer, method, path, body)
        .await
        .map_err(|e| {
            refusal(
                StatusCode::BAD_GATEWAY,
                format!("{e}. Refresh target status before retrying."),
            )
        })?;
    if reply.status == 401 {
        // This is the pairing credential, not the local browser session.
        return Err(refusal(
            StatusCode::BAD_GATEWAY,
            "target refused the pairing credential",
        ));
    }
    if reply.status != 200 {
        return Err((
            StatusCode::from_u16(reply.status).unwrap_or(StatusCode::BAD_GATEWAY),
            Json(reply.body),
        ));
    }
    let answered = if request.action == "status" {
        &reply.body["target"]["id"]
    } else {
        &reply.body["target"]
    };
    if answered.as_str() != Some(peer.id.as_str()) {
        return Err(refusal(
            StatusCode::BAD_GATEWAY,
            "the responding node identity does not match the pairing",
        ));
    }
    Ok(Json(reply.body))
}

fn web_source(source: &str) -> bool {
    source.starts_with("https://") || source.starts_with("http://")
}

/// `POST /api/v1/deployment/install` — install a verified profile on this node.
///
/// The API and `mythosctl` use the same archive verifier. Installation is atomic and writes to
/// the controller's profile root. Runtime services require an explicit start.
pub async fn install<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
    identity: Option<Extension<Identity>>,
    Json(request): Json<InstallRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let Some(profile) = PROFILES
        .iter()
        .find(|profile| profile.id == request.profile)
    else {
        return Err((
            StatusCode::NOT_FOUND,
            Json(json!({"error": "unknown deployment profile", "profile": request.profile})),
        ));
    };
    if profile.support != "ready" {
        return Err((
            StatusCode::NOT_IMPLEMENTED,
            Json(json!({
                "error": "deployment profile is not implemented",
                "profile": profile.id,
                "support": profile.support
            })),
        ));
    }
    let Some(node) = state.node.as_ref() else {
        return Err((
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({
                "error": "this node has no deployment identity",
                "profile": profile.id
            })),
        ));
    };
    let node_id = node.identity().id;
    if let Some(target) = request.target.as_deref() {
        if target != node_id {
            return Err((
                StatusCode::CONFLICT,
                Json(json!({
                    "error": "deployment target is not this node",
                    "target": target,
                    "node": node_id
                })),
            ));
        }
    }
    let Some(source) = request.source.as_deref() else {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(json!({
                "error": "a release profile source is required",
                "profile": profile.id,
                "required": ["source", "sha256"]
            })),
        ));
    };
    let Some(sha256) = request.sha256.as_deref() else {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(json!({
                "error": "a release profile SHA-256 is required",
                "profile": profile.id,
                "required": ["source", "sha256"]
            })),
        ));
    };
    if identity.is_some_and(|i| i.via.starts_with("pairing:")) && !web_source(source) {
        return Err(refusal(
            StatusCode::BAD_REQUEST,
            "paired installs require an HTTP(S) URL",
        ));
    }
    if is_runtime(profile.id) && std::env::var_os(crate::managed::MANAGED_ENV).is_some() {
        return Err(refusal(
            StatusCode::CONFLICT,
            "choose the parent controller to install a runtime",
        ));
    }
    let root = state.storage.system_dir();
    let (source, sha256) = (source.to_owned(), sha256.to_owned());
    let record = tokio::task::spawn_blocking(move || {
        mythos_update::profile::install_profile_bundle(
            &root,
            profile.id,
            Some(mythos_update::release::TARGET),
            &source,
            &sha256,
            true,
        )
    })
    .await
    .map_err(|e| refusal(StatusCode::INTERNAL_SERVER_ERROR, e))?
    .map_err(|error| {
        let status = match &error {
            mythos_update::profile::ProfileInstallError::SourceRead(_)
            | mythos_update::profile::ProfileInstallError::SourceTooLarge(_) => {
                StatusCode::BAD_GATEWAY
            }
            mythos_update::profile::ProfileInstallError::Io(_) => StatusCode::INTERNAL_SERVER_ERROR,
            mythos_update::profile::ProfileInstallError::MissingSource
            | mythos_update::profile::ProfileInstallError::InvalidSource
            | mythos_update::profile::ProfileInstallError::InvalidChecksum
            | mythos_update::profile::ProfileInstallError::ChecksumMismatch { .. }
            | mythos_update::profile::ProfileInstallError::InvalidManifest(_)
            | mythos_update::profile::ProfileInstallError::WrongTarget { .. }
            | mythos_update::profile::ProfileInstallError::WrongProfile { .. }
            | mythos_update::profile::ProfileInstallError::UnsafeArchiveEntry(_)
            | mythos_update::profile::ProfileInstallError::InvalidArchive(_)
            | mythos_update::profile::ProfileInstallError::MissingEntry(_)
            | mythos_update::profile::ProfileInstallError::UnsafePath(_) => {
                StatusCode::UNPROCESSABLE_ENTITY
            }
        };
        (
            status,
            Json(json!({
                "error": error.to_string(),
                "profile": profile.id,
                "target": node_id
            })),
        )
    })?;
    let runtime = is_runtime(profile.id);
    let module_activation = if runtime {
        state.managed.lock().await.installed(profile.id);
        json!({"status":"on_start"})
    } else {
        activate_profile_modules(&state, &record).await
    };
    Ok(Json(json!({
        "status": "installed",
        "profile": record.profile,
        "target": node_id,
        "target_triple": record.target,
        "version": record.version,
        "directory": record.directory,
        "current": record.current,
        "restart_required": false,
        "components": record.components,
        "module_uis": record.module_uis,
        "module_activation": module_activation,
        "message": if runtime { "Installed. Start the runtime explicitly." } else if module_activation["status"] == "activated" { "Connector installed. Check the component inventory." } else { "Installed, but connector activation is pending." }
    })))
}

/// Make module components available to the running controller's supervised module directory.
/// Runtime packages stay isolated and never pass through this connector-only path.
async fn activate_profile_modules<S: PlatformShm + 'static>(
    state: &ApiState<S>,
    record: &mythos_update::profile::ProfileInstallResult,
) -> Value {
    let activation =
        match mythos_update::profile::activate_profile_modules(&state.storage.system_dir(), record)
        {
            Ok(activation) => activation,
            Err(error) => return json!({"status": "pending", "error": error.to_string()}),
        };
    if let Some(io) = &state.io_manager {
        let _ = io.rescan().await;
    }
    json!({
        "status": "activated",
        "activated": activation.modules,
        "module_uis": activation.module_uis
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn profile_catalog_has_unique_ids_and_explicit_support() {
        for (index, profile) in PROFILES.iter().enumerate() {
            assert!(!profile.id.is_empty());
            assert!(matches!(
                profile.support,
                "ready" | "planned" | "unavailable"
            ));
            assert!(PROFILES[..index].iter().all(|other| other.id != profile.id));
        }
    }

    #[test]
    fn ready_profiles_have_components() {
        for profile in PROFILES.iter().filter(|profile| profile.support == "ready") {
            assert!(
                !profile.components.is_empty(),
                "{} has no components",
                profile.id
            );
            assert!(!profile.targets.is_empty(), "{} has no targets", profile.id);
        }
    }
}
