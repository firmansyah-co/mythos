//! The MCP endpoint: every route is a tool, and an agent can run the controller through it.
//!
//! Run against the real router, a real I/O manager, a real shared-memory tag bus segment and a Modbus TCP
//! simulator, as `io_config_api_tests` is.

use axum::{
    body::Body,
    http::{header, Request, StatusCode},
    Router,
};
use driver_modbus::sim::ModbusSimServer;
use mythos_core::{
    api::{create_router, telemetry::TagValueUpdate, ApiState},
    io::{ConnectionState, DriverRegistry, IoManager},
    mcp::{
        LOOKUP_TOOLS, MAX_NAMES, MAX_STEPS, MAX_WORDS, NOT_TOOLS, SHORT_PATH, STEP_TOOLS, TOOLS,
        WHOLE_PATH,
    },
    storage::ControllerStorage,
    tag::{AccessMode, RetentionMode, TagCatalog},
};
use mythos_pal::DefaultShm;
use mythos_shm::{QualityCode, ShmReaderHandle};
use serde_json::{json, Value};
use std::collections::BTreeSet;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::RwLock;
use tower::ServiceExt;

const CAPACITY: usize = 64;
static SEQ: AtomicU32 = AtomicU32::new(0);
const PRESSURE: &str = "external.BoilerRoom.PT101.pressure";

// -----------------------------------------------------------------------------
// Coverage
// -----------------------------------------------------------------------------

/// The (method, path) pairs a router source declares with `.route("...", method(...)...)`.
fn routes_in(source: &str) -> BTreeSet<(String, String)> {
    let mut routes = BTreeSet::new();
    let mut rest = source;
    while let Some(start) = rest.find(".route(") {
        rest = &rest[start + ".route(".len()..];
        // The call's text, up to its matching parenthesis.
        let mut depth = 1;
        let mut end = 0;
        for (i, c) in rest.char_indices() {
            match c {
                '(' => depth += 1,
                ')' => {
                    depth -= 1;
                    if depth == 0 {
                        end = i;
                        break;
                    }
                }
                _ => {}
            }
        }
        let call = &rest[..end];
        let Some(open) = call.find('"') else { continue };
        let Some(close) = call[open + 1..].find('"') else {
            continue;
        };
        let path = call[open + 1..open + 1 + close].to_string();
        let handlers = &call[open + 1 + close..];
        for (needle, method) in [
            ("get(", "GET"),
            ("post(", "POST"),
            ("put(", "PUT"),
            ("delete(", "DELETE"),
            ("patch(", "PATCH"),
        ] {
            let mut search = handlers;
            while let Some(at) = search.find(needle) {
                // `get(` but not `target(` or `budget(`.
                let before = search[..at].chars().last();
                if !matches!(before, Some(c) if c.is_alphanumeric() || c == '_') {
                    routes.insert((method.to_string(), path.clone()));
                }
                search = &search[at + needle.len()..];
            }
        }
    }
    routes
}

#[test]
fn every_route_of_the_api_is_a_tool_or_says_why_not() {
    let declared: BTreeSet<(String, String)> = routes_in(include_str!("../src/api/mod.rs"))
        .into_iter()
        .chain(routes_in(include_str!("../src/api/web.rs")))
        .chain(routes_in(include_str!("../src/mcp.rs")))
        .filter(|(_, path)| path != WHOLE_PATH && path != SHORT_PATH)
        .collect();
    assert!(
        declared.len() > 30,
        "the route reader found only {} routes; it is broken, not the API",
        declared.len()
    );

    let covered: BTreeSet<(String, String)> = TOOLS
        .iter()
        .map(|t| (t.method.to_string(), t.path.to_string()))
        .chain(
            NOT_TOOLS
                .iter()
                .map(|n| (n.method.to_string(), n.path.to_string())),
        )
        .collect();

    let missing: Vec<_> = declared.difference(&covered).collect();
    assert!(
        missing.is_empty(),
        "routes with neither a tool nor a reason in NOT_TOOLS: {missing:?}"
    );
    let stale: Vec<_> = covered.difference(&declared).collect();
    assert!(
        stale.is_empty(),
        "tools or exemptions for routes that do not exist: {stale:?}"
    );
}

#[test]
fn the_route_reader_sees_a_route_added_in_the_usual_form() {
    // The coverage test is only as good as this parser; show it the shapes the router uses.
    let source = r#"
        .route("/a", get(x::<S>).post(y::<S>))
        .route(
            "/b/:id",
            axum::routing::delete(z::<S>),
        )
        .route("/c", put(w))
    "#;
    let found: Vec<(String, String)> = routes_in(source).into_iter().collect();
    assert_eq!(
        found,
        vec![
            ("DELETE".to_string(), "/b/:id".to_string()),
            ("GET".to_string(), "/a".to_string()),
            ("POST".to_string(), "/a".to_string()),
            ("PUT".to_string(), "/c".to_string()),
        ]
    );
}

// -----------------------------------------------------------------------------
// Protocol and tools, end to end
// -----------------------------------------------------------------------------

struct Rig {
    router: Router,
    io: Arc<IoManager<DefaultShm>>,
    segment: String,
    _dir: tempfile::TempDir,
}

impl Drop for Rig {
    fn drop(&mut self) {
        let _ = DefaultShm::unlink(&self.segment);
    }
}

async fn rig() -> Rig {
    let dir = tempfile::tempdir().unwrap();
    let storage = Arc::new(ControllerStorage::new(dir.path()).unwrap());
    let segment = format!(
        "mythos_mcp_test_{}_{}",
        std::process::id(),
        SEQ.fetch_add(1, Ordering::SeqCst)
    );
    let _ = DefaultShm::unlink(&segment);
    let catalog = Arc::new(RwLock::new(TagCatalog::new()));
    let mut registry = DriverRegistry::empty();
    registry.register("modbus", || Box::new(driver_modbus::ModbusDriver::new()));
    let io = IoManager::<DefaultShm>::new(
        Arc::clone(&storage),
        Arc::clone(&catalog),
        segment.clone(),
        CAPACITY,
        registry,
    );
    io.reload().await;
    let reader = ShmReaderHandle::<DefaultShm>::new(&segment, CAPACITY).unwrap();
    let state = ApiState::<DefaultShm>::new(storage, catalog, Some(reader))
        .with_io_manager(Arc::clone(&io));
    Rig {
        router: create_router(state),
        io,
        segment,
        _dir: dir,
    }
}

impl Rig {
    async fn post(&self, message: Value, origin: Option<&str>) -> (StatusCode, Value) {
        self.post_to(WHOLE_PATH, message, origin).await
    }

    async fn post_to(
        &self,
        path: &str,
        message: Value,
        origin: Option<&str>,
    ) -> (StatusCode, Value) {
        let mut request = Request::builder()
            .method("POST")
            .uri(path)
            .header(header::HOST, "127.0.0.1:8080")
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::ACCEPT, "application/json, text/event-stream");
        if let Some(origin) = origin {
            request = request.header(header::ORIGIN, origin);
        }
        let response = self
            .router
            .clone()
            .oneshot(request.body(Body::from(message.to_string())).unwrap())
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

    async fn rpc(&self, method: &str, params: Value) -> Value {
        self.rpc_at(WHOLE_PATH, method, params).await
    }

    async fn rpc_at(&self, path: &str, method: &str, params: Value) -> Value {
        let (status, body) = self
            .post_to(
                path,
                json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}),
                None,
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        body
    }

    /// Call a tool that tells of the others at `path`; returns (isError, the tools it gives,
    /// its text).
    async fn lookup(&self, path: &str, name: &str, arguments: Value) -> (bool, Value, String) {
        let answer = self
            .rpc_at(
                path,
                "tools/call",
                json!({"name": name, "arguments": arguments}),
            )
            .await;
        let result = &answer["result"];
        assert!(result.is_object(), "no result: {answer}");
        (
            result["isError"].as_bool().unwrap(),
            result["structuredContent"]["tools"].clone(),
            result["content"][0]["text"].as_str().unwrap().to_string(),
        )
    }

    /// `tools/list` at `path`.
    async fn listed_at(&self, path: &str) -> Vec<Value> {
        self.rpc_at(path, "tools/list", json!({})).await["result"]["tools"]
            .as_array()
            .unwrap()
            .clone()
    }

    /// Call a step tool; returns (isError, what it reports, its text when it reports nothing).
    async fn steps(&self, name: &str, arguments: Value) -> (bool, Value, String) {
        let answer = self
            .rpc("tools/call", json!({"name": name, "arguments": arguments}))
            .await;
        let result = &answer["result"];
        assert!(result.is_object(), "no result: {answer}");
        let text = result["content"][0]["text"].as_str().unwrap().to_string();
        if let Some(reported) = result.get("structuredContent") {
            assert_eq!(
                text,
                serde_json::to_string(reported).unwrap(),
                "the text is what is reported, with no space added"
            );
        }
        (
            result["isError"].as_bool().unwrap(),
            result["structuredContent"].clone(),
            text,
        )
    }

    /// The ids of the projects stored.
    async fn projects(&self) -> Vec<String> {
        let (_, _, listed) = self.tool("list_projects", json!({})).await;
        listed
            .as_array()
            .unwrap_or_else(|| panic!("not a list: {listed}"))
            .iter()
            .map(|p| p.as_str().unwrap().to_string())
            .collect()
    }

    /// Call a tool; returns (isError, status the route answered, its body).
    async fn tool(&self, name: &str, arguments: Value) -> (bool, Value, Value) {
        let answer = self
            .rpc("tools/call", json!({"name": name, "arguments": arguments}))
            .await;
        let result = &answer["result"];
        assert!(result.is_object(), "no result: {answer}");
        (
            result["isError"].as_bool().unwrap(),
            result["structuredContent"]["status"].clone(),
            result["structuredContent"]["body"].clone(),
        )
    }
}

