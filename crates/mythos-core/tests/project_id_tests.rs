//! A project id becomes a directory name, so it must never be able to name anything outside
//! the storage root.
//!
//! The id arrives from two places an unauthenticated client controls: the body of
//! `POST /api/v1/projects`, and the `:id` segment of every project route (where `%2F` decodes
//! to a slash). Before the check in `ControllerStorage::project_dir`, `../x` and absolute paths
//! created directories outside the root, and a project planted outside it could be read and
//! made the active project.

use axum::{
    body::Body,
    http::{header, Request, StatusCode},
    Router,
};
use mythos_core::{
    api::{create_router, ApiState},
    storage::{
        is_valid_new_project_id, is_valid_project_id, ControllerStorage, ProjectConfig,
        StorageError,
    },
    tag::TagCatalog,
};
use serde_json::json;
use std::collections::BTreeSet;
use std::path::Path;
use std::sync::Arc;
use tokio::sync::RwLock;
use tower::ServiceExt;

/// Ids that must be refused. Each is a way to leave the root, or to collide with it.
fn hostile_ids(outside: &Path) -> Vec<String> {
    vec![
        "../escaped".into(),
        "..".into(),
        ".".into(),
        "a/b".into(),
        "a/../../escaped".into(),
        "..\\escaped".into(),
        outside.join("absolute").display().to_string(),
        "/".into(),
        "".into(),
        " ".into(),
        "name with space".into(),
        "nul\0byte".into(),
        ".hidden".into(),
        "active".into(),
        "x".repeat(129),
        "ünïcode".into(),
    ]
}

