//! Plant projects, download and compare (ADR-012 §2.4, §2.5; `crate::plant`).
//!
//! On the node that engineers the plant:
//!
//! | Route | Who |
//! | :--- | :--- |
//! | `GET /api/v1/projects/:id/plant` | signed in |
//! | `PUT /api/v1/projects/:id/plant/devices/:device` (name, node) | engineer |
//! | `DELETE /api/v1/projects/:id/plant/devices/:device` | engineer |
//! | `GET /api/v1/projects/:id/plant/devices/:device/compare` | signed in |
//! | `POST /api/v1/projects/:id/plant/devices/:device/download` (confirm) | engineer |
//! | `POST /api/v1/projects/:id/plant/download` (confirm): every assigned device | engineer |
//!
//! On the node a device is downloaded to, called by the engineering node over its pairing:
//! `PUT /api/v1/slices/:project` installs and runs a slice, `GET /api/v1/slices/:project` says
//! the hash of what it holds.

use super::ApiState;
use crate::pairing::Peer;
use crate::plant::{self, Device, PlantError, Slice};
use crate::storage::StorageError;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use mythos_pal::PlatformShm;
use serde::Deserialize;
use serde_json::{json, Value};

fn error(status: StatusCode, message: impl Into<String>) -> Response {
    (status, Json(json!({ "error": message.into() }))).into_response()
}

fn failed(e: PlantError) -> Response {
    let status = match &e {
        PlantError::Invalid(_) => StatusCode::UNPROCESSABLE_ENTITY,
        PlantError::NotFound(_) => StatusCode::NOT_FOUND,
        PlantError::Storage(
            StorageError::InvalidProjectId(_) | StorageError::WindowsDeviceName(_),
        ) => StatusCode::BAD_REQUEST,
        PlantError::Storage(StorageError::ProjectIdAmbiguous { .. }) => StatusCode::CONFLICT,
        PlantError::Storage(_) => StatusCode::NOT_FOUND,
        PlantError::Io(_) => StatusCode::INTERNAL_SERVER_ERROR,
    };
    error(status, e.to_string())
}

/// The plant's project, resolved once at the door ([`super::project_at_door`]): every path,
/// stored value and answer of the route uses it. `Err` is the answer to give.
fn door<S: PlatformShm + 'static>(state: &ApiState<S>, id: &str) -> Result<String, super::Refused> {
    super::project_at_door(&state.storage, id)
}

/// [`door`] for a route that may be given a project not stored here
/// ([`super::project_at_door_or_new`]): a slice, installed under a new name or asked for by a
/// node that does not know whether this one holds it. Never a plant route: the plant of a
/// project that is not stored is 404, as every project route answers.
fn door_or_new<S: PlatformShm + 'static>(
    state: &ApiState<S>,
    id: &str,
) -> Result<String, super::Refused> {
    super::project_at_door_or_new(&state.storage, id)
}

/// This node's id; `None` when it is not known: a server built without a node identity, or a
/// `node.json` holding an empty id. Never an empty string standing for an id, so no device
/// whose node is empty (or unknown) is taken for one on this node.
pub(super) fn own_id<S: PlatformShm + 'static>(state: &ApiState<S>) -> Option<String> {
    state
        .node
        .as_ref()
        .map(|n| n.identity().id)
        .filter(|id| !id.is_empty())
}

/// A device as shown: with the name of the node it is assigned to, when it is known. The
/// implicit device (`implicit`: the plant of a project without `plant.json`) is this controller
/// whatever this node's id is: its node is `{"id": null, "this": true}` when that is not known.
fn shown<S: PlatformShm + 'static>(state: &ApiState<S>, device: &Device, implicit: bool) -> Value {
    let own = own_id(state);
    let this_name = || state.node.as_ref().map(|n| n.identity().name);
    let node = match device.node.as_deref() {
        Some(id) if Some(id) == own.as_deref() => {
            Some(json!({ "id": id, "name": this_name(), "this": true }))
        }
        Some(id) => {
            let peer = state.pairings.as_ref().and_then(|p| p.peer(id));
            Some(
                json!({ "id": id, "name": peer.as_ref().map(|p| p.name.clone()), "paired": peer.is_some() }),
            )
        }
        None if implicit => Some(json!({ "id": null, "name": this_name(), "this": true })),
        None => None,
    };
    json!({ "id": device.id, "name": device.name, "project": device.project, "node": node })
}

