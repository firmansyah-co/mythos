//! Writing to a field device: `PUT /api/v1/tags/:uri/value` through the running field I/O to a
//! real Modbus TCP device (a simulator on a loopback port), and every way it is refused.
//!
//! What an answer may claim is the point of these tests. `written: true` only when the device
//! confirmed; `false` only when nothing reached it; `"unknown"` when a request went out and no
//! confirmation came back. And a write never changes what a tag reads: only the next poll does.

use axum::{
    body::Body,
    http::{Request, StatusCode},
    Router,
};
use driver_modbus::sim::ModbusSimServer;
use mythos_core::{
    api::{create_router, ApiState},
    io::{ConnectionState, DriverRegistry, IoConfig, IoRuntime, IoStatusHandle, WriteError},
    storage::ControllerStorage,
    tag::TagCatalog,
};
use mythos_pal::DefaultShm;
use mythos_plugin_sdk::{
    async_trait, MythosPlugin, PluginContext, PluginError, PluginHealthReport, PluginMetadata,
    PluginType, ProtocolDriver, SampleValue, TagDeclaration, TagSample,
};
use mythos_shm::{ShmReaderHandle, ShmWriterHandle};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::RwLock;
use tower::ServiceExt;

const CAPACITY: usize = 64;
static SEGMENT_SEQ: AtomicU32 = AtomicU32::new(0);

/// A shared-memory segment that is unique to one test and removed when the test ends.
struct Segment(String);

impl Segment {
    fn new() -> Self {
        let name = format!(
            "mythos_write_test_{}_{}",
            std::process::id(),
            SEGMENT_SEQ.fetch_add(1, Ordering::SeqCst)
        );
        let _ = DefaultShm::unlink(&name);
        Self(name)
    }
}

impl Drop for Segment {
    fn drop(&mut self) {
        let _ = DefaultShm::unlink(&self.0);
    }
}

struct Rig {
    router: Router,
    runtime: IoRuntime,
    status: IoStatusHandle,
    _segment: Segment,
    _storage_dir: tempfile::TempDir,
}

async fn rig_with(config: Value, registry: DriverRegistry) -> Rig {
    let segment = Segment::new();
    let storage_dir = tempfile::tempdir().unwrap();
    let storage = Arc::new(ControllerStorage::new(storage_dir.path()).unwrap());
    let catalog = Arc::new(RwLock::new(TagCatalog::new()));
    let config: IoConfig = serde_json::from_value(config).expect("io config must parse");
    config.validate().expect("io config must validate");
    let writer = ShmWriterHandle::<DefaultShm>::new(&segment.0, CAPACITY).unwrap();
    let status = IoStatusHandle::default();
    let runtime = IoRuntime::start(
        config,
        None,
        &registry,
        Arc::clone(&catalog),
        writer,
        status.clone(),
    )
    .await;
    let reader = ShmReaderHandle::<DefaultShm>::new(&segment.0, CAPACITY).unwrap();
    let state =
        ApiState::<DefaultShm>::new(storage, catalog, Some(reader)).with_io_status(status.clone());
    Rig {
        router: create_router(state),
        runtime,
        status,
        _segment: segment,
        _storage_dir: storage_dir,
    }
}

fn modbus_registry() -> DriverRegistry {
    let mut registry = DriverRegistry::empty();
    registry.register("modbus", || Box::new(driver_modbus::ModbusDriver::new()));
    registry
}

const SETPOINT: &str = "external.BoilerRoom.TIC101.setpoint";
const SIGNED: &str = "external.BoilerRoom.TIC101.offset";
const SCALED: &str = "external.BoilerRoom.TIC101.gain";
const MEASURED: &str = "external.BoilerRoom.TT101.temperature";
const WIDE: &str = "external.BoilerRoom.FQ101.total";

/// A device with a writable setpoint (holding 0), a signed one (holding 1), a scaled one
/// (holding 2, 0.1 per count), a measurement (input 0) and a two-register total (holding 10).
/// `poll_interval_ms` is how often the tags are read back.
async fn plant(sim: &ModbusSimServer, poll_interval_ms: u64) -> Rig {
    rig_with(
        json!({"connections": [{
            "id": "plc1",
            "driver": "modbus",
            "poll_interval_ms": poll_interval_ms,
            "config": {
                "transport": "tcp",
                "host": "127.0.0.1",
                "port": sim.port(),
                "timeout_ms": 300,
                "mappings": [
                    {"uri": SETPOINT, "address": 0, "function_code": 3},
                    {"uri": SIGNED, "address": 1, "function_code": 3, "data_type": "i16"},
                    {"uri": SCALED, "address": 2, "function_code": 3, "scale": 0.1},
                    {"uri": MEASURED, "address": 0, "function_code": 4},
                    {"uri": WIDE, "address": 10, "function_code": 3, "data_type": "u32"}
                ]
            }
        }]}),
        modbus_registry(),
    )
    .await
}

