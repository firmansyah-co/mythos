//! Integration tests for master faceplate types and release-time propagation (TSK-309 part B).
//!
//! The acceptance claim is "releasing a type propagates instantly to all instances across
//! screens". These tests hold that claim mechanically: they never edit an instance record
//! between a release and the assertion, so a passing read can only come from resolving the
//! master at read time.

mod common;

use axum::{
    body::{to_bytes, Body},
    http::{Request, StatusCode},
    Router,
};
use futures_util::StreamExt;
use mythos_core::{
    storage::{ControllerStorage, ProjectConfig},
    tag::TagCatalog,
};
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::RwLock;
use tower::ServiceExt;

const PROJECT: &str = "plant_a";

fn udt() -> Value {
    json!({
        "name": "FB_Motor_VFD",
        "kind": "STRUCT",
        "members": [
            {"name": "bRunning", "dataType": "BOOL"},
            {"name": "rSpeedFeedback", "dataType": "REAL"},
            {"name": "rCurrentAmps", "dataType": "REAL"}
        ]
    })
}

/// A master definition whose P&ID view presents the given faceplate keys.
fn type_body(id: &str, keys: &[&str]) -> Value {
    let bindings: Vec<Value> = keys
        .iter()
        .map(|key| {
            json!({
                "faceplateKey": key,
                "udtProperty": match *key {
                    "running" => "bRunning",
                    "actualSpeed" => "rSpeedFeedback",
                    _ => "rCurrentAmps",
                },
                "access": "READ_ONLY"
            })
        })
        .collect();
    json!({
        "id": id,
        "name": "Motor",
        "version": 0,
        "udt": udt(),
        "views": [{"kind": "PID_SYMBOL", "bindings": bindings}]
    })
}

async fn build_app(storage: &Arc<ControllerStorage>) -> Router {
    build_app_with_catalog(storage, Arc::new(RwLock::new(TagCatalog::new()))).await
}

/// Build a router around a caller-held tag catalog, so a test can register tags and have the
/// router's existence check see them (the catalog is shared state, not per-router).
async fn build_app_with_catalog(
    storage: &Arc<ControllerStorage>,
    catalog: Arc<RwLock<TagCatalog>>,
) -> Router {
    common::hmi_router(storage.clone(), catalog).await
}

/// Register one tag in a catalog the caller already handed to `build_app_with_catalog`.
async fn register_tag(catalog: &Arc<RwLock<TagCatalog>>, uri: &str) {
    let mut guard = catalog.write().await;
    let meta = mythos_core::tag::TagMetadata::new(uri, 7).expect("test tag URI must be valid");
    guard.register(meta).expect("test tag must register");
}

fn seeded() -> (tempfile::TempDir, Arc<ControllerStorage>) {
    let dir = tempfile::tempdir().unwrap();
    let storage = Arc::new(ControllerStorage::new(dir.path()).unwrap());
    storage
        .create_project(&ProjectConfig::new(PROJECT, PROJECT))
        .unwrap();
    (dir, storage)
}