#[tokio::test]
async fn the_endpoint_speaks_the_protocol() {
    let rig = rig().await;

    let init = rig
        .rpc(
            "initialize",
            json!({"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "t", "version": "1"}}),
        )
        .await;
    assert_eq!(init["result"]["protocolVersion"], "2025-06-18");
    assert_eq!(init["result"]["serverInfo"]["name"], "mythos");
    assert!(init["result"]["capabilities"]["tools"].is_object());

    // A version this server does not know is answered with the newest it does.
    let old = rig
        .rpc("initialize", json!({"protocolVersion": "1999-01-01"}))
        .await;
    assert_eq!(old["result"]["protocolVersion"], "2025-06-18");

    // A notification gets no JSON-RPC answer.
    let (status, _) = rig
        .post(
            json!({"jsonrpc": "2.0", "method": "notifications/initialized"}),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::ACCEPTED);

    assert_eq!(rig.rpc("ping", json!({})).await["result"], json!({}));

    let listed = rig.rpc("tools/list", json!({})).await;
    let tools = listed["result"]["tools"].as_array().unwrap();
    assert_eq!(
        tools.len(),
        TOOLS.len() + STEP_TOOLS.len() + LOOKUP_TOOLS.len()
    );
    for tool in tools {
        assert_eq!(tool["inputSchema"]["type"], "object", "{tool}");
        assert!(tool["description"].as_str().unwrap().len() > 5, "{tool}");
    }
    let save = tools
        .iter()
        .find(|t| t["name"] == "save_io_config")
        .unwrap();
    assert_eq!(
        save["inputSchema"]["required"],
        json!(["project_id", "body"])
    );
    assert_eq!(save["annotations"]["destructiveHint"], true);

    let unknown = rig.rpc("tools/call", json!({"name": "no_such_tool"})).await;
    assert_eq!(unknown["error"]["code"], -32602);
    let method = rig.rpc("resources/list", json!({})).await;
    assert_eq!(method["error"]["code"], -32601);

    // A web page elsewhere cannot drive the controller through a browser on this machine.
    let (status, _) = rig
        .post(
            json!({"jsonrpc": "2.0", "id": 1, "method": "ping"}),
            Some("http://evil.example"),
        )
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _) = rig
        .post(
            json!({"jsonrpc": "2.0", "id": 1, "method": "ping"}),
            Some("http://localhost:5173"),
        )
        .await;
    assert_eq!(status, StatusCode::OK);

    rig.io.shutdown().await;
}

#[tokio::test]
async fn an_agent_can_configure_and_read_a_device() {
    let sim = ModbusSimServer::start("127.0.0.1:0").await.unwrap();
    sim.set_holding(0, 4242).await;
    let rig = rig().await;

    let (error, status, _) = rig
        .tool(
            "create_project",
            json!({"body": {"id": "plant", "name": "Plant", "description": "d", "author": "agent"}}),
        )
        .await;
    assert!(!error, "status {status}");
    let (_, _, body) = rig
        .tool("activate_project", json!({"project_id": "plant"}))
        .await;
    assert!(body.is_object(), "{body}");
    let (_, _, active) = rig.tool("get_active_project", json!({})).await;
    assert_eq!(active["project_id"], "plant");

    let connection = |slave_id: u8| {
        json!({"connections": [{
            "id": "plc1", "driver": "modbus", "poll_interval_ms": 50,
            "config": {"transport": "tcp", "host": "127.0.0.1", "port": sim.port(),
                "slave_id": slave_id, "timeout_ms": 300,
                "mappings": [{"uri": PRESSURE, "address": 0, "function_code": 3}]}
        }]})
    };

    // A configuration the driver refuses comes back as a tool error naming the problem.
    let (error, status, body) = rig
        .tool(
            "save_io_config",
            json!({"project_id": "plant", "body": connection(0)}),
        )
        .await;
    assert!(error);
    assert_eq!(status, 400);
    assert!(
        body["problems"][0]["message"]
            .as_str()
            .unwrap()
            .contains("1..=247"),
        "{body}"
    );

    let (error, _, body) = rig
        .tool(
            "save_io_config",
            json!({"project_id": "plant", "body": connection(1)}),
        )
        .await;
    assert!(!error, "{body}");
    assert_eq!(body["applied"], true);
    assert_eq!(body["changes"]["started"], json!(["plc1"]));

    // The value the agent reads is the device's, with its quality.
    let mut reading = Value::Null;
    for _ in 0..100 {
        let (_, _, values) = rig
            .tool("read_tag_values", json!({"prefix": "external.BoilerRoom"}))
            .await;
        reading = values["updates"][0].clone();
        if reading["quality_name"] == "GOOD" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
    assert_eq!(reading["uri"], PRESSURE, "{reading}");
    assert_eq!(reading["quality_name"], "GOOD", "{reading}");
    assert_eq!(reading["value"], 4242);
    assert_eq!(reading["type"], "UINT");

    let (_, _, none) = rig
        .tool("read_tag_values", json!({"prefix": "external.Nowhere"}))
        .await;
    assert_eq!(none["updates"], json!([]));

    let (_, _, status) = rig.tool("get_io_status", json!({})).await;
    assert_eq!(status["connections"][0]["state"], "RUNNING");
    let (_, _, tag) = rig.tool("get_tag", json!({"uri": PRESSURE})).await;
    assert_eq!(tag["uri"], PRESSURE);

    // Publishing a screen is the HMI module's (ADR-011): `mythos-module-tests/tests/hmi_mcp.rs`.

    let (error, _, modules) = rig.tool("list_modules", json!({})).await;
    assert!(!error);
    assert_eq!(modules["drivers"][0]["name"], "modbus");

    // Arguments that do not fit the tool are refused before anything is sent.
    let (error, _, _) = rig.tool("get_project", json!({})).await;
    assert!(error);

    rig.io.shutdown().await;
}

/// An argument that is another route's path is refused by the tool and nothing is sent. The
/// router takes `/api/v1/projects/active` to the route of the active project whatever was
/// meant, so `get_project` asked for the id `active` was answered `{project_id}` with a 200,
/// as if that were a project.
#[tokio::test]
async fn an_argument_that_is_another_routes_path_sends_nothing() {
    let rig = rig().await;
    let (error, status, _) = rig.tool("create_project", new_project("plant")).await;
    assert!(!error, "status {status}");
    rig.tool("activate_project", json!({"project_id": "plant"}))
        .await;

    for (name, arguments, says) in [
        (
            "get_project",
            json!({"project_id": "active"}),
            "'active' is no project_id get_project can ask for: /api/v1/projects/active is \
             another route of the API, and the request would reach it instead (the tool \
             get_active_project is the one for it); nothing was sent",
        ),
        (
            "get_tag",
            json!({"uri": "values"}),
            "'values' is no uri get_tag can ask for: /api/v1/tags/values is another route of \
             the API, and the request would reach it instead (the tool read_tag_values is the \
             one for it); nothing was sent",
        ),
        (
            "remove_module",
            json!({"module_id": "rescan"}),
            "'rescan' is no module_id remove_module can ask for: /api/v1/modules/rescan is \
             another route of the API, and the request would reach it instead; nothing was sent",
        ),
    ] {
        let answer = rig
            .rpc("tools/call", json!({"name": name, "arguments": arguments}))
            .await;
        let result = &answer["result"];
        assert_eq!(result["isError"], true, "{answer}");
        assert!(result.get("structuredContent").is_none(), "{answer}");
        assert_eq!(result["content"][0]["text"], says);

        // As a step it is the same: the step says why, has no status, and stops the run.
        let (is_error, reported, text) = rig
            .steps(
                "run_steps",
                json!({"steps": [
                    {"tool": name, "arguments": arguments},
                    {"tool": "list_projects"}
                ]}),
            )
            .await;
        assert!(is_error, "{text}");
        assert_eq!(reported["steps"][0]["error"], says, "{text}");
        assert!(reported["steps"][0].get("status").is_none(), "{text}");
        assert!(reported["steps"][1]["not_run"].is_string(), "{text}");
    }

    // The project named `plant` is still read, and the active one by its own tool.
    let (error, _, project) = rig
        .tool("get_project", json!({"project_id": "plant"}))
        .await;
    assert!(!error, "{project}");
    assert_eq!(project["project_id"], "plant");
    let (_, _, active) = rig.tool("get_active_project", json!({})).await;
    assert_eq!(active, json!({"project_id": "plant"}));

    rig.io.shutdown().await;
}

/// The field names every documented body uses, filled in from the tool's own schema where it
/// names them, sent to the route. A schema that drifts from the route's struct fails here.
#[tokio::test]
async fn the_bodies_the_tools_document_are_what_the_routes_accept() {
    let rig = rig().await;
    let listed = rig.rpc("tools/list", json!({})).await;
    let schema_of = |tool: &str| -> Value {
        listed["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["name"] == tool)
            .unwrap()["inputSchema"]["properties"]["body"]
            .clone()
    };
    let required = |schema: &Value| -> Vec<String> {
        schema["required"]
            .as_array()
            .map(|r| r.iter().map(|v| v.as_str().unwrap().to_string()).collect())
            .unwrap_or_default()
    };

    let (error, _, body) = rig
        .tool(
            "create_project",
            json!({"body": {"id": "p", "name": "P", "description": "", "author": "a"}}),
        )
        .await;
    assert!(!error, "{body}");

    // A UDT, with the member field names the schema documents.
    let udt_schema = schema_of("create_datatype");
    assert_eq!(required(&udt_schema), vec!["name", "kind"]);
    let member = &udt_schema["properties"]["members"]["items"];
    assert_eq!(required(member), vec!["name", "dataType"]);
    let udt = json!({"name": "Motor", "kind": "STRUCT",
        "members": [{"name": "running", "dataType": "BOOL"}, {"name": "speed", "dataType": "REAL"}]});
    let (error, _, created) = rig
        .tool("create_datatype", json!({"project_id": "p", "body": udt}))
        .await;
    assert!(!error, "{created}");

    // The faceplate tools are the HMI module's: `mythos-module-tests/tests/hmi_mcp.rs`.

    rig.io.shutdown().await;
}

#[tokio::test]
async fn an_agent_saving_runtimes_it_read_before_another_save_is_refused_with_words() {
    let rig = rig().await;
    let (error, status, _) = rig
        .tool(
            "create_project",
            json!({"body": {"id": "plant", "name": "Plant", "description": "d", "author": "agent"}}),
        )
        .await;
    assert!(!error, "status {status}");

    // Two agents read the project's runtimes: none yet.
    let (error, _, read) = rig
        .tool("get_runtimes_config", json!({"project_id": "plant"}))
        .await;
    assert!(!error, "{read}");
    let revision = read["revision"].as_str().unwrap().to_string();
    assert_eq!(
        revision,
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
    );

    // The first saves with what it read, and is told the revision of what it saved.
    let (error, status, saved) = rig
        .tool(
            "save_runtimes_config",
            json!({"project_id": "plant", "revision": revision, "body": {"instances": []}}),
        )
        .await;
    assert!(!error, "{status} {saved}");
    let now = saved["revision"].as_str().unwrap().to_string();
    assert_ne!(now, revision);

    // The second, from the same read, is refused and nothing it sent is saved.
    let (error, status, refused) = rig
        .tool(
            "save_runtimes_config",
            json!({"project_id": "plant", "revision": revision, "start": "cold", "body": {"instances": []}}),
        )
        .await;
    assert!(error, "{refused}");
    assert_eq!(status, 409);
    assert_eq!(
        refused["error"],
        format!("the project's runtimes have changed since they were read (revision {revision}, now {now}), so nothing was saved: read them again")
    );
    let (_, _, after) = rig
        .tool("get_runtimes_config", json!({"project_id": "plant"}))
        .await;
    assert_eq!(after["revision"], now.as_str());

    rig.io.shutdown().await;
}

fn new_project(id: &str) -> Value {
    json!({"body": {"id": id, "name": id, "description": "d", "author": "agent"}})
}

/// Several tools in one call: a step takes an argument from what an earlier step answered, and
/// a step with `select` answers those values and not its body.
#[tokio::test]
async fn steps_run_in_one_call_each_taking_what_an_earlier_one_answered() {
    let rig = rig().await;

    let listed = rig.rpc("tools/list", json!({})).await;
    let tools = listed["result"]["tools"].as_array().unwrap();
    let described = |name: &str| tools.iter().find(|t| t["name"] == name).unwrap().clone();
    let read = described("read_steps");
    assert_eq!(read["annotations"]["readOnlyHint"], true, "{read}");
    assert_eq!(read["annotations"]["destructiveHint"], false, "{read}");
    assert_eq!(
        read["inputSchema"]["properties"]["steps"]["maxItems"],
        MAX_STEPS
    );
    for tool in tools {
        let text = tool["description"].as_str().unwrap();
        assert!(
            !text.contains("  "),
            "a run of spaces in {}: {text}",
            tool["name"]
        );
    }
    let run = described("run_steps");
    assert_eq!(run["annotations"]["readOnlyHint"], false, "{run}");
    assert_eq!(run["annotations"]["destructiveHint"], true, "{run}");

    let (error, report, _) = rig
        .steps(
            "run_steps",
            json!({"steps": [
                {"id": "made", "tool": "create_project", "arguments": new_project("plant")},
                {"tool": "activate_project",
                 "arguments": {"project_id": {"$step": "made", "path": "/body/id"}}},
                {"id": "now", "tool": "get_active_project",
                 "select": {"active": "/body/project_id", "status": "/status"}},
            ]}),
        )
        .await;
    assert!(!error, "{report}");
    assert_eq!(report["complete"], true, "{report}");
    let steps = report["steps"].as_array().unwrap();
    assert_eq!(steps.len(), 3, "{report}");
    assert_eq!(steps[0]["id"], "made");
    assert_eq!(steps[0]["tool"], "create_project");
    assert_eq!(steps[0]["status"], 201);
    assert_eq!(
        steps[0]["body"]["id"], "plant",
        "a step's body is its route's"
    );
    assert_eq!(steps[1]["id"], "1", "a step with no id is its position");
    assert_eq!(steps[1]["status"], 200, "{report}");
    assert_eq!(
        steps[2],
        json!({"id": "now", "tool": "get_active_project", "status": 200,
               "selected": {"active": "plant", "status": 200}}),
        "what was selected, and no body"
    );
    // What the steps did is done as calls of the tools do it.
    let (_, _, active) = rig.tool("get_active_project", json!({})).await;
    assert_eq!(active["project_id"], "plant");

    // A whole answer, and a value inside a list, taken the same way.
    let (error, report, _) = rig
        .steps(
            "read_steps",
            json!({"steps": [
                {"id": "all", "tool": "list_projects"},
                {"tool": "get_project",
                 "arguments": {"project_id": {"$step": "all", "path": "/body/0"}},
                 "select": {"name": "/body/name"}},
            ]}),
        )
        .await;
    assert!(!error, "{report}");
    assert_eq!(report["steps"][1]["selected"], json!({"name": "plant"}));

    rig.io.shutdown().await;
}

/// A reading run names only tools marked read only: one that is not refuses the call whole,
/// before anything is run.
#[tokio::test]
async fn a_reading_run_naming_a_tool_that_changes_something_runs_nothing() {
    let rig = rig().await;

    let (error, report, text) = rig
        .steps(
            "read_steps",
            json!({"steps": [
                {"tool": "get_active_project"},
                {"id": "sly", "tool": "create_project", "arguments": new_project("plant")},
            ]}),
        )
        .await;
    assert!(error);
    assert!(
        report.is_null(),
        "nothing ran, so nothing is reported: {report}"
    );
    assert!(
        text.contains("step 'sly' names 'create_project', which is not a reading tool")
            && text.contains("nothing was run"),
        "{text}"
    );
    assert!(rig.projects().await.is_empty(), "nothing was made");

    // Every tool the list marks read only is taken, and no other.
    let listed = rig.rpc("tools/list", json!({})).await;
    for tool in listed["result"]["tools"].as_array().unwrap() {
        let name = tool["name"].as_str().unwrap();
        if STEP_TOOLS.iter().any(|t| t.name == name) {
            continue;
        }
        if LOOKUP_TOOLS.iter().any(|t| t.name == name) {
            // It has no route: it is called by itself, and a run naming it says so.
            let (is_error, report, text) = rig
                .steps("read_steps", json!({"steps": [{"tool": name}]}))
                .await;
            assert!(is_error && report.is_null(), "{name}: {report}");
            assert!(
                text.contains(&format!(
                    "names '{name}', which has no route to run as a step"
                )),
                "{text}"
            );
            continue;
        }
        // Arguments that are not the tool's: a step taken is sent and its own route refuses
        // it or the tool says what it lacks; a step not taken refuses the call.
        let (_, report, text) = rig
            .steps("read_steps", json!({"steps": [{"tool": name}]}))
            .await;
        let taken = report.is_object();
        assert_eq!(
            taken,
            tool["annotations"]["readOnlyHint"] == true,
            "{name}: {report} {text}"
        );
    }

    rig.io.shutdown().await;
}

/// A step that does not succeed stops the run, each later step saying so, unless the call
/// says to go on; a run with such a step is not complete and is an error either way.
#[tokio::test]
async fn a_step_that_does_not_succeed_stops_the_run_unless_told_to_go_on() {
    let rig = rig().await;
    let steps = json!([
        {"id": "gone", "tool": "get_project", "arguments": {"project_id": "no_such"}},
        {"id": "made", "tool": "create_project", "arguments": new_project("plant")},
    ]);

    let (error, report, _) = rig.steps("run_steps", json!({"steps": steps})).await;
    assert!(error, "{report}");
    assert_eq!(report["complete"], false);
    assert_eq!(report["steps"][0]["status"], 404, "{report}");
    assert!(report["steps"][0]["body"]["error"].is_string(), "{report}");
    assert_eq!(
        report["steps"][1],
        json!({"id": "made", "tool": "create_project",
               "not_run": "step 'gone' did not succeed"})
    );
    assert!(
        rig.projects().await.is_empty(),
        "the step after it was not run"
    );

    let (error, report, _) = rig
        .steps("run_steps", json!({"steps": steps, "on_error": "continue"}))
        .await;
    assert!(error, "a run with a step that did not succeed: {report}");
    assert_eq!(report["complete"], false);
    assert_eq!(report["steps"][0]["status"], 404);
    assert_eq!(report["steps"][1]["status"], 201, "{report}");
    assert_eq!(rig.projects().await, ["plant"]);

    rig.io.shutdown().await;
}

/// Nothing is put in place of what is not there: an argument taken from an answer that does
/// not hold it, from a step that did not succeed, or from no step before it, refuses the step
/// and sends nothing; a selected value that is not there is listed as missing.
#[tokio::test]
async fn a_value_that_is_not_there_is_never_made_up() {
    let rig = rig().await;
    let from = |step: &str, path: &str| json!({"$step": step, "path": path});
    let named =
        |id: Value| json!({"body": {"id": id, "name": "n", "description": "d", "author": "a"}});

    let (error, report, _) = rig
        .steps(
            "run_steps",
            json!({"on_error": "continue", "steps": [
                {"id": "now", "tool": "get_active_project"},
                {"id": "absent", "tool": "create_project",
                 "arguments": named(from("now", "/body/no_such_member"))},
                {"id": "gone", "tool": "get_project", "arguments": {"project_id": "no_such"}},
                {"id": "of_gone", "tool": "create_project",
                 "arguments": named(from("gone", "/body/error"))},
                {"id": "ahead", "tool": "create_project",
                 "arguments": named(from("last", "/status"))},
                {"id": "odd", "tool": "create_project",
                 "arguments": named(json!({"$step": "now", "path": "/status", "or": "x"}))},
                {"id": "last", "tool": "get_active_project",
                 "select": {"status": "/status", "id": "/body/id", "whole": ""}},
            ]}),
        )
        .await;
    assert!(error, "{report}");
    let step = |id: &str| {
        report["steps"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["id"] == id)
            .unwrap()
            .clone()
    };
    for (id, why) in [
        (
            "absent",
            "'/body/no_such_member' is not in the answer of step 'now'",
        ),
        ("of_gone", "it refers to step 'gone', which did not succeed"),
        (
            "ahead",
            "it refers to step 'last', which is not a step before it",
        ),
        (
            "odd",
            "a reference to a step holds only \"$step\" and \"path\"",
        ),
    ] {
        let step = step(id);
        assert_eq!(step["error"], why, "{step}");
        assert!(step.get("status").is_none(), "it was not sent: {step}");
    }
    assert!(
        rig.projects().await.is_empty(),
        "none of them made a project"
    );
    let last = step("last");
    assert_eq!(last["missing"], json!(["id"]), "{last}");
    assert_eq!(last["selected"]["status"], 200, "{last}");
    assert!(
        last["selected"].get("id").is_none(),
        "not given as null: {last}"
    );
    assert_eq!(
        last["selected"]["whole"],
        json!({"status": 200, "body": step("now")["body"]}),
        "an empty pointer is the whole of it"
    );

    rig.io.shutdown().await;
}

/// A call that is not of the form is refused whole, saying why, and runs nothing.
#[tokio::test]
async fn a_run_that_is_not_of_the_form_is_refused_whole() {
    let rig = rig().await;
    let make = |id: &str| json!({"tool": "create_project", "arguments": new_project(id)});
    let many: Vec<Value> = (0..=MAX_STEPS).map(|n| make(&format!("p{n}"))).collect();

    for (arguments, why) in [
        (json!({}), "'steps' is required and must be an array"),
        (json!({"steps": []}), "'steps' holds no step"),
        (
            json!({"steps": many}),
            "33 steps are more than the 32 one call runs",
        ),
        (
            json!({"steps": [make("a"), {"id": "x", "tool": "no_such_tool"}]}),
            "step 'x' names 'no_such_tool', which is no tool of this server",
        ),
        (
            json!({"steps": [make("a"), {"tool": "read_steps", "arguments": {"steps": []}}]}),
            "step '1' names 'read_steps': a step is one tool, never a run of steps",
        ),
        (
            json!({"steps": [{"id": "x", "tool": "create_project", "arguments": new_project("a")},
                             {"id": "x", "tool": "get_active_project"}]}),
            "two steps have the id 'x'",
        ),
        (
            // A step with no id is its position: an id given as that position is the same id.
            json!({"steps": [{"id": "1", "tool": "create_project", "arguments": new_project("a")},
                             {"tool": "get_active_project"}]}),
            "two steps have the id '1'",
        ),
        (
            json!({"steps": [make("a"), {"tool": "get_active_project", "then": "x"}]}),
            "step 1 has an unknown member 'then'",
        ),
        (
            json!({"steps": [make("a")], "on_error": "ignore"}),
            "on_error is \"stop\" or \"continue\", not \"ignore\"",
        ),
        (
            json!({"steps": [make("a")], "parallel": true}),
            "unknown argument 'parallel'",
        ),
        (
            json!({"steps": [make("a"), {"tool": "get_active_project", "select": {"v": "body/id"}}]}),
            "select 'v' of step '1' is 'body/id': a JSON Pointer is empty or starts with '/'",
        ),
    ] {
        let (error, report, text) = rig.steps("run_steps", arguments.clone()).await;
        assert!(error, "{arguments}");
        assert!(report.is_null(), "{arguments}: {report}");
        assert_eq!(text, why, "{arguments}");
        assert!(
            rig.projects().await.is_empty(),
            "nothing was run: {arguments}"
        );
    }

    rig.io.shutdown().await;
}

/// An answer with no body has no body: a selection of it is missing and an argument taken
/// from it refuses its step, never `null` in its place. A step whose route refused it gives
/// the route's reason whole, whatever it was to select.
#[tokio::test]
async fn an_answer_with_no_body_is_not_null_and_a_refusal_keeps_its_reason() {
    let rig = rig().await;
    rig.tool("create_project", new_project("plant")).await;
    let a_type = |name: Value| {
        json!({"project_id": "plant",
               "body": {"name": "DUT_Spec", "kind": "STRUCT",
                        "members": [{"name": name, "dataType": "BOOL"}]}})
    };

    let (error, report, _) = rig
        .steps(
            "run_steps",
            json!({"on_error": "continue", "steps": [
                {"id": "name", "tool": "get_project", "arguments": {"project_id": "plant"},
                 "select": {"name": "/body/name"}},
                // An argument inside a list, taken from an answer.
                {"id": "made", "tool": "create_datatype",
                 "arguments": a_type(json!({"$step": "name", "path": "/body/name"}))},
                {"id": "removed", "tool": "delete_datatype",
                 "arguments": {"project_id": "plant",
                               "datatype_id": {"$step": "made", "path": "/body/id"}},
                 "select": {"body": "/body", "status": "/status"}},
                {"id": "of_nothing", "tool": "create_project",
                 "arguments": {"body": {"id": {"$step": "removed", "path": "/body"},
                                        "name": "n", "description": "d", "author": "a"}}},
                {"id": "gone", "tool": "get_project", "arguments": {"project_id": "no_such"},
                 "select": {"name": "/body/name"}},
            ]}),
        )
        .await;
    assert!(error, "{report}");
    let step = |id: &str| {
        report["steps"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["id"] == id)
            .unwrap_or_else(|| panic!("no step {id}: {report}"))
            .clone()
    };
    assert_eq!(step("made")["status"], 201, "{report}");
    assert_eq!(
        step("made")["body"]["definition"]["members"][0]["name"],
        "plant",
        "the reference inside the list was replaced: {report}"
    );
    let removed = step("removed");
    assert_eq!(removed["status"], 204, "{removed}");
    assert_eq!(removed["selected"], json!({"status": 204}), "{removed}");
    assert_eq!(removed["missing"], json!(["body"]), "{removed}");
    assert!(removed.get("body").is_none(), "{removed}");
    let of_nothing = step("of_nothing");
    assert_eq!(
        of_nothing["error"], "'/body' is not in the answer of step 'removed'",
        "{of_nothing}"
    );
    assert!(
        of_nothing.get("status").is_none(),
        "it was not sent: {of_nothing}"
    );
    let gone = step("gone");
    assert_eq!(gone["status"], 404, "{gone}");
    assert!(
        gone["body"]["error"].is_string(),
        "the route's reason is given: {gone}"
    );
    assert!(gone.get("selected").is_none(), "{gone}");

    // An answer with no body, not selected from: the step has a status and no body.
    let (_, _, made) = rig.tool("create_datatype", a_type(json!("flag"))).await;
    let (error, report, _) = rig
        .steps(
            "run_steps",
            json!({"steps": [{"tool": "delete_datatype",
                              "arguments": {"project_id": "plant", "datatype_id": made["id"]}}]}),
        )
        .await;
    assert!(!error, "{report}");
    assert_eq!(
        report["steps"][0],
        json!({"id": "0", "tool": "delete_datatype", "status": 204})
    );
    // A call of the one tool says the same answer as it always has.
    let (_, _, made) = rig.tool("create_datatype", a_type(json!("flag"))).await;
    let (error, status, body) = rig
        .tool(
            "delete_datatype",
            json!({"project_id": "plant", "datatype_id": made["id"]}),
        )
        .await;
    assert!(!error);
    assert_eq!((status, body), (json!(204), Value::Null));

    rig.io.shutdown().await;
}

/// As many steps as one call runs are run; one more is refused (above).
#[tokio::test]
async fn a_run_of_the_most_steps_there_may_be_is_run() {
    let rig = rig().await;
    let steps: Vec<Value> = (0..MAX_STEPS)
        .map(|_| json!({"tool": "get_active_project", "select": {"status": "/status"}}))
        .collect();
    let (error, report, _) = rig.steps("read_steps", json!({"steps": steps})).await;
    assert!(!error, "{report}");
    assert_eq!(report["complete"], true, "{report}");
    assert_eq!(report["steps"].as_array().unwrap().len(), MAX_STEPS);
    rig.io.shutdown().await;
}

/// The names of `tools`, in their order.
fn names_of(tools: &[Value]) -> Vec<String> {
    tools
        .iter()
        .map(|tool| tool["name"].as_str().unwrap().to_string())
        .collect()
}

/// The short endpoint lists the four tools with no route of their own, each as the whole
/// list describes it, and is the same server in everything else.
#[tokio::test]
async fn the_short_list_holds_the_tools_that_find_describe_and_run_the_others() {
    let rig = rig().await;
    let whole = rig.listed_at(WHOLE_PATH).await;
    let short = rig.listed_at(SHORT_PATH).await;

    assert_eq!(
        names_of(&short),
        ["find_tools", "describe_tools", "read_steps", "run_steps"]
    );
    for tool in &short {
        let in_whole = whole.iter().find(|t| t["name"] == tool["name"]);
        assert_eq!(
            Some(tool),
            in_whole,
            "described otherwise in the whole list"
        );
        let description = tool["description"].as_str().unwrap();
        assert!(
            !description.contains("  "),
            "a run of spaces: {description}"
        );
    }
    // What a client reads to decide whether a call needs a person's leave.
    for (tool, reads) in short.iter().zip([true, true, true, false]) {
        assert_eq!(tool["annotations"]["readOnlyHint"], reads, "{tool}");
        assert_eq!(tool["annotations"]["destructiveHint"], !reads, "{tool}");
    }
    eprintln!(
        "tools/list: whole {} tools, {} bytes; short {} tools, {} bytes",
        whole.len(),
        serde_json::to_string(&whole).unwrap().len(),
        short.len(),
        serde_json::to_string(&short).unwrap().len()
    );

    // What the server says of itself names the way in, there and only there.
    let said = |path: &'static str| {
        let rig = &rig;
        async move {
            rig.rpc_at(path, "initialize", json!({"protocolVersion": "2025-06-18"}))
                .await["result"]["instructions"]
                .as_str()
                .unwrap()
                .to_string()
        }
    };
    let (at_whole, at_short) = (said(WHOLE_PATH).await, said(SHORT_PATH).await);
    assert!(at_short.starts_with(&at_whole), "{at_short}");
    assert!(
        at_short.contains("find_tools") && at_short.contains("describe_tools"),
        "{at_short}"
    );
    assert!(!at_whole.contains("find_tools"), "{at_whole}");
    assert!(!at_short.contains("  "), "a run of spaces: {at_short}");

    // A tool that is not in the short list is called there all the same, by itself or as a
    // step.
    let made = rig
        .rpc_at(
            SHORT_PATH,
            "tools/call",
            json!({"name": "create_project", "arguments": {"body":
                {"id": "plant", "name": "Plant", "description": "", "author": "t"}}}),
        )
        .await;
    assert_eq!(made["result"]["structuredContent"]["status"], 201, "{made}");
    let run = rig
        .rpc_at(
            SHORT_PATH,
            "tools/call",
            json!({"name": "read_steps", "arguments": {"steps": [{"tool": "list_projects"}]}}),
        )
        .await;
    assert_eq!(
        run["result"]["structuredContent"]["steps"][0]["body"],
        json!(["plant"]),
        "{run}"
    );

    // It is the endpoint in what it refuses too.
    let (status, _) = rig
        .post_to(
            SHORT_PATH,
            json!({"jsonrpc": "2.0", "id": 1, "method": "ping"}),
            Some("https://evil.example"),
        )
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let get = rig
        .router
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri(SHORT_PATH)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(get.status(), StatusCode::METHOD_NOT_ALLOWED);

    rig.io.shutdown().await;
}

/// Nothing of the whole list is lost at the short endpoint: every tool is found, and is
/// described there exactly as the whole list describes it.
#[tokio::test]
async fn every_tool_is_found_and_described_as_the_whole_list_describes_it() {
    let rig = rig().await;
    let whole = rig.listed_at(WHOLE_PATH).await;

    for path in [SHORT_PATH, WHOLE_PATH] {
        let (is_error, found, _) = rig.lookup(path, "find_tools", json!({})).await;
        assert!(!is_error);
        let expected: Vec<Value> = whole
            .iter()
            .map(|tool| {
                json!({
                    "name": tool["name"],
                    "title": tool["title"],
                    "read_only": tool["annotations"]["readOnlyHint"]
                })
            })
            .collect();
        assert_eq!(found, json!(expected), "{path}");
        eprintln!(
            "find_tools with no words at {path}: {} bytes",
            serde_json::to_string(&found).unwrap().len()
        );
        assert!(
            expected.iter().all(|tool| tool["read_only"].is_boolean()),
            "a tool whose reading is not said"
        );

        let (is_error, described, text) = rig
            .lookup(path, "describe_tools", json!({"names": names_of(&whole)}))
            .await;
        assert!(!is_error, "{text}");
        assert_eq!(described, json!(whole), "{path}");
    }

    // One tool, and a name given twice is described once, in the order named.
    let (_, described, _) = rig
        .lookup(
            SHORT_PATH,
            "describe_tools",
            json!({"names": ["save_io_config", "list_tags", "save_io_config"]}),
        )
        .await;
    let described = described.as_array().unwrap();
    assert_eq!(names_of(described), ["save_io_config", "list_tags"]);
    assert_eq!(
        described[0]["inputSchema"]["required"],
        json!(["project_id", "body"])
    );

    rig.io.shutdown().await;
}

/// `find_tools` with words lists the tools having every one of them and no other; the test
/// works the same question out of the whole list by itself.
#[tokio::test]
async fn find_tools_lists_the_tools_having_every_word_and_no_other() {
    let rig = rig().await;
    let whole = rig.listed_at(WHOLE_PATH).await;
    let having = |words: &[&str]| -> Vec<String> {
        whole
            .iter()
            .filter(|tool| {
                words.iter().all(|word| {
                    ["name", "title", "description"].iter().any(|member| {
                        tool[*member]
                            .as_str()
                            .unwrap()
                            .to_lowercase()
                            .contains(&word.to_lowercase())
                    })
                })
            })
            .map(|tool| tool["name"].as_str().unwrap().to_string())
            .collect()
    };

    for (words, some, fewer_than) in [
        ("project", "activate_project", whole.len()),
        (
            "activate project",
            "activate_project",
            having(&["project"]).len(),
        ),
        ("  QUALITY\ttag ", "read_tag_values", whole.len()),
        ("steps", "read_steps", whole.len()),
    ] {
        let asked: Vec<&str> = words.split_whitespace().collect();
        let expected = having(&asked);
        let (is_error, found, _) = rig
            .lookup(SHORT_PATH, "find_tools", json!({"words": words}))
            .await;
        assert!(!is_error);
        let found = names_of(found.as_array().unwrap());
        assert_eq!(found, expected, "'{words}'");
        assert!(
            found.iter().any(|name| name == some),
            "'{words}': {found:?}"
        );
        assert!(
            found.len() < fewer_than,
            "'{words}' left nothing out: {found:?}"
        );
    }

    // Words no tool has: an empty list, and not an error.
    let (is_error, found, _) = rig
        .lookup(
            SHORT_PATH,
            "find_tools",
            json!({"words": "project zeppelin"}),
        )
        .await;
    assert!(!is_error);
    assert_eq!(found, json!([]));
    // The most words there may be are looked for.
    let (is_error, found, _) = rig
        .lookup(
            SHORT_PATH,
            "find_tools",
            json!({"words": vec!["a"; MAX_WORDS].join(" ")}),
        )
        .await;
    assert!(!is_error);
    assert_eq!(names_of(found.as_array().unwrap()), having(&["a"]));
    // No words is every tool.
    let (_, found, _) = rig
        .lookup(SHORT_PATH, "find_tools", json!({"words": "   "}))
        .await;
    assert_eq!(found.as_array().unwrap().len(), whole.len());

    for (arguments, says) in [
        (json!({"words": 3}), "'words' must be text, not 3"),
        (json!({"words": null}), "'words' must be text, not null"),
        (
            json!({"words": vec!["a"; MAX_WORDS + 1].join(" ")}),
            "'words' holds more than the 16 words one call looks for",
        ),
        (
            json!({"word": "tag"}),
            "'word' is not an argument of find_tools",
        ),
    ] {
        let (is_error, found, text) = rig.lookup(SHORT_PATH, "find_tools", arguments).await;
        assert!(is_error && found.is_null(), "{found}");
        assert_eq!(text, says);
    }

    rig.io.shutdown().await;
}

/// A name that is no tool refuses the whole call and is named: no tool is described in its
/// place, and the ones that are tools are not described beside it.
#[tokio::test]
async fn describe_tools_refuses_a_name_that_is_no_tool() {
    let rig = rig().await;
    for (arguments, says) in [
        (
            json!({"names": ["list_tags", "list_tag"]}),
            "'list_tag' is no tool of this server (find_tools lists them); nothing was described",
        ),
        (
            json!({"names": ["no_such", "list_tags", "nor_this"]}),
            "'no_such', 'nor_this' are no tools of this server (find_tools lists them); nothing was described",
        ),
        (json!({"names": []}), "'names' holds no name"),
        (
            json!({"names": vec!["list_tags"; MAX_NAMES + 1]}),
            "129 names are more than the 128 one call describes",
        ),
        (json!({}), "'names' is required and must be an array"),
        (
            json!({"names": "list_tags"}),
            "'names' is required and must be an array",
        ),
        (json!({"names": [7]}), "a name must be text, not 7"),
        (
            json!({"names": ["list_tags"], "full": true}),
            "'full' is not an argument of describe_tools",
        ),
    ] {
        let (is_error, described, text) = rig.lookup(SHORT_PATH, "describe_tools", arguments).await;
        assert!(is_error && described.is_null(), "{described}");
        assert_eq!(text, says);
    }
    // The most names there may be are taken, and the schema says the same number.
    let (is_error, described, text) = rig
        .lookup(
            SHORT_PATH,
            "describe_tools",
            json!({"names": vec!["list_tags"; MAX_NAMES]}),
        )
        .await;
    assert!(!is_error, "{text}");
    assert_eq!(names_of(described.as_array().unwrap()), ["list_tags"]);
    let (_, itself, _) = rig
        .lookup(
            SHORT_PATH,
            "describe_tools",
            json!({"names": ["describe_tools", "find_tools"]}),
        )
        .await;
    assert_eq!(
        itself[0]["inputSchema"]["properties"]["names"]["maxItems"],
        128
    );
    for (tool, says) in [(0, "At most 128 names"), (1, "(at most 16)")] {
        let description = itself[tool]["description"].as_str().unwrap();
        assert!(description.contains(says), "{description}");
    }
    rig.io.shutdown().await;
}

// -----------------------------------------------------------------------------
// The form a tool says its answer has (outputSchema)
// -----------------------------------------------------------------------------

fn is_kind(kind: &str, value: &Value) -> bool {
    match kind {
        "object" => value.is_object(),
        "array" => value.is_array(),
        "string" => value.is_string(),
        "boolean" => value.is_boolean(),
        "null" => value.is_null(),
        "integer" => value.is_i64() || value.is_u64(),
        "number" => value.is_number(),
        other => panic!("'{other}' is no kind this check knows"),
    }
}

/// Why `value` is not of the form `schema` says. The keywords read are the ones the tools'
/// forms use; any other fails the check, so none is passed over unread. With `whole`, an
/// object whose members the form names may hold no member it does not name: a client is not
/// asked that much, this test is, so that a member a route gains is noticed here.
///
/// `seen` is given each place of the form a value was held against, a named member that is
/// not there among them (`said` lists them all).
fn fits(
    schema: &Value,
    value: &Value,
    whole: bool,
    at: &str,
    seen: &mut BTreeSet<String>,
) -> Result<(), String> {
    let rules = schema
        .as_object()
        .ok_or_else(|| format!("{at}: the form is no object"))?;
    let mut kinded = false;
    for (keyword, rule) in rules {
        match keyword.as_str() {
            "description" => {}
            "type" => {
                let kinds: Vec<&str> = match rule {
                    Value::String(kind) => vec![kind.as_str()],
                    Value::Array(kinds) => kinds.iter().map(|k| k.as_str().unwrap()).collect(),
                    other => return Err(format!("{at}: a type of {other}")),
                };
                let kind = kinds
                    .iter()
                    .find(|kind| is_kind(kind, value))
                    .ok_or_else(|| format!("{at}: {value} is none of {kinds:?}"))?;
                seen.insert(format!("{at}:{kind}"));
                kinded = true;
            }
            "enum" => {
                if !rule.as_array().unwrap().contains(value) {
                    return Err(format!("{at}: {value} is none of {rule}"));
                }
                seen.insert(format!("{at}={value}"));
                kinded = true;
            }
            "minimum" | "maximum" => {
                if let Some(number) = value.as_f64() {
                    let bound = rule.as_f64().unwrap();
                    let within = if keyword == "minimum" {
                        number >= bound
                    } else {
                        number <= bound
                    };
                    if !within {
                        return Err(format!("{at}: {value} is past the {keyword} {rule}"));
                    }
                }
            }
            "required" => {
                if let Some(object) = value.as_object() {
                    for name in rule.as_array().unwrap() {
                        if !object.contains_key(name.as_str().unwrap()) {
                            return Err(format!("{at}: there is no {name}"));
                        }
                    }
                }
            }
            "properties" => {
                if let Some(object) = value.as_object() {
                    let named = rule.as_object().unwrap();
                    for (name, member) in object {
                        match named.get(name) {
                            Some(form) => fits(form, member, whole, &format!("{at}/{name}"), seen)?,
                            None if whole => {
                                return Err(format!("{at}: the member '{name}' is not named"))
                            }
                            None => {}
                        }
                    }
                    for name in named.keys().filter(|name| !object.contains_key(*name)) {
                        seen.insert(format!("{at}/{name}:absent"));
                    }
                }
            }
            "items" => {
                if let Some(items) = value.as_array() {
                    for item in items {
                        fits(rule, item, whole, &format!("{at}/[]"), seen)?;
                    }
                }
            }
            "anyOf" => {
                let mut why = Vec::new();
                let any = rule.as_array().unwrap().iter().any(|form| {
                    fits(form, value, whole, at, seen)
                        .map_err(|e| why.push(e))
                        .is_ok()
                });
                if !any {
                    return Err(format!("{at}: none of its forms: {}", why.join("; ")));
                }
            }
            other => return Err(format!("{at}: the keyword '{other}' is not read")),
        }
    }
    if !kinded {
        seen.insert(format!("{at}:any"));
    }
    Ok(())
}

/// Every place of a form that `fits` can hold a value against, named as `fits` names it.
fn said(schema: &Value, at: &str, places: &mut BTreeSet<String>) {
    if let Some(values) = schema.get("enum") {
        for value in values.as_array().unwrap() {
            places.insert(format!("{at}={value}"));
        }
    } else {
        match schema.get("type") {
            Some(Value::String(kind)) => {
                places.insert(format!("{at}:{kind}"));
            }
            Some(Value::Array(kinds)) => {
                for kind in kinds {
                    places.insert(format!("{at}:{}", kind.as_str().unwrap()));
                }
            }
            _ => {
                places.insert(format!("{at}:any"));
            }
        }
    }
    if let Some(members) = schema.get("properties").and_then(Value::as_object) {
        let always: Vec<&str> = schema
            .get("required")
            .and_then(Value::as_array)
            .map(|names| names.iter().filter_map(Value::as_str).collect())
            .unwrap_or_default();
        for (name, form) in members {
            said(form, &format!("{at}/{name}"), places);
            // A member not said to be always there: an answer without it is a place too.
            if !always.contains(&name.as_str()) {
                places.insert(format!("{at}/{name}:absent"));
            }
        }
    }
    if let Some(items) = schema.get("items") {
        said(items, &format!("{at}/[]"), places);
    }
}

impl Rig {
    /// Call a tool; returns its whole result.
    async fn result(&self, name: &str, arguments: Value) -> Value {
        let answer = self
            .rpc("tools/call", json!({"name": name, "arguments": arguments}))
            .await;
        assert!(answer["result"].is_object(), "no result: {answer}");
        answer["result"].clone()
    }
}

/// The tools that say the form of their answer, and what is asked of each in the test below.
fn asked_of(tool: &str) -> Value {
    match tool {
        "get_tag" => json!({"uri": PRESSURE}),
        "get_project" => json!({"project_id": "plant"}),
        "get_health" | "list_tags" | "read_tag_values" | "list_projects" | "get_active_project"
        | "get_io_status" => json!({}),
        other => panic!(
            "{other} says the form of its answer: say here what to ask of it, so that the \
             form is held against what its route answers"
        ),
    }
}

/// A tool that gives an `outputSchema` says the form of its result, and a client may refuse a
/// result that is not of it. So each form is held against what the tool's route answers: with
/// a project running a device, with none, with a project whose file says another id, and with
/// the device gone. What no answer here held is listed, not assumed.
#[tokio::test]
async fn the_form_a_tool_says_its_answer_has_is_the_one_its_route_answers() {
    let sim = ModbusSimServer::start("127.0.0.1:0").await.unwrap();
    sim.set_holding(0, 4242).await;
    let rig = rig().await;
    let listed = rig.listed_at(WHOLE_PATH).await;
    let form_of = |name: &str| {
        listed
            .iter()
            .find(|tool| tool["name"] == name)
            .unwrap_or_else(|| panic!("{name} is not listed"))["outputSchema"]
            .clone()
    };
    let with_form: Vec<String> = listed
        .iter()
        .filter(|tool| tool.get("outputSchema").is_some())
        .map(|tool| tool["name"].as_str().unwrap().to_string())
        .filter(|name| !STEP_TOOLS.iter().any(|t| t.name == name))
        .collect();
    assert_eq!(
        with_form,
        [
            "get_health",
            "list_tags",
            "read_tag_values",
            "get_tag",
            "list_projects",
            "get_active_project",
            "get_project",
            "get_io_status"
        ]
    );
    let mut seen = BTreeSet::new();
    let mut places = BTreeSet::new();
    for name in &with_form {
        let form = form_of(name);
        assert_eq!(form["type"], "object", "{name}");
        said(&form["anyOf"][0]["properties"]["body"], name, &mut places);
    }

    // An answer: the result as a client would check it, and its body with every member named.
    macro_rules! answered {
        ($name:expr, $arguments:expr) => {{
            let name: &str = $name;
            let result = rig.result(name, $arguments).await;
            assert_eq!(result["isError"], false, "{name}: {result}");
            let form = form_of(name);
            fits(
                &form,
                &result["structuredContent"],
                false,
                name,
                &mut BTreeSet::new(),
            )
            .unwrap_or_else(|why| panic!("{why}\n{result}"));
            fits(
                &form["anyOf"][0]["properties"]["body"],
                &result["structuredContent"]["body"],
                true,
                name,
                &mut seen,
            )
            .unwrap_or_else(|why| panic!("{why}\n{result}"));
            result["structuredContent"]["body"].clone()
        }};
    }

    // With no project.
    for name in &with_form {
        if name != "get_tag" && name != "get_project" {
            let _ = answered!(name, asked_of(name));
        }
    }

    // With a project that runs a device.
    let (error, status, _) = rig.tool("create_project", new_project("plant")).await;
    assert!(!error, "status {status}");
    rig.tool("activate_project", json!({"project_id": "plant"}))
        .await;
    let (error, _, body) = rig
        .tool(
            "save_io_config",
            json!({"project_id": "plant", "body": {"connections": [{
                "id": "plc1", "driver": "modbus", "poll_interval_ms": 50,
                "config": {"transport": "tcp", "host": "127.0.0.1", "port": sim.port(),
                    "slave_id": 1, "timeout_ms": 300,
                    "mappings": [{"uri": PRESSURE, "address": 0, "function_code": 3}]}
            }]}}),
        )
        .await;
    assert!(!error, "{body}");
    let mut read = false;
    for _ in 0..100 {
        let (_, _, values) = rig.tool("read_tag_values", json!({})).await;
        let (_, _, status) = rig.tool("get_io_status", json!({})).await;
        read = values["updates"][0]["quality_name"] == "GOOD"
            && status["connections"][0]["tags_good"] == 1;
        if read {
            break;
        }
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
    assert!(read, "the device was never read");
    for name in &with_form {
        let body = answered!(name, asked_of(name));
        // A list with nothing in it fits any form of its items.
        let held = match name.as_str() {
            "list_tags" | "list_projects" => body.as_array().unwrap().len(),
            "read_tag_values" => body["updates"].as_array().unwrap().len(),
            "get_io_status" => body["connections"].as_array().unwrap().len(),
            _ => 1,
        };
        assert_eq!(held, 1, "{name}: {body}");
    }

    // A project whose file says another id.
    let copied = rig._dir.path().join("copied");
    std::fs::create_dir(&copied).unwrap();
    std::fs::copy(
        rig._dir.path().join("plant").join("project.active.json"),
        copied.join("project.active.json"),
    )
    .unwrap();
    let body = answered!("get_project", json!({"project_id": "copied"}));
    assert!(body["id_problem"].is_string(), "{body}");

    // The device gone: the tag is bad, and the connection says what failed.
    sim.stop();
    let mut gone = false;
    for _ in 0..200 {
        let (_, _, values) = rig.tool("read_tag_values", json!({})).await;
        let (_, _, status) = rig.tool("get_io_status", json!({})).await;
        let connection = &status["connections"][0];
        gone = values["updates"][0]["quality"] == "BAD"
            && !connection["faults"].as_array().unwrap().is_empty();
        if gone {
            break;
        }
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
    assert!(gone, "the device was never found gone");
    let _ = answered!("read_tag_values", json!({}));
    let _ = answered!("get_io_status", json!({}));

    // A tag of another device of the plant has no slot here, and its update no slot_id. The
    // rig has no paired device, so the update is made here, of the type the route writes and
    // as `remote.rs` fills it for a link that is down.
    let lost = QualityCode::BAD_COMM_FAILURE;
    let remote = serde_json::to_value(TagValueUpdate {
        uri: format!("edge1:{PRESSURE}"),
        slot_id: None,
        type_name: "UINT".into(),
        value: Value::Null,
        quality: lost.class_str().to_string(),
        quality_code: lost.0,
        quality_name: lost.as_str().into(),
        timestamp_ns: 7,
    })
    .unwrap();
    assert!(remote.get("slot_id").is_none(), "{remote}");
    fits(
        &form_of("read_tag_values")["anyOf"][0]["properties"]["body"]["properties"]["updates"]
            ["items"],
        &remote,
        true,
        "read_tag_values/updates/[]",
        &mut seen,
    )
    .unwrap_or_else(|why| panic!("{why}\n{remote}"));

    // What no answer above held: a form is not shown wrong by these, and not shown right.
    // Whether a cycle failed as a whole is the one place left out of the list: a device gone
    // is each tag's fault, and a cycle past its deadline on a slow machine is the other.
    let whole_cycle = "get_io_status/connections/[]/last_cycle_error:string";
    let unseen: Vec<&str> = places
        .difference(&seen)
        .map(String::as_str)
        .filter(|place| *place != whole_cycle)
        .collect();
    assert_eq!(
        unseen,
        [
            "get_io_status/connections/[]/detail:string",
            "get_io_status/connections/[]/last_cycle_unix_ms:null",
            "get_io_status/connections/[]/state=\"CONFIG_ERROR\"",
            "get_io_status/connections/[]/state=\"STOPPED\"",
            "get_io_status/connections/[]/tags_good:null",
            "get_tag/access_mode=\"READ_ONLY\"",
            "get_tag/access_mode=\"WRITE_ONLY\"",
            "get_tag/retention_mode=\"PERSISTENT\"",
            "get_tag/retention_mode=\"RETAIN\"",
            "list_tags/[]/access_mode=\"READ_ONLY\"",
            "list_tags/[]/access_mode=\"WRITE_ONLY\"",
            "list_tags/[]/retention_mode=\"PERSISTENT\"",
            "list_tags/[]/retention_mode=\"RETAIN\"",
            "read_tag_values/updates/[]/quality=\"UNCERTAIN\"",
        ],
        "seen: {seen:#?}"
    );
    // The words not seen are the ones their kinds are written as. A kind added to one of
    // these does not compile here until it is listed, and is then held against the form.
    let _listed = |state: ConnectionState, access: AccessMode, retention: RetentionMode| {
        match state {
            ConnectionState::Running | ConnectionState::ConfigError | ConnectionState::Stopped => {}
        }
        match access {
            AccessMode::ReadOnly | AccessMode::WriteOnly | AccessMode::ReadWrite => {}
        }
        match retention {
            RetentionMode::Volatile | RetentionMode::Retain | RetentionMode::Persistent => {}
        }
    };
    let word = |kind: serde_json::Result<Value>| kind.unwrap();
    let io = &form_of("get_io_status")["anyOf"][0]["properties"]["body"];
    assert_eq!(
        io["properties"]["connections"]["items"]["properties"]["state"]["enum"],
        json!([
            word(serde_json::to_value(ConnectionState::Running)),
            word(serde_json::to_value(ConnectionState::ConfigError)),
            word(serde_json::to_value(ConnectionState::Stopped)),
        ])
    );
    let tag = &form_of("get_tag")["anyOf"][0]["properties"]["body"];
    assert_eq!(
        tag,
        &form_of("list_tags")["anyOf"][0]["properties"]["body"]["items"]
    );
    assert_eq!(
        tag["properties"]["access_mode"]["enum"],
        json!([
            word(serde_json::to_value(AccessMode::ReadOnly)),
            word(serde_json::to_value(AccessMode::WriteOnly)),
            word(serde_json::to_value(AccessMode::ReadWrite)),
        ])
    );
    assert_eq!(
        tag["properties"]["retention_mode"]["enum"],
        json!([
            word(serde_json::to_value(RetentionMode::Volatile)),
            word(serde_json::to_value(RetentionMode::Retain)),
            word(serde_json::to_value(RetentionMode::Persistent)),
        ])
    );

    // A refusal is marked an error and is of the form all the same: a client that checks it
    // is left with the route's reason, not with an error of its own.
    for (name, arguments, status) in [
        ("get_project", json!({"project_id": "nowhere"}), 404),
        ("get_tag", json!({"uri": "external.No.Such.tag"}), 404),
    ] {
        let result = rig.result(name, arguments).await;
        assert_eq!(result["isError"], true, "{result}");
        assert_eq!(result["structuredContent"]["status"], status, "{result}");
        fits(
            &form_of(name),
            &result["structuredContent"],
            false,
            name,
            &mut BTreeSet::new(),
        )
        .unwrap_or_else(|why| panic!("{why}\n{result}"));
    }

    // The check itself: what is not of a form is found not to be.
    let form = form_of("get_io_status");
    let good = rig.result("get_io_status", json!({})).await["structuredContent"].clone();
    let check = |value: &Value, whole: bool| fits(&form, value, whole, "", &mut BTreeSet::new());
    assert_eq!(check(&good, false), Ok(()));
    let mut less = good.clone();
    less["body"]["connections"][0]
        .as_object_mut()
        .unwrap()
        .remove("state");
    assert!(check(&less, false)
        .unwrap_err()
        .contains("there is no \"state\""));
    let mut other = good.clone();
    other["body"]["connections"][0]["state"] = json!("OK");
    assert!(check(&other, false)
        .unwrap_err()
        .contains("\"OK\" is none of"));
    let mut kind = good.clone();
    kind["body"]["connections"][0]["cycles_completed"] = json!("7");
    assert!(check(&kind, false)
        .unwrap_err()
        .contains("\"7\" is none of"));
    let mut more = good.clone();
    more["body"]["connections"][0]["made_up"] = json!(1);
    assert_eq!(check(&more, false), Ok(()));
    assert!(check(&more, true)
        .unwrap_err()
        .contains("the member 'made_up' is not named"));
    // A route's reason is of the form only when the route refused: a 2xx with it is not.
    let reason = json!({"error": "no"});
    assert_eq!(
        check(&json!({"status": 404, "body": reason}), false),
        Ok(())
    );
    assert!(check(&json!({"status": 200, "body": reason}), false).is_err());
    assert_eq!(check(&json!({"status": 404}), false), Ok(()));
    assert!(check(&json!({"status": 200}), false).is_err());
    assert!(check(&json!({"body": good["body"]}), false).is_err());
    // An answer that could not be read whole (made here: no route of the rig answers 16 MiB).
    assert_eq!(
        check(&json!({"status": 200, "error": "could not be read"}), false),
        Ok(())
    );

    rig.io.shutdown().await;
}

/// The step tools say the form of what they answer, the same at both endpoints: a run that
/// succeeded, one stopped by a step its route refused, and one with a step that was not sent
/// are each of it, with every member a step can have held against it.
#[tokio::test]
async fn the_form_the_step_tools_say_is_the_one_they_answer() {
    let rig = rig().await;
    let short = rig.listed_at(SHORT_PATH).await;
    let whole = rig.listed_at(WHOLE_PATH).await;
    let form_at = |listed: &[Value], name: &str| {
        listed.iter().find(|tool| tool["name"] == name).unwrap()["outputSchema"].clone()
    };
    let form = form_at(&short, "read_steps");
    assert!(form.is_object(), "{form}");
    for name in ["read_steps", "run_steps"] {
        assert_eq!(form_at(&short, name), form, "{name}");
        assert_eq!(form_at(&whole, name), form, "{name}");
    }
    let mut places = BTreeSet::new();
    said(&form, "", &mut places);
    let mut seen = BTreeSet::new();

    let runs = [
        // Succeeded: values selected, one of them not there, and a body.
        (
            "read_steps",
            json!({"steps": [
                {"id": "active", "tool": "get_active_project",
                 "select": {"project": "/body/project_id", "nothing": "/body/nothing"}},
                {"tool": "list_projects"}
            ]}),
            true,
        ),
        // Stopped by a step its route refused: the step after it is not run.
        (
            "run_steps",
            json!({"steps": [
                {"tool": "get_project", "arguments": {"project_id": "nowhere"}},
                {"tool": "list_projects"}
            ]}),
            false,
        ),
        // A step that could not be sent: what it was to take is not there.
        (
            "read_steps",
            json!({"steps": [
                {"id": "active", "tool": "get_active_project"},
                {"tool": "get_project",
                 "arguments": {"project_id": {"$step": "active", "path": "/body/nothing"}}}
            ]}),
            false,
        ),
    ];
    for (tool, arguments, complete) in runs {
        let (is_error, reported, text) = rig.steps(tool, arguments).await;
        assert_eq!(is_error, !complete, "{text}");
        assert_eq!(reported["complete"], complete, "{text}");
        fits(&form, &reported, true, "", &mut seen).unwrap_or_else(|why| panic!("{why}\n{text}"));
    }
    let unseen: Vec<&String> = places.difference(&seen).collect();
    assert!(unseen.is_empty(), "{unseen:?}\nseen: {seen:#?}");

    // The check itself: a step with a member the form does not name is not of it.
    let (_, mut reported, _) = rig
        .steps("read_steps", json!({"steps": [{"tool": "list_projects"}]}))
        .await;
    reported["steps"][0]["made_up"] = json!(1);
    assert!(fits(&form, &reported, true, "", &mut BTreeSet::new())
        .unwrap_err()
        .contains("the member 'made_up' is not named"));
    reported.as_object_mut().unwrap().remove("complete");
    assert!(fits(&form, &reported, false, "", &mut BTreeSet::new())
        .unwrap_err()
        .contains("there is no \"complete\""));

    rig.io.shutdown().await;
}