/// Every entry directly under `dir`, by name.
fn entries(dir: &Path) -> BTreeSet<String> {
    std::fs::read_dir(dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect()
}

struct Sandbox {
    /// Parent of the storage root. Anything that appears here other than `root` escaped.
    outer: tempfile::TempDir,
    storage: Arc<ControllerStorage>,
    router: Router,
}

impl Sandbox {
    fn new() -> Self {
        let outer = tempfile::tempdir().unwrap();
        let root = outer.path().join("root");
        std::fs::create_dir(&root).unwrap();
        let storage = Arc::new(ControllerStorage::new(&root).unwrap());
        let state = ApiState::<mythos_pal::MemoryShm>::new(
            Arc::clone(&storage),
            Arc::new(RwLock::new(TagCatalog::new())),
            None,
        );
        Self {
            outer,
            storage,
            router: create_router(state),
        }
    }

    fn root(&self) -> std::path::PathBuf {
        self.outer.path().join("root")
    }

    async fn send(&self, method: &str, uri: &str, body: Option<serde_json::Value>) -> StatusCode {
        let mut request = Request::builder().method(method).uri(uri);
        let body = match body {
            Some(json) => {
                request = request.header(header::CONTENT_TYPE, "application/json");
                Body::from(serde_json::to_vec(&json).unwrap())
            }
            None => Body::empty(),
        };
        self.router
            .clone()
            .oneshot(request.body(body).unwrap())
            .await
            .unwrap()
            .status()
    }
}

/// Percent-encode everything, so the id survives as one path segment whatever it contains.
fn encode(id: &str) -> String {
    id.bytes().map(|b| format!("%{b:02X}")).collect()
}

#[test]
fn accepts_the_ids_projects_actually_have() {
    for id in [
        "plant_a",
        "boiler-house",
        "proj_new_plant_station_01_6472",
        "A",
        "0",
        "_leading",
        &"x".repeat(128),
    ] {
        assert!(is_valid_project_id(id), "must accept {id:?}");
    }
}

#[test]
fn storage_refuses_every_hostile_id_and_touches_nothing() {
    let sandbox = Sandbox::new();
    let before_outer = entries(sandbox.outer.path());
    let before_root = entries(&sandbox.root());

    for id in hostile_ids(sandbox.outer.path()) {
        assert!(!is_valid_project_id(&id), "must reject {id:?}");

        let config = ProjectConfig::new(id.clone(), "x");
        assert!(
            matches!(
                sandbox.storage.create_project(&config),
                Err(StorageError::InvalidProjectId(_))
            ),
            "create_project must refuse {id:?}"
        );
        assert!(
            matches!(
                sandbox.storage.project_dir(&id),
                Err(StorageError::InvalidProjectId(_))
            ),
            "project_dir must refuse {id:?}"
        );
        assert!(sandbox.storage.get_project(&id).is_err(), "get {id:?}");
        assert!(
            sandbox.storage.activate_project(&id).is_err(),
            "activate {id:?}"
        );
        assert!(sandbox.storage.get_wal(&id).is_err(), "get_wal {id:?}");
        assert!(
            sandbox.storage.commit_draft_to_active(&id).is_err(),
            "commit {id:?}"
        );
    }

    assert_eq!(
        entries(sandbox.outer.path()),
        before_outer,
        "something was created outside the storage root"
    );
    assert_eq!(
        entries(&sandbox.root()),
        before_root,
        "something was created inside the storage root"
    );
}

#[tokio::test]
async fn the_api_refuses_to_create_a_project_outside_the_root() {
    let sandbox = Sandbox::new();
    let before_outer = entries(sandbox.outer.path());

    for id in hostile_ids(sandbox.outer.path()) {
        let status = sandbox
            .send(
                "POST",
                "/api/v1/projects",
                Some(json!({"id": id, "name": "x", "description": "", "author": ""})),
            )
            .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "create with id {id:?}");
    }

    assert_eq!(entries(sandbox.outer.path()), before_outer);
    assert!(entries(&sandbox.root()).is_empty());

    // The route still works for an ordinary id.
    let status = sandbox
        .send(
            "POST",
            "/api/v1/projects",
            Some(json!({"id": "plant_a", "name": "Plant A", "description": "", "author": ""})),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(
        entries(&sandbox.root()),
        BTreeSet::from(["plant_a".to_string()])
    );
}

#[tokio::test]
async fn a_project_planted_outside_the_root_can_be_neither_read_nor_activated() {
    let sandbox = Sandbox::new();

    // A complete, readable project directory sitting beside the storage root. Before the fix
    // `GET /api/v1/projects/..%2Fplanted` answered 200 with this descriptor, and activating it
    // pointed the `active` symlink out of the root.
    let planted = sandbox.outer.path().join("planted");
    std::fs::create_dir(&planted).unwrap();
    std::fs::write(
        planted.join("project.active.json"),
        serde_json::to_vec(&ProjectConfig::new("planted", "Planted")).unwrap(),
    )
    .unwrap();
    assert!(
        sandbox
            .root()
            .join("../planted/project.active.json")
            .exists(),
        "the test is only meaningful if the traversal path really resolves to the planted project"
    );

    sandbox
        .storage
        .create_project(&ProjectConfig::new("plant_a", "Plant A"))
        .unwrap();
    sandbox.storage.activate_project("plant_a").unwrap();

    let traversal = encode("../planted");
    for (method, uri) in [
        ("GET", format!("/api/v1/projects/{traversal}")),
        ("POST", format!("/api/v1/projects/{traversal}/activate")),
        ("GET", format!("/api/v1/projects/{traversal}/hmi/screens")),
        ("GET", format!("/api/v1/projects/{traversal}/datatypes")),
        (
            "GET",
            format!("/api/v1/projects/{traversal}/hmi/faceplates/types"),
        ),
        (
            "GET",
            format!("/api/v1/projects/{traversal}/hmi/faceplates/instances"),
        ),
    ] {
        let status = sandbox.send(method, &uri, None).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{method} {uri}");
    }

    assert_eq!(
        sandbox.storage.get_active_project().unwrap().as_deref(),
        Some("plant_a"),
        "the active project must not have moved"
    );
    let marker = std::fs::read_to_string(sandbox.storage.active_marker_path()).unwrap();
    assert_eq!(marker, "plant_a", "the active-project marker was rewritten");
}

// ---- One rule for ids: ids that differ only in ASCII letter case are one id, on every OS ----

/// Whether the filesystem under `dir` keeps two names differing only in case apart. Probed in a
/// directory of its own beside the storage root, so the root sees nothing of it.
fn keeps_case_twins_apart(dir: &Path) -> bool {
    let probe = dir.join("case_probe");
    std::fs::create_dir(&probe).unwrap();
    let apart = !dir.join("CASE_PROBE").exists();
    std::fs::remove_dir(&probe).unwrap();
    apart
}

/// A project directory made by hand, as one copied in or made by an earlier version would be.
fn plant_by_hand(root: &Path, dir: &str, file_id: &str) {
    let pdir = root.join(dir);
    std::fs::create_dir(&pdir).unwrap();
    std::fs::write(
        pdir.join("project.active.json"),
        serde_json::to_vec(&ProjectConfig::new(file_id, dir)).unwrap(),
    )
    .unwrap();
}

#[test]
fn an_id_in_another_letter_case_resolves_to_the_directory_on_every_os() {
    let sandbox = Sandbox::new();
    sandbox
        .storage
        .create_project(&ProjectConfig::new("plant_a", "Plant A"))
        .unwrap();

    for asked in ["plant_a", "Plant_A", "PLANT_A", "pLaNt_A"] {
        assert_eq!(
            sandbox.storage.resolve_project_id(asked).unwrap(),
            "plant_a",
            "{asked}"
        );
        assert_eq!(
            sandbox.storage.project_dir(asked).unwrap(),
            sandbox.root().join("plant_a"),
            "{asked}"
        );
        assert_eq!(sandbox.storage.get_project(asked).unwrap().id, "plant_a");
    }
    assert!(matches!(
        sandbox.storage.resolve_project_id("plant_b"),
        Err(StorageError::ProjectNotFound(id)) if id == "plant_b"
    ));
    assert!(matches!(
        sandbox.storage.resolve_project_id("../plant_a"),
        Err(StorageError::InvalidProjectId(_))
    ));
    // An id naming no project is still where a new one would go, spelled as asked.
    assert_eq!(
        sandbox.storage.project_dir("Plant_B").unwrap(),
        sandbox.root().join("Plant_B")
    );
    assert!(sandbox.storage.same_project("PLANT_A", "plant_a"));
    assert!(!sandbox.storage.same_project("plant_a", "plant_b"));
}

#[test]
fn the_reserved_marker_name_is_refused_in_every_letter_case_for_a_new_project() {
    for id in ["active", "Active", "ACTIVE", "aCtIvE"] {
        assert!(!is_valid_new_project_id(id), "{id}");
    }
    // `active` itself never names a project; another case of it may name one stored before
    // the rule, reached by its exact name only.
    assert!(!is_valid_project_id("active"));
    assert!(is_valid_project_id("Active"));
    assert!(is_valid_project_id("active_line"));
    assert!(is_valid_new_project_id("active_line"));
}

#[test]
fn between_directories_differing_only_in_case_the_exact_one_wins_and_nothing_is_renamed() {
    let sandbox = Sandbox::new();
    if !keeps_case_twins_apart(sandbox.outer.path()) {
        println!(
            "SKIPPED: this filesystem folds letter case, so two directories differing only in \
             case cannot exist here"
        );
        return;
    }
    plant_by_hand(&sandbox.root(), "Plant", "Plant");
    plant_by_hand(&sandbox.root(), "plant", "plant");
    let before = entries(&sandbox.root());

    assert_eq!(
        sandbox.storage.resolve_project_id("Plant").unwrap(),
        "Plant"
    );
    assert_eq!(
        sandbox.storage.resolve_project_id("plant").unwrap(),
        "plant"
    );
    assert_eq!(sandbox.storage.get_project("Plant").unwrap().id, "Plant");
    assert_eq!(sandbox.storage.get_project("plant").unwrap().id, "plant");
    assert!(!sandbox.storage.same_project("Plant", "plant"));

    let err = sandbox.storage.resolve_project_id("PLANT").unwrap_err();
    assert!(
        matches!(&err, StorageError::ProjectIdAmbiguous { id, matches }
            if id == "PLANT" && *matches == ["Plant", "plant"]),
        "{err:?}"
    );
    assert_eq!(
        err.to_string(),
        "no project is stored as 'PLANT' exactly, and 2 are stored under it in other letter \
         case: 'Plant', 'plant'; project ids that differ only in case are one id, so name one \
         of these exactly"
    );
    assert!(sandbox.storage.activate_project("PLANT").is_err());
    assert!(!sandbox.storage.active_marker_path().exists());
    assert_eq!(entries(&sandbox.root()), before, "nothing renamed or made");
}

#[tokio::test]
async fn a_new_project_whose_id_differs_only_in_case_from_one_stored_is_refused() {
    let sandbox = Sandbox::new();
    sandbox
        .storage
        .create_project(&ProjectConfig::new("plant_a", "Plant A"))
        .unwrap();
    let before = entries(&sandbox.root());

    let err = sandbox
        .storage
        .create_project(&ProjectConfig::new("Plant_A", "Twin"))
        .unwrap_err();
    let words = "'Plant_A' differs only in letter case from project 'plant_a': project ids \
                 that differ only in case are one id";
    assert_eq!(err.to_string(), words);
    assert!(matches!(
        sandbox
            .storage
            .create_project(&ProjectConfig::new("plant_a", "Again")),
        Err(StorageError::ProjectAlreadyExists(_))
    ));

    let response = sandbox
        .router
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/v1/projects")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    serde_json::to_vec(
                        &json!({"id": "PLANT_A", "name": "Twin", "description": "", "author": ""}),
                    )
                    .unwrap(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
        .await
        .unwrap();
    let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(
        body["error"],
        "'PLANT_A' differs only in letter case from project 'plant_a': project ids that differ \
         only in case are one id"
    );

    assert_eq!(entries(&sandbox.root()), before, "no second directory");
    assert_eq!(
        sandbox.storage.get_project("plant_a").unwrap().name,
        "Plant A",
        "the stored project is untouched"
    );
}

impl Sandbox {
    async fn send_json(
        &self,
        method: &str,
        uri: &str,
        body: Option<serde_json::Value>,
    ) -> (StatusCode, serde_json::Value) {
        let mut request = Request::builder().method(method).uri(uri);
        let body = match body {
            Some(json) => {
                request = request.header(header::CONTENT_TYPE, "application/json");
                Body::from(serde_json::to_vec(&json).unwrap())
            }
            None => Body::empty(),
        };
        let response = self
            .router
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
            serde_json::from_slice(&bytes).unwrap_or(serde_json::Value::Null),
        )
    }
}

