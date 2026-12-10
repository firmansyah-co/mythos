//! A change a service module makes to a project's files waits for a slice being installed over
//! that project to run or to be taken away again: the module writes from its own process, and
//! what it wrote into a slice that is then taken away would be gone though answered as made.
//! Run against the real router, I/O manager and HMI module process, with a driver that holds
//! its start until the test lets it go.

use axum::body::Body;
use axum::http::{header, Request, StatusCode};
use axum::Router;
use mythos_core::api::{create_router, ApiState};
use mythos_core::io::{DriverRegistry, IoManager};
use mythos_core::services::ServiceHost;
use mythos_core::storage::{ControllerStorage, ProjectConfig};
use mythos_core::tag::TagCatalog;
use mythos_module::host::{read_manifest, Fingerprint};
use mythos_module::ModuleBinary;
use mythos_pal::DefaultShm;
use mythos_plugin_sdk::{
    async_trait, MythosPlugin, PluginContext, PluginError, PluginHealthReport, PluginMetadata,
    PluginType, ProtocolDriver, SampleValue, TagDeclaration, TagSample,
};
use serde_json::{json, Value};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::RwLock;
use tower::ServiceExt;

const HMI: &str = env!("CARGO_BIN_EXE_hmi-module-under-test");
const TAG: &str = "external.Plant.Gated.value";

/// Where a start told to fail waits: `ENTERED` once one waits, let go by `OPEN`.
static ENTERED: AtomicBool = AtomicBool::new(false);
static OPEN: AtomicBool = AtomicBool::new(false);

/// A driver whose configuration is always taken when checked, and whose start, told to
/// `fail`, waits to be let go and then refuses: a slice that passes the check before an
/// install and does not run after it, with the moment between the two held open.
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
        ENTERED.store(true, Ordering::SeqCst);
        while !OPEN.load(Ordering::SeqCst) {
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

fn io_config(fail: bool) -> Value {
    json!({"connections": [{
        "id": "c1",
        "driver": "gated",
        "poll_interval_ms": 100,
        "config": {"fail": fail},
    }]})
}

fn project(storage: &ControllerStorage, id: &str, io: &Value) {
    storage.create_project(&ProjectConfig::new(id, id)).unwrap();
    std::fs::write(storage.root_dir().join(id).join("io.json"), io.to_string()).unwrap();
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

/// Whether a file named `name` is anywhere under `dir`.
fn holds(dir: &Path, name: &str) -> bool {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return false;
    };
    entries.flatten().any(|entry| {
        let path = entry.path();
        if path.is_dir() {
            holds(&path, name)
        } else {
            entry.file_name() == name
        }
    })
}

/// The tag bus segment the test makes, removed when it ends however it ends.
struct Segment(String);

impl Drop for Segment {
    fn drop(&mut self) {
        let _ = DefaultShm::unlink(&self.0);
    }
}

/// A screen made through the HMI module while a slice is installed and has not yet run or
/// been taken away again: when the slice does not run and the project before it is put back,
/// the screen answered as made is in that project, not gone with the slice.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_screen_answered_as_made_is_not_taken_away_with_a_slice_that_did_not_run() {
    let dir = tempfile::tempdir().unwrap();
    let storage = Arc::new(ControllerStorage::new(dir.path()).unwrap());
    project(&storage, "plant", &io_config(false));
    let segment = Segment(format!("mythos_mod_save_{}", std::process::id()));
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
    let path = Path::new(HMI);
    let module = Arc::new(ModuleBinary {
        path: path.to_path_buf(),
        manifest: read_manifest(path)
            .await
            .expect("the HMI module prints its manifest"),
        fingerprint: Fingerprint::of(path).unwrap(),
    });
    let state = ApiState::<DefaultShm>::new(Arc::clone(&storage), catalog, None)
        .with_io_manager(Arc::clone(&io));
    let services = ServiceHost::new(state.hmi_events.clone());
    services.sync(vec![module]).await;
    let app = create_router(state.with_services(services));

    let (status, body) = send(&app, "POST", "/api/v1/projects/plant/activate", None).await;
    assert_eq!(status, StatusCode::OK, "{body}");

    // The slice: the same project as another node holds it, with a connection that does not
    // start.
    let other = tempfile::tempdir().unwrap();
    let elsewhere = ControllerStorage::new(other.path()).unwrap();
    project(&elsewhere, "plant", &io_config(true));
    let slice =
        serde_json::to_value(mythos_core::plant::pack(&elsewhere, "plant").unwrap()).unwrap();

    let download = {
        let app = app.clone();
        tokio::spawn(async move {
            send(
                &app,
                "PUT",
                "/api/v1/slices/plant",
                Some(json!({"slice": slice, "confirm": true})),
            )
            .await
        })
    };
    let deadline = Instant::now() + Duration::from_secs(20);
    while !ENTERED.load(Ordering::SeqCst) {
        assert!(Instant::now() < deadline, "no start reached the gate");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    let made = {
        let app = app.clone();
        tokio::spawn(async move {
            send(
                &app,
                "POST",
                "/api/v1/projects/plant/hmi/screens",
                Some(json!({"name": "Overview", "is_root": true})),
            )
            .await
        })
    };
    // The time to act if nothing makes it wait: until the module wrote, or a second.
    let project_dir = storage.root_dir().join("plant");
    let deadline = Instant::now() + Duration::from_secs(1);
    while !holds(&project_dir, "screens.json") && Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    OPEN.store(true, Ordering::SeqCst);

    let (status, body) = download.await.unwrap();
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{body}");
    let (status, screen) = made.await.unwrap();
    assert_eq!(
        status,
        StatusCode::CREATED,
        "the screen is answered as made: {screen}"
    );
    let (status, screens) = send(&app, "GET", "/api/v1/projects/plant/hmi/screens", None).await;
    assert_eq!(status, StatusCode::OK, "{screens}");
    assert!(
        screens.to_string().contains("Overview"),
        "the screen made is in the project: {screens}"
    );

    io.shutdown().await;
}