/// `GET /api/v1/projects/:id/plant`: 404 for a project that is not stored, as every project
/// route; a stored project without `plant.json` is one device, this controller (`implicit`).
pub async fn get<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
    Path(project): Path<String>,
) -> Response {
    let project = match door(&state, &project) {
        Ok(project) => project,
        Err(refused) => return refused.into_response(),
    };
    match plant::read(&state.storage, &project, own_id(&state).as_deref()) {
        Ok((plant, implicit)) => Json(json!({
            "implicit": implicit,
            "devices": plant.devices.iter().map(|d| shown(&state, d, implicit)).collect::<Vec<_>>(),
            // Reported, never repaired here: nothing is renamed or deleted.
            "problems": plant::problems(&state.storage, &plant),
        }))
        .into_response(),
        Err(e) => failed(e),
    }
}

#[derive(Deserialize)]
pub struct DeviceChange {
    name: String,
    /// The node it is assigned to: this node's id, a paired node's, or `null`.
    #[serde(default)]
    node: Option<String>,
}

/// `PUT /api/v1/projects/:id/plant/devices/:device`
pub async fn set_device<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
    Path((project, device)): Path<(String, String)>,
    Json(change): Json<DeviceChange>,
) -> Response {
    let project = match door(&state, &project) {
        Ok(project) => project,
        Err(refused) => return refused.into_response(),
    };
    let own = own_id(&state);
    // A device is assigned to this node or a paired one, never to a node merely heard of.
    if let Some(node) = change.node.as_deref() {
        let paired = state
            .pairings
            .as_ref()
            .is_some_and(|p| p.peer(node).is_some());
        if Some(node) != own.as_deref() && !paired {
            return error(
                StatusCode::UNPROCESSABLE_ENTITY,
                format!(
                    "node '{node}' is not paired with this one: pair it first (Settings → Pairing)"
                ),
            );
        }
    }
    match plant::set_device(
        &state.storage,
        &project,
        own.as_deref(),
        &device,
        &change.name,
        change.node,
    ) {
        Ok(device) => Json(shown(&state, &device, false)).into_response(),
        Err(e) => failed(e),
    }
}

/// `DELETE /api/v1/projects/:id/plant/devices/:device`: its project is kept.
pub async fn remove_device<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
    Path((project, device)): Path<(String, String)>,
) -> Response {
    let project = match door(&state, &project) {
        Ok(project) => project,
        Err(refused) => return refused.into_response(),
    };
    match plant::remove_device(&state.storage, &project, own_id(&state).as_deref(), &device) {
        Ok(device) => {
            Json(json!({ "removed": device.id, "project_kept": device.project })).into_response()
        }
        Err(e) => failed(e),
    }
}

/// The device `device` of the plant `project`, and whether it is the implicit one.
fn find_device<S: PlatformShm + 'static>(
    state: &ApiState<S>,
    project: &str,
    device: &str,
) -> Result<(Device, bool), PlantError> {
    let (plant, implicit) = plant::read(&state.storage, project, own_id(state).as_deref())?;
    plant
        .devices
        .into_iter()
        .find(|d| d.id == device)
        .map(|d| (d, implicit))
        .ok_or_else(|| PlantError::NotFound(format!("no device '{device}' in this plant")))
}

/// Where a device goes: this node, or a paired one.
enum Target {
    Here,
    Peer(Peer),
}

