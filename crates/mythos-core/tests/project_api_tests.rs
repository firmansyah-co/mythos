//! Project routes that a client depends on to tell which project the controller is running.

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
use serde_json::{json, Value};
use std::sync::Arc;
use tokio::sync::RwLock;
use tower::ServiceExt;

async fn get_json(router: &Router, path: &str) -> (StatusCode, Value) {
    let response = router
        .clone()
        .oneshot(Request::builder().uri(path).body(Body::empty()).unwrap())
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
async fn the_active_project_is_null_until_one_is_activated_and_then_names_it() {
    let dir = tempfile::tempdir().unwrap();
    let storage = Arc::new(ControllerStorage::new(dir.path()).unwrap());
    storage
        .create_project(&ProjectConfig::new("plant_a", "Plant A"))
        .unwrap();
    storage
        .create_project(&ProjectConfig::new("plant_b", "Plant B"))
        .unwrap();

    let state = ApiState::<mythos_pal::MemoryShm>::new(
        Arc::clone(&storage),
        Arc::new(RwLock::new(TagCatalog::new())),
        None,
    );
    let router = create_router(state);

    // Two projects exist and neither runs: the answer is null, not the first one found.
    let (status, body) = get_json(&router, "/api/v1/projects/active").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, json!({ "project_id": null }));

    storage.activate_project("plant_b").unwrap();
    let (_, body) = get_json(&router, "/api/v1/projects/active").await;
    assert_eq!(body, json!({ "project_id": "plant_b" }));

    // The literal segment is not swallowed by the `:id` route, and a real id still resolves.
    let (status, body) = get_json(&router, "/api/v1/projects/plant_a").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["name"], "Plant A");
}

fn server(projects: &[(&str, &str)]) -> (tempfile::TempDir, Arc<ControllerStorage>, Router) {
    let dir = tempfile::tempdir().unwrap();
    let storage = Arc::new(ControllerStorage::new(dir.path()).unwrap());
    for (id, name) in projects {
        storage
            .create_project(&ProjectConfig::new(*id, *name))
            .unwrap();
    }
    let state = ApiState::<mythos_pal::MemoryShm>::new(
        Arc::clone(&storage),
        Arc::new(RwLock::new(TagCatalog::new())),
        None,
    );
    (dir, storage, create_router(state))
}

async fn send_json(
    router: &Router,
    method: &str,
    path: &str,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut request = Request::builder().method(method).uri(path);
    let body = match body {
        Some(json) => {
            request = request.header(header::CONTENT_TYPE, "application/json");
            Body::from(serde_json::to_vec(&json).unwrap())
        }
        None => Body::empty(),
    };
    let response = router
        .clone()
        .oneshot(request.body(body).unwrap())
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
async fn a_project_answers_the_directory_it_is_stored_as_however_it_is_asked() {
    let (dir, _storage, router) = server(&[("plant_a", "Plant A")]);
    let stored = std::fs::read(dir.path().join("plant_a").join("project.active.json")).unwrap();

    for asked in ["plant_a", "Plant_A", "PLANT_A"] {
        let (status, body) = get_json(&router, &format!("/api/v1/projects/{asked}")).await;
        assert_eq!(status, StatusCode::OK, "{asked}: {body}");
        assert_eq!(body["project_id"], "plant_a", "{asked}: {body}");
        assert_eq!(
            body["id"], "plant_a",
            "the stored config, unchanged: {body}"
        );
        assert_eq!(body["name"], "Plant A");
        assert!(body.get("id_problem").is_none(), "{body}");
    }
    let (status, _) = get_json(&router, "/api/v1/projects/plant_b").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(
        std::fs::read(dir.path().join("plant_a").join("project.active.json")).unwrap(),
        stored
    );
}

#[tokio::test]
async fn a_copied_folder_is_reported_by_its_directory_and_never_renamed_or_rewritten() {
    let (dir, _storage, router) = server(&[("plant_a", "Plant A")]);
    // A copy of plant_a's folder: its file still says id plant_a.
    let copy = dir.path().join("plant_copy");
    std::fs::create_dir(&copy).unwrap();
    let file = std::fs::read(dir.path().join("plant_a").join("project.active.json")).unwrap();
    std::fs::write(copy.join("project.active.json"), &file).unwrap();

    let (status, body) = get_json(&router, "/api/v1/projects/plant_copy").await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["project_id"], "plant_copy", "{body}");
    assert_eq!(body["id"], "plant_a", "the file's words, as stored: {body}");
    assert_eq!(
        body["id_problem"],
        "the project file says id 'plant_a', but the project is stored as 'plant_copy' and is \
         addressed by that"
    );
    assert_eq!(
        std::fs::read(copy.join("project.active.json")).unwrap(),
        file,
        "never rewritten"
    );
    let (_, list) = get_json(&router, "/api/v1/projects").await;
    assert_eq!(list, json!(["plant_a", "plant_copy"]), "never renamed");

    // It is addressed by its directory: activating it names the directory.
    let (status, body) = send_json(
        &router,
        "POST",
        "/api/v1/projects/plant_copy/activate",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["project_id"], "plant_copy");
}

