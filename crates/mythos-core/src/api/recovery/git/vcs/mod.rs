//! Version control is scoped to saved plant projects. Only this route can
//! mutate the managed bare repository. Neither Git nor GitHub applies a plant.
mod blame;
mod github;
pub(crate) use github::web::callback;
mod local;
mod remote;

use super::{process::Git, snapshot, source, vault, Files};
use crate::{
    api::{ApiState, CONFIG_SAVES},
    auth::Identity,
    storage::{atomic_write_private, ControllerStorage},
};
use anyhow::{bail, ensure, Context, Result};
use axum::{
    extract::State,
    http::{header, HeaderMap},
    response::Response,
    Extension, Json,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use mythos_pal::PlatformShm;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{fs, path::PathBuf};

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
enum Action {
    Init {
        project: String,
    },
    Status {
        project: String,
    },
    Log {
        project: String,
        path: Option<String>,
    },
    Blame {
        project: String,
        path: String,
        reference: Option<String>,
    },
    Diff {
        project: String,
        path: Option<String>,
        reference: Option<String>,
        base: Option<String>,
    },
    Commit {
        project: String,
        message: String,
        revision: String,
    },
    Restore {
        project: String,
        reference: String,
        destination: String,
        confirm: Option<String>,
    },
    Auth {
        command: github::Command,
        client_id: Option<String>,
        flow: Option<github::Flow>,
        #[serde(default)]
        remember: bool,
        profile: Option<String>,
    },
    Repositories {
        page: u16,
    },
    Request {
        project: String,
        branch: String,
        title: String,
        confirm: Option<String>,
        confirm_public: Option<String>,
    },
    Link {
        project: String,
        repository: String,
        branch: String,
        confirm: Option<String>,
    },
    Publish {
        project: String,
        repository: String,
        branch: String,
        #[serde(default)]
        visibility: Visibility,
        confirm: Option<String>,
        confirm_public: Option<String>,
    },
    Fetch {
        project: String,
    },
    Push {
        project: String,
        confirm: Option<String>,
        confirm_public: Option<String>,
    },
    Pull {
        project: String,
        destination: String,
        confirm: Option<String>,
    },
    Unlink {
        project: String,
        confirm: Option<String>,
    },
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, Default, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Visibility {
    #[default]
    Private,
    Public,
}

#[derive(Clone, Serialize, Deserialize, Debug, PartialEq)]
struct Binding {
    id: u64,
    repository: String,
    branch: String,
    visibility: Visibility,
    remote_head: Option<String>,
    last_sync: Option<String>,
}

struct Repo {
    project: String,
    dir: PathBuf,
    git: Git,
    head: Option<String>,
    binding: Option<Binding>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Read {
    project: String,
    path: Option<String>,
}

/// Editor decorations may only read the saved project. Keep every credential,
/// publication, restore and mutation command out of the GET surface.
pub(crate) async fn read<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
    Extension(who): Extension<Identity>,
    headers: HeaderMap,
    axum::extract::Query(Read { project, path }): axum::extract::Query<Read>,
) -> Response {
    let action = match path {
        Some(path) => Action::Blame {
            project,
            path,
            reference: None,
        },
        None => Action::Status { project },
    };
    execute(state, who, headers, action).await
}

pub(crate) async fn handle<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
    Extension(who): Extension<Identity>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let Ok(action) = serde_json::from_value::<Action>(body) else {
        return super::super::respond(Err(anyhow::anyhow!("Invalid version control request")));
    };
    execute(state, who, headers, action).await
}

async fn execute<S: PlatformShm + 'static>(
    state: ApiState<S>,
    who: Identity,
    headers: HeaderMap,
    action: Action,
) -> Response {
    let session = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .map(|v| format!("bearer:{}", v.trim()))
        .or_else(|| crate::api::auth::session_cookie(&headers).map(|v| format!("cookie:{v}")));
    let Some(session) = session else {
        return super::super::respond(Err(anyhow::anyhow!("A direct admin session is required")));
    };
    if let Action::Auth {
        profile,
        remember: true,
        ..
    } = &action
    {
        let browser = session.starts_with("cookie:");
        if browser != profile.is_some() {
            return super::super::respond(Err(anyhow::anyhow!(
                "Use the current browser profile or CLI session to remember a login"
            )));
        }
    }
    let key = vault::hash(format!(
        "{:?}\0{}\0{}",
        state.storage.system_dir(),
        who.username,
        session
    ));
    // Keep publication and branch pointer updates single-writer, including a
    // pending create whose push may need retrying. No config lock across network I/O.
    static WRITER: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let lock = WRITER.lock().await;
    let result = tokio::task::spawn_blocking(move || {
        let _lock = lock;
        run(&state.storage, &key, &who.username, action)
    })
    .await
    .unwrap_or_else(|_| Err(anyhow::anyhow!("Version control task failed")));
    super::super::respond(result)
}

fn run(storage: &ControllerStorage, key: &str, user: &str, action: Action) -> Result<Value> {
    use Action::*;
    let project = match &action {
        Auth {
            command,
            client_id,
            flow,
            remember,
            profile,
        } => {
            let slot = if *remember {
                if let Some(profile) = profile {
                    ensure!(
                        profile.len() == 64 && profile.bytes().all(|b| b.is_ascii_hexdigit()),
                        "Invalid browser profile"
                    );
                    Some(vault::hash(format!(
                        "browser\0{:?}\0{}\0{}",
                        storage.system_dir(),
                        user,
                        profile
                    )))
                } else {
                    Some(key.to_string())
                }
            } else {
                None
            };
            return github::auth(key, *command, client_id.as_deref(), *flow, slot);
        }
        Repositories { page } => return github::client(key)?.repositories(*page),
        Request { project, .. }
        | Init { project }
        | Status { project }
        | Log { project, .. }
        | Blame { project, .. }
        | Diff { project, .. }
        | Commit { project, .. }
        | Restore { project, .. }
        | Link { project, .. }
        | Publish { project, .. }
        | Fetch { project }
        | Push { project, .. }
        | Pull { project, .. }
        | Unlink { project, .. } => project,
    };
    let id = storage.resolve_project_id(project)?;
    ensure!(
        crate::storage::is_valid_new_project_id(&id),
        "Invalid project"
    );
    let dir = storage.system_dir().join("vcs").join(format!("{id}.git"));
    if matches!(action, Init { .. }) {
        Repo::init(&dir)?;
    } else if !dir.join("HEAD").try_exists()? {
        ensure!(
            matches!(action, Status { .. }),
            "Enable version control for this project first"
        );
        return Ok(json!({"project":id,"enabled":false}));
    }
    let mut repo = Repo::open(dir, id)?;
    match action {
        Init { .. } | Status { .. } => repo.status(storage),
        Log { path, .. } => repo.history(path.as_deref()),
        Blame {
            path, reference, ..
        } => repo.blame(storage, &path, reference.as_deref()),
        Diff {
            reference,
            base,
            path,
            ..
        } => repo.diff(storage, reference, base, path.as_deref()),
        Commit {
            message, revision, ..
        } => repo.commit(storage, user, &message, &revision),
        Restore {
            reference,
            destination,
            confirm,
            ..
        } => repo.restore(storage, &reference, &destination, confirm.as_deref(), false),
        Unlink { confirm, .. } => repo.unlink(confirm.as_deref()),
        _ => repo.remote(storage, &github::client(key)?, action),
    }
}

#[cfg(test)]
mod tests;