/// Where `device` goes. The implicit device (`implicit`) is this controller by definition,
/// whether or not this node's id is known; any other is here only when its node is this node's
/// id, which an empty or unknown id never is.
fn target_of<S: PlatformShm + 'static>(
    state: &ApiState<S>,
    device: &Device,
    implicit: bool,
) -> Result<Target, String> {
    if implicit {
        return Ok(Target::Here);
    }
    let Some(node) = device.node.as_deref() else {
        return Err(format!("device '{}' is assigned to no node", device.name));
    };
    if Some(node) == own_id(state).as_deref() {
        return Ok(Target::Here);
    }
    state
        .pairings
        .as_ref()
        .and_then(|p| p.peer(node))
        .map(Target::Peer)
        .ok_or_else(|| {
            format!(
                "node '{node}' of device '{}' is no longer paired",
                device.name
            )
        })
}

async fn ask<S: PlatformShm + 'static>(
    state: &ApiState<S>,
    peer: &Peer,
    method: &'static str,
    path: String,
    body: Option<Value>,
) -> Result<crate::tls::Answer, String> {
    crate::callhome::ask(state.call_home.as_deref(), peer, method, &path, body).await
}

/// What compare says of one device.
async fn compare_one<S: PlatformShm + 'static>(
    state: &ApiState<S>,
    plant_id: &str,
    device: &Device,
    implicit: bool,
) -> Value {
    let local = match plant::pack_device(&state.storage, plant_id, device) {
        Ok(slice) => slice.hash,
        Err(e) => {
            return json!({ "device": device.id, "state": "unreadable", "error": e.to_string() })
        }
    };
    let target = match target_of(state, device, implicit) {
        Ok(target) => target,
        Err(e) => {
            return json!({ "device": device.id, "state": "not_assigned", "error": e, "project_hash": local })
        }
    };
    match target {
        // This node runs its own project files: the same by definition, but say whether it runs
        // this project at all.
        Target::Here => {
            let runs = state
                .storage
                .is_active_project(&device.project)
                .unwrap_or(false);
            json!({ "device": device.id, "state": if runs { "same" } else { "not_running" }, "project_hash": local, "node_hash": local })
        }
        Target::Peer(peer) => match ask(
            state,
            &peer,
            "GET",
            format!("/api/v1/slices/{}", device.project),
            None,
        )
        .await
        {
            Ok(answer) if answer.status == 200 => {
                let there = answer.body["hash"].as_str().unwrap_or_default().to_string();
                let runs = answer.body["active"].as_bool().unwrap_or(false);
                let state_word = if there != local {
                    "differs"
                } else if runs {
                    "same"
                } else {
                    "not_running"
                };
                json!({ "device": device.id, "state": state_word, "project_hash": local, "node_hash": there })
            }
            Ok(answer) if answer.status == 404 => {
                json!({ "device": device.id, "state": "never_downloaded", "project_hash": local })
            }
            Ok(answer) => {
                json!({ "device": device.id, "state": "unreachable", "error": format!("it answered {}: {}", answer.status, answer.body), "project_hash": local })
            }
            Err(e) => {
                json!({ "device": device.id, "state": "unreachable", "error": e, "project_hash": local })
            }
        },
    }
}

/// `GET /api/v1/projects/:id/plant/devices/:device/compare`
pub async fn compare<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
    Path((project, device)): Path<(String, String)>,
) -> Response {
    let project = match door(&state, &project) {
        Ok(project) => project,
        Err(refused) => return refused.into_response(),
    };
    match find_device(&state, &project, &device) {
        Ok((device, implicit)) => {
            Json(compare_one(&state, &project, &device, implicit).await).into_response()
        }
        Err(e) => failed(e),
    }
}

#[derive(Deserialize)]
pub struct Confirm {
    #[serde(default)]
    confirm: bool,
}

const UNCONFIRMED: &str =
    "a download changes what a node runs: send {\"confirm\": true} to say it is meant";

/// Why nothing of a project made active here is put in force when this server has no I/O
/// manager: in the words the I/O save gives for the same case.
const NO_IO_MANAGER: &str =
    "this server has no field I/O manager, so nothing of the project is put in force";