#[tokio::test]
async fn a_project_stored_as_active_in_another_case_stays_listed_reachable_and_runnable() {
    let sandbox = Sandbox::new();
    if !keeps_case_twins_apart(sandbox.outer.path()) {
        println!(
            "SKIPPED: this filesystem folds letter case, so a directory 'Active' is the path of \
             the active-project marker and cannot be a project beside it"
        );
        return;
    }
    // Made on Linux by a version that refused only `active` itself.
    plant_by_hand(&sandbox.root(), "Active", "Active");
    sandbox
        .storage
        .create_project(&ProjectConfig::new("plant_a", "Plant A"))
        .unwrap();

    let (status, list) = sandbox.send_json("GET", "/api/v1/projects", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(list, json!(["Active", "plant_a"]));

    let (status, body) = sandbox
        .send_json("GET", "/api/v1/projects/Active", None)
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["project_id"], "Active", "{body}");

    let (status, body) = sandbox
        .send_json("POST", "/api/v1/projects/Active/activate", None)
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["project_id"], "Active", "{body}");
    let (status, body) = sandbox
        .send_json("GET", "/api/v1/projects/active", None)
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body, json!({ "project_id": "Active" }));

    // A restart reads the marker back.
    let again = ControllerStorage::new(sandbox.root()).unwrap();
    assert_eq!(
        again.get_active_project().unwrap().as_deref(),
        Some("Active")
    );

    // Only its exact name reaches it: a folded `ACTIVE` is refused as before.
    let (status, body) = sandbox
        .send_json("GET", "/api/v1/projects/ACTIVE", None)
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
}

