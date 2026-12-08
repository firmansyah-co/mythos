//! The key serde_json keeps for itself, `$serde_json::private::RawValue`, is refused in a request
//! body at the door of the real router: a route of the API and the MCP endpoint, in a temporary
//! directory, with no port. An ordinary body is taken as before.

use axum::{
    body::Body,
    http::{Request, StatusCode},
    Router,
};
use mythos_core::{
    api::{create_router, ApiState},
    storage::ControllerStorage,
    tag::TagCatalog,
};
use serde_json::{json, Value};
use std::sync::Arc;
use tokio::sync::RwLock;
use tower::ServiceExt;

const WORDS: &str = "the key '$serde_json::private::RawValue' is not taken: a JSON reader may read its object as another value";

fn router(dir: &tempfile::TempDir) -> (Router, Arc<ControllerStorage>) {
    let storage = Arc::new(ControllerStorage::new(dir.path()).unwrap());
    let state = ApiState::<mythos_pal::MemoryShm>::new(
        Arc::clone(&storage),
        Arc::new(RwLock::new(TagCatalog::new())),
        None,
    );
    (create_router(state), storage)
}

async fn post(router: &Router, path: &str, body: &str) -> (StatusCode, Value) {
    let response = router
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri(path)
                .header("content-type", "application/json")
                .body(Body::from(body.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status();
    let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
        .await
        .unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

#[tokio::test]
async fn a_route_of_the_api_refuses_the_key_and_takes_an_ordinary_body() {
    let dir = tempfile::tempdir().unwrap();
    let (router, storage) = router(&dir);
    let (status, body) = post(
        &router,
        "/api/v1/projects",
        r#"{"id": "plant", "name": "Plant", "author": "a",
            "description": {"$serde_json::private::RawValue": "\"d\""}}"#,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(body, json!({ "error": WORDS }));
    assert!(storage.list_projects().unwrap().is_empty(), "nothing made");

    let (status, body) = post(
        &router,
        "/api/v1/projects",
        r#"{"id": "plant", "name": "Plant", "author": "a",
            "description": "$serde_json::private::RawValue"}"#,
    )
    .await;
    assert!(status.is_success(), "{status} {body}");
    assert_eq!(storage.list_projects().unwrap().len(), 1);
}

#[tokio::test]
async fn the_mcp_endpoint_refuses_the_key_in_a_tool_s_arguments() {
    let dir = tempfile::tempdir().unwrap();
    let (router, _storage) = router(&dir);
    let (status, body) = post(
        &router,
        "/mcp",
        r#"{"jsonrpc": "2.0", "id": 1, "method": "tools/call",
            "params": {"name": "create_project", "arguments": [{"$serde_json::private::RawValue": "{}"}]}}"#,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(body, json!({ "error": WORDS }));

    let (status, body) = post(
        &router,
        "/mcp",
        r#"{"jsonrpc": "2.0", "id": 1, "method": "tools/list"}"#,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(body["result"]["tools"].is_array(), "{body}");
}