/// Make `project` what this node runs: activate it and apply its I/O and its programs. An error
/// when a connection or a program did not start, naming each: what was asked does not run.
///
/// `Ok(None)`: what the project configures is in force (a project that configures nothing is in
/// force as it is). `Ok(Some(why))`: the project is installed and active, but nothing of it runs,
/// and why, in the words the I/O status gives ([`crate::io::IoManager::reload_or_why`]): field
/// I/O off on this node, the tag bus unavailable, its I/O configuration refused, or no I/O
/// manager. Never answered as done.
async fn run_here<S: PlatformShm + 'static>(
    state: &ApiState<S>,
    project: &str,
) -> Result<Option<String>, String> {
    state
        .storage
        .activate_project(project)
        .map_err(|e| e.to_string())?;
    let Some(io) = &state.io_manager else {
        return Ok(Some(NO_IO_MANAGER.to_string()));
    };
    match io.reload_or_why(false).await {
        Ok(Some(report)) if !report.failed.is_empty() => {
            let each: Vec<String> = report
                .failed
                .iter()
                .map(|(id, why)| format!("{id}: {why}"))
                .collect();
            Err(format!("not everything started: {}", each.join("; ")))
        }
        Ok(_) => Ok(None),
        Err(why) => Ok(Some(why)),
    }
}

/// A download's report of `device` once its node installed the slice and made it active:
/// `done` only when it was put in force (`in_force: true`); `not_in_force` with
/// `why_not_in_force` when nothing of it runs. `in_force` is `null` when the node did not say
/// (a node of an earlier version, which answers only that it installed it).
fn installed(
    device: &Device,
    hash: &str,
    node: &str,
    in_force: Option<Result<(), String>>,
) -> Value {
    match in_force {
        Some(Err(why)) => json!({
            "device": device.id,
            "state": "not_in_force",
            "hash": hash,
            "node": node,
            "in_force": false,
            "why_not_in_force": why,
            "error": format!("installed and made active, but nothing of it runs: {why}"),
        }),
        Some(Ok(())) => {
            json!({ "device": device.id, "state": "done", "hash": hash, "node": node, "in_force": true })
        }
        None => {
            json!({ "device": device.id, "state": "done", "hash": hash, "node": node, "in_force": null })
        }
    }
}

/// What this node could not run of `slice`, asked before anything is installed (ADR-012
/// §2.5): each connection's driver module and each program's runtime module must be here and
/// take the configuration. Empty when it would all start.
async fn check_slice<S: PlatformShm + 'static>(
    state: &ApiState<S>,
    slice: &Slice,
) -> Result<Vec<crate::io::ConfigProblem>, String> {
    // Whether or not this node runs field I/O: a file is refused before any of it is read.
    plant::refuse_raw_value_keys(slice).map_err(|e| e.to_string())?;
    let Some(io) = &state.io_manager else {
        return Ok(Vec::new());
    };
    let mut problems = Vec::new();
    if let Some(bytes) =
        plant::file_in(slice, crate::io::IO_CONFIG_FILE).map_err(|e| e.to_string())?
    {
        let config: crate::io::IoConfig = serde_json::from_slice(&bytes).map_err(|e| {
            format!(
                "{} is not an I/O configuration: {e}",
                crate::io::IO_CONFIG_FILE
            )
        })?;
        problems.extend(io.check(&config).await);
    }
    if let Some(bytes) =
        plant::file_in(slice, crate::runtimes::RUNTIMES_FILE).map_err(|e| e.to_string())?
    {
        let config: crate::runtimes::RuntimesConfig =
            serde_json::from_slice(&bytes).map_err(|e| {
                format!(
                    "{} is not a runtimes configuration: {e}",
                    crate::runtimes::RUNTIMES_FILE
                )
            })?;
        config.validate()?;
        problems.extend(io.check_runtimes(&config).await);
    }
    Ok(problems)
}

