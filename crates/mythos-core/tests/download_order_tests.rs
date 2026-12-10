//! A change of which project a node runs (an activation, a download to it, a slice installed
//! on it) is made one at a time, and a save of the I/O configuration waits for it: what a
//! download that does not run returns to is the project it found, and nothing answered as made
//! is taken away with a slice. Run against the real router, I/O manager and tag bus segment,
//! with a driver that holds its start until the test lets it go.

use axum::body::Body;
use axum::http::{header, Request, StatusCode};
use axum::Router;
use mythos_core::api::{create_router, ApiState};
use mythos_core::io::{DriverRegistry, IoManager};
use mythos_core::node::{Node, NodeRole};
use mythos_core::storage::{ControllerStorage, ProjectConfig};
use mythos_core::tag::TagCatalog;
use mythos_pal::DefaultShm;
use mythos_plugin_sdk::{
    async_trait, MythosPlugin, PluginContext, PluginError, PluginHealthReport, PluginMetadata,
    PluginType, ProtocolDriver, SampleValue, TagDeclaration, TagSample,
};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::RwLock;
use tower::ServiceExt;

static SEQ: AtomicU32 = AtomicU32::new(0);

/// The tests of this file one at a time: the order they test is one of the whole process, so
/// one test's held download would be waited for by another's.
static ONE_TEST: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// The tag bus segment a test makes, removed when the test ends however it ends.
struct Segment(String);

impl Drop for Segment {
    fn drop(&mut self) {
        let _ = DefaultShm::unlink(&self.0);
    }
}

/// Where a start told to fail waits: `entered` once one waits, let go by `open`.
struct Gate {
    entered: AtomicBool,
    open: AtomicBool,
}

static GATES: [Gate; 3] = [
    Gate {
        entered: AtomicBool::new(false),
        open: AtomicBool::new(false),
    },
    Gate {
        entered: AtomicBool::new(false),
        open: AtomicBool::new(false),
    },
    Gate {
        entered: AtomicBool::new(false),
        open: AtomicBool::new(false),
    },
];

const TAG: &str = "external.Plant.Gated.value";

/// A driver whose configuration is always taken when checked, and whose start, told to
/// `fail`, waits at its gate and then refuses: a slice that passes the check before an install
/// and does not run after it, with the moment between the two held open.
struct Gated;