#[tokio::test]
async fn a_new_project_named_active_in_any_letter_case_is_refused() {
    let sandbox = Sandbox::new();
    for id in ["active", "Active", "ACTIVE", "aCtIvE"] {
        let (status, body) = sandbox
            .send_json(
                "POST",
                "/api/v1/projects",
                Some(json!({"id": id, "name": "x", "description": "", "author": ""})),
            )
            .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{id}: {body}");
        assert!(
            matches!(
                sandbox.storage.create_project(&ProjectConfig::new(id, "x")),
                Err(StorageError::InvalidProjectId(_))
            ),
            "{id}"
        );
    }
    assert!(entries(&sandbox.root()).is_empty(), "nothing was made");

    // Also beside an `Active` stored before the rule, where the filesystem keeps it apart.
    if keeps_case_twins_apart(sandbox.outer.path()) {
        plant_by_hand(&sandbox.root(), "Active", "Active");
        for id in ["active", "Active", "ACTIVE"] {
            assert!(
                sandbox
                    .storage
                    .create_project(&ProjectConfig::new(id, "x"))
                    .is_err(),
                "{id}"
            );
        }
        assert_eq!(
            entries(&sandbox.root()),
            BTreeSet::from(["Active".to_string()])
        );
    }
}

#[test]
fn a_directory_where_the_marker_belongs_is_reported_and_left_as_it_is() {
    let sandbox = Sandbox::new();
    sandbox
        .storage
        .create_project(&ProjectConfig::new("plant_a", "Plant A"))
        .unwrap();
    std::fs::create_dir(sandbox.storage.active_marker_path()).unwrap();

    assert_eq!(sandbox.storage.list_projects().unwrap(), vec!["plant_a"]);
    let words = format!(
        "the active-project marker {} is a directory, not a file naming a project; it is left \
         as it is: move it away to activate a project",
        sandbox.storage.active_marker_path().display()
    );
    let err = sandbox.storage.get_active_project().unwrap_err();
    assert_eq!(err.to_string(), words);
    let err = sandbox.storage.activate_project("plant_a").unwrap_err();
    assert_eq!(err.to_string(), words);
    assert!(
        sandbox.storage.active_marker_path().is_dir(),
        "never deleted"
    );
}