/// Download one device: what it reports.
async fn download_one<S: PlatformShm + 'static>(
    state: &ApiState<S>,
    plant_id: &str,
    device: &Device,
    implicit: bool,
    protected: Option<&std::collections::BTreeMap<String, String>>,
) -> Value {
    // Two devices of one project would run one program on two controllers.
    match plant::read(&state.storage, plant_id, None) {
        Ok((plant, _)) => {
            if let Some(why) = plant::shares_a_project(&state.storage, &plant, &device.id) {
                return json!({ "device": device.id, "state": "refused", "error": why });
            }
        }
        Err(e) => return json!({ "device": device.id, "state": "refused", "error": e.to_string() }),
    }
    let target = match target_of(state, device, implicit) {
        Ok(target) => target,
        Err(e) => return json!({ "device": device.id, "state": "refused", "error": e }),
    };
    let slice = match plant::pack_device(&state.storage, plant_id, device) {
        Ok(slice) => slice,
        Err(e) => return json!({ "device": device.id, "state": "refused", "error": e.to_string() }),
    };
    if protected.is_some_and(|hashes| {
        hashes.get(&device.id) != Some(&slice.hash)
            || !plant::read(&state.storage, plant_id, own_id(state).as_deref())
                .is_ok_and(|(p, _)| p.devices.contains(device))
    }) {
        return json!({"device":device.id,"state":"refused","error":"Device changed since backup. Review and retry."});
    }
    match target {
        Target::Here => {
            match check_slice(state, &slice).await {
                Ok(problems) if problems.is_empty() => {}
                Ok(problems) => {
                    return json!({ "device": device.id, "state": "refused", "error": "this node cannot run the slice, so nothing was changed", "problems": problems })
                }
                Err(e) => return json!({ "device": device.id, "state": "refused", "error": e }),
            }
            // One change of what this node runs at a time ([`super::CONFIG_SAVES`]), from
            // reading what ran before to this one running or that one running again.
            let _changing = super::CONFIG_SAVES.write().await;
            let was_active = state.storage.get_active_project().ok().flatten();
            match run_here(state, &device.project).await {
                Ok(why_not) => {
                    let in_force = match why_not {
                        Some(why) => Err(why),
                        None => Ok(()),
                    };
                    let mut done = installed(device, &slice.hash, "this", Some(in_force));
                    if let Some(problem) = super::id_problem_of(&state.storage, &device.project) {
                        done["id_problem"] = json!(problem);
                    }
                    done
                }
                Err(e) => {
                    // What ran before runs again.
                    if let Some(active) =
                        was_active.filter(|a| !state.storage.same_project(a, &device.project))
                    {
                        let _ = run_here(state, &active).await;
                    }
                    json!({ "device": device.id, "state": "refused", "error": e })
                }
            }
        }
        Target::Peer(peer) => {
            let body = json!({ "slice": slice, "confirm": true });
            match ask(
                state,
                &peer,
                "PUT",
                format!("/api/v1/slices/{}", device.project),
                Some(body),
            )
            .await
            {
                Ok(answer) if answer.status == 200 => {
                    let there = answer.body["hash"].as_str().unwrap_or_default();
                    if there == slice.hash {
                        // What the node said of whether it runs it, in its words.
                        let in_force = match answer.body.get("in_force").and_then(Value::as_bool) {
                            Some(true) => Some(Ok(())),
                            Some(false) => Some(Err(answer.body["why_not_in_force"]
                                .as_str()
                                .map(str::to_string)
                                .unwrap_or_else(|| format!("{} did not say why", peer.name)))),
                            None => None,
                        };
                        let mut done = installed(device, there, &peer.name, in_force);
                        // What the node said of the file's id, in its words.
                        if let Some(problem) = answer.body.get("id_problem") {
                            done["id_problem"] = problem.clone();
                        }
                        done
                    } else {
                        json!({ "device": device.id, "state": "refused", "error": format!("{} holds {there}, not the {} sent", peer.name, slice.hash) })
                    }
                }
                Ok(answer) => json!({
                    "device": device.id,
                    "state": "refused",
                    "error": answer.body["error"].as_str().map(str::to_string).unwrap_or_else(|| format!("it answered {}", answer.status)),
                }),
                Err(e) => json!({ "device": device.id, "state": "unreachable", "error": e }),
            }
        }
    }
}