#[async_trait]
impl MythosPlugin for Gated {
    fn metadata(&self) -> PluginMetadata {
        PluginMetadata {
            id: "test.gated".into(),
            name: "starts when let go".into(),
            version: "0".into(),
            author: "test".into(),
            description: String::new(),
            plugin_type: PluginType::ProtocolDriver,
            capabilities: vec![],
        }
    }
    async fn init(&mut self, _ctx: &PluginContext) -> Result<(), PluginError> {
        Ok(())
    }
    async fn start(&mut self, _ctx: &PluginContext, config: &Value) -> Result<(), PluginError> {
        if config["fail"] != true {
            return Ok(());
        }
        let gate = &GATES[config["gate"].as_u64().expect("a gate") as usize];
        gate.entered.store(true, Ordering::SeqCst);
        while !gate.open.load(Ordering::SeqCst) {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        Err(PluginError::RuntimeError("told to fail".into()))
    }
    async fn stop(&mut self, _ctx: &PluginContext) -> Result<(), PluginError> {
        Ok(())
    }
    async fn health_check(&self) -> Result<PluginHealthReport, PluginError> {
        Ok(PluginHealthReport::healthy("test"))
    }
}

#[async_trait]
impl ProtocolDriver for Gated {
    async fn describe_config(&self, _config: &Value) -> Result<Vec<TagDeclaration>, PluginError> {
        Ok(self.declared_tags())
    }
    fn declared_tags(&self) -> Vec<TagDeclaration> {
        vec![TagDeclaration {
            uri: TAG.into(),
            description: "test".into(),
            writable: false,
            text: false,
        }]
    }
    async fn poll_cycle(&mut self, _ctx: &PluginContext) -> Result<Vec<TagSample>, PluginError> {
        Ok(vec![TagSample::value(TAG, SampleValue::I32(1))])
    }
    async fn write_tag(
        &mut self,
        _ctx: &PluginContext,
        _tag_uri: &str,
        _value: &Value,
    ) -> Result<(), PluginError> {
        Err(PluginError::RuntimeError("not writable".into()))
    }
}

/// An I/O configuration of one connection of the gated driver. `interval` tells one
/// configuration from another on disk.
fn io_config(gate: usize, fail: bool, interval: u64) -> Value {
    json!({"connections": [{
        "id": "c1",
        "driver": "gated",
        "poll_interval_ms": interval,
        "config": {"gate": gate, "fail": fail},
    }]})
}

/// A project `id` under `storage` with `io` as its I/O configuration.
fn project(storage: &ControllerStorage, id: &str, io: &Value) {
    storage.create_project(&ProjectConfig::new(id, id)).unwrap();
    std::fs::write(storage.root_dir().join(id).join("io.json"), io.to_string()).unwrap();
}

/// A slice of a project `id` holding `io`, packed on another node's storage.
fn slice_of(id: &str, io: &Value) -> Value {
    let dir = tempfile::tempdir().unwrap();
    let storage = ControllerStorage::new(dir.path()).unwrap();
    project(&storage, id, io);
    serde_json::to_value(mythos_core::plant::pack(&storage, id).unwrap()).unwrap()
}

/// The poll interval of the connection in the I/O configuration `storage` holds for `id`,
/// `None` when there is no such file.
fn interval_on_disk(storage: &ControllerStorage, id: &str) -> Option<u64> {
    let text = std::fs::read_to_string(storage.root_dir().join(id).join("io.json")).ok()?;
    serde_json::from_str::<Value>(&text).ok()?["connections"][0]["poll_interval_ms"].as_u64()
}

async fn send(app: &Router, method: &str, uri: &str, body: Option<Value>) -> (StatusCode, Value) {
    let mut request = Request::builder().method(method).uri(uri);
    let request = match body {
        Some(body) => {
            request = request.header(header::CONTENT_TYPE, "application/json");
            request.body(Body::from(body.to_string()))
        }
        None => request.body(Body::empty()),
    }
    .unwrap();
    let response = app.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let bytes = axum::body::to_bytes(response.into_body(), 1 << 20)
        .await
        .unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

/// A request sent from a task of its own, answered when awaited.
fn sent(
    app: &Router,
    method: &'static str,
    uri: &str,
    body: Option<Value>,
) -> tokio::task::JoinHandle<(StatusCode, Value)> {
    let (app, uri) = (app.clone(), uri.to_string());
    tokio::spawn(async move { send(&app, method, &uri, body).await })
}

struct Rig {
    _dir: tempfile::TempDir,
    _segment: Segment,
    storage: Arc<ControllerStorage>,
    io: Arc<IoManager<DefaultShm>>,
    app: Router,
}

/// A node running project `plant`, whose connection of the gated driver started.
async fn rig(gate: usize) -> Rig {
    GATES[gate].entered.store(false, Ordering::SeqCst);
    GATES[gate].open.store(false, Ordering::SeqCst);
    let dir = tempfile::tempdir().unwrap();
    let storage = Arc::new(ControllerStorage::new(dir.path()).unwrap());
    project(&storage, "plant", &io_config(gate, false, 100));
    let segment = Segment(format!(
        "mythos_dl_order_{}_{}",
        std::process::id(),
        SEQ.fetch_add(1, Ordering::SeqCst)
    ));
    let _ = DefaultShm::unlink(&segment.0);
    let catalog = Arc::new(RwLock::new(TagCatalog::new()));
    let mut registry = DriverRegistry::empty();
    registry.register("gated", || Box::new(Gated));
    let io = IoManager::<DefaultShm>::new(
        Arc::clone(&storage),
        Arc::clone(&catalog),
        segment.0.clone(),
        64,
        registry,
    );
    let node = Arc::new(Node::open(&storage.system_dir(), NodeRole::Edge).unwrap());
    let app = create_router(
        ApiState::<DefaultShm>::new(Arc::clone(&storage), catalog, None)
            .with_io_manager(Arc::clone(&io))
            .with_node(node),
    );
    let (status, body) = send(&app, "POST", "/api/v1/projects/plant/activate", None).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let mut state = Value::Null;
    for _ in 0..200 {
        state = send(&app, "GET", "/api/v1/io/status", None).await.1;
        if state["connections"][0]["state"] == "RUNNING" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert_eq!(state["connections"][0]["state"], "RUNNING", "{state}");
    Rig {
        _dir: dir,
        _segment: segment,
        storage,
        io,
        app,
    }
}

/// Wait until a start waits at `gate`: the download that holds it is past its install.
async fn until_entered(gate: usize) {
    let deadline = Instant::now() + Duration::from_secs(20);
    while !GATES[gate].entered.load(Ordering::SeqCst) {
        assert!(Instant::now() < deadline, "no start reached gate {gate}");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

/// Give what was sent while the gate is held the time to act if nothing makes it wait: until
/// `acted` says it did, or a second. Then let the held start go.
async fn then_let_go(gate: usize, acted: impl Fn() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(1);
    while !acted() && Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    GATES[gate].open.store(true, Ordering::SeqCst);
}

/// A save of the I/O configuration sent while a slice is installed and has not yet run or
/// been taken away again: when the slice does not run and the project before it is put back,
/// the save answered as made is in that project, not gone with the slice.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_save_answered_as_made_is_not_taken_away_with_a_slice_that_did_not_run() {
    let _one = ONE_TEST.lock().await;
    let rig = rig(0).await;

    let download = sent(
        &rig.app,
        "PUT",
        "/api/v1/slices/plant",
        Some(json!({"slice": slice_of("plant", &io_config(0, true, 200)), "confirm": true})),
    );
    until_entered(0).await;
    assert_eq!(
        interval_on_disk(&rig.storage, "plant"),
        Some(200),
        "the slice is installed while its start is held"
    );
    let save = sent(
        &rig.app,
        "PUT",
        "/api/v1/projects/plant/io",
        Some(io_config(0, false, 333)),
    );
    let storage = Arc::clone(&rig.storage);
    then_let_go(0, move || interval_on_disk(&storage, "plant") == Some(333)).await;

    let (status, body) = download.await.unwrap();
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{body}");
    let (status, body) = save.await.unwrap();
    assert_eq!(
        status,
        StatusCode::OK,
        "the save is answered as made: {body}"
    );
    assert_eq!(
        interval_on_disk(&rig.storage, "plant"),
        Some(333),
        "what the save wrote is what the project holds"
    );
    assert_eq!(body["applied"], true, "and it is what runs: {body}");

    rig.io.shutdown().await;
}

/// Two slices of one project sent to a node at once, the first of which does not run: the
/// first returns to the project it found, and the second is then installed over that project
/// and runs. Never the second's files taken away by the first's return, nor the project the
/// first kept replaced by the second's install.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn of_two_slices_at_once_the_one_that_runs_is_what_the_node_holds() {
    let _one = ONE_TEST.lock().await;
    let rig = rig(1).await;

    let first = sent(
        &rig.app,
        "PUT",
        "/api/v1/slices/plant",
        Some(json!({"slice": slice_of("plant", &io_config(1, true, 200)), "confirm": true})),
    );
    until_entered(1).await;
    let second_slice = slice_of("plant", &io_config(1, false, 250));
    let second_hash = second_slice["hash"].clone();
    let second = sent(
        &rig.app,
        "PUT",
        "/api/v1/slices/plant",
        Some(json!({"slice": second_slice, "confirm": true})),
    );
    let storage = Arc::clone(&rig.storage);
    then_let_go(1, move || interval_on_disk(&storage, "plant") == Some(250)).await;

    let (status, body) = first.await.unwrap();
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{body}");
    let (status, body) = second.await.unwrap();
    assert_eq!(status, StatusCode::OK, "the second runs: {body}");
    assert_eq!(body["in_force"], true, "{body}");
    assert_eq!(body["hash"], second_hash, "it holds what was sent: {body}");
    assert_eq!(
        interval_on_disk(&rig.storage, "plant"),
        Some(250),
        "the node holds the second slice"
    );
    assert_eq!(
        body["previous_kept"], true,
        "installed over the project the first returned to: {body}"
    );

    rig.io.shutdown().await;
}

/// A project activated while a download to this node is being put in force: when the download
/// does not run, the node returns to what ran before it, and the activation answered as made
/// is what the node runs afterwards, not undone by that return.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_activation_answered_as_made_is_not_undone_by_a_download_that_did_not_run() {
    let _one = ONE_TEST.lock().await;
    let rig = rig(2).await;
    project(&rig.storage, "bad", &io_config(2, true, 200));
    project(&rig.storage, "other", &io_config(2, false, 400));

    let download = sent(
        &rig.app,
        "POST",
        "/api/v1/projects/bad/plant/devices/this/download",
        Some(json!({"confirm": true})),
    );
    until_entered(2).await;
    let activation = sent(&rig.app, "POST", "/api/v1/projects/other/activate", None);
    let storage = Arc::clone(&rig.storage);
    then_let_go(2, move || {
        storage.get_active_project().ok().flatten().as_deref() == Some("other")
    })
    .await;

    let (status, body) = download.await.unwrap();
    assert_eq!(status, StatusCode::BAD_GATEWAY, "{body}");
    assert_eq!(body["state"], "refused", "{body}");
    let (status, body) = activation.await.unwrap();
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["project_id"], "other", "{body}");
    assert_eq!(
        rig.storage.get_active_project().unwrap().as_deref(),
        Some("other"),
        "the project activated is the active one"
    );
    let (_, status) = send(&rig.app, "GET", "/api/v1/io/status", None).await;
    assert_eq!(
        status["connections"][0]["poll_interval_ms"], 400,
        "and it is what runs: {status}"
    );

    rig.io.shutdown().await;
}

/// Two downloads to this node at once: the second waits for the first. The first does not run
/// and returns to the project it found; the second is then put in force and stays. Were they
/// made together, the first's return would take the second, answered as in force, away.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn of_two_downloads_at_once_the_one_that_runs_is_what_the_node_runs() {
    let _one = ONE_TEST.lock().await;
    let rig = rig(2).await;
    project(&rig.storage, "bad", &io_config(2, true, 200));
    project(&rig.storage, "good", &io_config(2, false, 400));
    let download = |id: &str| {
        sent(
            &rig.app,
            "POST",
            &format!("/api/v1/projects/{id}/plant/devices/this/download"),
            Some(json!({"confirm": true})),
        )
    };

