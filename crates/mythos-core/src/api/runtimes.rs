//! Runtimes (ADR-013 §2.5): what this node executes, a project's runtimes configuration, and
//! the commands to run and stop a program.

use crate::api::state::ApiState;
use crate::io::ConfigProblem;
use crate::runtimes::{
    revision_of, stored_bytes, ForceAsk, ForceRefusal, Refused, RuntimesConfig, RUNTIMES_FILE,
    WATCH_LIMIT,
};
use crate::storage::{is_valid_project_id, StorageError};
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::Extension;
use axum::Json;
use base64::Engine;
use mythos_pal::PlatformShm;
use ring::signature::KeyPair;
use serde_json::{json, Value};
use std::path::PathBuf;

type ApiError = (StatusCode, Json<Value>);

fn failure(status: StatusCode, message: impl ToString) -> ApiError {
    (status, Json(json!({ "error": message.to_string() })))
}

/// The path of an existing project's `runtimes.json`.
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
    Ok((project.clone(), dir.join(RUNTIMES_FILE)))
}

/// `GET /api/v1/runtimes` — every runtime of this node and what it is doing, the runtime
/// modules that could run one (each with its target profile), and why the active project's
/// runtimes are not as configured, when they are not.
pub async fn list<S: PlatformShm + 'static>(State(state): State<ApiState<S>>) -> Json<Value> {
    let Some(io) = &state.io_manager else {
        return Json(json!({
            "runtimes": [],
            "modules": [],
            "problem": "this server has no field I/O manager, so it runs no program",
        }));
    };
    let modules: Vec<Value> = io
        .runtime_modules()
        .iter()
        .map(|m| {
            json!({
                "id": m.manifest.id,
                "provides": m.manifest.provides,
                "name": m.manifest.name,
                "version": m.manifest.version,
                "profile": m.manifest.profile,
            })
        })
        .collect();
    let runtimes = io.runtimes();
    Json(json!({
        "runtimes": runtimes.snapshot(),
        "modules": modules,
        "problem": runtimes.problem(),
    }))
}

/// The query key every command to a runtime takes.
const COMMAND_KEY: &str = "project_id";

/// The project a command to a runtime names (`?project_id=`), or why the query is refused.
///
/// Named, the command is carried out only by a runtime started for that project: the project is
/// compared with the runtime's own, under the lock that records the command, so a runtime
/// replaced by another project's in the meantime is not asked. Not named, the command is asked of
/// whatever the runtime runs, as before the key existed. A key the command does not take is
/// refused, not ignored: a misspelt `project_id` would otherwise be a command without its check.
struct CommandQuery;

impl CommandQuery {
    fn from_pairs(pairs: Vec<(String, String)>) -> Result<Option<String>, ApiError> {
        let mut project: Option<String> = None;
        for (key, value) in pairs {
            if key != COMMAND_KEY {
                return Err(failure(
                    StatusCode::BAD_REQUEST,
                    format!(
                        "'{key}' is not something this command takes, so nothing was asked: it takes {COMMAND_KEY}"
                    ),
                ));
            }
            if project.is_some() {
                return Err(failure(
                    StatusCode::BAD_REQUEST,
                    format!(
                        "'{COMMAND_KEY}' is given more than once, so nothing was asked: give it once"
                    ),
                ));
            }
            if !is_valid_project_id(&value) {
                return Err(failure(
                    StatusCode::BAD_REQUEST,
                    format!(
                        "nothing was asked: {}",
                        StorageError::InvalidProjectId(value)
                    ),
                ));
            }
            project = Some(value);
        }
        Ok(project)
    }
}

/// The project a command names, as the directory it is stored as: a runtime's own project is
/// that name, and ids that differ only in letter case are one id
/// ([`crate::storage::ControllerStorage::resolve_project_id`]). An id that names no stored
/// project, or two of them, is left as given, so it is compared as text and equals no runtime's
/// project unless it is exactly that.
fn stored_name(
    storage: &crate::storage::ControllerStorage,
    project: Option<String>,
) -> Option<String> {
    project.map(|id| storage.resolve_project_id(&id).unwrap_or(id))
}

