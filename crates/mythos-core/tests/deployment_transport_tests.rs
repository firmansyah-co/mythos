use axum::body::Body;
use axum::http::{header, Request, StatusCode};
use mythos_core::api::{create_router, ApiState};
use mythos_core::node::{Node, NodeRole};
use mythos_core::storage::ControllerStorage;
use mythos_core::tag::TagCatalog;
use mythos_update::install::exe;
use mythos_update::release::TARGET;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::io::Write;
use std::path::Path;
use std::sync::Arc;
use tempfile::tempdir;
use tower::util::ServiceExt;

fn profile_bundle() -> Vec<u8> {
    let mut output = std::io::Cursor::new(Vec::new());
    {
        let mut archive = zip::ZipWriter::new(&mut output);
        let options = zip::write::FileOptions::default().unix_permissions(0o755);
        let manifest = serde_json::json!({
            "schema_version": 1,
            "profile": "logic-runtime",
            "version": "0.1.0",
            "target": TARGET,
            "description": "test logic runtime",
            "components": ["mythosctl", "mythos-server","mythos-module-runtime-vm","mythos-module-logic"],
            "module_uis": [],
            "service": "mythos-server",
            "web": false,
            "status": "implemented",
            "limitations": []
        });
        archive.start_file("profile.json", options).unwrap();
        archive
            .write_all(serde_json::to_string(&manifest).unwrap().as_bytes())
            .unwrap();
        for name in [
            "mythosctl",
            "mythos-server",
            "mythos-module-runtime-vm",
            "mythos-module-logic",
        ] {
            archive
                .start_file(format!("bin/{}", exe(name)), options)
                .unwrap();
            archive.write_all(name.as_bytes()).unwrap();
        }
        archive.finish().unwrap();
    }
    output.into_inner()
}

fn checksum(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn test_app(root: &Path) -> (axum::Router, Arc<ControllerStorage>, String) {
    let storage = Arc::new(ControllerStorage::new(root.join("projects")).unwrap());
    let node = Arc::new(Node::open(&storage.system_dir(), NodeRole::Edge).unwrap());
    let node_id = node.identity().id;
    let state = ApiState::<mythos_pal::MemoryShm>::new(
        storage.clone(),
        Arc::new(tokio::sync::RwLock::new(TagCatalog::new())),
        None,
    )
    .with_node(node);
    (create_router(state), storage, node_id)
}

#[tokio::test]
async fn deployment_api_installs_without_loading_runtime_modules_into_the_manager() {
    let root = tempdir().unwrap();
    let (app, storage, node_id) = test_app(root.path());
    let source = root.path().join("logic-runtime.zip");
    let bytes = profile_bundle();
    std::fs::write(&source, &bytes).unwrap();

    let request = Request::builder()
        .method("POST")
        .uri("/api/v1/deployment/install")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            serde_json::json!({
                "profile": "logic-runtime",
                "target": node_id,
                "source": source,
                "sha256": checksum(&bytes)
            })
            .to_string(),
        ))
        .unwrap();
    let response = app.clone().oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let body = axum::body::to_bytes(response.into_body(), 1 << 20)
        .await
        .unwrap();
    let answer: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(answer["status"], "installed");
    assert_eq!(answer["restart_required"], false);
    assert_eq!(answer["module_activation"]["status"], "on_start");
    assert!(storage
        .system_dir()
        .join("profiles/logic-runtime/0.1.0/profile.json")
        .is_file());
    assert!(!storage
        .system_dir()
        .join("modules")
        .join(exe("mythos-module-logic"))
        .is_file());
    let (_, inventory) = api(&app, "discovery", None).await;
    assert_eq!(inventory["managed"][0]["state"], "stopped");
    assert_eq!(inventory["discovery"]["network"], "unsupported");
    assert_eq!(inventory["discovery"]["nodes"], serde_json::json!([]));
    for action in ["stop", "restart", "rollback", "start"] {
        let (status, _) = api(
            &app,
            "runtime",
            Some(serde_json::json!({"target":node_id,"profile":"logic-runtime","action":action})),
        )
        .await;
        assert_eq!(status, StatusCode::CONFLICT);
    }
    let (_, failed) = api(&app, "discovery", None).await;
    assert_eq!(failed["managed"][0]["state"], "failed");
    let (status, _) = api(
        &app,
        "runtime",
        Some(serde_json::json!({"target":node_id,"profile":"logic-runtime","action":"uninstall"})),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(!storage.system_dir().join("profiles/logic-runtime").exists());
}

#[tokio::test]
async fn deployment_api_rejects_a_profile_for_another_node_before_reading_source() {
    let root = tempdir().unwrap();
    let (app, _storage, _node_id) = test_app(root.path());
    let request = Request::builder()
        .method("POST")
        .uri("/api/v1/deployment/install")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            serde_json::json!({
                "profile": "logic-runtime",
                "target": "another-node",
                "source": "/does/not/exist.zip",
                "sha256": "0".repeat(64)
            })
            .to_string(),
        ))
        .unwrap();
    let response = app.oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::CONFLICT);
}

#[tokio::test]
async fn deployment_api_rejects_unsupported_profiles_and_bad_checksums() {
    let root = tempdir().unwrap();
    let (app, storage, node_id) = test_app(root.path());

    let unsupported = Request::builder()
        .method("POST")
        .uri("/api/v1/deployment/install")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            serde_json::json!({"profile": "ide"}).to_string(),
        ))
        .unwrap();
    assert_eq!(
        app.clone().oneshot(unsupported).await.unwrap().status(),
        StatusCode::NOT_IMPLEMENTED
    );

    let source = root.path().join("logic-runtime.zip");
    let bytes = profile_bundle();
    std::fs::write(&source, &bytes).unwrap();
    let bad_checksum = Request::builder()
        .method("POST")
        .uri("/api/v1/deployment/install")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            serde_json::json!({
                "profile": "logic-runtime",
                "target": node_id,
                "source": source,
                "sha256": "0".repeat(64)
            })
            .to_string(),
        ))
        .unwrap();
    assert_eq!(
        app.oneshot(bad_checksum).await.unwrap().status(),
        StatusCode::UNPROCESSABLE_ENTITY
    );
    assert!(!storage.system_dir().join("profiles").exists());
}

async fn api(app: &axum::Router, route: &str, body: Option<Value>) -> (StatusCode, Value) {
    let request = Request::builder()
        .method(if body.is_some() { "POST" } else { "GET" })
        .uri(format!("/api/v1/deployment/{route}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(body.unwrap_or_default().to_string()))
        .unwrap();
    let response = app.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let bytes = axum::body::to_bytes(response.into_body(), 1 << 20)
        .await
        .unwrap();
    (status, serde_json::from_slice(&bytes).unwrap())
}

#[tokio::test]
async fn management_rejects_unpaired_targets_and_non_runtime_paths() {
    let dir = tempdir().unwrap();
    let (app, _, id) = test_app(dir.path());
    for (route, target, profile) in [
        ("peer", "unknown", "logic-runtime"),
        ("runtime", "unknown", "logic-runtime"),
        ("runtime", id.as_str(), "../elsewhere"),
        ("runtime", id.as_str(), "connector-modbus"),
    ] {
        let (status, _) = api(
            &app,
            route,
            Some(serde_json::json!({"action":"uninstall","target":target,"profile":profile})),
        )
        .await;
        assert_eq!(status, StatusCode::CONFLICT);
    }
}