    let first = download("bad");
    until_entered(2).await;
    let second = download("good");
    let storage = Arc::clone(&rig.storage);
    then_let_go(2, move || {
        storage.get_active_project().ok().flatten().as_deref() == Some("good")
    })
    .await;

    let (status, body) = first.await.unwrap();
    assert_eq!(status, StatusCode::BAD_GATEWAY, "{body}");
    assert_eq!(body["state"], "refused", "{body}");
    let (status, body) = second.await.unwrap();
    assert_eq!(status, StatusCode::OK, "the second runs: {body}");
    assert_eq!(body["state"], "done", "{body}");
    assert_eq!(body["in_force"], true, "{body}");
    assert_eq!(
        rig.storage.get_active_project().unwrap().as_deref(),
        Some("good"),
        "the project answered as in force is the active one"
    );
    let (_, status) = send(&rig.app, "GET", "/api/v1/io/status", None).await;
    assert_eq!(
        status["connections"][0]["poll_interval_ms"], 400,
        "and it is what runs: {status}"
    );

    rig.io.shutdown().await;
}

/// Hold the change lock: a save of `plant`'s I/O configuration whose start waits at `gate`.
/// Whatever is sent next waits for it, in the order sent.
async fn a_save_holding_the_lock(
    rig: &Rig,
    gate: usize,
) -> tokio::task::JoinHandle<(StatusCode, Value)> {
    let save = sent(
        &rig.app,
        "PUT",
        "/api/v1/projects/plant/io",
        Some(io_config(gate, true, 300)),
    );
    until_entered(gate).await;
    save
}