#[tokio::test]
async fn activation_in_another_case_writes_and_answers_the_directory_name() {
    let (dir, _storage, router) = server(&[("plant_a", "Plant A"), ("plant_b", "Plant B")]);

    let (status, body) =
        send_json(&router, "POST", "/api/v1/projects/PLANT_B/activate", None).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(
        body,
        json!({"status": "activated", "project_id": "plant_b"})
    );
    assert_eq!(
        std::fs::read_to_string(dir.path().join("active")).unwrap(),
        "plant_b"
    );
    let (_, body) = get_json(&router, "/api/v1/projects/active").await;
    assert_eq!(body, json!({ "project_id": "plant_b" }));

    // A marker an earlier version wrote as spelled is answered by the directory name.
    std::fs::write(dir.path().join("active"), "Plant_A").unwrap();
    let (_, body) = get_json(&router, "/api/v1/projects/active").await;
    assert_eq!(body, json!({ "project_id": "plant_a" }));

    let (status, body) =
        send_json(&router, "POST", "/api/v1/projects/plant_c/activate", None).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body}");
}

#[tokio::test]
async fn an_io_save_not_put_in_force_says_why() {
    let (_dir, storage, router) = server(&[("plant_a", "Plant A"), ("plant_b", "Plant B")]);
    let config = json!({"connections": []});

    let (status, body) = send_json(
        &router,
        "PUT",
        "/api/v1/projects/plant_a/io",
        Some(config.clone()),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["applied"], false);
    assert_eq!(
        body["why_not_applied"],
        "no project is active on this controller, so what was saved is not put in force until \
         'plant_a' is activated"
    );

    storage.activate_project("plant_a").unwrap();
    let (_, body) = send_json(
        &router,
        "PUT",
        "/api/v1/projects/Plant_B/io",
        Some(config.clone()),
    )
    .await;
    assert_eq!(body["applied"], false);
    assert_eq!(
        body["why_not_applied"],
        "the controller runs project 'plant_a', not 'plant_b', so what was saved is not put in \
         force until 'plant_b' is activated"
    );

    // The active project in another case is the active project: what stops it here is only
    // that this server has no field I/O manager.
    let (_, body) = send_json(&router, "PUT", "/api/v1/projects/PLANT_A/io", Some(config)).await;
    assert_eq!(body["applied"], false);
    assert_eq!(
        body["why_not_applied"],
        "this server has no field I/O manager, so what was saved is not put in force"
    );
}

#[tokio::test]
async fn a_slice_asked_in_another_case_of_the_active_project_says_it_is_active() {
    let (_dir, storage, router) = server(&[("plant_a", "Plant A"), ("plant_b", "Plant B")]);
    storage.activate_project("plant_a").unwrap();

    let (status, body) = get_json(&router, "/api/v1/slices/PLANT_A").await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["active"], true, "{body}");
    let (status, body) = get_json(&router, "/api/v1/slices/plant_b").await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["active"], false, "{body}");
}

#[tokio::test]
async fn a_plant_asked_in_another_case_of_the_active_project_compares_as_running_here() {
    let (_dir, storage, router) = server(&[("plant_a", "Plant A"), ("plant_b", "Plant B")]);
    storage.activate_project("plant_a").unwrap();

    let (status, body) = get_json(
        &router,
        "/api/v1/projects/PLANT_A/plant/devices/this/compare",
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["state"], "same", "{body}");
    let (_, body) = get_json(
        &router,
        "/api/v1/projects/plant_b/plant/devices/this/compare",
    )
    .await;
    assert_eq!(body["state"], "not_running", "{body}");
}

#[tokio::test]
async fn a_plant_change_to_a_project_that_does_not_exist_makes_no_directory() {
    let (dir, _storage, router) = server(&[("plant_a", "Plant A")]);
    let (status, body) = send_json(
        &router,
        "PUT",
        "/api/v1/projects/ghost/plant/devices/this",
        Some(json!({ "name": "Renamed" })),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body}");
    let (status, body) = send_json(
        &router,
        "DELETE",
        "/api/v1/projects/ghost/plant/devices/this",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body}");
    assert!(
        !dir.path().join("ghost").exists(),
        "a plant file was written into a project that does not exist"
    );
}