/// The answer to an ask `refused`: 404 when the runtime is not loaded, 409 when it runs another
/// project or the watch is past its bounds.
fn refusal(id: &str, refused: Refused) -> ApiError {
    match refused {
        Refused::NotLoaded => failure(
            StatusCode::NOT_FOUND,
            format!("no runtime '{id}' is loaded on this node"),
        ),
        Refused::Project(why) | Refused::Bounds(why) => failure(StatusCode::CONFLICT, why),
    }
}

async fn command<S: PlatformShm + 'static>(
    state: &ApiState<S>,
    id: &str,
    run: bool,
    cold: bool,
    pairs: Vec<(String, String)>,
    who: &str,
) -> Result<Json<Value>, ApiError> {
    let asked = if cold {
        "cold start"
    } else if run {
        "run"
    } else {
        "stop"
    };
    let refuse = |(status, body): ApiError| {
        tracing::warn!(
            target: "mythos::audit",
            "{who} could not {asked} runtime '{id}': {}",
            body["error"].as_str().unwrap_or_default()
        );
        (status, body)
    };
    let project = stored_name(
        &state.storage,
        CommandQuery::from_pairs(pairs).map_err(refuse)?,
    );
    let project = project.as_deref();
    let asked_it = match &state.io_manager {
        Some(io) if cold => io.runtimes().cold_start(id, project),
        Some(io) => io.runtimes().command(id, run, project),
        None => Err(Refused::NotLoaded),
    };
    asked_it.map_err(|refused| refuse(refusal(id, refused)))?;
    Ok(Json(json!({
        "id": id,
        "asked": asked,
        "note": "it takes effect at the runtime's next exchange; read GET /api/v1/runtimes for what it is doing",
    })))
}

// Every command below takes `?project_id=`: see [`CommandQuery`]. A refusal of run, stop or
// cold start is written to the audit log with who asked.

/// `POST /api/v1/runtimes/:id/run` — put a loaded program in RUN. From STOP or FAULT that is
/// a warm restart (IEC 61131-3 §6.5.6): its RETAIN variables keep the values they had, the
/// others take their initial values.
pub async fn run<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
    Path(id): Path<String>,
    identity: Option<Extension<crate::auth::Identity>>,
    Query(pairs): Query<Vec<(String, String)>>,
) -> Result<Json<Value>, ApiError> {
    command(&state, &id, true, false, pairs, &who(identity)).await
}

/// `POST /api/v1/runtimes/:id/cold-start` — start a program again from its initial values,
/// RETAIN variables included, and run it: a cold restart. A program in RUN is restarted too.
pub async fn cold_start<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
    Path(id): Path<String>,
    identity: Option<Extension<crate::auth::Identity>>,
    Query(pairs): Query<Vec<(String, String)>>,
) -> Result<Json<Value>, ApiError> {
    command(&state, &id, true, true, pairs, &who(identity)).await
}

/// `POST /api/v1/runtimes/:id/stop` — put a program in STOP. Its outputs are written their
/// safe values and its published tags stop being current.
pub async fn stop<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
    Path(id): Path<String>,
    identity: Option<Extension<crate::auth::Identity>>,
    Query(pairs): Query<Vec<(String, String)>>,
) -> Result<Json<Value>, ApiError> {
    command(&state, &id, false, false, pairs, &who(identity)).await
}

/// An answer no older than this is given at once; an older one is waited out. Sent with every
/// answer as `fresh_ms`: a client holding an answer longer than this past its `age_ms` holds
/// one this route would no longer give (ADR-013 §2.8).
const WATCH_FRESH: std::time::Duration = std::time::Duration::from_millis(1_000);
/// How long a watch waits for the runtime's next exchange.
const WATCH_WAIT: std::time::Duration = std::time::Duration::from_millis(2_500);

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WatchBody {
    variables: Option<Vec<String>>,
    monitor: Option<crate::runtimes::Monitor>,
}