/// `POST /api/v1/projects/:id/plant/devices/:device/download`
pub async fn download<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
    Path((project, device)): Path<(String, String)>,
    Json(confirm): Json<Confirm>,
) -> Response {
    let project = match door(&state, &project) {
        Ok(project) => project,
        Err(refused) => return refused.into_response(),
    };
    if !confirm.confirm {
        return error(StatusCode::PRECONDITION_REQUIRED, UNCONFIRMED);
    }
    let (device, implicit) = match find_device(&state, &project, &device) {
        Ok(found) => found,
        Err(e) => return failed(e),
    };
    let protected = match super::recovery::before_deploy(&state, &project).await {
        Ok(guard) => guard,
        Err(e) => {
            return error(
                StatusCode::PRECONDITION_FAILED,
                format!("Recovery backup failed: {e:#}"),
            )
        }
    };
    let result = download_one(&state, &project, &device, implicit, protected.as_ref()).await;
    let status = if result["state"] == "done" {
        StatusCode::OK
    } else {
        StatusCode::BAD_GATEWAY
    };
    (status, Json(result)).into_response()
}

#[derive(Deserialize)]
pub struct ConfirmPlant {
    #[serde(default)]
    confirm: bool,
    // Older clients only send confirm. A client that reviewed the assignments
    // can require this exact list, including devices that would be skipped.
    expected_devices: Option<Vec<Device>>,
}

/// `POST /api/v1/projects/:id/plant/download`: every assigned device, each reported.
pub async fn download_all<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
    Path(project): Path<String>,
    Json(confirm): Json<ConfirmPlant>,
) -> Response {
    let project = match door(&state, &project) {
        Ok(project) => project,
        Err(refused) => return refused.into_response(),
    };
    if !confirm.confirm {
        return error(StatusCode::PRECONDITION_REQUIRED, UNCONFIRMED);
    }
    let (plant, implicit) = match plant::read(&state.storage, &project, own_id(&state).as_deref()) {
        Ok(p) => p,
        Err(e) => return failed(e),
    };
    // Use the same snapshot for the check and every destination in this batch.
    if confirm
        .expected_devices
        .as_ref()
        .is_some_and(|expected| expected != &plant.devices)
    {
        return error(
            StatusCode::CONFLICT,
            "The target assignments changed. Compare again before deploying.",
        );
    }
    let protected = match super::recovery::before_deploy(&state, &project).await {
        Ok(guard) => guard,
        Err(e) => {
            return error(
                StatusCode::PRECONDITION_FAILED,
                format!("Recovery backup failed: {e:#}"),
            )
        }
    };
    let mut results = Vec::new();
    for device in &plant.devices {
        if device.node.is_none() && !implicit {
            results.push(
                json!({ "device": device.id, "state": "skipped", "error": "assigned to no node" }),
            );
            continue;
        }
        results.push(download_one(&state, &project, device, implicit, protected.as_ref()).await);
    }
    let all_done = results
        .iter()
        .all(|r| r["state"] == "done" || r["state"] == "skipped");
    Json(json!({ "complete": all_done, "devices": results })).into_response()
}

#[derive(Deserialize)]
pub struct SliceUpload {
    slice: Slice,
    #[serde(default)]
    confirm: bool,
}