/// Two creates at once, released together by a barrier: how many succeeded, and what the root
/// holds after.
fn race_creates(a: &str, b: &str) -> (usize, BTreeSet<String>) {
    let dir = tempfile::tempdir().unwrap();
    let storage = Arc::new(ControllerStorage::new(dir.path()).unwrap());
    let barrier = Arc::new(std::sync::Barrier::new(2));
    let handles: Vec<_> = [a.to_string(), b.to_string()]
        .into_iter()
        .map(|id| {
            let storage = Arc::clone(&storage);
            let barrier = Arc::clone(&barrier);
            std::thread::spawn(move || {
                barrier.wait();
                storage.create_project(&ProjectConfig::new(id, "x")).is_ok()
            })
        })
        .collect();
    let succeeded = handles
        .into_iter()
        .map(|h| h.join().unwrap())
        .filter(|ok| *ok)
        .count();
    (succeeded, entries(dir.path()))
}

#[test]
fn of_two_creates_at_once_differing_only_in_case_exactly_one_succeeds() {
    let probe = tempfile::tempdir().unwrap();
    if !keeps_case_twins_apart(probe.path()) {
        println!(
            "SKIPPED: this filesystem folds letter case, so it refuses the second directory \
             itself and the race cannot leave two"
        );
        return;
    }
    for round in 0..200 {
        let (succeeded, root) = race_creates("Plant", "plant");
        assert_eq!(succeeded, 1, "round {round}: {root:?}");
        assert_eq!(root.len(), 1, "round {round}: {root:?}");
    }
}

#[test]
fn of_two_creates_at_once_of_one_id_exactly_one_succeeds() {
    for round in 0..200 {
        let (succeeded, root) = race_creates("plant", "plant");
        assert_eq!(succeeded, 1, "round {round}: {root:?}");
        assert_eq!(root, BTreeSet::from(["plant".to_string()]), "round {round}");
    }
}

// ---- A Windows device name is no new project's id, on any OS ----

/// The device names of Windows, in the letter cases a client might send.
const DEVICE_NAME_IDS: &[&str] = &[
    "CON", "con", "Prn", "aux", "NUL", "nUl", "COM0", "com1", "Com9", "LPT0", "lpt1", "LpT9",
];