/// `POST /api/v1/runtimes/:runtime/watch` — the values of a program's variables as its last
/// scan left them, any variable, bound to a tag or not. It changes nothing in the program.
///
/// The runtime is asked at its next exchange, so the first answer takes up to one; asking
/// again within a few seconds keeps it reading, and gives what it last read at once.
/// `age_ms` says how long ago the runtime was read, `fresh_ms` how old an answer may be and
/// still be given at once, and `state.scan_age_us` how long before that read the program last
/// completed a scan (absent before its first scan, and from a module that does not say): a
/// program that has stopped scanning still answers, with its last values and a growing scan
/// age. A variable the program does not have, or one that has no single value (a whole array, a
/// structure), has an `error` instead of a `value`.
///
/// Each list of names is a watch of its own: callers with other lists do not disturb each
/// other, and callers with the same list share its answer. The runtime is read for every name
/// of every list watched of it, each once, at most [`WATCH_LIMIT`] names and at most
/// [`WATCH_LIMIT`] lists: a new list past either is refused with 409 and words, and nothing is
/// watched. A list nobody asks for again within [`crate::runtimes::WATCH_KEPT`] is let go.
pub async fn watch<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
    Path(id): Path<String>,
    Query(pairs): Query<Vec<(String, String)>>,
    Json(body): Json<WatchBody>,
) -> Result<Json<Value>, ApiError> {
    let project = stored_name(&state.storage, CommandQuery::from_pairs(pairs)?);
    if body.variables.is_some() == body.monitor.is_some() {
        return Err(failure(
            StatusCode::BAD_REQUEST,
            "Specify variables or monitor exclusively.",
        ));
    }
    if body
        .variables
        .as_ref()
        .is_some_and(|v| v.is_empty() || v.len() > WATCH_LIMIT)
    {
        return Err(failure(
            StatusCode::BAD_REQUEST,
            format!("a watch names between 1 and {WATCH_LIMIT} variables"),
        ));
    }
    let Some(io) = &state.io_manager else {
        return Err(failure(
            StatusCode::NOT_FOUND,
            format!("no runtime '{id}' is loaded on this node"),
        ));
    };
    let runtimes = io.runtimes();
    let page = if let Some(request) = body.monitor {
        let project = project
            .as_deref()
            .ok_or_else(|| failure(StatusCode::BAD_REQUEST, "Monitoring requires project_id."))?;
        if !(1..=64).contains(&request.limit) || request.filter.len() > 256 {
            return Err(failure(
                StatusCode::BAD_REQUEST,
                "Use a limit of 1 to 64 and a filter up to 256 bytes.",
            ));
        }
        let page = runtimes
            .monitor(&id, project, &request)
            .map_err(|e| refusal(&id, e))?;
        if page.names.is_empty() {
            return Ok(Json(
                json!({"id":id,"system":page.system,"total":page.total,"values":[]}),
            ));
        }
        Some(page)
    } else {
        None
    };
    let variables = page
        .as_ref()
        .map(|p| p.names.as_slice())
        .or(body.variables.as_deref())
        .unwrap_or_default();
    let answered = runtimes.answered();
    let deadline = tokio::time::Instant::now() + WATCH_WAIT;
    loop {
        // Registered before the state is read, so an answer between the two is not missed.
        let woken = answered.notified();
        tokio::pin!(woken);
        woken.as_mut().enable();
        // Asked again on every turn: the instance may have been unloaded while waiting, or
        // replaced by a runtime of another project. Asking again only renews a list already
        // watched, which is never refused for its bounds.
        runtimes
            .watch(&id, variables, project.as_deref())
            .map_err(|refused| refusal(&id, refused))?;
        if let Some((age, answer)) = runtimes.watched(&id, variables) {
            if age <= WATCH_FRESH {
                return match answer {
                    Ok(reply) => {
                        let mut answer = json!({
                            "id": id,"state":reply.state,"values":reply.values,
                            "age_ms": age.as_millis() as u64,
                            "fresh_ms": WATCH_FRESH.as_millis() as u64,
                        });
                        if let Some(page) = page {
                            if !runtimes.still_reporting(&id, page.generation) {
                                return Err(failure(
                                    StatusCode::CONFLICT,
                                    "The runtime changed during monitoring. Refresh its variables.",
                                ));
                            }
                            answer["system"] = json!(page.system);
                            answer["total"] = json!(page.total);
                        }
                        Ok(Json(answer))
                    }
                    Err(why) => Err(failure(StatusCode::BAD_GATEWAY, why)),
                };
            }
        }
        if tokio::time::timeout_at(deadline, woken).await.is_err() {
            return Err(failure(
                StatusCode::GATEWAY_TIMEOUT,
                format!(
                    "runtime '{id}' gave no values within {} ms",
                    WATCH_WAIT.as_millis()
                ),
            ));
        }
    }
}

