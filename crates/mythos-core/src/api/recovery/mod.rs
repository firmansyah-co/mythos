//! Recovery operations always run on the directly connected controller. Peers only
//! receive signed ciphertext. No identity, policy mutation or restore is relayed.
mod git;
pub(crate) use git::vcs::{callback as github_callback, handle as vcs_handle, read as vcs_read};
mod snapshot;
mod vault;

use super::ApiState;
use crate::{
    plant,
    storage::{atomic_write_private, ControllerStorage},
};
use anyhow::{ensure, Context, Result};
use axum::{
    extract::State,
    http::{header, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use mythos_pal::PlatformShm;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
};
use vault::{Kit, Packet, PublicKey};

#[derive(Clone, Copy, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum Mode {
    Local,
    Replicated,
    Mirror,
    Custom,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Policy {
    public: PublicKey,
    mode: Mode,
    #[serde(default)]
    peers: BTreeSet<String>,
    before_deploy: bool,
}

fn policy(storage: &ControllerStorage, project: &str) -> Result<Option<Policy>> {
    let path = vault::dir(storage)
        .join("policies")
        .join(format!("{project}.json"));
    match fs::read(path) {
        Ok(bytes) => Ok(Some(
            serde_json::from_slice(&bytes).context("Invalid recovery policy")?,
        )),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
    }
}

fn summary(policy: Option<Policy>) -> Value {
    policy.map_or(Value::Null, |p| {
        json!({
            "key_id": p.public.id(), "mode": p.mode,
            "peers": p.peers, "before_deploy": p.before_deploy,
        })
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case", tag = "action", deny_unknown_fields)]
enum Exchange {
    List,
    Store { archive: Box<Packet> },
    Export { id: String },
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case", tag = "action", deny_unknown_fields)]
enum Action {
    Key,
    Policy {
        project: String,
    },
    Configure {
        project: String,
        policy: Policy,
    },
    Disable {
        project: String,
        confirm: bool,
    },
    Backup {
        project: String,
    },
    List {
        from: Option<String>,
    },
    Export {
        id: String,
        from: Option<String>,
    },
    Remove {
        id: String,
        confirm: bool,
    },
    Restore {
        id: Option<String>,
        from: Option<String>,
        archive: Option<Box<Packet>>,
        key: Kit,
        destination: String,
        device: Option<String>,
        revision: Option<String>,
        #[serde(default)]
        confirm: bool,
    },
}

fn respond(result: Result<Value>) -> Response {
    let (status, body) = match result {
        Ok(value) => (StatusCode::OK, value),
        Err(e) => (
            StatusCode::UNPROCESSABLE_ENTITY,
            json!({"error":format!("{e:#}")}),
        ),
    };
    (status, [(header::CACHE_CONTROL, "no-store")], Json(body)).into_response()
}

pub async fn git_handle<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
    Json(body): Json<Value>,
) -> Response {
    let action = match serde_json::from_value::<git::Action>(body) {
        Ok(action) => action,
        Err(_) => return respond(Err(anyhow::anyhow!("Invalid Git recovery request"))),
    };
    let node = super::plant::own_id(&state);
    let storage = state.storage;
    static SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
    let Ok(slot) = SLOTS.try_acquire() else {
        return respond(Err(anyhow::anyhow!("Git recovery busy. Retry later")));
    };
    respond(
        tokio::task::spawn_blocking(move || {
            let _slot = slot;
            git::run(&storage, node, action)
        })
        .await
        .unwrap_or_else(|_| Err(anyhow::anyhow!("Git recovery task failed"))),
    )
}

pub async fn exchange<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
    Json(body): Json<Value>,
) -> Response {
    respond(local(state.storage, body).await)
}

async fn local(storage: std::sync::Arc<ControllerStorage>, body: Value) -> Result<Value> {
    tokio::task::spawn_blocking(move || {
        match serde_json::from_value(body).context("Invalid archive operation")? {
            Exchange::List => vault::list(&storage),
            Exchange::Store { archive } => vault::store(&storage, &archive),
            Exchange::Export { id } => Ok(serde_json::to_value(vault::read(&storage, &id)?)?),
        }
    })
    .await?
}

async fn relay<S: PlatformShm + 'static>(
    state: &ApiState<S>,
    node: Option<&str>,
    body: Value,
) -> Result<Value> {
    let Some(id) = node else {
        return local(state.storage.clone(), body).await;
    };
    let peer = state
        .pairings
        .as_ref()
        .and_then(|p| p.peer(id))
        .context("Unknown paired node")?;
    let answer = crate::callhome::ask(
        state.call_home.as_deref(),
        &peer,
        "POST",
        "/api/v1/recovery/archives",
        Some(body),
    )
    .await
    .map_err(anyhow::Error::msg)?;
    ensure!(
        answer.status == 200,
        "Archive operation on {id} failed (HTTP {}): {}",
        answer.status,
        answer.body["error"]
    );
    Ok(answer.body)
}

async fn fetch<S: PlatformShm + 'static>(
    state: &ApiState<S>,
    from: Option<&str>,
    id: &str,
) -> Result<Packet> {
    let packet: Packet =
        serde_json::from_value(relay(state, from, json!({"action":"export","id":id})).await?)?;
    ensure!(packet.id == id, "Unexpected archive from peer");
    packet.verify()?;
    Ok(packet)
}

fn replicas(config: &Policy, plant: &plant::Plant, own: Option<&str>) -> BTreeSet<String> {
    match config.mode {
        Mode::Local => BTreeSet::new(),
        Mode::Custom => config.peers.clone(),
        Mode::Replicated | Mode::Mirror => plant
            .devices
            .iter()
            .filter_map(|d| d.node.clone())
            .filter(|id| Some(id.as_str()) != own)
            .collect(),
    }
}

type Hashes = BTreeMap<String, String>;

async fn backup<S: PlatformShm + 'static>(
    state: &ApiState<S>,
    root: String,
    config: Policy,
) -> Result<(Value, Hashes)> {
    let storage = state.storage.clone();
    let own = super::plant::own_id(state);
    let mode = config.mode;
    let (archive, targets, hashes, summary) = tokio::task::spawn_blocking(move || -> Result<_> {
        let _saved = super::CONFIG_SAVES.blocking_read();
        let saved = snapshot::capture(&storage, &root, own.as_deref())?;
        saved.plan(&root, None)?;
        let targets = replicas(&config, &saved.plant, own.as_deref());
        let mut hashes = Hashes::new();
        for device in &saved.plant.devices {
            hashes.insert(
                device.id.clone(),
                plant::pack_device(&storage, &root, device)?.hash,
            );
        }
        ensure!(
            snapshot::capture(&storage, &root, own.as_deref())? == saved,
            "Project changed during backup. Save and retry"
        );
        drop(_saved);
        let archive = Packet::seal(&storage, &saved, &config.public, own)?;
        let summary = vault::store(&storage, &archive)?;
        Ok((archive, targets, hashes, summary))
    })
    .await??;
    let mut copies = vec![];
    let mut count = 0;
    for node in &targets {
        let answer = relay(
            state,
            Some(node),
            json!({"action":"store","archive":archive}),
        )
        .await;
        match answer {
            Ok(value) if value["id"] == archive.id => {
                count += 1;
                copies.push(json!({"node": node, "stored": true}));
                if mode == Mode::Replicated {
                    break;
                }
            }
            other => {
                let error = other
                    .err()
                    .map_or("Wrong receipt".into(), |e| e.to_string());
                copies.push(json!({"node": node, "stored": false, "error": error}));
            }
        }
    }
    let complete = match mode {
        Mode::Local => true,
        Mode::Replicated => count >= 1,
        Mode::Mirror | Mode::Custom => !targets.is_empty() && count == targets.len(),
    };
    Ok((
        json!({"archive":summary,"complete":complete,"copies":copies,"mode":mode}),
        hashes,
    ))
}