#[tokio::test]
async fn every_plant_route_answers_404_for_a_project_that_is_not_stored() {
    let (dir, _storage, router) = server(&[("plant_a", "Plant A")]);
    // The plant of a project not stored is not a plant of one device: there is no project.
    for (method, path, body) in [
        ("GET", "/api/v1/projects/ghost/plant", None),
        (
            "PUT",
            "/api/v1/projects/ghost/plant/devices/edge1",
            Some(json!({ "name": "Edge 1" })),
        ),
        ("DELETE", "/api/v1/projects/ghost/plant/devices/this", None),
        (
            "GET",
            "/api/v1/projects/ghost/plant/devices/this/compare",
            None,
        ),
        (
            "POST",
            "/api/v1/projects/ghost/plant/devices/this/download",
            Some(json!({ "confirm": true })),
        ),
        (
            "POST",
            "/api/v1/projects/ghost/plant/download",
            Some(json!({ "confirm": true })),
        ),
    ] {
        let (status, answer) = send_json(&router, method, path, body).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{method} {path}: {answer}");
        assert_eq!(
            answer,
            json!({ "error": "there is no project 'ghost'" }),
            "{method} {path}"
        );
    }
    assert_eq!(
        root_entries(dir.path()),
        std::collections::BTreeSet::from(["plant_a".to_string()]),
        "nothing was made"
    );
}