/// How long a force or a release waits for the runtime's next exchange.
const FORCE_WAIT: std::time::Duration = std::time::Duration::from_millis(2_500);

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ForceBody {
    variable: String,
    value: Value,
}

#[derive(serde::Deserialize, Default)]
#[serde(deny_unknown_fields)]
pub struct ReleaseBody {
    #[serde(default)]
    variable: Option<String>,
}

fn who(identity: Option<Extension<crate::auth::Identity>>) -> String {
    identity
        .map(|Extension(i)| format!("{} ({})", i.username, i.via))
        .unwrap_or_else(|| "an unauthenticated caller".to_string())
}

/// Carry a force or a release to the runtime at its next exchange, and give its answer.
async fn forcing<S: PlatformShm + 'static>(
    state: &ApiState<S>,
    id: &str,
    ask: ForceAsk,
    pairs: Vec<(String, String)>,
    who: &str,
) -> Result<Json<Value>, ApiError> {
    let _force_change = state.hmi_commands.write().await;
    let what = match &ask {
        ForceAsk::Force { variable, value } => format!("force {variable} to {value}"),
        ForceAsk::Release { variable: Some(v) } => format!("release the force of {v}"),
        ForceAsk::Release { variable: None } => "release every force".to_string(),
    };
    let refuse = |status: StatusCode, why: String| {
        tracing::warn!(target: "mythos::audit", "{who} could not {what} in runtime '{id}': {why}");
        failure(status, why)
    };
    let project = CommandQuery::from_pairs(pairs).map_err(|(status, body)| {
        refuse(
            status,
            body["error"].as_str().unwrap_or_default().to_string(),
        )
    })?;
    let project = stored_name(&state.storage, project);
    let answer = match &state.io_manager {
        Some(io) => io.runtimes().force(id, ask.clone(), project.as_deref()),
        None => Err(Refused::NotLoaded),
    }
    .map_err(|refused| {
        let (status, body) = refusal(id, refused);
        refuse(
            status,
            body["error"].as_str().unwrap_or_default().to_string(),
        )
    })?;
    // Past the wait the receiver is dropped, and an ask nobody waits for is not carried out.
    match tokio::time::timeout(FORCE_WAIT, answer).await {
        Ok(Ok(Ok(runtime))) => {
            tracing::info!(target: "mythos::audit", "{who} did {what} in runtime '{id}'");
            Ok(Json(json!({ "id": id, "state": runtime })))
        }
        Ok(Ok(Err(ForceRefusal::Refused(why)))) => Err(refuse(StatusCode::CONFLICT, why)),
        Ok(Ok(Err(ForceRefusal::Unreachable(why)))) => Err(refuse(StatusCode::BAD_GATEWAY, why)),
        Ok(Ok(Err(ForceRefusal::Unloaded))) | Ok(Err(_)) => Err(refuse(
            StatusCode::NOT_FOUND,
            format!("runtime '{id}' was unloaded before it was asked"),
        )),
        Err(_) => Err(refuse(
            StatusCode::GATEWAY_TIMEOUT,
            format!(
                "runtime '{id}' had no exchange within {} ms, so it was not asked and nothing changed",
                FORCE_WAIT.as_millis()
            ),
        )),
    }
}

/// `POST /api/v1/runtimes/:runtime/force` — hold a variable of a running program at a value.
/// Whatever its inputs and the program say, it reads and is written as that value: an output
/// bound to it is written it, a published tag gives it, an operator's setpoint to it is
/// refused. It holds until released, until the program leaves RUN (stopped, faulted), or until
/// a program is loaded again. Only a BOOL or a number can be forced.
pub async fn force<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
    Path(id): Path<String>,
    identity: Option<Extension<crate::auth::Identity>>,
    Query(pairs): Query<Vec<(String, String)>>,
    Json(body): Json<ForceBody>,
) -> Result<Json<Value>, ApiError> {
    if !(body.value.is_number() || body.value.is_boolean()) {
        return Err(failure(
            StatusCode::UNPROCESSABLE_ENTITY,
            "nothing was forced: the value must be a number or a boolean",
        ));
    }
    let ask = ForceAsk::Force {
        variable: body.variable,
        value: body.value,
    };
    forcing(&state, &id, ask, pairs, &who(identity)).await
}