/// What a download returns to when it does not run is read once it has the lock, not while it
/// waits for it: a project activated while the download waited is the one it returns to.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_download_that_did_not_run_returns_to_the_project_activated_while_it_waited() {
    let _one = ONE_TEST.lock().await;
    let rig = rig(2).await;
    project(&rig.storage, "bad", &io_config(2, true, 200));
    project(&rig.storage, "other", &io_config(2, false, 400));

    let save = a_save_holding_the_lock(&rig, 2).await;
    // Behind the save: the activation first, then the download.
    let activation = sent(&rig.app, "POST", "/api/v1/projects/other/activate", None);
    tokio::time::sleep(Duration::from_millis(300)).await;
    let download = sent(
        &rig.app,
        "POST",
        "/api/v1/projects/bad/plant/devices/this/download",
        Some(json!({"confirm": true})),
    );
    tokio::time::sleep(Duration::from_millis(300)).await;
    GATES[2].open.store(true, Ordering::SeqCst);

    let _ = save.await.unwrap();
    let (status, body) = activation.await.unwrap();
    assert_eq!(status, StatusCode::OK, "{body}");
    let (_, body) = download.await.unwrap();
    assert_eq!(body["state"], "refused", "{body}");
    assert_eq!(
        rig.storage.get_active_project().unwrap().as_deref(),
        Some("other"),
        "the project activated is the active one"
    );

    rig.io.shutdown().await;
}

