//! The HMI module's routes as MCP tools (ADR-011 §2.2): generated from its manifest, under the
//! names they had when they were core routes, with the bodies their schemas document.

mod common;
#[path = "../../mythos-core/tests/support/forms.rs"]
mod forms;

use axum::{
    body::Body,
    http::{header, Request, StatusCode},
    Router,
};
use mythos_core::storage::{ControllerStorage, ProjectConfig};
use mythos_core::tag::TagCatalog;
use serde_json::{json, Value};
use std::sync::Arc;
use tokio::sync::RwLock;
use tower::ServiceExt;

const PRESSURE: &str = "external.BoilerRoom.PT101.pressure";

struct Rig {
    router: Router,
    _dir: tempfile::TempDir,
}

async fn rig() -> Rig {
    let dir = tempfile::tempdir().unwrap();
    let storage = Arc::new(ControllerStorage::new(dir.path()).unwrap());
    storage
        .create_project(&ProjectConfig::new("plant", "Plant"))
        .unwrap();
    let router = common::hmi_router(storage, Arc::new(RwLock::new(TagCatalog::new()))).await;
    Rig { router, _dir: dir }
}

impl Rig {
    async fn rpc(&self, method: &str, params: Value) -> Value {
        self.rpc_at("/mcp", method, params).await
    }

    async fn rpc_at(&self, path: &str, method: &str, params: Value) -> Value {
        let request = Request::builder()
            .method("POST")
            .uri(path)
            .header(header::HOST, "127.0.0.1:8080")
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::ACCEPT, "application/json, text/event-stream")
            .body(Body::from(
                json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).to_string(),
            ))
            .unwrap();
        let response = self.router.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    /// Call a tool; returns (isError, its body).
    async fn tool(&self, name: &str, arguments: Value) -> (bool, Value) {
        let answer = self
            .rpc("tools/call", json!({"name": name, "arguments": arguments}))
            .await;
        let result = &answer["result"];
        assert!(result.is_object(), "no result: {answer}");
        (
            result["isError"].as_bool().unwrap(),
            result["structuredContent"]["body"].clone(),
        )
    }

    async fn body_schema(&self, tool: &str) -> Value {
        let listed = self.rpc("tools/list", json!({})).await;
        listed["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["name"] == tool)
            .unwrap_or_else(|| panic!("no tool {tool}"))["inputSchema"]["properties"]["body"]
            .clone()
    }
}

fn required(schema: &Value) -> Vec<String> {
    schema["required"]
        .as_array()
        .map(|r| r.iter().map(|v| v.as_str().unwrap().to_string()).collect())
        .unwrap_or_default()
}

#[tokio::test(flavor = "multi_thread")]
async fn an_agent_can_publish_a_screen() {
    let rig = rig().await;
    let (error, screen) = rig
        .tool(
            "create_screen",
            json!({"project_id": "plant", "body": {"name": "Overview", "is_root": true}}),
        )
        .await;
    assert!(!error, "{screen}");
    let screen_id = screen["id"].as_str().unwrap().to_string();
    // A faceplate is placed by the instance it draws and the view it draws, as the schema says.
    let schema = rig.body_schema("save_screen_draft").await;
    let component = &schema["properties"]["components"]["items"]["properties"];
    assert!(
        component["type"]["enum"]
            .as_array()
            .unwrap()
            .contains(&json!("faceplate")),
        "{schema}"
    );
    assert_eq!(component["instance"]["type"], "string", "{schema}");
    assert_eq!(
        component["view"]["enum"],
        json!(["SUMMARY_CARD", "PID_SYMBOL"]),
        "{schema}"
    );
    let faceplate = json!({"id": "e2", "type": "faceplate", "x": 0, "y": 48, "width": 240,
        "height": 144, "instance": "inst_1", "view": "SUMMARY_CARD"});
    let canvas = json!({"title": "Overview", "components": [{"id": "e1", "type": "io_field",
        "x": 0, "y": 0, "width": 160, "height": 32, "tag": PRESSURE, "label": "Pressure", "unit": "bar"},
        faceplate]});
    let (error, saved) = rig
        .tool(
            "save_screen_draft",
            json!({"project_id": "plant", "screen_id": screen_id, "body": canvas}),
        )
        .await;
    assert!(!error, "{saved}");
    let (error, sub) = rig
        .tool(
            "create_subscreen",
            json!({"project_id": "plant", "screen_id": screen_id,
                "body": {"name": "Detail", "type": "POPUP"}}),
        )
        .await;
    assert!(!error, "{sub}");
    let (error, released) = rig
        .tool("release_screens", json!({"project_id": "plant"}))
        .await;
    assert!(!error, "{released}");
    let (_, screens) = rig
        .tool(
            "list_screens",
            json!({"project_id": "plant", "view": "active"}),
        )
        .await;
    assert_eq!(
        screens[0]["canvasData"]["components"][0]["tag"], PRESSURE,
        "{screens}"
    );
    assert_eq!(
        screens[0]["canvasData"]["components"][1], faceplate,
        "{screens}"
    );
    assert_eq!(screens[0]["subscreens"][0]["name"], "Detail", "{screens}");

    // The form the module says the list has is the one it answers, with a screen in it that
    // has a subscreen: no place of the form is left unseen.
    let listed = rig.rpc("tools/list", json!({})).await;
    let form = forms::answer_form(
        listed["result"]["tools"].as_array().unwrap(),
        "list_screens",
    );
    let mut seen = std::collections::BTreeSet::new();
    forms::fits(&form, &screens, true, "", &mut seen).unwrap_or_else(|why| panic!("{why}"));
    assert_eq!(screens.as_array().unwrap().len(), 1, "{screens}");
    assert_eq!(forms::unseen(&form, "", &seen), Vec::<String>::new());
}