/// `POST /api/v1/runtimes/:runtime/release` — release one forced variable (`variable`), or
/// every one (no `variable`). The program decides its value again from its next scan.
pub async fn release<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
    Path(id): Path<String>,
    identity: Option<Extension<crate::auth::Identity>>,
    Query(pairs): Query<Vec<(String, String)>>,
    Json(body): Json<ReleaseBody>,
) -> Result<Json<Value>, ApiError> {
    let ask = ForceAsk::Release {
        variable: body.variable,
    };
    forcing(&state, &id, ask, pairs, &who(identity)).await
}

/// `GET /api/v1/projects/:id/runtimes` — the project's runtimes, or `null` when it has none,
/// and the `revision` of what is stored: the lower hex SHA-256 of the file's bytes as read (the
/// same bytes that were parsed), of no bytes when there is no file. A save that passes it back
/// is refused if the configuration has changed since. An empty file, which this read refuses
/// (500: it is not a configuration), has no bytes either: a save passing the revision of no file
/// replaces it.
pub async fn get_config<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
    Path(project): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let (_, path) = config_path(&state, &project)?;
    let (config, revision) = RuntimesConfig::load_with_revision(&path)
        .map_err(|e| failure(StatusCode::INTERNAL_SERVER_ERROR, e))?;
    Ok(Json(json!({ "config": config, "revision": revision })))
}

/// The query keys `PUT /api/v1/projects/:id/runtimes` takes.
const LOAD_KEYS: [&str; 3] = ["start", "revision", "load"];

/// How `PUT /api/v1/projects/:id/runtimes` starts what it loads, and what it must find stored.
struct LoadQuery {
    /// `cold`: every runtime it starts or replaces starts from its initial values, RETAIN
    /// variables included. Left out, a new build of a running program is changed online.
    cold: bool,
    /// The revision the caller read (`GET`): the save is refused if what is stored has another.
    /// Left out, the save is made whatever is stored.
    revision: Option<String>,
    /// The instance this save loads again even when what it saves for it is the configuration
    /// it runs. Left out, a runtime nobody changed is kept as it is, whatever `start` says.
    load: Option<String>,
}

impl LoadQuery {
    /// The query as given, or why it is refused. A key this save does not take is refused, not
    /// ignored: a misspelt `revision` would otherwise be a save without its precondition.
    fn from_pairs(pairs: Vec<(String, String)>) -> Result<Self, ApiError> {
        let mut given: Vec<(String, String)> = Vec::new();
        for (key, value) in pairs {
            if !LOAD_KEYS.contains(&key.as_str()) {
                return Err(failure(
                    StatusCode::BAD_REQUEST,
                    format!(
                        "'{key}' is not something this save takes, so nothing was saved: it takes start, revision and load"
                    ),
                ));
            }
            if given.iter().any(|(k, _)| *k == key) {
                return Err(failure(
                    StatusCode::BAD_REQUEST,
                    format!("'{key}' is given more than once, so nothing was saved: give it once"),
                ));
            }
            given.push((key, value));
        }
        let value = |key: &str| given.iter().find(|(k, _)| k == key).map(|(_, v)| v.clone());
        let cold = match value("start").as_deref() {
            None => false,
            Some("cold") => true,
            Some(other) => {
                return Err(failure(
                    StatusCode::BAD_REQUEST,
                    format!(
                        "start={other} is not a way to start: 'cold' starts every program it loads from its initial values; leave it out to change a running program online"
                    ),
                ))
            }
        };
        Ok(Self {
            cold,
            revision: value("revision"),
            load: value("load"),
        })
    }
}