/// `PUT /api/v1/slices/:project`: install `slice` as `project` and run it; on failure, run what
/// ran before. `in_force` says whether what it configures was put in force; when not, the slice
/// is installed and active and `why_not_in_force` says why (`run_here`).
pub async fn put_slice<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
    Path(project): Path<String>,
    Json(upload): Json<SliceUpload>,
) -> Response {
    let project = match door_or_new(&state, &project) {
        Ok(project) => project,
        Err(refused) => return refused.into_response(),
    };
    if !upload.confirm {
        return error(StatusCode::PRECONDITION_REQUIRED, UNCONFIRMED);
    }
    // Checked before anything is installed: a slice this node cannot run is refused whole, and
    // what it runs goes on.
    match check_slice(&state, &upload.slice).await {
        Ok(problems) if problems.is_empty() => {}
        Ok(problems) => {
            return (
                StatusCode::UNPROCESSABLE_ENTITY,
                Json(json!({
                    "error": format!(
                        "this node cannot run the slice, so nothing was installed: {}",
                        problems
                            .iter()
                            .map(|p| match &p.connection_id {
                                Some(id) => format!("{id}: {}", p.message),
                                None => p.message.clone(),
                            })
                            .collect::<Vec<_>>()
                            .join("; ")
                    ),
                    "problems": problems,
                })),
            )
                .into_response()
        }
        Err(why) => {
            return error(
                StatusCode::UNPROCESSABLE_ENTITY,
                format!("the slice was not installed: {why}"),
            )
        }
    }
    // One change of what this node runs at a time ([`super::CONFIG_SAVES`]), from reading what
    // ran before to the slice running or the project it replaced running again. Until then a
    // second download waits (it would otherwise replace the project this one kept to return
    // to), and so does a save of the I/O configuration or of the runtimes (it would otherwise
    // be written into a slice that is then taken away again, and answered as made).
    let _changing = super::CONFIG_SAVES.write().await;
    let was_active = state.storage.get_active_project().ok().flatten();
    let previous = match plant::install(&state.storage, &project, &upload.slice) {
        Ok(previous) => previous,
        Err(e) => return failed(e),
    };
    // The directory it was installed as: the name resolved again under the storage's lock.
    let project = previous.project.clone();
    let why_not = match run_here(&state, &project).await {
        Ok(why_not) => why_not,
        Err(e) => {
            // Back to what ran before, as it ran.
            let _ = plant::restore(&state.storage, &project, &previous);
            if let Some(active) = was_active {
                let _ = run_here(&state, &active).await;
            }
            return error(
                StatusCode::UNPROCESSABLE_ENTITY,
                format!(
                    "the slice was installed but could not run, so the previous one runs again: {e}"
                ),
            );
        }
    };
    let hash = plant::hash_here(&state.storage, &project).ok().flatten();
    tracing::info!("Downloaded project '{project}' and made it current ({hash:?})");
    let mut answer = json!({
        "project": project,
        "hash": hash,
        "previous_kept": previous.dir.is_some(),
        "io": state.io_status.snapshot(),
        // Installed and active either way; in force only when what it configures runs.
        "in_force": why_not.is_none(),
    });
    if let Some(why) = why_not {
        answer["why_not_in_force"] = json!(why);
    }
    // The directory it is installed as is its id, as for a folder copied in: a file saying
    // another is installed as sent and said here, as `GET /api/v1/projects/:id` says it.
    if let Some(problem) = super::id_problem_of(&state.storage, &project) {
        answer["id_problem"] = json!(problem);
    }
    Json(answer).into_response()
}

/// `GET /api/v1/slices/:project`: the hash of what this node holds for `project`.
pub async fn get_slice<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
    Path(project): Path<String>,
) -> Response {
    let project = match door_or_new(&state, &project) {
        Ok(project) => project,
        Err(refused) => return refused.into_response(),
    };
    match plant::hash_here(&state.storage, &project) {
        Ok(Some(hash)) => {
            let active = state.storage.is_active_project(&project).unwrap_or(false);
            Json(json!({ "project": project, "hash": hash, "active": active })).into_response()
        }
        Ok(None) => error(
            StatusCode::NOT_FOUND,
            format!("this node holds no project '{project}'"),
        ),
        Err(e) => failed(e),
    }
}