#[tokio::test]
async fn a_windows_device_name_is_refused_as_a_new_project_on_every_os() {
    let sandbox = Sandbox::new();
    for id in DEVICE_NAME_IDS {
        assert!(!is_valid_new_project_id(id), "{id}");
        let (status, body) = sandbox
            .send_json(
                "POST",
                "/api/v1/projects",
                Some(json!({"id": id, "name": "x", "description": "", "author": ""})),
            )
            .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{id}: {body}");
        assert_eq!(
            body["error"],
            format!(
                "'{id}' is a device name on Windows (CON, PRN, AUX, NUL, COM0 to COM9, LPT0 to \
                 LPT9): no new project is given it, on any operating system, so the project can \
                 be copied to every node; one stored under such a name before is reached by its \
                 exact name only"
            ),
            "{id}"
        );
        // A slice sent under such a name makes no project either.
        let (status, body) = sandbox
            .send_json("GET", &format!("/api/v1/slices/{id}"), None)
            .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{id}: {body}");
    }
    assert!(entries(&sandbox.root()).is_empty(), "nothing was made");

    // Names that only begin with one are ordinary ids.
    for id in ["CONSOLE", "com10", "lpt", "nul_valve", "aux-1"] {
        assert!(is_valid_new_project_id(id), "{id}");
    }
}

#[tokio::test]
async fn a_project_stored_under_a_windows_device_name_stays_reachable_by_its_exact_name() {
    let sandbox = Sandbox::new();
    if cfg!(windows) {
        println!(
            "SKIPPED: Windows makes no directory named CON: such a project exists only where it \
             was stored by an earlier version on Linux or macOS"
        );
        return;
    }
    // Made by a version that let the name through.
    plant_by_hand(&sandbox.root(), "CON", "CON");

    let (status, list) = sandbox.send_json("GET", "/api/v1/projects", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(list, json!(["CON"]));
    let (status, body) = sandbox.send_json("GET", "/api/v1/projects/CON", None).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["project_id"], "CON", "{body}");
    let (status, body) = sandbox
        .send_json("POST", "/api/v1/projects/CON/activate", None)
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(
        sandbox.storage.get_active_project().unwrap().as_deref(),
        Some("CON")
    );

    // Only its exact name reaches it, as an `Active` stored before the rule.
    let (status, body) = sandbox.send_json("GET", "/api/v1/projects/con", None).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
}

/// The list of device names the logic module refuses for its own names, as its source holds it.
fn device_names_in(source: &str, declaration: &str) -> Vec<String> {
    let start = source
        .find(declaration)
        .unwrap_or_else(|| panic!("`{declaration}` is no longer in the source"));
    let rest = &source[start + declaration.len()..];
    let end = rest.find("];").expect("the list ends");
    rest[..end]
        .split('"')
        .skip(1)
        .step_by(2)
        .map(str::to_string)
        .collect()
}

#[test]
fn the_device_names_are_the_ones_the_logic_module_refuses() {
    let core: Vec<String> = mythos_core::storage::WINDOWS_DEVICE_NAMES
        .iter()
        .map(|s| s.to_string())
        .collect();
    assert_eq!(core.len(), 24);
    assert_eq!(
        device_names_in(
            include_str!("../../../plugins/logic/src/lib.rs"),
            "const DEVICE_NAMES: &[&str] = &["
        ),
        core,
        "plugins/logic/src/lib.rs"
    );
    assert_eq!(
        device_names_in(
            include_str!("../../mythos-logic-package/src/lib.rs"),
            "const WINDOWS_DEVICE_NAMES: &[&str] = &["
        ),
        core,
        "crates/mythos-logic-package/src/lib.rs"
    );
}

// ---- Only a real directory under the root is a project ----

/// What every project route answers for a name stored as something other than a directory.
fn not_a_directory(name: &str) -> String {
    format!(
        "'{name}' is stored under the storage root as a link, a junction or a file, not as a \
         directory: it is not a project, and nothing is served or made under that name. To keep a \
         project on another disk, move its directory under the storage root or make the storage \
         root itself a link: a link in place of one project is not followed"
    )
}