// The precondition is compared, the file written and the runtimes made to match it as one step
// among the configuration saves ([`super::CONFIG_SAVES`], shared with the I/O configuration's
// save): two saves of one revision cannot both be written, and of two saves each answer's
// `changes` is its own save's. The compare and the write are also one step under the project's
// edit lock, which a slice install (`plant::install`, `plant::restore`) takes: an install never
// replaces the file between the compare and the write, and the write never lands in the gap of
// an install.
//
// Not covered, and not claimed: the I/O manager is reloaded from the stored file by other routes
// too (an activation, a change of the node's role, `run_here` after a download) without the
// saves' lock. Such a reload between this save's write and its own reload applies this file
// online, whatever `start` said, and this save's `changes` then describe nothing. Closing it
// needs that lock taken by those reloads and a reload that applies the configuration it is given
// instead of reading the file again.

/// Whether a save that read `expected` finds another `revision` stored. No revision given is
/// never stale: such a save is made whatever is stored.
fn stale(expected: Option<&str>, revision: &str) -> bool {
    expected.is_some_and(|e| e != revision)
}

/// The revision stored now at `path`.
fn stored_revision(path: &std::path::Path) -> Result<String, ApiError> {
    stored_bytes(path)
        .map(|bytes| revision_of(&bytes))
        .map_err(|e| failure(StatusCode::INTERNAL_SERVER_ERROR, e))
}

/// The refusal of a save whose revision is not the stored one.
fn changed_since(expected: Option<&str>, revision: &str) -> ApiError {
    failure(
        StatusCode::CONFLICT,
        format!(
            "the project's runtimes have changed since they were read (revision {}, now {revision}), so nothing was saved: read them again",
            expected.unwrap_or_default()
        ),
    )
}

/// `PUT /api/v1/projects/:id/runtimes` — check, save and, for the active project, apply.
///
/// Each instance is checked by the runtime module it names, which loads the program without
/// running it: a program that does not load, or a binding to a variable it does not have, is
/// refused here and nothing is written. For the active project the runtimes are then made to
/// match: an instance whose published tags stay the same is replaced in place. A new build of
/// a program in RUN takes over its variables (changed online) unless `?start=cold`; how each
/// runtime started is in `changes.runtimes`.
///
/// `?load=<instance id>` names the runtime the caller loads: it is loaded again even when what
/// is saved for it is the configuration it runs, replaced in place by the same build and
/// started as a new build of it is: changed online while it is in RUN (every value carried), a
/// warm restart when it is not (RETAIN variables keep their values, the others take their
/// initial values), cold with `?start=cold`. Every variable forced in it is released, and it
/// is put in RUN or left in STOP as its `run` says, whatever was asked of it by hand. Without it a runtime nobody changed is kept as
/// it is, `?start=cold` or not (`changes.kept`): a save of everything a project runs does not
/// restart the runtimes it did not change. An id that is no instance of the body is refused
/// with 400 and nothing is written.
///
/// `?revision=` is the revision a `GET` answered: when what is stored has another, the save is
/// refused with 409 and nothing is written or applied. It is compared before the modules check
/// the programs, and again under one lock with the write and the apply. Left out, the save is
/// made whatever is stored. A query key other than `start`, `revision` and `load` is refused
/// with 400.
/// The answer's `revision` is that of the bytes written.
pub async fn put_config<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
    Path(project): Path<String>,
    Query(pairs): Query<Vec<(String, String)>>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    let LoadQuery {
        cold,
        revision,
        load,
    } = LoadQuery::from_pairs(pairs)?;
    let expected = revision.as_deref();
    let (project, path) = config_path(&state, &project)?;
    let config: RuntimesConfig = serde_json::from_value(body).map_err(|e| {
        failure(
            StatusCode::BAD_REQUEST,
            format!("not a runtimes configuration: {e}"),
        )
    })?;
    config
        .validate()
        .map_err(|e| failure(StatusCode::BAD_REQUEST, e))?;
    if let Some(load) = &load {
        if !config.instances.iter().any(|i| i.id == *load) {
            return Err(failure(
                StatusCode::BAD_REQUEST,
                format!(
                    "load={load} names no runtime of this configuration, so nothing was saved: load takes the id of one of its instances"
                ),
            ));
        }
    }

    save_config(&state, project, path, config, cold, load, expected).await
}