/// The same of a slice installed here: it returns to the project activated while it waited.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_slice_that_did_not_run_returns_to_the_project_activated_while_it_waited() {
    let _one = ONE_TEST.lock().await;
    let rig = rig(1).await;
    project(&rig.storage, "other", &io_config(1, false, 400));

    let save = a_save_holding_the_lock(&rig, 1).await;
    let activation = sent(&rig.app, "POST", "/api/v1/projects/other/activate", None);
    tokio::time::sleep(Duration::from_millis(300)).await;
    let download = sent(
        &rig.app,
        "PUT",
        "/api/v1/slices/fresh",
        Some(json!({"slice": slice_of("fresh", &io_config(1, true, 200)), "confirm": true})),
    );
    tokio::time::sleep(Duration::from_millis(300)).await;
    GATES[1].open.store(true, Ordering::SeqCst);

    let _ = save.await.unwrap();
    let (status, body) = activation.await.unwrap();
    assert_eq!(status, StatusCode::OK, "{body}");
    let (status, body) = download.await.unwrap();
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{body}");
    assert_eq!(
        rig.storage.get_active_project().unwrap().as_deref(),
        Some("other"),
        "the project activated is the active one"
    );

    rig.io.shutdown().await;
}

/// A data type made while a slice is installed and has not yet run or been taken away again:
/// when the slice does not run and the project before it is put back, the type answered as
/// made is in that project, not gone with the slice.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_data_type_answered_as_made_is_not_taken_away_with_a_slice_that_did_not_run() {
    let _one = ONE_TEST.lock().await;
    let rig = rig(0).await;

    let download = sent(
        &rig.app,
        "PUT",
        "/api/v1/slices/plant",
        Some(json!({"slice": slice_of("plant", &io_config(0, true, 200)), "confirm": true})),
    );
    until_entered(0).await;
    let made = sent(
        &rig.app,
        "POST",
        "/api/v1/projects/plant/datatypes",
        Some(json!({"name": "DUT_Kept", "kind": "STRUCT",
                    "members": [{"name": "Level", "dataType": "REAL"}]})),
    );
    let types = rig.storage.root_dir().join("plant").join("datatypes");
    then_let_go(0, move || types.exists()).await;

    let (status, body) = download.await.unwrap();
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{body}");
    let (status, body) = made.await.unwrap();
    assert_eq!(
        status,
        StatusCode::CREATED,
        "the type is answered as made: {body}"
    );
    let (status, listed) = send(&rig.app, "GET", "/api/v1/projects/plant/datatypes", None).await;
    assert_eq!(status, StatusCode::OK, "{listed}");
    assert!(
        listed.to_string().contains("DUT_Kept"),
        "the type made is in the project: {listed}"
    );

    rig.io.shutdown().await;
}