/// Every entry directly under `dir`, by name.
fn root_entries(dir: &std::path::Path) -> std::collections::BTreeSet<String> {
    std::fs::read_dir(dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect()
}

#[tokio::test]
async fn a_device_whose_id_differs_only_in_case_from_one_of_the_plant_is_refused() {
    let (dir, _storage, router) = server(&[("plant_a", "Plant A")]);
    let (status, body) = send_json(
        &router,
        "PUT",
        "/api/v1/projects/plant_a/plant/devices/edge1",
        Some(json!({ "name": "Edge 1" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let before = root_entries(dir.path());
    let plant_file = std::fs::read(dir.path().join("plant_a/plant.json")).unwrap();

    let (status, body) = send_json(
        &router,
        "PUT",
        "/api/v1/projects/plant_a/plant/devices/EDGE1",
        Some(json!({ "name": "Edge 1 again" })),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{body}");
    assert_eq!(
        body["error"],
        "'EDGE1' differs only in letter case from device 'edge1' of this plant: device ids \
         that differ only in case are one id, so this device is not added"
    );
    assert_eq!(root_entries(dir.path()), before);
    assert_eq!(
        std::fs::read(dir.path().join("plant_a/plant.json")).unwrap(),
        plant_file,
        "the plant is unchanged"
    );
}

/// A plant file as written by hand (or by an earlier version).
fn plant_file(dir: &std::path::Path, plant: &str, devices: Value) {
    std::fs::write(
        dir.join(plant).join("plant.json"),
        serde_json::to_vec(&json!({ "devices": devices })).unwrap(),
    )
    .unwrap();
}

#[tokio::test]
async fn a_device_whose_project_is_another_devices_project_is_refused() {
    let (dir, _storage, router) =
        server(&[("plant_a", "Plant A"), ("plant_a--bar", "Plant A — Foo")]);
    plant_file(
        dir.path(),
        "plant_a",
        json!([{ "id": "foo", "name": "Foo", "project": "plant_a--bar", "node": null }]),
    );
    let (status, body) = send_json(
        &router,
        "PUT",
        "/api/v1/projects/plant_a/plant/devices/bar",
        Some(json!({ "name": "Bar" })),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{body}");
    assert_eq!(
        body["error"],
        "device 'bar' would hold project 'plant_a--bar', which is the project of device 'foo' \
         of this plant: two devices with one project would download one program to two \
         controllers, so this device is not added"
    );
}

#[tokio::test]
async fn a_plant_already_holding_two_devices_of_one_project_reports_them_and_downloads_neither() {
    let (dir, _storage, router) = server(&[
        ("plant_a", "Plant A"),
        ("plant_a--edge1", "Plant A — Edge 1"),
    ]);
    // Two devices whose projects differ only in case: one directory.
    let devices = json!([
        { "id": "edge1", "name": "Edge 1", "project": "plant_a--edge1", "node": null },
        { "id": "EDGE1", "name": "Edge 1 twin", "project": "plant_a--EDGE1", "node": null },
    ]);
    plant_file(dir.path(), "plant_a", devices);
    let stored = std::fs::read(dir.path().join("plant_a/plant.json")).unwrap();
    let before = root_entries(dir.path());

    let (status, body) = get_json(&router, "/api/v1/projects/plant_a/plant").await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let words = "devices 'edge1' and 'EDGE1' of this plant hold one project, 'plant_a--edge1': \
                 they would download one program to two controllers, so neither is downloaded \
                 until one of them is removed from the plant (nothing was renamed or deleted)";
    assert_eq!(body["problems"], json!([words]), "{body}");
    assert_eq!(body["devices"].as_array().unwrap().len(), 2, "{body}");

    for device in ["edge1", "EDGE1"] {
        let (status, body) = send_json(
            &router,
            "POST",
            &format!("/api/v1/projects/plant_a/plant/devices/{device}/download"),
            Some(json!({ "confirm": true })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_GATEWAY, "{device}: {body}");
        assert_eq!(body["state"], "refused", "{device}: {body}");
        assert_eq!(body["error"], words, "{device}: {body}");
    }
    assert_eq!(
        std::fs::read(dir.path().join("plant_a/plant.json")).unwrap(),
        stored,
        "nothing rewritten"
    );
    assert_eq!(
        root_entries(dir.path()),
        before,
        "nothing renamed or deleted"
    );
}

#[tokio::test]
async fn plant_and_slice_routes_store_and_answer_the_directory_name_not_the_requests_spelling() {
    let (dir, storage, router) = server(&[("plant_a", "Plant A")]);

    let (status, body) = get_json(&router, "/api/v1/projects/PLANT_A/plant").await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["devices"][0]["project"], "plant_a", "{body}");

    let (status, body) = send_json(
        &router,
        "PUT",
        "/api/v1/projects/PLANT_A/plant/devices/edge1",
        Some(json!({ "name": "Edge 1" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["project"], "plant_a--edge1", "{body}");
    assert_eq!(
        root_entries(dir.path()),
        ["plant_a", "plant_a--edge1"]
            .map(str::to_string)
            .into_iter()
            .collect(),
        "no directory spelled as the request"
    );
    let stored: Value =
        serde_json::from_slice(&std::fs::read(dir.path().join("plant_a/plant.json")).unwrap())
            .unwrap();
    let projects: Vec<&str> = stored["devices"]
        .as_array()
        .unwrap()
        .iter()
        .map(|d| d["project"].as_str().unwrap())
        .collect();
    assert_eq!(projects, ["plant_a", "plant_a--edge1"], "{stored}");

    let (status, body) = get_json(&router, "/api/v1/slices/PLANT_A--EDGE1").await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["project"], "plant_a--edge1", "{body}");

    // A slice put by another spelling is installed as, run as and answered by the directory.
    let slice = mythos_core::plant::pack(&storage, "plant_a").unwrap();
    let (status, body) = send_json(
        &router,
        "PUT",
        "/api/v1/slices/PLANT_A",
        Some(json!({ "slice": slice, "confirm": true })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["project"], "plant_a", "{body}");
    assert_eq!(
        std::fs::read_to_string(dir.path().join("active")).unwrap(),
        "plant_a"
    );
}

#[tokio::test]
async fn a_slice_whose_file_says_another_id_is_installed_and_the_answer_says_so() {
    let (dir, storage, router) = server(&[("plant_x", "Plant X")]);
    let slice = mythos_core::plant::pack(&storage, "plant_x").unwrap();
    let words = "the project file says id 'plant_x', but the project is stored as 'plant_y' \
                 and is addressed by that";

    // Installed as the name it was sent under, as a folder copied in is kept: the directory
    // name is the id, and the file is neither refused nor rewritten.
    let (status, body) = send_json(
        &router,
        "PUT",
        "/api/v1/slices/plant_y",
        Some(json!({ "slice": slice, "confirm": true })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["project"], "plant_y", "{body}");
    assert_eq!(body["id_problem"], words, "{body}");
    assert_eq!(
        std::fs::read(dir.path().join("plant_y").join("project.active.json")).unwrap(),
        std::fs::read(dir.path().join("plant_x").join("project.active.json")).unwrap(),
        "the file is installed as it was sent"
    );
    let (status, project) = get_json(&router, "/api/v1/projects/plant_y").await;
    assert_eq!(status, StatusCode::OK, "{project}");
    assert_eq!(project["id_problem"], body["id_problem"], "{project}");

    // Its one device downloaded to this node says it too. This server has no I/O manager, so
    // nothing of it runs: installed and active, never done.
    let (status, done) = send_json(
        &router,
        "POST",
        "/api/v1/projects/plant_y/plant/devices/this/download",
        Some(json!({ "confirm": true })),
    )
    .await;
    assert_ne!(status, StatusCode::OK, "{done}");
    assert_eq!(done["state"], "not_in_force", "{done}");
    assert_eq!(
        done["why_not_in_force"],
        "this server has no field I/O manager, so nothing of the project is put in force",
        "{done}"
    );
    assert_eq!(done["id_problem"], words, "{done}");

    // A slice whose file says the name it is installed as has none.
    let (status, body) = send_json(
        &router,
        "PUT",
        "/api/v1/slices/plant_x",
        Some(json!({ "slice": slice, "confirm": true })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(body.get("id_problem").is_none(), "{body}");
}

/// Two directories differing only in case, made by hand as on Linux before the rule; `None`
/// where the filesystem folds case and cannot hold them.
fn twins() -> Option<(tempfile::TempDir, Arc<ControllerStorage>, Router)> {
    let (dir, storage, router) = server(&[]);
    let probe = dir.path().join("case_probe");
    std::fs::create_dir(&probe).unwrap();
    let folds = dir.path().join("CASE_PROBE").exists();
    std::fs::remove_dir(&probe).unwrap();
    if folds {
        return None;
    }
    for name in ["Plant", "plant"] {
        let pdir = dir.path().join(name);
        std::fs::create_dir(&pdir).unwrap();
        std::fs::write(
            pdir.join("project.active.json"),
            serde_json::to_vec(&ProjectConfig::new(name, name)).unwrap(),
        )
        .unwrap();
    }
    Some((dir, storage, router))
}

#[tokio::test]
async fn an_ambiguous_id_is_one_answer_on_every_project_route() {
    let Some((dir, _storage, router)) = twins() else {
        println!(
            "SKIPPED: this filesystem folds letter case, so two directories differing only in \
             case cannot exist here"
        );
        return;
    };
    let before = root_entries(dir.path());
    let words = "no project is stored as 'PLANT' exactly, and 2 are stored under it in other \
                 letter case: 'Plant', 'plant'; project ids that differ only in case are one id, \
                 so name one of these exactly";
    let config = json!({ "connections": [] });
    for (method, uri, body) in [
        ("GET", "/api/v1/projects/PLANT", None),
        ("POST", "/api/v1/projects/PLANT/activate", None),
        ("GET", "/api/v1/projects/PLANT/io", None),
        ("PUT", "/api/v1/projects/PLANT/io", Some(config)),
        ("GET", "/api/v1/projects/PLANT/runtimes", None),
        ("GET", "/api/v1/projects/PLANT/datatypes", None),
        ("GET", "/api/v1/projects/PLANT/hmi/screens", None),
        ("GET", "/api/v1/projects/PLANT/plant", None),
        (
            "PUT",
            "/api/v1/projects/PLANT/plant/devices/edge1",
            Some(json!({ "name": "Edge 1" })),
        ),
        ("DELETE", "/api/v1/projects/PLANT/plant/devices/this", None),
        (
            "GET",
            "/api/v1/projects/PLANT/plant/devices/this/compare",
            None,
        ),
        (
            "POST",
            "/api/v1/projects/PLANT/plant/devices/this/download",
            Some(json!({ "confirm": true })),
        ),
        (
            "POST",
            "/api/v1/projects/PLANT/plant/download",
            Some(json!({ "confirm": true })),
        ),
        ("GET", "/api/v1/slices/PLANT", None),
        (
            "PUT",
            "/api/v1/slices/PLANT",
            Some(json!({ "slice": { "files": [], "hash": "" }, "confirm": true })),
        ),
    ] {
        let (status, answer) = send_json(&router, method, uri, body).await;
        assert_eq!(status, StatusCode::CONFLICT, "{method} {uri}: {answer}");
        assert_eq!(answer["error"], words, "{method} {uri}");
    }
    assert_eq!(root_entries(dir.path()), before, "nothing made or renamed");
}

#[tokio::test]
async fn a_save_says_no_project_runs_when_the_marker_names_one_not_stored() {
    let (dir, _storage, router) = server(&[("plant_a", "Plant A")]);
    std::fs::write(dir.path().join("active"), "gone").unwrap();
    let (status, body) = send_json(
        &router,
        "PUT",
        "/api/v1/projects/plant_a/io",
        Some(json!({ "connections": [] })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["applied"], false);
    assert_eq!(
        body["why_not_applied"],
        "the active-project marker names project 'gone', which is not stored on this \
         controller, so no project runs; what was saved is not put in force until 'plant_a' \
         is activated"
    );
}

#[tokio::test]
async fn a_save_says_the_marker_is_ambiguous_when_it_matches_two_projects_only_by_case() {
    let Some((dir, storage, router)) = twins() else {
        println!(
            "SKIPPED: this filesystem folds letter case, so two directories differing only in \
             case cannot exist here"
        );
        return;
    };
    storage
        .create_project(&ProjectConfig::new("plant_a", "Plant A"))
        .unwrap();
    std::fs::write(dir.path().join("active"), "PLANT").unwrap();
    let (status, body) = send_json(
        &router,
        "PUT",
        "/api/v1/projects/plant_a/io",
        Some(json!({ "connections": [] })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["applied"], false);
    assert_eq!(
        body["why_not_applied"],
        "the active-project marker names 'PLANT', which matches 'Plant', 'plant' only by letter \
         case, so no project runs; what was saved is not put in force until 'plant_a' is \
         activated"
    );
}

// ---- A plant's file is read, checked and written as one step ----

/// Two device changes of one plant at once, released together by a barrier: whether each
/// succeeded, and the device ids `plant.json` holds after. `kept` projects are stored before,
/// as the project of a device removed from the plant is kept.
fn race_devices(a: &str, b: &str, kept: &[&str]) -> (Vec<bool>, Vec<String>) {
    let dir = tempfile::tempdir().unwrap();
    let storage = Arc::new(ControllerStorage::new(dir.path()).unwrap());
    for id in std::iter::once(&"plant_a").chain(kept) {
        storage
            .create_project(&ProjectConfig::new(*id, "Plant A"))
            .unwrap();
    }
    let barrier = Arc::new(std::sync::Barrier::new(2));
    let handles: Vec<_> = [a.to_string(), b.to_string()]
        .into_iter()
        .map(|device| {
            let storage = Arc::clone(&storage);
            let barrier = Arc::clone(&barrier);
            std::thread::spawn(move || {
                barrier.wait();
                mythos_core::plant::set_device(
                    &storage,
                    "plant_a",
                    Some("me"),
                    &device,
                    "Edge",
                    None,
                )
                .is_ok()
            })
        })
        .collect();
    let succeeded = handles.into_iter().map(|h| h.join().unwrap()).collect();
    let (plant, implicit) = mythos_core::plant::read(&storage, "plant_a", Some("me")).unwrap();
    assert!(!implicit);
    (succeeded, plant.devices.into_iter().map(|d| d.id).collect())
}

#[test]
fn of_two_devices_added_at_once_both_are_kept() {
    for round in 0..200 {
        let (succeeded, devices) = race_devices("edge1", "edge2", &[]);
        assert_eq!(succeeded, vec![true, true], "round {round}");
        let mut devices = devices;
        devices.sort();
        assert_eq!(devices, vec!["edge1", "edge2", "this"], "round {round}");
    }
}

#[test]
fn of_two_devices_added_at_once_differing_only_in_case_exactly_one_is_added() {
    for round in 0..200 {
        // Both would hold the project kept from a device `edge1` removed before.
        let (succeeded, devices) = race_devices("Edge1", "edge1", &["plant_a--edge1"]);
        assert_eq!(
            succeeded.iter().filter(|ok| **ok).count(),
            1,
            "round {round}: {devices:?}"
        );
        assert_eq!(devices.len(), 2, "round {round}: {devices:?}");
    }
}

// ---- A node whose id is not known ----

/// A server with no node identity (a server built without one; in production a `node.json`
/// holding an empty id): its own id is not known, so it is said as `null`, never as an empty
/// string, and an empty node id never equals it: no device is assigned to this node by it.
#[tokio::test]
async fn an_unknown_node_id_is_null_and_never_equals_an_empty_one() {
    let (dir, _storage, router) = server(&[("plant_a", "Plant A")]);

    let (status, plant) = get_json(&router, "/api/v1/projects/plant_a/plant").await;
    assert_eq!(status, StatusCode::OK, "{plant}");
    assert_eq!(
        plant["devices"][0]["node"],
        json!({ "id": null, "name": null, "this": true }),
        "{plant}"
    );
    // The implicit device is this controller whatever its id: downloaded here.
    let (_, here) = send_json(
        &router,
        "POST",
        "/api/v1/projects/plant_a/plant/devices/this/download",
        Some(json!({ "confirm": true })),
    )
    .await;
    assert_eq!(here["node"], "this", "{here}");
    assert_eq!(here["state"], "not_in_force", "{here}");

    // An empty node id is not this node's.
    let (status, refused) = send_json(
        &router,
        "PUT",
        "/api/v1/projects/plant_a/plant/devices/edge1",
        Some(json!({ "name": "Edge 1", "node": "" })),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{refused}");
    assert!(
        !dir.path().join("plant_a").join("plant.json").exists(),
        "nothing was added"
    );

    // A plant file naming an empty node: not this node, so not downloaded here or compared as
    // running here.
    plant_file(
        dir.path(),
        "plant_a",
        json!([{ "id": "edge1", "name": "Edge 1", "project": "plant_a", "node": "" }]),
    );
    let (_, plant) = get_json(&router, "/api/v1/projects/plant_a/plant").await;
    assert_eq!(plant["devices"][0]["node"]["this"], Value::Null, "{plant}");
    assert_eq!(plant["devices"][0]["node"]["paired"], false, "{plant}");
    let (_, compared) = get_json(
        &router,
        "/api/v1/projects/plant_a/plant/devices/edge1/compare",
    )
    .await;
    assert_eq!(compared["state"], "not_assigned", "{compared}");
    let (status, download) = send_json(
        &router,
        "POST",
        "/api/v1/projects/plant_a/plant/devices/edge1/download",
        Some(json!({ "confirm": true })),
    )
    .await;
    assert_ne!(status, StatusCode::OK, "{download}");
    assert_eq!(download["state"], "refused", "{download}");
}

// ---- What a paired node answers for a download is relayed ----

/// Two nodes in one process: the engineering node `a`, and `b`, paired with it and reached over
/// the call-home connection (ADR-012 §2.6): `b`'s polls are answered by `b`'s own router, as a
/// node calling home runs each request it is given. What `b` says of the slice it installed
/// (`id_problem`, `in_force`) is in `a`'s report of the download, in `b`'s words.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn what_a_paired_node_says_of_a_download_is_relayed_in_its_words() {
    use mythos_core::callhome::JobAnswer;
    use mythos_core::pairing::{Pairings, Peer};

    let dir_a = tempfile::tempdir().unwrap();
    let storage_a = Arc::new(ControllerStorage::new(dir_a.path()).unwrap());
    storage_a
        .create_project(&ProjectConfig::new("plant_x", "Plant X"))
        .unwrap();
    let device = mythos_core::plant::set_device(
        &storage_a,
        "plant_x",
        None,
        "edge1",
        "Edge 1",
        Some("node-b".into()),
    )
    .unwrap();
    assert_eq!(device.project, "plant_x--edge1");
    // The device's project file says another id, as a copied folder does.
    let file = dir_a
        .path()
        .join("plant_x--edge1")
        .join("project.active.json");
    let mut config: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    config["id"] = json!("plant_q");
    std::fs::write(&file, serde_json::to_vec_pretty(&config).unwrap()).unwrap();

    let pairings = Arc::new(Pairings::open(&storage_a.system_dir()).unwrap());
    pairings
        .keep(Peer {
            id: "node-b".into(),
            name: "Node B".into(),
            role: "edge".into(),
            address: None,
            fingerprint: "ab".repeat(32),
            granted: mythos_core::auth::Role::Engineer,
            token_to_it: "token-to-b".into(),
            token_from_it_sha256: "cd".repeat(32),
            paired_unix_s: 0,
            last_seen_unix_s: None,
            call_home: false,
        })
        .unwrap();
    let state_a = ApiState::<mythos_pal::MemoryShm>::new(
        Arc::clone(&storage_a),
        Arc::new(RwLock::new(TagCatalog::new())),
        None,
    )
    .with_pairings(pairings);
    let call_home = Arc::clone(state_a.call_home.as_ref().unwrap());
    let a = create_router(state_a);
    let (_dir_b, _storage_b, b) = server(&[]);

    // b calls home: each request it is given is run on its own router, and answered.
    let calling = Arc::clone(&call_home);
    let poller = tokio::spawn(async move {
        let mut answer = None;
        loop {
            if let Some(job) = calling.poll("node-b", answer.take()).await {
                let (status, body) = send_json(&b, &job.method, &job.path, job.body).await;
                answer = Some(JobAnswer {
                    id: job.id,
                    status: status.as_u16(),
                    body,
                });
            }
        }
    });
    for _ in 0..100 {
        if call_home.is_live("node-b") {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    assert!(call_home.is_live("node-b"), "b calls home");

    let (_, report) = send_json(
        &a,
        "POST",
        "/api/v1/projects/plant_x/plant/devices/edge1/download",
        Some(json!({ "confirm": true })),
    )
    .await;
    poller.abort();
    assert_eq!(report["node"], "Node B", "{report}");
    assert_eq!(
        report["id_problem"],
        "the project file says id 'plant_q', but the project is stored as 'plant_x--edge1' and \
         is addressed by that",
        "{report}"
    );
    // b runs no field I/O manager: installed and active there, nothing of it in force.
    assert_eq!(report["state"], "not_in_force", "{report}");
    assert_eq!(
        report["why_not_in_force"],
        "this server has no field I/O manager, so nothing of the project is put in force",
        "{report}"
    );
}

#[tokio::test]
async fn tag_exports_are_project_local_restricted_and_reversible() {
    let (dir, storage, app) = server(&[("plant_a", "Plant A"), ("plant_b", "Plant B")]);
    let path = "/api/v1/projects/PLANT_A/tag-exports";
    assert_eq!(get_json(&app, path).await.1, json!({}));
    let uri = "internal.Line.Counter.count";
    for access in ["R", "W", "RW"] {
        let (status, body) = send_json(
            &app,
            "PUT",
            path,
            Some(json!({"uri":uri,"access":access,"interval_ms":300})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body[uri]["access"], access);
    }
    for input in [
        json!({"uri":uri,"access":"read","interval_ms":300}),
        json!({"uri":uri,"access":"R","interval_ms":99}),
        json!({"uri":uri,"access":"W","interval_ms":60001}),
        json!({"uri":uri,"access":"RW"}),
        json!({"uri":"kernel.runtime.scan_time","access":"R","interval_ms":100}),
        json!({"uri":"peer:internal.Line.Counter.count","access":"R","interval_ms":100}),
    ] {
        let (status, _) = send_json(&app, "PUT", path, Some(input)).await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    }
    assert_eq!(
        get_json(&app, path).await.1[uri],
        json!({"access":"RW","interval_ms":300})
    );
    assert_eq!(
        get_json(&app, "/api/v1/projects/plant_b/tag-exports")
            .await
            .1,
        json!({})
    );
    assert_eq!(
        get_json(&app, "/api/v1/projects/unknown/tag-exports")
            .await
            .0,
        StatusCode::NOT_FOUND
    );
    storage.activate_project("plant_b").unwrap();
    let write = format!("/api/v1/tags/{uri}/value");
    let (status, body) = send_json(
        &app,
        "PUT",
        &write,
        Some(json!({"value":3,"opcua_project":"plant_a"})),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body["written"], false);
    assert_eq!(
        send_json(&app, "PUT", path, Some(json!({"uri":uri,"access":"off"})))
            .await
            .1,
        json!({})
    );
    storage.activate_project("plant_a").unwrap();
    let (status, body) = send_json(
        &app,
        "PUT",
        &write,
        Some(json!({"value":3,"opcua_project":"plant_a"})),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(body["written"], false);
    std::fs::write(dir.path().join("plant_a/tag-exports.json"), b"bad config").unwrap();
    assert_eq!(
        get_json(&app, "/api/v1/global-tags").await.0,
        StatusCode::UNPROCESSABLE_ENTITY
    );
}

#[tokio::test]
async fn global_tags_hide_kernel_state_and_do_not_upgrade_a_read_only_owner() {
    use mythos_core::tag::{AccessMode, TagMetadata};
    let (_dir, storage, _) = server(&[("line", "Line")]);
    storage.activate_project("line").unwrap();
    let uri = "internal.Line.Counter.count";
    let mut tags = TagCatalog::new();
    tags.register(
        TagMetadata::new(uri, 1)
            .unwrap()
            .with_access(AccessMode::ReadOnly),
    )
    .unwrap();
    tags.register(TagMetadata::new("kernel.runtime.scan_time", 2).unwrap())
        .unwrap();
    let app = create_router(ApiState::<mythos_pal::MemoryShm>::new(
        storage,
        Arc::new(RwLock::new(tags)),
        None,
    ));
    let path = "/api/v1/projects/line/tag-exports";
    let (status, _) = send_json(
        &app,
        "PUT",
        path,
        Some(json!({"uri":uri,"access":"RW","interval_ms":500})),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    let (status, _) = send_json(
        &app,
        "PUT",
        path,
        Some(json!({"uri":uri,"access":"R","interval_ms":500})),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let tags = get_json(&app, "/api/v1/global-tags").await.1;
    assert_eq!(tags["tags"].as_array().unwrap().len(), 1);
    assert_eq!(tags["tags"][0]["export"]["access"], "R");
    assert_eq!(tags["tags"][0]["sample"], Value::Null);
    let connect = "/api/v1/projects/line/plant/connect";
    let (status, _) = send_json(&app, "POST", connect, Some(json!({"logic":"a","hmi":"b"}))).await;
    assert_eq!(status, StatusCode::PRECONDITION_REQUIRED);
    let (status, _) = send_json(
        &app,
        "POST",
        connect,
        Some(json!({"logic":"a","hmi":"b","confirm":true})),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
}