/// Save a validated runtime configuration and apply it when this project is active. Signing uses
/// the same path, so a signed build receives exactly the same checks, revision guard and runtime
/// activation behavior as an ordinary save.
async fn save_config<S: PlatformShm + 'static>(
    state: &ApiState<S>,
    project: String,
    path: PathBuf,
    config: RuntimesConfig,
    cold: bool,
    load: Option<String>,
    expected: Option<&str>,
) -> Result<Json<Value>, ApiError> {
    let now = stored_revision(&path)?;
    if stale(expected, &now) {
        return Err(changed_since(expected, &now));
    }
    let Some(io) = &state.io_manager else {
        return Err(failure(
            StatusCode::SERVICE_UNAVAILABLE,
            "this server has no field I/O manager, so it can check and run no program",
        ));
    };
    let problems: Vec<ConfigProblem> = io.check_runtimes(&config).await;
    if !problems.is_empty() {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(json!({
                "error": "the runtimes configuration has problems and was not saved",
                "problems": problems,
            })),
        ));
    }
    let bytes = serde_json::to_vec_pretty(&config)
        .map_err(|e| failure(StatusCode::INTERNAL_SERVER_ERROR, e))?;
    let _saving = super::CONFIG_SAVES.write().await;
    let storage = &state.storage;
    storage.editing_project(&project, || {
        let path = storage
            .root_dir()
            .join(
                storage
                    .resolve_project_id(&project)
                    .map_err(|e| super::write_failed(&project, e))?,
            )
            .join(RUNTIMES_FILE);
        let now = stored_revision(&path)?;
        if stale(expected, &now) {
            return Err(changed_since(expected, &now));
        }
        storage
            .atomic_write_file(&path, &bytes)
            .map_err(|e| failure(StatusCode::INTERNAL_SERVER_ERROR, e))
    })?;
    let (applied, changes, not_active) = match super::not_active_because(&state.storage, &project) {
        None => match io.reload_loading(cold, load.as_deref()).await {
            Ok(report) => (true, report, None),
            Err(why) => (false, None, Some(why)),
        },
        why => (false, None, why),
    };
    let mut answer = json!({
        "config": config,
        "applied": applied,
        "changes": changes,
        "revision": revision_of(&bytes),
    });
    if let Some(why) = not_active {
        answer["why_not_applied"] = json!(why);
    }
    Ok(Json(answer))
}

#[derive(Debug, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SignRequest {
    pub key_id: String,
    /// Base64 encoded PKCS#8 Ed25519 private key. The server uses it only for this request.
    pub private_key_pkcs8_b64: String,
    /// Monotonic revision included in every signature and saved to every runtime instance.
    pub artifact_revision: u64,
    #[serde(default)]
    pub revision: Option<String>,
    #[serde(default)]
    pub start: Option<String>,
    #[serde(default)]
    pub load: Option<String>,
}

