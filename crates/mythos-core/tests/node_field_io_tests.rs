//! ADR-012 §2.1: whether a node reads field devices follows its role (a server reads none) or
//! its own setting, and a change applies at once, with the reason said where the connections
//! would be. Run against the real router, I/O manager, tag bus segment and a Modbus simulator.

use axum::body::Body;
use axum::http::{header, Request, StatusCode};
use axum::Router;
use driver_modbus::sim::ModbusSimServer;
use mythos_core::api::{create_router, ApiState};
use mythos_core::io::{DriverRegistry, IoManager};
use mythos_core::node::{Node, NodeRole};
use mythos_core::storage::{ControllerStorage, ProjectConfig};
use mythos_core::tag::TagCatalog;
use mythos_pal::DefaultShm;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::RwLock;
use tower::ServiceExt;

static SEQ: AtomicU32 = AtomicU32::new(0);

/// The tag bus segment a test makes, removed when the test ends however it ends: one left
/// behind is memory until a reboot.
struct Segment(String);

impl Drop for Segment {
    fn drop(&mut self) {
        let _ = DefaultShm::unlink(&self.0);
    }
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

async fn connection_state(app: &Router) -> (Option<String>, Option<String>) {
    let (_, status) = send(app, "GET", "/api/v1/io/status", None).await;
    (
        status["connections"][0]["state"]
            .as_str()
            .map(str::to_string),
        status["note"].as_str().map(str::to_string),
    )
}

async fn until_running(app: &Router) -> (Option<String>, Option<String>) {
    let mut seen = (None, None);
    for _ in 0..100 {
        seen = connection_state(app).await;
        if seen.0.as_deref() == Some("RUNNING") {
            break;
        }
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
    seen
}

#[tokio::test(flavor = "multi_thread")]
async fn a_server_reads_no_field_devices_unless_told_to_and_says_why() {
    let sim = ModbusSimServer::start("127.0.0.1:0").await.unwrap();
    let dir = tempfile::tempdir().unwrap();
    let storage = Arc::new(ControllerStorage::new(dir.path()).unwrap());
    storage
        .create_project(&ProjectConfig::new("plant", "Plant"))
        .unwrap();
    storage.activate_project("plant").unwrap();
    let guard = Segment(format!(
        "mythos_node_io_{}_{}",
        std::process::id(),
        SEQ.fetch_add(1, Ordering::SeqCst)
    ));
    let segment = guard.0.clone();
    let _ = DefaultShm::unlink(&segment);
    let catalog = Arc::new(RwLock::new(TagCatalog::new()));
    let mut registry = DriverRegistry::empty();
    registry.register("modbus", || Box::new(driver_modbus::ModbusDriver::new()));
    let io = IoManager::<DefaultShm>::new(
        Arc::clone(&storage),
        Arc::clone(&catalog),
        segment.clone(),
        64,
        registry,
    );
    let node = Arc::new(Node::open(&storage.system_dir(), NodeRole::Edge).unwrap());
    let app = create_router(
        ApiState::<DefaultShm>::new(Arc::clone(&storage), catalog, None)
            .with_io_manager(Arc::clone(&io))
            .with_node(node),
    );

    let config = json!({"connections": [{
        "id": "plc1", "driver": "modbus", "poll_interval_ms": 50,
        "config": {"transport": "tcp", "host": "127.0.0.1", "port": sim.port(), "slave_id": 1,
            "timeout_ms": 300, "mappings": [{"uri": "external.Boiler.U1.p", "address": 0, "function_code": 3}]}
    }]});
    let (status, body) = send(
        &app,
        "PUT",
        "/api/v1/projects/plant/io",
        Some(config.clone()),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(
        until_running(&app).await.0.as_deref(),
        Some("RUNNING"),
        "an edge reads the field"
    );

    // Made a server: its connections stop at once, and the status says why instead.
    let (status, node) = send(&app, "PUT", "/api/v1/node", Some(json!({"role": "server"}))).await;
    assert_eq!(status, StatusCode::OK, "{node}");
    assert_eq!(node["field_io"], json!({"on": false, "from_role": true}));
    let (state, note) = connection_state(&app).await;
    assert_eq!(state, None, "no connection runs on a server");
    assert!(note.unwrap_or_default().contains("its role is server"));

    // Saving the configuration again does not start it behind the role's back, and the save
    // says it was not put in force, and why: in the role's words.
    let (status, body) = send(&app, "PUT", "/api/v1/projects/plant/io", Some(config)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(connection_state(&app).await.0, None);
    let off = "field I/O is off on this node: its role is server, which reads no field devices; \
               switch it on in Settings → Node";
    assert_eq!(body["applied"], false, "{body}");
    assert_eq!(body["changes"], Value::Null, "{body}");
    assert_eq!(body["why_not_applied"], off, "{body}");
    // A save of the programs it runs, the same.
    let (status, body) = send(
        &app,
        "PUT",
        "/api/v1/projects/plant/runtimes",
        Some(json!({"instances": []})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["applied"], false, "{body}");
    assert_eq!(body["changes"], Value::Null, "{body}");
    assert_eq!(body["why_not_applied"], off, "{body}");

    // A server told to read the field does, at once.
    let (_, node) = send(&app, "PUT", "/api/v1/node", Some(json!({"field_io": true}))).await;
    assert_eq!(node["field_io"], json!({"on": true, "from_role": false}));
    assert_eq!(until_running(&app).await.0.as_deref(), Some("RUNNING"));

    // Back to what the role says.
    let (_, node) = send(&app, "PUT", "/api/v1/node", Some(json!({"field_io": null}))).await;
    assert_eq!(node["field_io"], json!({"on": false, "from_role": true}));
    assert_eq!(connection_state(&app).await.0, None);

    // Switched off by its own setting while already off by its role: the status names the
    // cause that holds now, not the earlier one.
    let (_, node) = send(
        &app,
        "PUT",
        "/api/v1/node",
        Some(json!({"field_io": false})),
    )
    .await;
    assert_eq!(node["field_io"], json!({"on": false, "from_role": false}));
    let note = connection_state(&app).await.1.unwrap_or_default();
    assert!(note.contains("switched off on this node"), "{note}");
    assert!(!note.contains("its role is"), "{note}");

    io.shutdown().await;

    // A change that reaches the node after the shutdown (a request still in flight when the
    // server stops serving) is written, and starts nothing: the status says field I/O was
    // shut down, and no connection runs.
    let (status, node) = send(&app, "PUT", "/api/v1/node", Some(json!({"field_io": true}))).await;
    assert_eq!(status, StatusCode::OK, "{node}");
    assert_eq!(node["field_io"], json!({"on": true, "from_role": false}));
    tokio::time::sleep(Duration::from_millis(300)).await;
    let (state, note) = connection_state(&app).await;
    assert_eq!(state, None, "nothing is started after the shutdown");
    assert_eq!(note.as_deref(), Some("field I/O has been shut down"));
    assert_eq!(
        io.reload_or_why(false).await.err().as_deref(),
        Some("field I/O has been shut down")
    );
}

/// A download to a node whose field I/O does not take what it was given (here: off on the node)
/// installs the project and makes it active, and says that nothing of it runs and why, in the
/// words the status gives: it is never answered `done`. The same for the slice route a paired
/// engineering node calls, whose answer that node relays.
#[tokio::test(flavor = "multi_thread")]
async fn a_download_nothing_of_which_runs_says_so_and_why_and_is_not_done() {
    let dir = tempfile::tempdir().unwrap();
    let storage = Arc::new(ControllerStorage::new(dir.path()).unwrap());
    storage
        .create_project(&ProjectConfig::new("plant", "Plant"))
        .unwrap();
    std::fs::write(
        dir.path().join("plant").join("io.json"),
        json!({"connections": []}).to_string(),
    )
    .unwrap();
    let guard = Segment(format!(
        "mythos_node_io_{}_{}",
        std::process::id(),
        SEQ.fetch_add(1, Ordering::SeqCst)
    ));
    let _ = DefaultShm::unlink(&guard.0);
    let catalog = Arc::new(RwLock::new(TagCatalog::new()));
    let io = IoManager::<DefaultShm>::new(
        Arc::clone(&storage),
        Arc::clone(&catalog),
        guard.0.clone(),
        64,
        DriverRegistry::empty(),
    );
    let node = Arc::new(Node::open(&storage.system_dir(), NodeRole::Server).unwrap());
    let off = node.identity().field_io_off_reason().unwrap();
    io.set_field_io_off(Some(off.clone()));
    let app = create_router(
        ApiState::<DefaultShm>::new(Arc::clone(&storage), catalog, None)
            .with_io_manager(Arc::clone(&io))
            .with_node(node),
    );

    let (status, body) = send(
        &app,
        "POST",
        "/api/v1/projects/plant/plant/devices/this/download",
        Some(json!({"confirm": true})),
    )
    .await;
    assert_eq!(body["state"], "not_in_force", "{body}");
    assert_ne!(status, StatusCode::OK, "not answered as done: {body}");
    assert_eq!(body["in_force"], false, "{body}");
    assert_eq!(body["why_not_in_force"], off.as_str(), "{body}");
    assert_eq!(
        body["error"],
        format!("installed and made active, but nothing of it runs: {off}"),
        "{body}"
    );
    assert_eq!(
        storage.get_active_project().unwrap().as_deref(),
        Some("plant"),
        "it was made active"
    );

    // Every device of the plant: not complete, and this device says why.
    let (status, all) = send(
        &app,
        "POST",
        "/api/v1/projects/plant/plant/download",
        Some(json!({"confirm": true})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{all}");
    assert_eq!(all["complete"], false, "{all}");
    assert_eq!(all["devices"][0]["state"], "not_in_force", "{all}");

    // The route a paired engineering node calls installs the slice and says the same.
    let slice = mythos_core::plant::pack(&storage, "plant").unwrap();
    let (status, body) = send(
        &app,
        "PUT",
        "/api/v1/slices/plant",
        Some(json!({"slice": slice, "confirm": true})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "the slice is installed: {body}");
    assert_eq!(body["in_force"], false, "{body}");
    assert_eq!(body["why_not_in_force"], off.as_str(), "{body}");

    // Switched on, the project configures no connection, and that is in force: done.
    io.set_field_io_off(None);
    let (status, body) = send(
        &app,
        "POST",
        "/api/v1/projects/plant/plant/devices/this/download",
        Some(json!({"confirm": true})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["state"], "done", "{body}");
    assert_eq!(body["in_force"], true, "{body}");
    assert!(body.get("why_not_in_force").is_none(), "{body}");

    io.shutdown().await;
}

/// Two changes of the node made at once, one turning field I/O off and one turning it on: what
/// the I/O manager does afterwards is what the node says, whichever was made last.
#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
async fn two_node_changes_at_once_leave_field_io_as_the_node_says() {
    let dir = tempfile::tempdir().unwrap();
    let storage = Arc::new(ControllerStorage::new(dir.path()).unwrap());
    storage
        .create_project(&ProjectConfig::new("plant", "Plant"))
        .unwrap();
    std::fs::write(
        dir.path().join("plant").join("io.json"),
        json!({"connections": []}).to_string(),
    )
    .unwrap();
    storage.activate_project("plant").unwrap();
    let guard = Segment(format!(
        "mythos_node_io_{}_{}",
        std::process::id(),
        SEQ.fetch_add(1, Ordering::SeqCst)
    ));
    let _ = DefaultShm::unlink(&guard.0);
    let catalog = Arc::new(RwLock::new(TagCatalog::new()));
    let io = IoManager::<DefaultShm>::new(
        Arc::clone(&storage),
        Arc::clone(&catalog),
        guard.0.clone(),
        64,
        DriverRegistry::empty(),
    );
    let node = Arc::new(Node::open(&storage.system_dir(), NodeRole::Edge).unwrap());
    let app = create_router(
        ApiState::<DefaultShm>::new(Arc::clone(&storage), catalog, None)
            .with_io_manager(Arc::clone(&io))
            .with_node(node),
    );

    // Eight changes released together by a barrier, with the processors oversubscribed by
    // spinning threads so that a worker is taken off its processor inside the handler's few
    // synchronous steps. Without the lock the order then goes wrong within some tens of
    // rounds, in both directions (the node says off while devices are read too); without the
    // spinning threads it did not show.
    let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let processors = std::thread::available_parallelism().map_or(4, |n| n.get());
    let spinners: Vec<_> = (0..processors * 3)
        .map(|_| {
            let stop = Arc::clone(&stop);
            std::thread::spawn(move || {
                while !stop.load(Ordering::Relaxed) {
                    std::hint::spin_loop();
                }
            })
        })
        .collect();
    let mut wrong = None;
    const AT_ONCE: usize = 8;
    for round in 0..500 {
        let barrier = Arc::new(tokio::sync::Barrier::new(AT_ONCE));
        let tasks: Vec<_> = (0..AT_ONCE)
            .map(|i| {
                let (app, barrier) = (app.clone(), Arc::clone(&barrier));
                let on = (i + round) % 2 == 0;
                tokio::spawn(async move {
                    barrier.wait().await;
                    send(&app, "PUT", "/api/v1/node", Some(json!({"field_io": on}))).await
                })
            })
            .collect();
        for task in tasks {
            assert_eq!(task.await.unwrap().0, StatusCode::OK);
        }

        let (_, node) = send(&app, "GET", "/api/v1/node", None).await;
        let says_on = node["field_io"]["on"].as_bool().unwrap();
        let (_, status) = send(&app, "GET", "/api/v1/io/status", None).await;
        let note = status["note"].as_str().unwrap_or_default().to_string();
        let io_off = note.contains("field I/O is switched off on this node");
        if io_off == says_on {
            wrong = Some(format!(
                "round {round}: the node says field I/O is {}, the I/O status says {note:?}",
                if says_on { "on" } else { "off" }
            ));
            break;
        }
    }
    stop.store(true, Ordering::Relaxed);
    for spinner in spinners {
        spinner.join().unwrap();
    }
    io.shutdown().await;
    assert_eq!(wrong, None);
}

/// A change whose caller goes away while the I/O manager is busy with another reload is still
/// put in force: the node never says one thing while the I/O manager does another.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_change_whose_caller_goes_away_is_still_put_in_force() {
    let dir = tempfile::tempdir().unwrap();
    let storage = Arc::new(ControllerStorage::new(dir.path()).unwrap());
    storage
        .create_project(&ProjectConfig::new("plant", "Plant"))
        .unwrap();
    std::fs::write(
        dir.path().join("plant").join("io.json"),
        json!({"connections": []}).to_string(),
    )
    .unwrap();
    storage.activate_project("plant").unwrap();
    let guard = Segment(format!(
        "mythos_node_io_{}_{}",
        std::process::id(),
        SEQ.fetch_add(1, Ordering::SeqCst)
    ));
    let _ = DefaultShm::unlink(&guard.0);
    let catalog = Arc::new(RwLock::new(TagCatalog::new()));
    let io = IoManager::<DefaultShm>::new(
        Arc::clone(&storage),
        Arc::clone(&catalog),
        guard.0.clone(),
        64,
        DriverRegistry::empty(),
    );
    let node = Arc::new(Node::open(&storage.system_dir(), NodeRole::Edge).unwrap());
    let app = create_router(
        ApiState::<DefaultShm>::new(Arc::clone(&storage), catalog, None)
            .with_io_manager(Arc::clone(&io))
            .with_node(node),
    );
    // What the node says against what the I/O status says, when they disagree.
    let disagreement = |app: Router| async move {
        let (_, node) = send(&app, "GET", "/api/v1/node", None).await;
        let says_on = node["field_io"]["on"].as_bool().unwrap();
        let (_, status) = send(&app, "GET", "/api/v1/io/status", None).await;
        let note = status["note"].as_str().unwrap_or_default().to_string();
        let io_off = note.contains("field I/O is switched off on this node");
        (io_off == says_on).then(|| format!("the node says on={says_on}, the I/O status {note:?}"))
    };

    let mut gone_away = 0;
    for round in 0..150usize {
        let other = {
            let io = Arc::clone(&io);
            tokio::spawn(async move {
                io.reload().await;
            })
        };
        tokio::task::yield_now().await;
        let put = send(
            &app,
            "PUT",
            "/api/v1/node",
            Some(json!({"field_io": round % 2 == 1})),
        );
        if tokio::time::timeout(Duration::ZERO, put).await.is_err() {
            gone_away += 1;
        }
        other.await.unwrap();
        // The change finishes by itself; one left not in force never would.
        let mut seen = disagreement(app.clone()).await;
        for _ in 0..200 {
            if seen.is_none() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
            seen = disagreement(app.clone()).await;
        }
        assert_eq!(seen, None, "round {round}");
    }
    assert!(
        gone_away > 0,
        "no caller went away: the test showed nothing"
    );
    io.shutdown().await;
}