fn copy_dir(from: &std::path::Path, to: &std::path::Path) {
    std::fs::create_dir_all(to).unwrap();
    for entry in std::fs::read_dir(from).unwrap().flatten() {
        let target = to.join(entry.file_name());
        if entry.path().is_dir() {
            copy_dir(&entry.path(), &target)
        } else {
            std::fs::copy(entry.path(), target).unwrap();
        }
    }
}

/// A node whose project `plant` holds a data type, its id, and a slice of that project (the
/// type with it) that does not run.
async fn rig_with_a_type() -> (Rig, String, Value) {
    let rig = rig(0).await;
    let (status, made) = send(
        &rig.app,
        "POST",
        "/api/v1/projects/plant/datatypes",
        Some(json!({"name": "DUT_R", "kind": "STRUCT",
                    "members": [{"name": "Level", "dataType": "REAL"}]})),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{made}");
    let id = made["id"].as_str().unwrap().to_string();
    let dir = tempfile::tempdir().unwrap();
    let other = ControllerStorage::new(dir.path()).unwrap();
    project(&other, "plant", &io_config(0, true, 200));
    copy_dir(
        &rig.storage.root_dir().join("plant/datatypes"),
        &other.root_dir().join("plant/datatypes"),
    );
    let slice = serde_json::to_value(mythos_core::plant::pack(&other, "plant").unwrap()).unwrap();
    (rig, id, slice)
}

/// The text of a file of project `plant`, empty when there is none.
fn text_of(storage: &ControllerStorage, file: &str) -> String {
    std::fs::read_to_string(storage.root_dir().join("plant").join(file)).unwrap_or_default()
}

/// The three other changes of the data types made while a slice is installed and has not yet
/// run or been taken away again: a release, a draft saved and a type deleted, each answered as
/// made, are in the project once the slice is taken away.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_release_a_draft_and_a_delete_answered_as_made_are_not_taken_away_with_a_slice() {
    let _one = ONE_TEST.lock().await;
    const DRAFT: &str = "datatypes/draft/types.json";
    const ACTIVE: &str = "datatypes/active/types.json";
    for change in ["release", "draft", "delete"] {
        let (rig, id, slice) = rig_with_a_type().await;
        let download = sent(
            &rig.app,
            "PUT",
            "/api/v1/slices/plant",
            Some(json!({"slice": slice, "confirm": true})),
        );
        until_entered(0).await;
        let types = format!("/api/v1/projects/plant/datatypes/{id}");
        let made = match change {
            "release" => sent(&rig.app, "POST", &format!("{types}/release"), None),
            "draft" => sent(
                &rig.app,
                "PUT",
                &format!("{types}/draft"),
                Some(json!({"name": "DUT_R", "kind": "STRUCT",
                            "members": [{"name": "Pressure", "dataType": "REAL"}]})),
            ),
            _ => sent(&rig.app, "DELETE", &types, None),
        };
        // Whether the change is in the project's files.
        let there = {
            let id = id.clone();
            move |storage: &ControllerStorage| match change {
                "release" => text_of(storage, ACTIVE).contains(&id),
                "draft" => text_of(storage, DRAFT).contains("Pressure"),
                _ => !text_of(storage, DRAFT).contains(&id),
            }
        };
        let (storage, acted) = (Arc::clone(&rig.storage), there.clone());
        then_let_go(0, move || acted(&storage)).await;

        let (status, body) = download.await.unwrap();
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{change}: {body}");
        let (status, body) = made.await.unwrap();
        assert!(
            status.is_success(),
            "{change} is answered as made: {status} {body}"
        );
        assert!(
            there(&rig.storage),
            "{change}: what was answered as made is in the project"
        );
        rig.io.shutdown().await;
    }
}