#[tokio::test]
async fn a_file_named_like_a_project_is_not_one() {
    let sandbox = Sandbox::new();
    sandbox
        .storage
        .create_project(&ProjectConfig::new("plant_a", "Plant A"))
        .unwrap();
    std::fs::write(sandbox.root().join("plant_f"), b"not a project").unwrap();

    assert_eq!(sandbox.storage.list_projects().unwrap(), vec!["plant_a"]);
    for asked in ["plant_f", "PLANT_F"] {
        let (status, body) = sandbox
            .send_json("GET", &format!("/api/v1/projects/{asked}"), None)
            .await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{asked}: {body}");
        assert_eq!(body["error"], not_a_directory("plant_f"), "{asked}");
    }
    let (status, body) = sandbox
        .send_json(
            "POST",
            "/api/v1/projects",
            Some(json!({"id": "plant_f", "name": "x", "description": "", "author": ""})),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(body["error"], not_a_directory("plant_f"));
    assert_eq!(
        std::fs::read(sandbox.root().join("plant_f")).unwrap(),
        b"not a project",
        "left as it is"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn a_link_under_the_root_is_not_a_project_and_is_left_as_it_is() {
    use std::os::unix::fs::symlink;
    let sandbox = Sandbox::new();
    sandbox
        .storage
        .create_project(&ProjectConfig::new("plant_a", "Plant A"))
        .unwrap();
    // A second id for one directory, and a project outside the root.
    symlink(
        sandbox.root().join("plant_a"),
        sandbox.root().join("plant_b"),
    )
    .unwrap();
    plant_by_hand(sandbox.outer.path(), "elsewhere", "elsewhere");
    symlink(
        sandbox.outer.path().join("elsewhere"),
        sandbox.root().join("outside"),
    )
    .unwrap();
    // The marker as an earlier version left it: a link, still read.
    symlink(
        sandbox.root().join("plant_a"),
        sandbox.storage.active_marker_path(),
    )
    .unwrap();

    let (status, list) = sandbox.send_json("GET", "/api/v1/projects", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(list, json!(["plant_a"]));
    assert_eq!(
        sandbox.storage.get_active_project().unwrap().as_deref(),
        Some("plant_a")
    );

    for (asked, stored) in [
        ("plant_b", "plant_b"),
        ("PLANT_B", "plant_b"),
        ("outside", "outside"),
    ] {
        assert!(
            matches!(
                sandbox.storage.resolve_project_id(asked),
                Err(StorageError::NotAProjectDirectory(name)) if name == stored
            ),
            "{asked}"
        );
        assert!(sandbox.storage.get_project(asked).is_err(), "{asked}");
        for (method, path, body) in [
            ("GET", format!("/api/v1/projects/{asked}"), None),
            ("GET", format!("/api/v1/projects/{asked}/io"), None),
            ("GET", format!("/api/v1/projects/{asked}/plant"), None),
            ("POST", format!("/api/v1/projects/{asked}/activate"), None),
            ("GET", format!("/api/v1/slices/{asked}"), None),
            (
                "PUT",
                format!("/api/v1/slices/{asked}"),
                Some(json!({ "slice": { "files": [], "hash": "" }, "confirm": true })),
            ),
        ] {
            let (status, answer) = sandbox.send_json(method, &path, body).await;
            assert_eq!(status, StatusCode::NOT_FOUND, "{method} {path}: {answer}");
            assert_eq!(answer["error"], not_a_directory(stored), "{method} {path}");
        }
    }
    let (status, body) = sandbox
        .send_json(
            "POST",
            "/api/v1/projects",
            Some(json!({"id": "plant_b", "name": "x", "description": "", "author": ""})),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(body["error"], not_a_directory("plant_b"));

    // Nothing was followed, replaced or removed.
    for link in ["plant_b", "outside"] {
        assert!(std::fs::symlink_metadata(sandbox.root().join(link))
            .unwrap()
            .file_type()
            .is_symlink());
    }
    assert!(sandbox
        .outer
        .path()
        .join("elsewhere")
        .join("project.active.json")
        .is_file());
    assert_eq!(
        sandbox.storage.get_active_project().unwrap().as_deref(),
        Some("plant_a"),
        "the marker is still the link it was"
    );
}
