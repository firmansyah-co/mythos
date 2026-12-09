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

async fn send(
    router: &Router,
    method: &str,
    path: &str,
    content_type: Option<&str>,
    body: Vec<u8>,
) -> (StatusCode, Value) {
    let mut request = Request::builder().method(method).uri(path);
    if let Some(content_type) = content_type {
        request = request.header("content-type", content_type);
    }
    let response = router
        .clone()
        .oneshot(request.body(Body::from(body)).unwrap())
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

async fn post(router: &Router, path: &str, body: &str) -> (StatusCode, Value) {
    send(
        router,
        "POST",
        path,
        Some("application/json"),
        body.as_bytes().to_vec(),
    )
    .await
}

/// What a typed route's reader skips without checking it: each one stopped the parse the door
/// made before, and the door let the body through.
fn pads() -> Vec<(&'static str, Vec<u8>)> {
    let deep = format!("{}{}", "[".repeat(200), "]".repeat(200));
    vec![
        ("a number out of range", b"1e400".to_vec()),
        ("an array 200 deep", deep.into_bytes()),
        ("a string of invalid UTF-8", b"\"\xff\xfe\xc3\"".to_vec()),
        ("a string of a lone surrogate", br#""\ud800""#.to_vec()),
    ]
}

fn write_body(pad: &[u8], value: &[u8]) -> Vec<u8> {
    let mut body = br#"{"pad": "#.to_vec();
    body.extend_from_slice(pad);
    body.extend_from_slice(br#", "value": "#);
    body.extend_from_slice(value);
    body.push(b'}');
    body
}

const WRITE: &str = "/api/v1/tags/plant.x/value";

#[tokio::test]
async fn a_tag_write_with_the_key_after_any_pad_is_refused_before_its_handler() {
    let dir = tempfile::tempdir().unwrap();
    let (router, _storage) = router(&dir);
    for (what, pad) in pads() {
        let keyed = write_body(&pad, br#"{"$serde_json::private::RawValue": "true"}"#);
        let (status, body) = send(&router, "PUT", WRITE, Some("application/json"), keyed).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{what}: {body}");
        assert_eq!(body, json!({ "error": WORDS }), "{what}");

        // The control: the same pad and a boolean reach the handler, which finds no tag.
        let (status, body) = send(
            &router,
            "PUT",
            WRITE,
            Some("application/json"),
            write_body(&pad, b"true"),
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{what}: {body}");
        assert_eq!(body["written"], json!(false), "{what}");

        // An object is refused by the handler before it looks for the tag.
        let (status, body) = send(
            &router,
            "PUT",
            WRITE,
            Some("application/json"),
            write_body(&pad, br#"{"a": 1}"#),
        )
        .await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{what}: {body}");
    }
}

#[tokio::test]
async fn an_ordinary_body_is_answered_as_before() {
    let dir = tempfile::tempdir().unwrap();
    let (router, storage) = router(&dir);
    for (method, path, wrong_type) in [
        ("POST", "/api/v1/projects", &br#"{"id": 1}"#[..]),
        ("PUT", WRITE, &br#"{"value": [1], "pad": 1}"#[..]),
    ] {
        let (status, _) = send(&router, method, path, None, br#"{"value": 1}"#.to_vec()).await;
        assert_eq!(status, StatusCode::UNSUPPORTED_MEDIA_TYPE, "{path}");
        let (status, _) = send(
            &router,
            method,
            path,
            Some("application/json"),
            wrong_type.to_vec(),
        )
        .await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{path}");
        let (status, _) = send(
            &router,
            method,
            path,
            Some("application/json"),
            br#"{"value": "#.to_vec(),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{path}");
    }

    // Longer than the default limit: refused for its length, as before.
    let mut long = br#"{"id": "plant", "name": ""#.to_vec();
    long.extend(vec![b'a'; 3 * 1024 * 1024]);
    long.extend_from_slice(br#"", "description": "d", "author": "a"}"#);
    let (status, _) = send(
        &router,
        "POST",
        "/api/v1/projects",
        Some("application/json"),
        long,
    )
    .await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    assert!(storage.list_projects().unwrap().is_empty());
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

/// `/mcp` reads its body as a `String` and parses it itself: with the key, the read ends in an
/// error, its handler is not called, and the tool is not run.
#[tokio::test]
async fn the_mcp_endpoint_refuses_the_key_in_a_tool_s_arguments_and_runs_no_tool() {
    let dir = tempfile::tempdir().unwrap();
    let (router, storage) = router(&dir);
    let call = |pad: &str, description: &str| {
        format!(
            r#"{{"jsonrpc": "2.0", "id": 1, "method": "tools/call", "pad": {pad},
                "params": {{"name": "create_project", "arguments": {{"body":
                    {{"id": "plant", "name": "Plant", "author": "a", "description": {description}}}}}}}}}"#
        )
    };
    for (pad, path) in [("1", "/mcp"), ("1e400", "/mcp"), ("1", "/mcp/short")] {
        let (status, body) = post(
            &router,
            path,
            &call(pad, r#"{"\u0024serde_json::private::RawValue": "\"d\""}"#),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body, json!({ "error": WORDS }));
        assert!(storage.list_projects().unwrap().is_empty(), "no tool ran");
    }

    // The same call without the key runs the tool.
    let (status, body) = post(&router, "/mcp", &call("1", r#""d""#)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["result"]["isError"], json!(false), "{body}");
    assert_eq!(storage.list_projects().unwrap().len(), 1);
}