pub(super) async fn before_deploy<S: PlatformShm + 'static>(
    state: &ApiState<S>,
    root: &str,
) -> Result<Option<Hashes>> {
    let Some(config) = policy(&state.storage, root)?.filter(|p| p.before_deploy) else {
        return Ok(None);
    };
    let (report, hashes) = backup(state, root.into(), config).await?;
    ensure!(
        report["complete"] == true,
        "Required backup incomplete. Check Recovery replicas before deploying. Local archive {}",
        report["archive"]["id"]
    );
    Ok(Some(hashes))
}

pub async fn handle<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
    Json(body): Json<Value>,
) -> Response {
    // Deserialization errors can include an offending value. Never echo kit contents.
    respond(match serde_json::from_value(body) {
        Ok(action) => run(state, action).await,
        Err(_) => Err(anyhow::anyhow!("Invalid recovery request or key file")),
    })
}

async fn run<S: PlatformShm + 'static>(state: ApiState<S>, action: Action) -> Result<Value> {
    let storage = state.storage.clone();
    match action {
        Action::Key => {
            tokio::task::spawn_blocking(move || {
                Ok(serde_json::to_value(vault::generate(&storage)?)?)
            })
            .await?
        }
        Action::Policy { project } => Ok(summary(policy(
            &storage,
            &storage.resolve_project_id(&project)?,
        )?)),
        Action::Configure {
            project,
            policy: config,
        } => {
            let root = storage.resolve_project_id(&project)?;
            config.public.check(&storage)?;
            ensure!(
                (config.mode == Mode::Custom) != config.peers.is_empty(),
                "Select peers only for custom replication"
            );
            for node in &config.peers {
                ensure!(
                    state
                        .pairings
                        .as_ref()
                        .is_some_and(|p| p.peer(node).is_some()),
                    "Unknown paired node {node}"
                );
            }
            let base = vault::dir(&storage).join("policies");
            fs::create_dir_all(&base)?;
            atomic_write_private(
                &base.join(format!("{root}.json")),
                &serde_json::to_vec(&config)?,
            )?;
            Ok(summary(Some(config)))
        }
        Action::Disable { project, confirm } => {
            ensure!(confirm, "Confirm disabling backups");
            let root = storage.resolve_project_id(&project)?;
            fs::remove_file(
                vault::dir(&storage)
                    .join("policies")
                    .join(format!("{root}.json")),
            )?;
            Ok(json!({"disabled":root}))
        }
        Action::Backup { project } => {
            let root = storage.resolve_project_id(&project)?;
            let config = policy(&storage, &root)?.context("Configure a recovery key first")?;
            Ok(backup(&state, root, config).await?.0)
        }
        Action::List { from } => relay(&state, from.as_deref(), json!({"action":"list"})).await,
        Action::Export { id, from } => Ok(serde_json::to_value(
            fetch(&state, from.as_deref(), &id).await?,
        )?),
        Action::Remove { id, confirm } => {
            ensure!(confirm, "Confirm removing this archive");
            vault::remove(&storage, &id)
        }
        Action::Restore {
            id,
            from,
            archive,
            key,
            destination,
            device,
            revision,
            confirm,
        } => {
            let archive = match (archive, id) {
                (Some(file), None) if from.is_none() => *file,
                (None, Some(id)) => fetch(&state, from.as_deref(), &id).await?,
                _ => anyhow::bail!("Choose one archive or file"),
            };
            let own = super::plant::own_id(&state);
            tokio::task::spawn_blocking(move || {
                let saved = archive.open(&key)?;
                let plan = saved.plan(&destination, device.as_deref())?;
                let inputs = (&archive.id, own, from, &destination, &device, &plan.report);
                let reviewed = vault::hash(serde_json::to_vec(&inputs)?);
                ensure!(
                    !confirm || revision.as_ref() == Some(&reviewed),
                    "Preview this exact restore first and confirm its revision"
                );
                let _guard = confirm.then(|| super::CONFIG_SAVES.blocking_write());
                plan.restore(&storage, confirm)?;
                Ok(json!({
                    "archive": archive.summary(), "revision": reviewed, "restored": confirm,
                    "destination": destination, "projects": plan.report,
                    "devices": saved.plant.devices, "activated": false,
                }))
            })
            .await?
        }
    }
}

#[cfg(test)]
mod tests;
