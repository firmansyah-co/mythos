//! A refused command to a runtime is written to the audit log (`mythos::audit`), with who asked.
//!
//! Alone in its test binary: the log is caught by a subscriber set for this test's thread, and
//! tracing caches per call site whether anybody listens, so a test of the same binary reaching
//! the same call site from another thread at the same moment can leave it unheard (seen: a line
//! missing in 4 runs of 5 beside `runtime_command_project_tests.rs`'s tests, none alone).
//!
//! The router is the real one, with no field I/O manager, in a temporary directory, with no
//! port.

use axum::{
    body::Body,
    http::{header, Request, StatusCode},
    Router,
};
use mythos_core::{
    api::{create_router, ApiState},
    storage::{ControllerStorage, ProjectConfig},
    tag::TagCatalog,
};
use mythos_pal::DefaultShm;
use serde_json::{json, Value};
use std::io::Write;
use std::sync::{Arc, Mutex};
use tokio::sync::RwLock;
use tower::ServiceExt;

/// The six commands: path suffix, body, and what the audit log calls the ask.
fn commands() -> Vec<(&'static str, Option<Value>, &'static str)> {
    vec![
        ("run", None, "run"),
        ("cold-start", None, "cold start"),
        ("stop", None, "stop"),
        ("watch", Some(json!({"variables": ["a"]})), "watch"),
        (
            "force",
            Some(json!({"variable": "a", "value": 1})),
            "force a to 1",
        ),
        ("release", Some(json!({})), "release every force"),
    ]
}

fn router(dir: &tempfile::TempDir) -> Router {
    let storage = Arc::new(ControllerStorage::new(dir.path()).unwrap());
    storage
        .create_project(&ProjectConfig::new("plant_a", "Plant A"))
        .unwrap();
    storage.activate_project("plant_a").unwrap();
    let catalog = Arc::new(RwLock::new(TagCatalog::new()));
    create_router(ApiState::<DefaultShm>::new(storage, catalog, None))
}

async fn post(router: &Router, uri: &str, body: Option<Value>) -> StatusCode {
    let mut request = Request::builder().method("POST").uri(uri);
    let body = match body {
        Some(json) => {
            request = request.header(header::CONTENT_TYPE, "application/json");
            Body::from(serde_json::to_vec(&json).unwrap())
        }
        None => Body::empty(),
    };
    router
        .clone()
        .oneshot(request.body(body).unwrap())
        .await
        .unwrap()
        .status()
}

/// What the audit log was written, as text.
#[derive(Clone, Default)]
struct Captured(Arc<Mutex<Vec<u8>>>);

impl Write for Captured {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(bytes);
        Ok(bytes.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// A refused run, stop, cold start, force or release is written to the audit log, with who
/// asked, what and why; a watch, which changes nothing, is not.
#[tokio::test]
async fn a_refused_command_that_would_change_the_program_is_written_to_the_audit_log() {
    let captured = Captured::default();
    let writer = captured.clone();
    let subscriber = tracing_subscriber::fmt()
        .with_writer(move || writer.clone())
        .with_ansi(false)
        .with_env_filter("mythos::audit=info")
        .finish();
    let _guard = tracing::subscriber::set_default(subscriber);

    let dir = tempfile::tempdir().unwrap();
    let router = router(&dir);
    for (command, body, asked) in commands() {
        captured.0.lock().unwrap().clear();
        let status = post(
            &router,
            &format!("/api/v1/runtimes/tank/{command}?project=plant_a"),
            body.clone(),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        let status = post(
            &router,
            &format!("/api/v1/runtimes/tank/{command}?project_id=plant_a"),
            body.clone(),
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        let log = String::from_utf8(captured.0.lock().unwrap().clone()).unwrap();
        if command == "watch" {
            assert_eq!(log, "", "a watch changes nothing and is not audited");
            continue;
        }
        let lines: Vec<&str> = log.lines().collect();
        assert_eq!(lines.len(), 2, "{command}: {log}");
        let refused = |why: &str| {
            if matches!(command, "force" | "release") {
                format!("an unauthenticated caller could not {asked} in runtime 'tank': {why}")
            } else {
                format!("an unauthenticated caller could not {asked} runtime 'tank': {why}")
            }
        };
        assert!(
            lines[0].contains("mythos::audit")
                && lines[0].contains(&refused(
                    "'project' is not something this command takes, so nothing was asked: it takes project_id"
                )),
            "{command}: {log}"
        );
        assert!(
            lines[1].contains(&refused("no runtime 'tank' is loaded on this node")),
            "{command}: {log}"
        );
    }
}