/// `POST /api/v1/projects/:id/runtimes/sign` — sign every program with a trusted producer key,
/// save the immutable revision and apply it using the ordinary runtime activation path.
pub async fn sign<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
    Path(project): Path<String>,
    Json(request): Json<SignRequest>,
) -> Result<Json<Value>, ApiError> {
    if request.artifact_revision == 0 {
        return Err(failure(
            StatusCode::BAD_REQUEST,
            "artifact_revision must be greater than zero",
        ));
    }
    let (project, path) = config_path(&state, &project)?;
    let (loaded, current_revision) = RuntimesConfig::load_with_revision(&path)
        .map_err(|e| failure(StatusCode::INTERNAL_SERVER_ERROR, e))?;
    let Some(mut config) = loaded else {
        return Err(failure(
            StatusCode::NOT_FOUND,
            "the project has no runtimes configuration to sign",
        ));
    };
    if request
        .revision
        .as_deref()
        .is_some_and(|expected| expected != current_revision)
    {
        return Err(changed_since(
            request.revision.as_deref(),
            &current_revision,
        ));
    }
    let Some(io) = &state.io_manager else {
        return Err(failure(
            StatusCode::SERVICE_UNAVAILABLE,
            "this server has no field I/O manager, so it cannot resolve runtime target profiles",
        ));
    };
    let store = crate::runtimes::RetainStore::new(state.storage.clone());
    let keyring = store
        .artifact_security()
        .map_err(|e| failure(StatusCode::BAD_REQUEST, e))?;
    let key = keyring
        .keys
        .iter()
        .find(|key| key.key_id == request.key_id)
        .ok_or_else(|| {
            failure(
                StatusCode::BAD_REQUEST,
                "the signing key is not trusted on this controller",
            )
        })?;
    if key.revoked {
        return Err(failure(
            StatusCode::BAD_REQUEST,
            "the signing key is revoked",
        ));
    }
    let private_bytes = base64::Engine::decode(
        &base64::engine::general_purpose::STANDARD,
        request.private_key_pkcs8_b64.trim(),
    )
    .map_err(|e| {
        failure(
            StatusCode::BAD_REQUEST,
            format!("private key is not valid base64: {e}"),
        )
    })?;
    let pair = ring::signature::Ed25519KeyPair::from_pkcs8(&private_bytes).map_err(|_| {
        failure(
            StatusCode::BAD_REQUEST,
            "private key is not a valid Ed25519 PKCS#8 key",
        )
    })?;
    let public = base64::Engine::decode(
        &base64::engine::general_purpose::STANDARD,
        &key.public_key_b64,
    )
    .map_err(|e| {
        failure(
            StatusCode::BAD_REQUEST,
            format!("trusted public key is invalid: {e}"),
        )
    })?;
    if pair.public_key().as_ref() != public.as_slice() {
        return Err(failure(
            StatusCode::BAD_REQUEST,
            "the private key does not match the trusted public key",
        ));
    }
    let modules = io.runtime_modules();
    for instance in &mut config.instances {
        let target = modules
            .iter()
            .find(|module| module.manifest.provides == instance.module)
            .and_then(|module| module.manifest.profile.get("target_profile"))
            .and_then(Value::as_u64)
            .and_then(|value| u32::try_from(value).ok())
            .ok_or_else(|| {
                failure(
                    StatusCode::BAD_REQUEST,
                    format!("runtime '{}' has no numeric target_profile", instance.id),
                )
            })?;
        instance.artifact_revision = Some(request.artifact_revision);
        let programs: Vec<&mut mythos_module::protocol::RuntimeProgram> =
            match &mut instance.program {
                Some(program) => vec![program],
                None => instance.programs.iter_mut().collect(),
            };
        for program in programs {
            let bytes = crate::runtimes::artifact_signing_bytes(
                program,
                target,
                instance.artifact_revision,
            )
            .map_err(|e| failure(StatusCode::BAD_REQUEST, e))?;
            let signature = pair.sign(&bytes);
            program.artifact_auth = Some(mythos_module::protocol::ArtifactAuth {
                algorithm: "ed25519".into(),
                key_id: request.key_id.clone(),
                signature_b64: base64::engine::general_purpose::STANDARD.encode(signature.as_ref()),
            });
        }
    }
    config
        .validate()
        .map_err(|e| failure(StatusCode::BAD_REQUEST, e))?;
    let cold = match request.start.as_deref() {
        None => false,
        Some("cold") => true,
        Some(value) => {
            return Err(failure(
                StatusCode::BAD_REQUEST,
                format!("start={value} is not supported; use 'cold'"),
            ))
        }
    };
    if let Some(load) = &request.load {
        if !config.instances.iter().any(|instance| instance.id == *load) {
            return Err(failure(
                StatusCode::BAD_REQUEST,
                "load names no runtime of the signed configuration",
            ));
        }
    }
    save_config(
        &state,
        project,
        path,
        config,
        cold,
        request.load,
        request.revision.as_deref(),
    )
    .await
}

#[cfg(test)]
mod stored_name_tests {
    use super::stored_name;
    use crate::storage::ControllerStorage;

    #[test]
    fn a_command_names_its_project_by_the_directory_it_is_stored_as() {
        let root = tempfile::tempdir().unwrap();
        std::fs::create_dir(root.path().join("plant_a")).unwrap();
        let storage = ControllerStorage::new(root.path()).unwrap();
        let named = |id: &str| stored_name(&storage, Some(id.to_string()));
        assert_eq!(named("Plant_A").as_deref(), Some("plant_a"));
        assert_eq!(named("plant_a").as_deref(), Some("plant_a"));
        // Not stored: left as given, so it equals no runtime's project.
        assert_eq!(named("Plant_B").as_deref(), Some("Plant_B"));
        assert_eq!(stored_name(&storage, None), None);
    }
}