async fn put_value(router: &Router, uri: &str, body: Value) -> (StatusCode, Value) {
    let response = router
        .clone()
        .oneshot(
            Request::builder()
                .method("PUT")
                .uri(format!("/api/v1/tags/{uri}/value"))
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

async fn put_hmi_value(router: &Router, uri: &str, body: Value) -> (StatusCode, Value) {
    let response = router
        .clone()
        .oneshot(
            Request::builder()
                .method("PUT")
                .uri(format!("/api/v1/hmi/tags/{uri}/value"))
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

async fn get_json(router: &Router, path: &str) -> Value {
    let response = router
        .clone()
        .oneshot(Request::builder().uri(path).body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK, "GET {path}");
    let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
        .await
        .unwrap();
    serde_json::from_slice(&bytes).unwrap()
}

/// The tag's entry in `GET /api/v1/tags/values`.
async fn reading(router: &Router, uri: &str) -> Value {
    let all = get_json(router, "/api/v1/tags/values").await;
    all["updates"]
        .as_array()
        .expect("tag values are a list of updates")
        .iter()
        .find(|t| t["uri"] == uri)
        .unwrap_or_else(|| panic!("no tag {uri} in {all}"))
        .clone()
}

/// Wait until the tag reads `value` with GOOD quality, or panic with what it read last.
async fn reads(router: &Router, uri: &str, value: Value) {
    let mut last = Value::Null;
    for _ in 0..200 {
        last = reading(router, uri).await;
        if last["quality_name"] == "GOOD" && last["value"] == value {
            return;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("{uri} never read {value}; last: {last}");
}

#[tokio::test]
async fn an_operator_writes_a_setpoint_the_device_takes_it_and_the_tag_reads_it_back() {
    let sim = ModbusSimServer::start("127.0.0.1:0").await.unwrap();
    sim.set_holding(0, 10).await;
    let rig = plant(&sim, 50).await;
    reads(&rig.router, SETPOINT, json!(10)).await;

    let (status, body) = put_value(&rig.router, SETPOINT, json!({"value": 42})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body, json!({"uri": SETPOINT, "written": true}));
    assert_eq!(
        sim.holding(0).await,
        Some(42),
        "the device holds what was written"
    );
    reads(&rig.router, SETPOINT, json!(42)).await;

    // A signed register takes a negative value; a scaled one is written in engineering units.
    let (status, body) = put_value(&rig.router, SIGNED, json!({"value": -7})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(sim.holding(1).await, Some((-7i16) as u16));
    let (status, body) = put_value(&rig.router, SCALED, json!({"value": 2.5})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(sim.holding(2).await, Some(25), "2.5 at 0.1 per count");

    rig.runtime.shutdown().await;
}

#[tokio::test]
async fn an_hmi_intent_requires_reason_and_records_its_element_in_the_audit_ledger() {
    let sim = ModbusSimServer::start("127.0.0.1:0").await.unwrap();
    sim.set_holding(0, 10).await;
    let rig = plant(&sim, 50).await;
    reads(&rig.router, SETPOINT, json!(10)).await;

    let (status, body) = put_hmi_value(
        &rig.router,
        SETPOINT,
        json!({"value": 42, "project_id": "plant", "screen_id":"boiler", "element_id": "steam-setpoint", "reason": "operator adjustment"}),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(body["written"], false);

    let audit = get_json(&rig.router, "/api/v1/system/audit?limit=20").await;
    let records = audit.as_array().unwrap();
    assert!(records.iter().any(|record| {
        record["action"] == "hmi_write_attempt"
            && record["value"]["element_id"] == "steam-setpoint"
            && record["value"]["reason"] == "operator adjustment"
    }));
    assert!(records.iter().any(|record| {
        record["action"] == "hmi_write_result"
            && record["outcome"] == "refused"
            && record["value"]["element_id"] == "steam-setpoint"
    }));

    let (status, body) = put_hmi_value(
        &rig.router,
        SETPOINT,
        json!({"value": 43, "project_id": "plant", "screen_id":"boiler", "element_id": "steam-setpoint", "reason": "  "}),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{body}");
    assert_eq!(sim.holding(0).await, Some(10));
    rig.runtime.shutdown().await;
}

#[tokio::test]
async fn a_write_does_not_change_what_the_tag_reads_only_the_next_poll_does() {
    let sim = ModbusSimServer::start("127.0.0.1:0").await.unwrap();
    sim.set_holding(0, 10).await;
    // Read every ten seconds: within this test, once.
    let rig = plant(&sim, 10_000).await;
    reads(&rig.router, SETPOINT, json!(10)).await;

    let (status, body) = put_value(&rig.router, SETPOINT, json!({"value": 42})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(sim.holding(0).await, Some(42));

    // The device holds 42 and nothing has read it since: the tag still says what was read.
    tokio::time::sleep(Duration::from_millis(200)).await;
    let now = reading(&rig.router, SETPOINT).await;
    assert_eq!(
        now["value"],
        json!(10),
        "shown is what was read, not what was asked: {now}"
    );

    rig.runtime.shutdown().await;
}

#[tokio::test]
async fn a_tag_says_whether_it_can_be_written_and_a_read_only_one_is_refused_without_asking_the_device(
) {
    let sim = ModbusSimServer::start("127.0.0.1:0").await.unwrap();
    sim.set_holding(0, 0).await;
    sim.set_holding(10, 1).await;
    sim.set_holding(11, 2).await;
    let rig = plant(&sim, 50).await;
    reads(&rig.router, SETPOINT, json!(0)).await;

    for (uri, mode) in [
        (SETPOINT, "READ_WRITE"),
        (SIGNED, "READ_WRITE"),
        (MEASURED, "READ_ONLY"),
        (WIDE, "READ_ONLY"),
    ] {
        let meta = get_json(&rig.router, &format!("/api/v1/tags/{uri}")).await;
        assert_eq!(meta["access_mode"], mode, "{uri}: {meta}");
    }

    // An input register cannot be written at all.
    let (status, body) = put_value(&rig.router, MEASURED, json!({"value": 1})).await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(body["written"], json!(false), "{body}");
    assert!(
        body["error"].as_str().unwrap().contains("read-only"),
        "{body}"
    );

    // A value spanning two registers would need a multi-register write, which does not exist.
    let (status, body) = put_value(&rig.router, WIDE, json!({"value": 5})).await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(sim.holding(10).await, Some(1), "untouched");
    assert_eq!(sim.holding(11).await, Some(2), "untouched");

    rig.runtime.shutdown().await;
}

#[tokio::test]
async fn a_value_that_does_not_fit_or_is_not_a_value_is_refused_and_nothing_is_written() {
    let sim = ModbusSimServer::start("127.0.0.1:0").await.unwrap();
    sim.set_holding(0, 10).await;
    let rig = plant(&sim, 50).await;
    reads(&rig.router, SETPOINT, json!(10)).await;

    for value in [
        json!(70000),
        json!(-1),
        json!("42"),
        json!(null),
        json!([1]),
    ] {
        let (status, body) = put_value(&rig.router, SETPOINT, json!({ "value": value })).await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{value}: {body}");
        assert_eq!(body["written"], json!(false), "{value}: {body}");
        assert!(
            body["error"]
                .as_str()
                .unwrap()
                .starts_with("nothing was written"),
            "{value}: {body}"
        );
    }
    // What is not a number or a boolean is refused here, whatever a driver would make of it.
    let (_, body) = put_value(&rig.router, SETPOINT, json!({"value": "42"})).await;
    assert!(
        body["error"]
            .as_str()
            .unwrap()
            .contains("must be a number or a boolean"),
        "{body}"
    );
    assert_eq!(
        sim.holding(0).await,
        Some(10),
        "never wrapped, clamped or guessed"
    );

    rig.runtime.shutdown().await;
}

#[tokio::test]
async fn a_tag_nothing_provides_and_a_tag_of_another_device_are_refused() {
    let sim = ModbusSimServer::start("127.0.0.1:0").await.unwrap();
    sim.set_holding(0, 0).await;
    let rig = plant(&sim, 50).await;
    reads(&rig.router, SETPOINT, json!(0)).await;

    let (status, body) = put_value(&rig.router, "external.Nowhere.X1.y", json!({"value": 1})).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body}");
    assert_eq!(body["written"], json!(false), "{body}");

    // A tag read from another device of the plant (ADR-012 §2.6) is named with the device.
    let (status, body) = put_value(
        &rig.router,
        &format!("edge1:{SETPOINT}"),
        json!({"value": 1}),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert!(
        body["error"].as_str().unwrap().contains("another device"),
        "{body}"
    );
    assert_eq!(sim.holding(0).await, Some(0));

    rig.runtime.shutdown().await;
}

#[tokio::test]
async fn when_the_device_does_not_answer_the_write_is_reported_unknown_never_as_done_or_not_done() {
    let sim = ModbusSimServer::start("127.0.0.1:0").await.unwrap();
    sim.set_holding(0, 10).await;
    let rig = plant(&sim, 10_000).await;
    reads(&rig.router, SETPOINT, json!(10)).await;

    sim.stop();
    drop(sim);
    tokio::time::sleep(Duration::from_millis(50)).await;

    let (status, body) = put_value(&rig.router, SETPOINT, json!({"value": 42})).await;
    assert_eq!(status, StatusCode::BAD_GATEWAY, "{body}");
    assert_eq!(body["written"], json!("unknown"), "{body}");
    assert!(
        body["error"]
            .as_str()
            .unwrap()
            .contains("not known whether it took the value"),
        "{body}"
    );

    rig.runtime.shutdown().await;
}

#[tokio::test]
async fn once_its_connection_is_gone_a_tag_can_no_longer_be_written() {
    let sim = ModbusSimServer::start("127.0.0.1:0").await.unwrap();
    sim.set_holding(0, 10).await;
    let mut rig = plant(&sim, 50).await;
    reads(&rig.router, SETPOINT, json!(10)).await;

    let registry = modbus_registry();
    rig.runtime
        .apply(
            IoConfig {
                connections: vec![],
            },
            None,
            &registry,
        )
        .await;

    let (status, body) = put_value(&rig.router, SETPOINT, json!({"value": 42})).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body}");
    assert_eq!(sim.holding(0).await, Some(10));

    rig.runtime.shutdown().await;
}

// -----------------------------------------------------------------------------
// A driver that never answers a write
// -----------------------------------------------------------------------------

const STUCK_URI: &str = "external.Test.Stuck.value";
static WRITES_SEEN: AtomicU32 = AtomicU32::new(0);
static RESTARTED_AFTER_WRITE: AtomicBool = AtomicBool::new(false);

/// Reads fine; a write to it never returns.
struct NeverAnswersWrites;

#[async_trait]
impl MythosPlugin for NeverAnswersWrites {
    fn metadata(&self) -> PluginMetadata {
        PluginMetadata {
            id: "test.never-answers-writes".into(),
            name: "never answers a write".into(),
            version: "0".into(),
            author: "test".into(),
            description: String::new(),
            plugin_type: PluginType::ProtocolDriver,
            capabilities: vec![],
        }
    }
    async fn init(&mut self, _ctx: &PluginContext) -> Result<(), PluginError> {
        Ok(())
    }
    async fn start(&mut self, _ctx: &PluginContext, _config: &Value) -> Result<(), PluginError> {
        if WRITES_SEEN.load(Ordering::SeqCst) > 0 {
            RESTARTED_AFTER_WRITE.store(true, Ordering::SeqCst);
        }
        Ok(())
    }
    async fn stop(&mut self, _ctx: &PluginContext) -> Result<(), PluginError> {
        Ok(())
    }
    async fn health_check(&self) -> Result<PluginHealthReport, PluginError> {
        Ok(PluginHealthReport::healthy("test"))
    }
}

#[async_trait]
impl ProtocolDriver for NeverAnswersWrites {
    async fn describe_config(&self, _config: &Value) -> Result<Vec<TagDeclaration>, PluginError> {
        Ok(self.declared_tags())
    }
    fn declared_tags(&self) -> Vec<TagDeclaration> {
        vec![TagDeclaration {
            uri: STUCK_URI.into(),
            description: "test".into(),
            writable: true,
            text: false,
        }]
    }
    async fn poll_cycle(&mut self, _ctx: &PluginContext) -> Result<Vec<TagSample>, PluginError> {
        Ok(vec![TagSample::value(STUCK_URI, SampleValue::I32(7))])
    }
    async fn write_tag(
        &mut self,
        _ctx: &PluginContext,
        _tag_uri: &str,
        _value: &Value,
    ) -> Result<(), PluginError> {
        WRITES_SEEN.fetch_add(1, Ordering::SeqCst);
        std::future::pending::<()>().await;
        unreachable!()
    }
}

#[tokio::test]
async fn a_write_the_driver_never_answers_ends_at_the_deadline_as_unknown_and_reading_goes_on() {
    let mut registry = DriverRegistry::empty();
    registry.register("stuck", || Box::new(NeverAnswersWrites));
    let rig = rig_with(
        json!({"connections": [{
            "id": "stuck",
            "driver": "stuck",
            "poll_interval_ms": 50,
            "cycle_timeout_ms": 300,
            "config": {}
        }]}),
        registry,
    )
    .await;
    reads(&rig.router, STUCK_URI, json!(7)).await;

    let started = std::time::Instant::now();
    let answer = rig.status.write_tag(STUCK_URI, json!(1)).await;
    assert!(
        matches!(&answer, Err(WriteError::NotConfirmed(why)) if why.contains("300 ms")),
        "{answer:?}"
    );
    assert!(
        started.elapsed() < Duration::from_secs(3),
        "bounded by the deadline"
    );
    assert_eq!(
        WRITES_SEEN.load(Ordering::SeqCst),
        1,
        "the driver was asked once"
    );

    // The driver was restarted, as after a poll that overran, and the tag is read again.
    let before = rig.status.snapshot().connections[0].cycles_completed;
    for _ in 0..100 {
        if rig.status.snapshot().connections[0].cycles_completed > before + 1 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert!(
        rig.status.snapshot().connections[0].cycles_completed > before + 1,
        "polling continues after the write"
    );
    assert!(RESTARTED_AFTER_WRITE.load(Ordering::SeqCst));
    reads(&rig.router, STUCK_URI, json!(7)).await;

    rig.runtime.shutdown().await;
}

// -----------------------------------------------------------------------------
// A driver that declares texts: tags with no slot on the bus (ADR-014, D5e part 3b)
// -----------------------------------------------------------------------------

const TEXTS_BUS_URI: &str = "external.Test.Texts.n";
static TEXTS_WRITTEN: std::sync::Mutex<Vec<(String, Value)>> = std::sync::Mutex::new(Vec::new());
/// The writes of the connections that say who they are (`who`): who was asked, for what.
static NAMED_WRITTEN: std::sync::Mutex<Vec<(String, String, Value)>> =
    std::sync::Mutex::new(Vec::new());

/// One number on the bus, and the texts its configuration names (`texts`), writable or not
/// (`writable`). It records every write it is asked for.
#[derive(Default)]
struct DeclaresTexts {
    config: Value,
}

impl DeclaresTexts {
    fn declared(config: &Value) -> Vec<TagDeclaration> {
        let bus = config["bus"].as_str().unwrap_or(TEXTS_BUS_URI);
        let mut all = vec![TagDeclaration {
            uri: bus.into(),
            description: "a number".into(),
            writable: true,
            text: false,
        }];
        for text in config["texts"].as_array().into_iter().flatten() {
            all.push(TagDeclaration {
                uri: text.as_str().unwrap().into(),
                description: "a text".into(),
                writable: config["writable"] == json!(true),
                text: true,
            });
        }
        all
    }
}

#[async_trait]
impl MythosPlugin for DeclaresTexts {
    fn metadata(&self) -> PluginMetadata {
        PluginMetadata {
            id: "test.declares-texts".into(),
            name: "declares texts".into(),
            version: "0".into(),
            author: "test".into(),
            description: String::new(),
            plugin_type: PluginType::ProtocolDriver,
            capabilities: vec![],
        }
    }
    async fn init(&mut self, _ctx: &PluginContext) -> Result<(), PluginError> {
        Ok(())
    }
    async fn start(&mut self, _ctx: &PluginContext, config: &Value) -> Result<(), PluginError> {
        self.config = config.clone();
        Ok(())
    }
    async fn stop(&mut self, _ctx: &PluginContext) -> Result<(), PluginError> {
        Ok(())
    }
    async fn health_check(&self) -> Result<PluginHealthReport, PluginError> {
        Ok(PluginHealthReport::healthy("test"))
    }
}

#[async_trait]
impl ProtocolDriver for DeclaresTexts {
    async fn describe_config(&self, config: &Value) -> Result<Vec<TagDeclaration>, PluginError> {
        Ok(Self::declared(config))
    }
    fn declared_tags(&self) -> Vec<TagDeclaration> {
        Self::declared(&self.config)
    }
    async fn poll_cycle(&mut self, _ctx: &PluginContext) -> Result<Vec<TagSample>, PluginError> {
        let bus = self.config["bus"].as_str().unwrap_or(TEXTS_BUS_URI);
        Ok(vec![TagSample::value(bus, SampleValue::I32(7))])
    }
    async fn write_tag(
        &mut self,
        _ctx: &PluginContext,
        tag_uri: &str,
        value: &Value,
    ) -> Result<(), PluginError> {
        match self.config["who"].as_str() {
            Some(who) => NAMED_WRITTEN.lock().unwrap().push((
                who.to_string(),
                tag_uri.to_string(),
                value.clone(),
            )),
            None => TEXTS_WRITTEN
                .lock()
                .unwrap()
                .push((tag_uri.to_string(), value.clone())),
        }
        Ok(())
    }
}

/// A text a driver declares has no slot and is not in the catalog, and is written through the
/// one write path a tag is: a text for it, a number or a boolean for a tag of the bus, each
/// refused the other before the driver is asked. What a write finds is what the running
/// driver declares: after a driver is replaced in place, its texts and their writability.
#[tokio::test]
async fn a_declared_text_has_no_slot_and_is_written_a_text_through_the_one_write_path() {
    const LABEL: &str = "internal.Test.Texts.label";
    const RENAMED: &str = "internal.Test.Texts.renamed";
    let registry = || {
        let mut registry = DriverRegistry::empty();
        registry.register("texts", || Box::new(DeclaresTexts::default()));
        registry
    };
    let config = |connections: Value| -> IoConfig {
        serde_json::from_value(json!({ "connections": connections })).unwrap()
    };
    let one = |texts: Value, writable: bool| {
        json!({"id": "t", "driver": "texts", "poll_interval_ms": 50,
               "config": {"texts": texts, "writable": writable}})
    };
    let mut rig = rig_with(
        json!({"connections": [one(json!([LABEL]), true)]}),
        registry(),
    )
    .await;
    reads(&rig.router, TEXTS_BUS_URI, json!(7)).await;
    let written = || std::mem::take(&mut *TEXTS_WRITTEN.lock().unwrap());

    // No slot, no place in the catalog, and not among the connection's tags of the bus.
    let listed = get_json(&rig.router, "/api/v1/tags").await;
    let listed: Vec<&str> = listed
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["uri"].as_str())
        .collect();
    assert_eq!(listed, [TEXTS_BUS_URI]);
    assert_eq!(rig.status.snapshot().connections[0].tags, [TEXTS_BUS_URI]);

    // A text for a text, a number for a number: the driver is asked.
    assert_eq!(rig.status.write_tag(LABEL, json!("pump 1")).await, Ok(()));
    assert_eq!(rig.status.write_tag(TEXTS_BUS_URI, json!(3)).await, Ok(()));
    assert_eq!(
        written(),
        [
            (LABEL.to_string(), json!("pump 1")),
            (TEXTS_BUS_URI.to_string(), json!(3))
        ]
    );
    // The other way round each is refused here, and the driver is not asked.
    for (uri, value, said) in [
        (
            LABEL,
            json!(3),
            "the value must be a text: this tag is a text",
        ),
        (
            LABEL,
            json!(true),
            "the value must be a text: this tag is a text",
        ),
        (
            TEXTS_BUS_URI,
            json!("3"),
            "the value must be a number or a boolean: this tag holds no text",
        ),
    ] {
        let (status, body) = put_value(&rig.router, uri, json!({ "value": value })).await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{uri}: {body}");
        assert_eq!(body["written"], json!(false), "{uri}: {body}");
        assert!(
            body["error"].as_str().unwrap().contains(said),
            "{uri}: {body}"
        );
    }
    assert_eq!(written(), []);

    // Replaced in place by a driver that declares another text: the one before is no target,
    // the new one is.
    let report = rig
        .runtime
        .apply(
            config(json!([one(json!([RENAMED]), true)])),
            None,
            &registry(),
        )
        .await;
    assert_eq!(report.swapped, ["t"], "{report:?}");
    assert_eq!(
        rig.status.write_tag(LABEL, json!("x")).await,
        Err(WriteError::UnknownTag)
    );
    assert_eq!(rig.status.write_tag(RENAMED, json!("x")).await, Ok(()));
    assert_eq!(written(), [(RENAMED.to_string(), json!("x"))]);

    // Replaced in place by one that declares it read-only: refused without asking it.
    let report = rig
        .runtime
        .apply(
            config(json!([one(json!([RENAMED]), false)])),
            None,
            &registry(),
        )
        .await;
    assert_eq!(report.swapped, ["t"], "{report:?}");
    assert_eq!(
        rig.status.write_tag(RENAMED, json!("x")).await,
        Err(WriteError::ReadOnly)
    );
    assert_eq!(written(), []);

    // A text's name is one name: a connection whose text is a tag another source provides is
    // not started, and that tag stays the other's.
    let report = rig
        .runtime
        .apply(
            config(json!([
                one(json!([RENAMED]), true),
                {"id": "u", "driver": "texts", "poll_interval_ms": 50,
                 "config": {"bus": "external.Test.Other.n", "texts": [TEXTS_BUS_URI], "writable": true}}
            ])),
            None,
            &registry(),
        )
        .await;
    assert!(
        report.failed.iter().any(|(id, why)| id == "u"
            && why.contains(&format!(
                "tag '{TEXTS_BUS_URI}' is already provided by another source"
            ))),
        "{report:?}"
    );
    assert_eq!(rig.status.write_tag(TEXTS_BUS_URI, json!(4)).await, Ok(()));
    assert_eq!(written(), [(TEXTS_BUS_URI.to_string(), json!(4))]);

    // Nor does a running connection take, with a new driver, a text that is another source's
    // tag or another connection's text. It is settled as a changed tag of the bus is: the
    // connection gives up its names and is not started, and the name stays the other's.
    let other = json!({"id": "v", "driver": "texts", "poll_interval_ms": 50,
        "config": {"bus": "external.Test.Other.n", "texts": ["internal.Test.Other.label"], "writable": true}});
    let report = rig
        .runtime
        .apply(
            config(json!([one(json!([RENAMED]), true), other])),
            None,
            &registry(),
        )
        .await;
    assert_eq!(report.started, ["v"], "{report:?}");
    for taken in ["external.Test.Other.n", "internal.Test.Other.label"] {
        let report = rig
            .runtime
            .apply(
                config(json!([one(json!([taken]), true), other])),
                None,
                &registry(),
            )
            .await;
        assert!(
            report.failed.iter().any(|(id, why)| id == "t"
                && why.contains(&format!(
                    "tag '{taken}' is already provided by another source"
                ))),
            "{taken}: {report:?}"
        );
        assert_eq!(
            rig.status.write_tag(RENAMED, json!("gone")).await,
            Err(WriteError::UnknownTag)
        );
        assert_eq!(
            rig.status
                .write_tag("internal.Test.Other.label", json!("still"))
                .await,
            Ok(())
        );
        assert_eq!(
            rig.status.write_tag(taken, json!(1)).await,
            if taken == "external.Test.Other.n" {
                Ok(())
            } else {
                Err(WriteError::Refused(
                    "the value must be a text: this tag is a text".to_string(),
                ))
            },
            "{taken} is still what the other connection declared"
        );
        let states: Vec<(String, ConnectionState)> = rig
            .status
            .snapshot()
            .connections
            .iter()
            .map(|c| (c.id.clone(), c.state))
            .collect();
        assert_eq!(states[0], ("t".to_string(), ConnectionState::ConfigError));
        assert_ne!(states[1].1, ConnectionState::ConfigError, "{states:?}");
        written();
    }
    // A connection whose tag of the bus is another connection's text is not started either.
    let report = rig
        .runtime
        .apply(
            config(json!([
                one(json!([RENAMED]), true),
                other,
                {"id": "w", "driver": "texts", "poll_interval_ms": 50,
                 "config": {"bus": RENAMED, "texts": [], "writable": true}}
            ])),
            None,
            &registry(),
        )
        .await;
    assert_eq!(report.started, ["t"], "{report:?}");
    assert!(
        report.failed.iter().any(|(id, why)| id == "w"
            && why.contains(&format!(
                "tag '{RENAMED}' is already provided by another source"
            ))),
        "{report:?}"
    );

    // Its connection gone, a text is no longer written.
    rig.runtime
        .apply(config(json!([])), None, &registry())
        .await;
    assert_eq!(
        rig.status.write_tag(RENAMED, json!("x")).await,
        Err(WriteError::UnknownTag)
    );
    assert_eq!(written(), []);

    rig.runtime.shutdown().await;
}

/// A name changes hands in one download, and the order of the connections in the configuration
/// does not decide it: a text moves from one connection to the one before it, a connection's
/// own tag of the bus becomes its text, and its own text its tag of the bus. Each is what the
/// connection that now declares it says, and nothing is refused.
#[tokio::test]
async fn a_name_that_changes_hands_in_one_download_is_the_new_holders() {
    const LABEL: &str = "internal.Test.Moves.label";
    const A: &str = "external.Test.MovesA.n";
    const B: &str = "external.Test.MovesB.n";
    const C: &str = "external.Test.MovesC.n";
    let registry = || {
        let mut registry = DriverRegistry::empty();
        registry.register("texts", || Box::new(DeclaresTexts::default()));
        registry
    };
    let config = |connections: Value| -> IoConfig {
        serde_json::from_value(json!({ "connections": connections })).unwrap()
    };
    let conn = |id: &str, bus: &str, texts: Value| {
        json!({"id": id, "driver": "texts", "poll_interval_ms": 50,
               "config": {"who": id, "bus": bus, "texts": texts, "writable": true}})
    };
    let asked = || std::mem::take(&mut *NAMED_WRITTEN.lock().unwrap());
    let mut rig = rig_with(
        json!({"connections": [conn("a", A, json!([])), conn("b", B, json!([LABEL]))]}),
        registry(),
    )
    .await;
    assert_eq!(rig.status.write_tag(LABEL, json!("one")).await, Ok(()));
    assert_eq!(
        asked(),
        [("b".to_string(), LABEL.to_string(), json!("one"))]
    );

    // The text moves to the connection listed first, which is looked at while the other still
    // holds it.
    let report = rig
        .runtime
        .apply(
            config(json!([
                conn("a", A, json!([LABEL])),
                conn("b", B, json!([]))
            ])),
            None,
            &registry(),
        )
        .await;
    assert_eq!(report.failed, [], "{report:?}");
    assert_eq!(report.restarted, ["a"], "{report:?}");
    assert_eq!(report.swapped, ["b"], "{report:?}");
    assert_eq!(rig.status.write_tag(LABEL, json!("two")).await, Ok(()));
    assert_eq!(
        asked(),
        [("a".to_string(), LABEL.to_string(), json!("two"))]
    );

    // And back, to the connection listed last: each is replaced in place.
    let report = rig
        .runtime
        .apply(
            config(json!([
                conn("a", A, json!([])),
                conn("b", B, json!([LABEL]))
            ])),
            None,
            &registry(),
        )
        .await;
    assert_eq!(report.failed, [], "{report:?}");
    assert_eq!(report.swapped, ["a", "b"], "{report:?}");
    assert_eq!(rig.status.write_tag(LABEL, json!("three")).await, Ok(()));
    assert_eq!(
        asked(),
        [("b".to_string(), LABEL.to_string(), json!("three"))]
    );

    // A connection's own tag of the bus becomes its text: its own name, not another source's.
    let report = rig
        .runtime
        .apply(
            config(json!([
                conn("a", C, json!([A])),
                conn("b", B, json!([LABEL]))
            ])),
            None,
            &registry(),
        )
        .await;
    assert_eq!(report.failed, [], "{report:?}");
    assert_eq!(report.restarted, ["a"], "{report:?}");
    assert_eq!(rig.status.write_tag(A, json!("a text now")).await, Ok(()));
    assert_eq!(
        rig.status.write_tag(A, json!(1)).await,
        Err(WriteError::Refused(
            "the value must be a text: this tag is a text".to_string()
        ))
    );
    assert_eq!(
        asked(),
        [("a".to_string(), A.to_string(), json!("a text now"))]
    );

    // And its own text its tag of the bus.
    let report = rig
        .runtime
        .apply(
            config(json!([
                conn("a", A, json!([])),
                conn("b", B, json!([LABEL]))
            ])),
            None,
            &registry(),
        )
        .await;
    assert_eq!(report.failed, [], "{report:?}");
    assert_eq!(report.restarted, ["a"], "{report:?}");
    assert_eq!(rig.status.write_tag(A, json!(1)).await, Ok(()));
    assert_eq!(
        rig.status.write_tag(A, json!("no text now")).await,
        Err(WriteError::Refused(
            "the value must be a number or a boolean: this tag holds no text".to_string()
        ))
    );
    assert_eq!(asked(), [("a".to_string(), A.to_string(), json!(1))]);

    // A text that is not a name of the tag namespace is not started under it.
    let report = rig
        .runtime
        .apply(
            config(json!([
                conn("a", A, json!(["internal.Test.Moves.not a name"])),
                conn("b", B, json!([LABEL]))
            ])),
            None,
            &registry(),
        )
        .await;
    assert!(
        report.failed.iter().any(|(id, why)| id == "a"
            && why.starts_with("tag 'internal.Test.Moves.not a name' is not valid: ")),
        "{report:?}"
    );
    assert_eq!(
        rig.status
            .write_tag("internal.Test.Moves.not a name", json!("x"))
            .await,
        Err(WriteError::UnknownTag)
    );

    rig.runtime.shutdown().await;
}