async fn call(app: &Router, method: &str, path: &str, body: Value) -> (StatusCode, Value) {
    let response = app
        .clone()
        .oneshot(
            Request::builder()
                .method(method)
                .uri(path)
                .header("content-type", "application/json")
                .body(Body::from(body.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

fn types_base() -> String {
    format!("/api/v1/projects/{PROJECT}/hmi/faceplates/types")
}

fn instances_base() -> String {
    format!("/api/v1/projects/{PROJECT}/hmi/faceplates/instances")
}

async fn save_draft(app: &Router, id: &str, body: Value) -> StatusCode {
    call(app, "PUT", &format!("{}/{id}/draft", types_base()), body)
        .await
        .0
}

async fn release(app: &Router, id: &str) -> (StatusCode, Value) {
    call(
        app,
        "POST",
        &format!("{}/{id}/release", types_base()),
        Value::Null,
    )
    .await
}

async fn place_instance(app: &Router, name: &str, type_id: &str) -> Value {
    let (status, created) = call(
        app,
        "POST",
        &instances_base(),
        json!({"name": name, "typeId": type_id, "bindings": []}),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "instance create failed: {created}"
    );
    created
}

async fn resolved(app: &Router) -> Vec<Value> {
    let (status, body) = call(app, "GET", &instances_base(), Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    body["instances"].as_array().unwrap().clone()
}

/// The core acceptance test: two instances, a type released at v1, then a v2 that changes the
/// view. Both instances must resolve v2 with no instance-level edit in between.
#[tokio::test]
async fn release_propagates_to_every_instance_without_editing_any_of_them() {
    let (_dir, storage) = seeded();
    let app = build_app(&storage).await;

    assert_eq!(
        save_draft(&app, "fp_motor", type_body("fp_motor", &["running"])).await,
        StatusCode::NO_CONTENT
    );
    let (status, released) = release(&app, "fp_motor").await;
    assert_eq!(status, StatusCode::OK, "release failed: {released}");
    assert_eq!(released["version"], 1);

    let first = place_instance(&app, "P101", "fp_motor").await;
    let second = place_instance(&app, "P102", "fp_motor").await;
    let first_id = first["id"].as_str().unwrap().to_owned();
    let second_id = second["id"].as_str().unwrap().to_owned();

    // Both follow the master and initially see v1's single binding.
    for inst in resolved(&app).await {
        assert_eq!(inst["resolvedVersion"], 1);
        assert!(!inst["frozen"].as_bool().unwrap());
        let keys = view_keys(&inst);
        assert_eq!(keys, vec!["running".to_string()]);
    }

    // Release v2 with a wider view. No instance is touched.
    assert_eq!(
        save_draft(
            &app,
            "fp_motor",
            type_body("fp_motor", &["running", "actualSpeed", "currentAmps"])
        )
        .await,
        StatusCode::NO_CONTENT
    );
    let (status, released) = release(&app, "fp_motor").await;
    assert_eq!(status, StatusCode::OK, "release failed: {released}");
    assert_eq!(released["version"], 2);
    assert_eq!(
        released["instancesAffected"], 2,
        "both following instances must be reported as moved"
    );
    assert_eq!(released["strandedInstances"], json!([]));

    let after = resolved(&app).await;
    assert_eq!(after.len(), 2);
    for inst in after {
        let id = inst["id"].as_str().unwrap();
        assert!(
            id == first_id || id == second_id,
            "unexpected instance id {id}"
        );
        assert_eq!(
            inst["resolvedVersion"], 2,
            "instance {id} still resolves the old master"
        );
        assert_eq!(
            view_keys(&inst),
            vec![
                "running".to_string(),
                "actualSpeed".to_string(),
                "currentAmps".to_string()
            ],
            "instance {id} did not pick up the released view"
        );
        assert_eq!(inst["views"][0]["kind"], "PID_SYMBOL");
    }
}

fn view_keys(instance: &Value) -> Vec<String> {
    instance["views"][0]["bindings"]
        .as_array()
        .map(|b| {
            b.iter()
                .map(|binding| binding["faceplateKey"].as_str().unwrap().to_owned())
                .collect()
        })
        .unwrap_or_default()
}

/// Negative behaviour, chosen explicitly: a frozen instance is NOT silently upgraded, and it
/// does NOT block the release. It stays on its own version and is reported as stranded.
#[tokio::test]
async fn frozen_instance_is_never_silently_upgraded_and_never_blocks_a_release() {
    let (_dir, storage) = seeded();
    let app = build_app(&storage).await;

    save_draft(&app, "fp_motor", type_body("fp_motor", &["running"])).await;
    release(&app, "fp_motor").await;

    let following = place_instance(&app, "P101", "fp_motor").await;
    let frozen = place_instance(&app, "P102", "fp_motor").await;
    // Freeze P102 at the published v1: an explicit commissioning decision.
    let (status, _) = call(
        &app,
        "PUT",
        &format!("{}/{}", instances_base(), frozen["id"].as_str().unwrap()),
        json!({"typeVersion": 1}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    save_draft(
        &app,
        "fp_motor",
        type_body("fp_motor", &["running", "actualSpeed"]),
    )
    .await;
    let (status, released) = release(&app, "fp_motor").await;
    assert_eq!(
        status,
        StatusCode::OK,
        "a frozen instance must never veto a release: {released}"
    );
    assert_eq!(released["version"], 2);
    assert_eq!(
        released["instancesAffected"], 1,
        "only the following instance moved"
    );
    assert_eq!(
        released["strandedInstances"],
        json!([{
            "id": frozen["id"],
            "name": "P102",
            "typeVersion": 1
        }])
    );

    for inst in resolved(&app).await {
        if inst["id"] == following["id"] {
            assert_eq!(inst["resolvedVersion"], 2, "following instance must move");
            assert_eq!(view_keys(&inst).len(), 2);
            assert!(inst["warnings"].as_array().unwrap().is_empty());
        } else {
            assert_eq!(
                inst["resolvedVersion"], 1,
                "frozen instance must stay on its frozen version"
            );
            assert_eq!(view_keys(&inst), vec!["running".to_string()]);
            assert!(inst["frozen"].as_bool().unwrap());
            let warning = inst["warnings"][0].as_str().unwrap();
            assert!(
                warning.contains("frozen at v1") && warning.contains("active is v2"),
                "frozen instance must explain its state: {warning}"
            );
        }
    }

    // Unfreezing is what moves it forward; no other edit is needed.
    let (status, _) = call(
        &app,
        "PUT",
        &format!("{}/{}", instances_base(), frozen["id"].as_str().unwrap()),
        json!({"typeVersion": null}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let moved = resolved(&app)
        .await
        .into_iter()
        .find(|i| i["id"] == frozen["id"])
        .unwrap();
    assert_eq!(moved["resolvedVersion"], 2);
    assert!(!moved["frozen"].as_bool().unwrap());
}

/// A release with no instances is a successful no-op, not an error.
#[tokio::test]
async fn release_of_a_type_with_no_instances_succeeds_and_is_a_no_op() {
    let (_dir, storage) = seeded();
    let app = build_app(&storage).await;

    save_draft(&app, "fp_motor", type_body("fp_motor", &["running"])).await;
    let (status, released) = release(&app, "fp_motor").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(released["version"], 1);
    assert_eq!(released["instancesAffected"], 0);
    assert_eq!(released["strandedInstances"], json!([]));

    // A second release still advances the version and still affects nothing.
    let (status, second) = release(&app, "fp_motor").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(second["version"], 2);
    assert_eq!(second["instancesAffected"], 0);
    assert!(resolved(&app).await.is_empty());
}

/// Draft and active are separate on disk, and a draft save is invisible to active readers.
#[tokio::test]
async fn draft_and_active_are_separate_until_release() {
    let (_dir, storage) = seeded();
    let app = build_app(&storage).await;

    save_draft(&app, "fp_motor", type_body("fp_motor", &["running"])).await;
    let project_dir = storage.project_dir(PROJECT).unwrap();
    assert!(project_dir.join("hmi/faceplates/draft/types.json").exists());
    assert!(
        !project_dir
            .join("hmi/faceplates/active/types.json")
            .exists(),
        "a draft save must not publish anything"
    );

    // Before any release the type is not readable as active.
    let (status, _) = call(
        &app,
        "GET",
        &format!("{}/fp_motor?view=active", types_base()),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    release(&app, "fp_motor").await;

    // An unreleased edit lands in draft only.
    save_draft(
        &app,
        "fp_motor",
        type_body("fp_motor", &["running", "actualSpeed"]),
    )
    .await;
    let (_, draft) = call(
        &app,
        "GET",
        &format!("{}/fp_motor?view=draft", types_base()),
        Value::Null,
    )
    .await;
    let (_, active) = call(
        &app,
        "GET",
        &format!("{}/fp_motor?view=active", types_base()),
        Value::Null,
    )
    .await;
    assert_eq!(view_keys_of_type(&draft).len(), 2, "draft carries the edit");
    assert_eq!(
        view_keys_of_type(&active).len(),
        1,
        "active readers must not see the unreleased draft"
    );

    // A fresh router over the same project directory reads the same separation.
    let reopened = build_app(&storage).await;
    let (_, active_again) = call(
        &reopened,
        "GET",
        &format!("{}/fp_motor?view=active", types_base()),
        Value::Null,
    )
    .await;
    assert_eq!(view_keys_of_type(&active_again).len(), 1);
}

fn view_keys_of_type(def: &Value) -> Vec<String> {
    def["views"][0]["bindings"]
        .as_array()
        .map(|b| {
            b.iter()
                .map(|binding| binding["faceplateKey"].as_str().unwrap().to_owned())
                .collect()
        })
        .unwrap_or_default()
}

/// A view binding that names no member of the bound UDT is rejected, naming the offender.
#[tokio::test]
async fn binding_to_an_undeclared_udt_member_is_rejected_with_the_offender_named() {
    let (_dir, storage) = seeded();
    let app = build_app(&storage).await;

    let mut body = type_body("fp_motor", &["running"]);
    body["views"][0]["bindings"][0]["udtProperty"] = json!("bNotAMember");
    let (status, error) = call(
        &app,
        "PUT",
        &format!("{}/fp_motor/draft", types_base()),
        body.clone(),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let message = error["error"].as_str().unwrap();
    assert!(
        message.contains("bNotAMember"),
        "error must name the offending property: {message}"
    );
    assert!(
        !storage
            .project_dir(PROJECT)
            .unwrap()
            .join("hmi/faceplates/draft/types.json")
            .exists(),
        "a rejected definition must not be persisted"
    );
}

/// A STRUCT member is what a binding presents. A member without a name, or two with one name,
/// is refused rather than stored, as the workbench marks them before it asks.
#[tokio::test]
async fn a_member_without_a_name_or_with_another_members_name_is_rejected() {
    let (_dir, storage) = seeded();
    let app = build_app(&storage).await;
    let draft = format!("{}/fp_motor/draft", types_base());

    let mut unnamed = type_body("fp_motor", &["running"]);
    unnamed["udt"]["members"]
        .as_array_mut()
        .unwrap()
        .push(json!({"name": "  ", "dataType": "BOOL"}));
    let (status, error) = call(&app, "PUT", &draft, unnamed).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let message = error["error"].as_str().unwrap();
    assert!(
        message.contains("member without a name"),
        "error must say what is wrong: {message}"
    );

    let mut repeated = type_body("fp_motor", &["running"]);
    repeated["udt"]["members"]
        .as_array_mut()
        .unwrap()
        .push(json!({"name": " bRunning", "dataType": "INT"}));
    let (status, error) = call(&app, "PUT", &draft, repeated).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let message = error["error"].as_str().unwrap();
    assert!(
        message.contains("'bRunning' more than once"),
        "error must name the repeated member: {message}"
    );

    assert!(
        !storage
            .project_dir(PROJECT)
            .unwrap()
            .join("hmi/faceplates/draft/types.json")
            .exists(),
        "a rejected definition must not be persisted"
    );
}

/// An instance binding to a key its master does not declare, or to an invalid tag URI, is
/// rejected rather than stored and silently ignored.
#[tokio::test]
async fn instance_bindings_are_validated_against_the_master_and_the_tag_namespace() {
    let (_dir, storage) = seeded();
    let catalog = Arc::new(RwLock::new(TagCatalog::new()));
    let app = build_app_with_catalog(&storage, catalog.clone()).await;
    save_draft(&app, "fp_motor", type_body("fp_motor", &["running"])).await;
    release(&app, "fp_motor").await;

    let (status, error) = call(
        &app,
        "POST",
        &instances_base(),
        json!({
            "name": "P101",
            "typeId": "fp_motor",
            "bindings": [{"faceplateKey": "notDeclared", "tagUri": ""}]
        }),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(error["error"].as_str().unwrap().contains("notDeclared"));

    let (status, error) = call(
        &app,
        "POST",
        &instances_base(),
        json!({
            "name": "P101",
            "typeId": "fp_motor",
            "bindings": [{"faceplateKey": "running", "tagUri": "P101.bRunning"}]
        }),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(error["error"].as_str().unwrap().contains("tagUri"));

    // A well-formed URI naming a tag nobody registered is rejected too: grammar alone would
    // let a binding look configured while pointing at nothing.
    let (status, error) = call(
        &app,
        "POST",
        &instances_base(),
        json!({
            "name": "P101",
            "typeId": "fp_motor",
            "bindings": [{"faceplateKey": "running", "tagUri": "boiler.p999.b_running"}]
        }),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::BAD_REQUEST,
        "an unregistered tag must be rejected: {error}"
    );
    // Machine-readable, per-URI: the designer highlights the specific bindings from this list
    // rather than parsing prose.
    assert_eq!(error["code"], "UNREGISTERED_TAG_URI");
    assert_eq!(
        error["unknownTagUris"],
        json!(["boiler.p999.b_running"]),
        "every offending URI must be listed: {error}"
    );

    // A declared key pointing at a registered tag is accepted.
    register_tag(&catalog, "boiler.p101.b_running").await;
    let (status, created) = call(
        &app,
        "POST",
        &instances_base(),
        json!({
            "name": "P101",
            "typeId": "fp_motor",
            "bindings": [{"faceplateKey": "running", "tagUri": "boiler.p101.b_running"}]
        }),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "valid binding rejected: {created}"
    );
}

/// Every offending URI is reported in one response, and an empty URI is not an offender.
#[tokio::test]
async fn unregistered_tag_uris_are_all_reported_and_empty_means_unassigned() {
    let (_dir, storage) = seeded();
    let app = build_app(&storage).await;
    save_draft(
        &app,
        "fp_motor",
        type_body("fp_motor", &["running", "actualSpeed"]),
    )
    .await;
    release(&app, "fp_motor").await;

    let (status, error) = call(
        &app,
        "POST",
        &instances_base(),
        json!({
            "name": "P101",
            "typeId": "fp_motor",
            "bindings": [
                {"faceplateKey": "running", "tagUri": "boiler.p1.b_running"},
                {"faceplateKey": "actualSpeed", "tagUri": "boiler.p1.r_speed"}
            ]
        }),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(error["code"], "UNREGISTERED_TAG_URI");
    let listed = error["unknownTagUris"].as_array().unwrap();
    assert_eq!(
        listed.len(),
        2,
        "both offenders in one response, not first-failure: {error}"
    );

    // Unassigned (empty) bindings are intentionally allowed - authoring before commissioning.
    let (status, created) = call(
        &app,
        "POST",
        &instances_base(),
        json!({
            "name": "P102",
            "typeId": "fp_motor",
            "bindings": [
                {"faceplateKey": "running", "tagUri": ""},
                {"faceplateKey": "actualSpeed", "tagUri": ""}
            ]
        }),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "empty tagUri is unassigned and must be allowed: {created}"
    );
}

/// The release notification reaches an already-open telemetry stream, which is how an open
/// operator station refreshes without a reload.
#[tokio::test]
async fn release_emits_faceplate_propagated_on_the_telemetry_stream() {
    let (_dir, storage) = seeded();
    let app = build_app(&storage).await;
    save_draft(&app, "fp_motor", type_body("fp_motor", &["running"])).await;

    // The stream must be open (and therefore subscribed) before the release.
    let response = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/v1/telemetry/stream")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let mut events = response.into_body().into_data_stream();

    let (status, _) = release(&app, "fp_motor").await;
    assert_eq!(status, StatusCode::OK);

    let mut seen = String::new();
    let found = tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(chunk) = events.next().await {
            seen.push_str(&String::from_utf8_lossy(&chunk.unwrap()));
            if seen.contains("FACEPLATE_PROPAGATED") {
                return true;
            }
        }
        false
    })
    .await
    .expect("timed out waiting for FACEPLATE_PROPAGATED on the telemetry stream");

    assert!(found, "stream ended without the release event; saw: {seen}");
    assert!(
        seen.contains("\"typeId\":\"fp_motor\"") && seen.contains("\"version\":1"),
        "event must identify the released type and version; saw: {seen}"
    );
}

/// A saved instance changes what every screen that places it draws, so the save is announced
/// on the stream an operator station already holds open, as a release is. A refused save
/// changes nothing and is not announced.
#[tokio::test]
async fn an_instance_save_is_announced_on_the_telemetry_stream_and_a_refused_one_is_not() {
    let (_dir, storage) = seeded();
    let catalog = Arc::new(RwLock::new(TagCatalog::new()));
    let app = build_app_with_catalog(&storage, catalog.clone()).await;
    save_draft(&app, "fp_motor", type_body("fp_motor", &["running"])).await;
    release(&app, "fp_motor").await;
    register_tag(&catalog, "boiler.p101.b_running").await;

    // The stream must be open (and therefore subscribed) before the saves.
    let response = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/v1/telemetry/stream")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let mut stream = response.into_body().into_data_stream();

    let created = place_instance(&app, "P101", "fp_motor").await;
    let id = created["id"].as_str().unwrap().to_string();
    let path = format!("{}/{id}", instances_base());

    // Refused: a key the type does not declare, and a tag nobody registered.
    let (status, _) = call(
        &app,
        "POST",
        &instances_base(),
        json!({
            "name": "P102",
            "typeId": "fp_motor",
            "bindings": [{"faceplateKey": "notDeclared", "tagUri": ""}]
        }),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _) = call(
        &app,
        "PUT",
        &path,
        json!({"bindings": [{"faceplateKey": "running", "tagUri": "boiler.p999.b_running"}]}),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    let (status, saved) = call(
        &app,
        "PUT",
        &path,
        json!({"bindings": [{"faceplateKey": "running", "tagUri": "boiler.p101.b_running"}]}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "a valid save was refused: {saved}");

    // A module sends its events in order: once a later release is on the stream, every save
    // before it is too, and a refused save would have been among them.
    save_draft(&app, "fp_marker", type_body("fp_marker", &["running"])).await;
    release(&app, "fp_marker").await;
    let events = tokio::time::timeout(Duration::from_secs(5), async {
        let mut text = String::new();
        loop {
            let chunk = stream.next().await.expect("stream ended").unwrap();
            text.push_str(&String::from_utf8_lossy(&chunk));
            let events = stream_events(&text);
            if events
                .iter()
                .any(|(name, data)| name == "FACEPLATE_PROPAGATED" && data["typeId"] == "fp_marker")
            {
                return events;
            }
        }
    })
    .await
    .expect("timed out waiting for the later release on the telemetry stream");

    let saves: Vec<&Value> = events
        .iter()
        .filter(|(name, _)| name == "FACEPLATE_INSTANCE_SAVED")
        .map(|(_, data)| data)
        .collect();
    assert_eq!(
        saves.len(),
        2,
        "the create and the accepted save, and nothing for the two refused: {saves:?}"
    );
    for data in saves {
        assert_eq!(
            data["project_id"], PROJECT,
            "the project it was saved in: {data}"
        );
        assert_eq!(
            data["instanceId"],
            id.as_str(),
            "the instance saved: {data}"
        );
        assert!(
            data["atMs"].as_u64().is_some_and(|at| at > 0),
            "when it was saved: {data}"
        );
    }
}

/// The complete events in a telemetry stream's text, as (name, data) pairs.
fn stream_events(text: &str) -> Vec<(String, Value)> {
    text.split("\n\n")
        .filter_map(|block| {
            let name = block.lines().find_map(|l| l.strip_prefix("event: "))?;
            let data = block.lines().find_map(|l| l.strip_prefix("data: "))?;
            Some((name.to_string(), serde_json::from_str(data).ok()?))
        })
        .collect()
}

/// Unknown projects and types are errors, never a plausible empty success.
#[tokio::test]
async fn missing_project_or_type_returns_an_error() {
    let (_dir, storage) = seeded();
    let app = build_app(&storage).await;

    let (status, _) = call(
        &app,
        "GET",
        "/api/v1/projects/no_such_project/hmi/faceplates/types",
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    let (status, _) = call(
        &app,
        "GET",
        &format!("{}/fp_missing", types_base()),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    let (status, _) = call(
        &app,
        "POST",
        &format!("{}/fp_missing/release", types_base()),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    let (status, body) = call(&app, "GET", &types_base(), Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["types"], json!([]), "no fabricated types");
}

/// A type created through the API has no bindings until an author adds them, and the list
/// reports it as draft-only.
#[tokio::test]
async fn created_type_starts_as_draft_only_with_no_invented_bindings() {
    let (_dir, storage) = seeded();
    let app = build_app(&storage).await;

    let (status, created) = call(
        &app,
        "POST",
        &types_base(),
        json!({"name": "Motor", "udt": udt()}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create failed: {created}");
    let id = created["id"].as_str().unwrap();
    assert!(id.starts_with("fp_"));
    for view in created["views"].as_array().unwrap() {
        assert_eq!(view["bindings"], json!([]), "no fabricated bindings");
    }

    let (_, list) = call(&app, "GET", &types_base(), Value::Null).await;
    let summary = &list["types"][0];
    assert_eq!(summary["id"], id);
    assert_eq!(summary["activeVersion"], Value::Null);
    assert_eq!(summary["hasDraft"], true);
    assert_eq!(summary["instanceCount"], 0);
    assert_eq!(summary["udtName"], "FB_Motor_VFD");
}

/// A released type has nothing unreleased until its draft is saved again, the first release
/// included: the list says so, so a workbench offers no release of what is already released.
#[tokio::test]
async fn a_released_type_reads_as_released_until_its_draft_is_saved_again() {
    let (_dir, storage) = seeded();
    let app = build_app(&storage).await;
    let summary = |list: &Value| {
        list["types"]
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["id"] == "fp_motor")
            .cloned()
            .unwrap()
    };
    let list = || async { call(&app, "GET", &types_base(), Value::Null).await.1 };

    save_draft(&app, "fp_motor", type_body("fp_motor", &["running"])).await;
    let before = summary(&list().await);
    assert_eq!(before["activeVersion"], Value::Null);
    assert_eq!(before["hasDraft"], true);

    let (status, first) = release(&app, "fp_motor").await;
    assert_eq!(status, StatusCode::OK, "{first}");
    let released = summary(&list().await);
    assert_eq!(released["activeVersion"], 1);
    assert_eq!(
        released["hasDraft"], false,
        "the first release left the type reading as changed: {released}"
    );

    save_draft(
        &app,
        "fp_motor",
        type_body("fp_motor", &["running", "actualSpeed"]),
    )
    .await;
    assert_eq!(summary(&list().await)["hasDraft"], true);

    let (_, second) = release(&app, "fp_motor").await;
    assert_eq!(second["version"], 2);
    let again = summary(&list().await);
    assert_eq!(again["activeVersion"], 2);
    assert_eq!(again["hasDraft"], false, "{again}");

    // The draft read back carries the version it was released as.
    let (_, draft) = call(
        &app,
        "GET",
        &format!("{}/fp_motor?view=draft", types_base()),
        Value::Null,
    )
    .await;
    assert_eq!(draft["version"], 2);
}

// ---------------------------------------------------------------------------
// Review fixes F2 / F3 / F4
// ---------------------------------------------------------------------------

/// F2a: an instance must not be able to save a binding the version it RENDERS does not declare.
///
/// The draft is ahead of the active master here, so validating against the draft (the old
/// behaviour) accepted a key that the rendered v1 never had.
#[tokio::test]
async fn a_following_instance_cannot_bind_a_draft_only_key_it_would_not_render() {
    let (_dir, storage) = seeded();
    let app = build_app(&storage).await;

    save_draft(&app, "fp_motor", type_body("fp_motor", &["running"])).await;
    release(&app, "fp_motor").await;
    // Draft gains a key the released v1 does not have.
    save_draft(
        &app,
        "fp_motor",
        type_body("fp_motor", &["running", "actualSpeed"]),
    )
    .await;

    let (status, error) = call(
        &app,
        "POST",
        &instances_base(),
        json!({
            "name": "P101",
            "typeId": "fp_motor",
            "bindings": [{"faceplateKey": "actualSpeed", "tagUri": ""}]
        }),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::BAD_REQUEST,
        "a following instance renders v1, which does not declare actualSpeed: {error}"
    );
    assert!(error["error"].as_str().unwrap().contains("actualSpeed"));

    // After release, the same binding is valid because the instance now renders v2.
    release(&app, "fp_motor").await;
    let (status, created) = call(
        &app,
        "POST",
        &instances_base(),
        json!({
            "name": "P101",
            "typeId": "fp_motor",
            "bindings": [{"faceplateKey": "actualSpeed", "tagUri": ""}]
        }),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "after release the key is declared by the rendered master: {created}"
    );
}

/// F2b: a frozen instance stays editable against its own version after the active master drops
/// a key it declares.
#[tokio::test]
async fn a_frozen_instance_stays_editable_against_its_pinned_version() {
    let (_dir, storage) = seeded();
    let app = build_app(&storage).await;

    save_draft(
        &app,
        "fp_motor",
        type_body("fp_motor", &["running", "actualSpeed"]),
    )
    .await;
    release(&app, "fp_motor").await; // v1 declares running + actualSpeed

    let frozen = place_instance(&app, "P102", "fp_motor").await;
    let frozen_id = frozen["id"].as_str().unwrap();
    let (status, _) = call(
        &app,
        "PUT",
        &format!("{}/{}", instances_base(), frozen_id),
        json!({"typeVersion": 1}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // v2 drops actualSpeed, so the active master no longer declares the frozen key.
    save_draft(&app, "fp_motor", type_body("fp_motor", &["running"])).await;
    release(&app, "fp_motor").await;

    // The frozen instance renders v1, which does declare actualSpeed, so editing it is legal.
    let (status, updated) = call(
        &app,
        "PUT",
        &format!("{}/{}", instances_base(), frozen_id),
        json!({"bindings": [
            {"faceplateKey": "running", "tagUri": ""},
            {"faceplateKey": "actualSpeed", "tagUri": ""}
        ]}),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "a frozen instance must stay editable against the version it renders: {updated}"
    );

    // And it still renders v1 with no false "not declared" warning.
    let resolved = resolved(&app).await;
    let inst = resolved.iter().find(|i| i["id"] == frozen_id).unwrap();
    assert_eq!(inst["resolvedVersion"], 1);
    assert_eq!(view_keys(inst).len(), 2);
    let not_declared: Vec<&str> = inst["warnings"]
        .as_array()
        .unwrap()
        .iter()
        .map(|w| w.as_str().unwrap())
        .filter(|w| w.contains("is not declared by master"))
        .collect();
    assert!(
        not_declared.is_empty(),
        "no spurious undeclared warning expected: {not_declared:?}"
    );
}

/// F3: the production read path does not render an unreleased type's draft; it reports the
/// shortfall. Only an explicit `stage=draft` returns the draft.
#[tokio::test]
async fn active_stage_refuses_to_render_an_unreleased_draft() {
    let (_dir, storage) = seeded();
    let app = build_app(&storage).await;

    save_draft(&app, "fp_motor", type_body("fp_motor", &["running"])).await;
    // Instance placed against a draft-only type (allowed: designers must build before release).
    let created = call(
        &app,
        "POST",
        &instances_base(),
        json!({"name": "P101", "typeId": "fp_motor", "bindings": []}),
    )
    .await;
    assert_eq!(created.0, StatusCode::CREATED);

    // Default (production) read: no master data, and it says why.
    let (_, body) = call(&app, "GET", &instances_base(), Value::Null).await;
    let inst = &body["instances"][0];
    assert_eq!(inst["udt"], Value::Null, "must not render the draft");
    assert_eq!(inst["views"], Value::Null, "must not render the draft");
    assert_eq!(inst["resolvedVersion"], Value::Null);
    let warning = inst["warnings"][0].as_str().unwrap();
    assert!(
        warning.contains("never been released") && warning.contains("stage=draft"),
        "warning must explain the refusal and the remedy: {warning}"
    );

    // The designer asks explicitly and gets the draft, labelled as unreleased.
    let (_, draft_body) = call(
        &app,
        "GET",
        &format!("{}?stage=draft", instances_base()),
        Value::Null,
    )
    .await;
    let draft_inst = &draft_body["instances"][0];
    assert!(!draft_inst["views"].is_null(), "stage=draft must render");
    assert_eq!(draft_inst["resolvedVersion"], 0);
    assert!(draft_inst["warnings"][0]
        .as_str()
        .unwrap()
        .contains("not released"));

    // An unknown stage is an error, not a silent default.
    let (status, _) = call(
        &app,
        "GET",
        &format!("{}?stage=production", instances_base()),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
}

/// F4: a frozen instance whose pinned version is no longer retained reports missing master data
/// explicitly rather than substituting a definition.
#[tokio::test]
async fn a_frozen_version_missing_from_history_reports_master_data_unavailable() {
    let (_dir, storage) = seeded();
    let app = build_app(&storage).await;

    save_draft(&app, "fp_motor", type_body("fp_motor", &["running"])).await;
    release(&app, "fp_motor").await; // v1
    let frozen = place_instance(&app, "P102", "fp_motor").await;
    let frozen_id = frozen["id"].as_str().unwrap();
    call(
        &app,
        "PUT",
        &format!("{}/{}", instances_base(), frozen_id),
        json!({"typeVersion": 1}),
    )
    .await;

    // Simulate history loss: v1 is no longer retained in the active store.
    let active_path = storage
        .project_dir(PROJECT)
        .unwrap()
        .join("hmi/faceplates/active/types.json");
    let bytes = std::fs::read(&active_path).unwrap();
    let mut versions: Vec<Value> = serde_json::from_slice(&bytes).unwrap();
    versions.clear();
    std::fs::write(&active_path, serde_json::to_vec(&versions).unwrap()).unwrap();

    for stage in ["active", "draft"] {
        let (status, body) = call(
            &app,
            "GET",
            &format!("{}?stage={stage}", instances_base()),
            Value::Null,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let inst = &body["instances"][0];
        assert_eq!(inst["udt"], Value::Null, "stage={stage}: no substitute UDT");
        assert_eq!(
            inst["views"],
            Value::Null,
            "stage={stage}: no substitute views"
        );
        assert_eq!(
            inst["resolvedVersion"],
            Value::Null,
            "stage={stage}: no invented version"
        );
        assert!(inst["frozen"].as_bool().unwrap());
        let warnings: Vec<&str> = inst["warnings"]
            .as_array()
            .unwrap()
            .iter()
            .map(|w| w.as_str().unwrap())
            .collect();
        assert!(
            warnings
                .iter()
                .any(|w| w.contains("v1 is missing") && w.contains("master data unavailable")),
            "stage={stage}: must name the missing version: {warnings:?}"
        );
    }
}

#[tokio::test]
async fn compiler_snapshots_the_pinned_and_following_faceplate_views() {
    let (_dir, storage) = seeded();
    let app = build_app(&storage).await;
    let screens = format!("/api/v1/projects/{PROJECT}/hmi/screens");
    let (_, created) = call(&app, "POST", &screens, json!({"name":"Pumps"})).await;
    let path = format!("{screens}/{}", created["id"].as_str().unwrap());
    let compile = format!("{path}/compile");
    assert_eq!(
        save_draft(&app, "motor", type_body("motor", &["running"])).await,
        StatusCode::NO_CONTENT
    );
    assert_eq!(release(&app, "motor").await.0, StatusCode::OK);
    let pinned = place_instance(&app, "P101", "motor").await;
    let follows = place_instance(&app, "P102", "motor").await;
    let pin = format!("{}/{}", instances_base(), pinned["id"].as_str().unwrap());
    assert!(call(&app, "PUT", &pin, json!({"typeVersion":1}))
        .await
        .0
        .is_success());
    let element = |instance: &Value, x: u16| {
        json!({
            "type":"faceplate","id":instance["name"],"instance":instance["id"],"view":"PID_SYMBOL",
            "x":x,"y":0,"width":240,"height":144
        })
    };
    let canvas = json!({"components":[element(&pinned,0),element(&follows,240)]});
    assert_eq!(
        call(&app, "PUT", &format!("{path}/draft"), canvas).await.0,
        StatusCode::NO_CONTENT
    );
    let (status, first) = call(&app, "POST", &compile, json!({"view":"draft"})).await;
    assert_eq!(status, StatusCode::OK, "{first}");
    assert_eq!(first["faceplates"], 2);
    assert_eq!(first["fields"], 2);
    assert_eq!(
        save_draft(
            &app,
            "motor",
            type_body("motor", &["running", "actualSpeed"])
        )
        .await,
        StatusCode::NO_CONTENT
    );
    // A type draft cannot silently change a placed view.
    assert_eq!(
        call(&app, "POST", &compile, json!({"view":"draft"}))
            .await
            .1,
        first
    );
    assert_eq!(release(&app, "motor").await.0, StatusCode::OK);
    let (_, next) = call(&app, "POST", &compile, json!({"view":"draft"})).await;
    assert_eq!(next["fields"], 3);
    assert_eq!(next["unbound"], 3);
    assert_ne!(first["artifact_b64"], next["artifact_b64"]);
}