/// A service module's tools are steps as the core's are: a step takes the id an earlier step's
/// answer gave, and a reading run takes a module's reading tools and refuses its others.
#[tokio::test(flavor = "multi_thread")]
async fn a_modules_tools_run_as_steps_of_one_call() {
    let rig = rig().await;
    let steps = |name: &str, steps: Value| {
        let rig = &rig;
        let name = name.to_string();
        async move {
            let answer = rig
                .rpc(
                    "tools/call",
                    json!({"name": name, "arguments": {"steps": steps}}),
                )
                .await;
            answer["result"].clone()
        }
    };
    let canvas = json!({"title": "Overview", "components": [{"id": "e1", "type": "io_field",
        "x": 0, "y": 0, "width": 160, "height": 32, "tag": PRESSURE, "label": "Pressure", "unit": "bar"}]});

    let ran = steps(
        "run_steps",
        json!([
            {"id": "screen", "tool": "create_screen",
             "arguments": {"project_id": "plant", "body": {"name": "Overview", "is_root": true}},
             "select": {"id": "/body/id"}},
            {"tool": "save_screen_draft",
             "arguments": {"project_id": "plant",
                           "screen_id": {"$step": "screen", "path": "/body/id"}, "body": canvas},
             "select": {}},
            {"tool": "release_screens", "arguments": {"project_id": "plant"}, "select": {}},
            {"id": "shown", "tool": "list_screens",
             "arguments": {"project_id": "plant", "view": "active"},
             "select": {"tag": "/body/0/canvasData/components/0/tag"}},
        ]),
    )
    .await;
    assert_eq!(ran["isError"], false, "{ran}");
    let report = &ran["structuredContent"];
    assert_eq!(report["complete"], true, "{report}");
    assert!(report["steps"][0]["selected"]["id"].is_string(), "{report}");
    assert_eq!(
        report["steps"][3]["selected"],
        json!({"tag": PRESSURE}),
        "{report}"
    );
    assert!(report["steps"][3].get("body").is_none(), "{report}");

    let read = steps(
        "read_steps",
        json!([{"tool": "list_screens", "arguments": {"project_id": "plant", "view": "active"},
                "select": {"name": "/body/0/name"}}]),
    )
    .await;
    assert_eq!(read["isError"], false, "{read}");
    assert_eq!(
        read["structuredContent"]["steps"][0]["selected"],
        json!({"name": "Overview"})
    );

    let refused = steps(
        "read_steps",
        json!([{"tool": "create_screen",
                "arguments": {"project_id": "plant", "body": {"name": "Second"}}}]),
    )
    .await;
    assert_eq!(refused["isError"], true, "{refused}");
    assert!(
        refused["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("'create_screen', which is not a reading tool"),
        "{refused}"
    );
    let (_, screens) = rig
        .tool("list_screens", json!({"project_id": "plant"}))
        .await;
    assert_eq!(
        screens.as_array().unwrap().len(),
        1,
        "none was made: {screens}"
    );
}

/// The field names every documented body uses, filled in from the tool's own schema, sent to
/// the module. A schema that drifts from what the module reads fails here.
/// A module's tools are not in the short list, and are lost to nobody there: they are found,
/// described as the whole list describes them, and run.
#[tokio::test(flavor = "multi_thread")]
async fn a_modules_tools_are_found_described_and_run_from_the_short_list() {
    let rig = rig().await;
    let tools = |answer: Value| -> Vec<Value> {
        let result = &answer["result"];
        assert_eq!(result["isError"], false, "{answer}");
        result["structuredContent"]["tools"]
            .as_array()
            .unwrap()
            .clone()
    };
    let short = rig.rpc_at("/mcp/short", "tools/list", json!({})).await;
    let short = short["result"]["tools"].as_array().unwrap();
    assert_eq!(short.len(), 4, "{short:?}");
    assert!(short.iter().all(|t| t["name"] != "create_screen"));

    let found = tools(
        rig.rpc_at(
            "/mcp/short",
            "tools/call",
            json!({"name": "find_tools", "arguments": {"words": "screen"}}),
        )
        .await,
    );
    let create = found
        .iter()
        .find(|t| t["name"] == "create_screen")
        .unwrap_or_else(|| panic!("create_screen is not found: {found:?}"));
    assert_eq!(create["read_only"], false);
    let list = found.iter().find(|t| t["name"] == "list_screens").unwrap();
    assert_eq!(list["read_only"], true);

    let whole = rig.rpc("tools/list", json!({})).await;
    let in_whole = whole["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["name"] == "create_screen")
        .unwrap()
        .clone();
    let described = tools(
        rig.rpc_at(
            "/mcp/short",
            "tools/call",
            json!({"name": "describe_tools", "arguments": {"names": ["create_screen"]}}),
        )
        .await,
    );
    assert_eq!(described, vec![in_whole]);

    let ran = rig
        .rpc_at(
            "/mcp/short",
            "tools/call",
            json!({"name": "run_steps", "arguments": {"steps": [
                {"id": "made", "tool": "create_screen", "arguments": {"project_id": "plant",
                    "body": {"name": "Overview", "is_root": true}}, "select": {"id": "/body/id"}},
                {"tool": "list_screens", "arguments": {"project_id": "plant"},
                    "select": {"first": "/body/0/id"}}
            ]}}),
        )
        .await;
    let report = &ran["result"]["structuredContent"];
    assert_eq!(report["complete"], true, "{ran}");
    let made = &report["steps"][0]["selected"]["id"];
    assert!(made.is_string(), "{ran}");
    assert_eq!(&report["steps"][1]["selected"]["first"], made, "{ran}");
}

#[tokio::test(flavor = "multi_thread")]
async fn the_bodies_the_faceplate_tools_document_are_what_the_module_accepts() {
    let rig = rig().await;
    let udt_schema = rig.body_schema("create_faceplate_type").await["properties"]["udt"].clone();
    assert_eq!(required(&udt_schema), vec!["name", "kind"]);
    let member = &udt_schema["properties"]["members"]["items"];
    assert_eq!(required(member), vec!["name", "dataType"]);
    let udt = json!({"name": "Motor", "kind": "STRUCT",
        "members": [{"name": "running", "dataType": "BOOL"}, {"name": "speed", "dataType": "REAL"}]});

    let (error, faceplate) = rig
        .tool(
            "create_faceplate_type",
            json!({"project_id": "plant", "body": {"name": "MotorFp", "udt": udt}}),
        )
        .await;
    assert!(!error, "{faceplate}");
    let type_id = faceplate["id"]
        .as_str()
        .expect("a faceplate type id")
        .to_string();

    let instance_schema = rig.body_schema("create_faceplate_instance").await;
    assert_eq!(required(&instance_schema), vec!["name", "typeId"]);
    let binding = &instance_schema["properties"]["bindings"]["items"];
    assert_eq!(required(binding), vec!["faceplateKey", "tagUri"]);
    // A fresh type declares no binding keys, so the module refuses this one. That it names the
    // key proves it read the binding with the field names documented.
    let (error, refused) = rig
        .tool(
            "create_faceplate_instance",
            json!({"project_id": "plant", "body": {"name": "M0", "typeId": type_id,
                "bindings": [{"faceplateKey": "running", "tagUri": ""}]}}),
        )
        .await;
    assert!(error);
    assert!(
        refused["error"]
            .as_str()
            .unwrap()
            .contains("binding 'running'"),
        "{refused}"
    );
    let (error, instance) = rig
        .tool(
            "create_faceplate_instance",
            json!({"project_id": "plant", "body": {"name": "M1", "typeId": type_id, "bindings": []}}),
        )
        .await;
    assert!(!error, "{instance}");
    let instance_id = instance["id"].as_str().expect("an instance id").to_string();
    let (error, updated) = rig
        .tool(
            "update_faceplate_instance",
            json!({"project_id": "plant", "instance_id": instance_id, "body": {"typeVersion": null}}),
        )
        .await;
    assert!(!error, "{updated}");
}
