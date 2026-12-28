//! Alarm registry at the shared tag boundary.
//!
//! Alarm definitions bind to canonical tag URIs. The registry consumes the same telemetry
//! samples exposed to HMI and MCP, so a module never invents a second variable namespace.

use mythos_alarm_runtime_core::{Alarm, Config, Event, Severity, Trigger};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

/// One field sample admitted by the scanner for alarm evaluation.
///
/// The scanner creates this after applying the sample to its slot image. That preserves the
/// last GOOD process value and source timestamp when a later read has a BAD quality.
#[derive(Debug, Clone, PartialEq)]
pub struct AlarmObservation {
    pub tag: String,
    pub quality: String,
    pub value: Option<f32>,
    pub timestamp_ns: u64,
}

/// Counters for the non-blocking scanner-to-alarm handoff.
#[derive(Debug, Default)]
pub struct AlarmRuntimeStatus {
    pub accepted: AtomicU64,
    pub dropped: AtomicU64,
    pub observe_errors: AtomicU64,
    pub task_failures: AtomicU64,
    pub degraded: std::sync::atomic::AtomicBool,
}

impl Serialize for AlarmRuntimeStatus {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let snapshot = self.snapshot();
        snapshot.serialize(serializer)
    }
}

impl AlarmRuntimeStatus {
    pub fn snapshot(&self) -> AlarmRuntimeStatusSnapshot {
        AlarmRuntimeStatusSnapshot {
            accepted: self.accepted.load(Ordering::Relaxed),
            dropped: self.dropped.load(Ordering::Relaxed),
            observe_errors: self.observe_errors.load(Ordering::Relaxed),
            task_failures: self.task_failures.load(Ordering::Relaxed),
            degraded: self.degraded.load(Ordering::Relaxed),
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
pub struct AlarmRuntimeStatusSnapshot {
    pub accepted: u64,
    pub dropped: u64,
    pub observe_errors: u64,
    pub task_failures: u64,
    pub degraded: bool,
}

/// Bounded, ordered handoff from the scanner to the host alarm registry.
#[derive(Clone, Debug)]
pub struct AlarmSink {
    tx: tokio::sync::mpsc::Sender<Vec<AlarmObservation>>,
    pub status: Arc<AlarmRuntimeStatus>,
}

impl AlarmSink {
    pub fn spawn(
        registry: Arc<AlarmRegistry>,
        capacity: usize,
    ) -> (Self, tokio::task::JoinHandle<()>) {
        let (tx, mut rx) = tokio::sync::mpsc::channel::<Vec<AlarmObservation>>(capacity.max(1));
        let status = Arc::new(AlarmRuntimeStatus::default());
        let task_status = Arc::clone(&status);
        let worker = tokio::spawn(async move {
            while let Some(batch) = rx.recv().await {
                for observation in batch {
                    match registry.observe(
                        &observation.tag,
                        &observation.quality,
                        observation.value,
                        observation.timestamp_ns,
                    ) {
                        Ok(()) => {
                            task_status.accepted.fetch_add(1, Ordering::Relaxed);
                        }
                        Err(error) => {
                            task_status.observe_errors.fetch_add(1, Ordering::Relaxed);
                            task_status.degraded.store(true, Ordering::Relaxed);
                            tracing::error!(target: "mythos::alarms", "alarm observation failed: {error}");
                        }
                    }
                }
            }
        });
        let monitor_status = Arc::clone(&status);
        let task = tokio::spawn(async move {
            if worker.await.is_err() {
                monitor_status.task_failures.fetch_add(1, Ordering::Relaxed);
                monitor_status.degraded.store(true, Ordering::Relaxed);
            }
        });
        (Self { tx, status }, task)
    }

    /// Admit a source-ordered scanner batch without ever waiting on filesystem persistence.
    pub fn try_submit(&self, batch: Vec<AlarmObservation>) {
        if batch.is_empty() {
            return;
        }
        if self.tx.try_send(batch).is_err() {
            self.status.dropped.fetch_add(1, Ordering::Relaxed);
            self.status.degraded.store(true, Ordering::Relaxed);
        }
    }
}

static PERSIST_TMP_SEQ: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "UPPERCASE")]
pub enum AlarmSeverity {
    Info,
    Warning,
    Major,
    Critical,
}

impl From<AlarmSeverity> for Severity {
    fn from(value: AlarmSeverity) -> Self {
        match value {
            AlarmSeverity::Info => Severity::Info,
            AlarmSeverity::Warning => Severity::Warning,
            AlarmSeverity::Major => Severity::Major,
            AlarmSeverity::Critical => Severity::Critical,
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "UPPERCASE")]
pub enum AlarmTrigger {
    High,
    Low,
    Boolean,
}

impl From<AlarmTrigger> for Trigger {
    fn from(value: AlarmTrigger) -> Self {
        match value {
            AlarmTrigger::High => Trigger::High,
            AlarmTrigger::Low => Trigger::Low,
            AlarmTrigger::Boolean => Trigger::Boolean,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct AlarmDefinition {
    pub id: String,
    pub tag: String,
    pub severity: AlarmSeverity,
    pub trigger: AlarmTrigger,
    #[serde(default)]
    pub threshold: f32,
    #[serde(default)]
    pub deadband: f32,
    #[serde(default)]
    pub on_delay_ms: u32,
    #[serde(default)]
    pub off_delay_ms: u32,
    #[serde(default)]
    pub latching: bool,
}

impl AlarmDefinition {
    fn alarm(&self) -> Alarm {
        Alarm::new(Config {
            severity: self.severity.into(),
            trigger: self.trigger.into(),
            threshold: self.threshold,
            deadband: self.deadband.max(0.0),
            on_delay_ms: self.on_delay_ms,
            off_delay_ms: self.off_delay_ms,
            latching: self.latching,
        })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct AlarmSnapshot {
    pub id: String,
    pub tag: String,
    pub severity: AlarmSeverity,
    pub trigger: AlarmTrigger,
    pub state: String,
    pub acknowledged: bool,
    pub condition_active: bool,
    pub quality: String,
    pub value: Option<f32>,
    pub last_event: Option<String>,
    pub updated_unix_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct AlarmEventRecord {
    /// Monotonic sequence assigned by the host registry. This remains stable across restart.
    #[serde(default)]
    pub sequence: u64,
    pub id: String,
    pub event: String,
    pub at_unix_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct Persisted {
    definitions: Vec<AlarmDefinition>,
    #[serde(default)]
    events: Vec<AlarmEventRecord>,
}

#[derive(Clone)]
struct Entry {
    definition: AlarmDefinition,
    alarm: Alarm,
    quality: String,
    value: Option<f32>,
    last_event: Option<String>,
    updated_unix_ms: u64,
}

pub struct AlarmRegistry {
    state: RwLock<HashMap<String, Entry>>,
    events: RwLock<Vec<AlarmEventRecord>>,
    operation_lock: Mutex<()>,
    path: PathBuf,
    /// Monotonic host epoch used exclusively by the alarm state machine for delays and shelving.
    /// Source and operator timestamps remain Unix milliseconds in the public history.
    clock: Instant,
    /// A corrupt or unreadable persisted registry is never treated as an empty healthy registry.
    /// Keep the server alive so the runtime status can report degraded state, but refuse writes
    /// until an operator repairs the file.
    load_error: Option<String>,
}

impl std::fmt::Debug for AlarmRegistry {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AlarmRegistry")
            .field("alarms", &self.list().len())
            .field("events", &self.events().len())
            .field("path", &self.path)
            .finish()
    }
}

impl AlarmRegistry {
    pub fn new(system_dir: impl Into<PathBuf>) -> Self {
        let path = system_dir.into().join("alarms.json");
        let (persisted, load_error) = match fs::read(&path) {
            Ok(bytes) => match serde_json::from_slice::<Persisted>(&bytes) {
                Ok(persisted) => (persisted, None),
                Err(error) => (
                    Persisted::default(),
                    Some(format!("{} is not alarm storage: {error}", path.display())),
                ),
            },
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                (Persisted::default(), None)
            }
            Err(error) => (
                Persisted::default(),
                Some(format!(
                    "cannot read alarm storage {}: {error}",
                    path.display()
                )),
            ),
        };
        let events = normalize_events(persisted.events);
        let entries = persisted
            .definitions
            .into_iter()
            .map(|definition| {
                let id = definition.id.clone();
                (
                    id,
                    Entry {
                        alarm: definition.alarm(),
                        definition,
                        quality: "UNKNOWN".to_string(),
                        value: None,
                        last_event: None,
                        updated_unix_ms: 0,
                    },
                )
            })
            .collect();
        Self {
            state: RwLock::new(entries),
            events: RwLock::new(events),
            operation_lock: Mutex::new(()),
            path,
            clock: Instant::now(),
            load_error,
        }
    }

    /// Whether persisted alarm definitions could be loaded at startup.
    pub fn load_error(&self) -> Option<&str> {
        self.load_error.as_deref()
    }

    fn ensure_loaded(&self) -> Result<(), String> {
        match self.load_error.as_deref() {
            Some(error) => Err(format!("alarm storage is unavailable: {error}")),
            None => Ok(()),
        }
    }

    pub fn list(&self) -> Vec<AlarmSnapshot> {
        let state = self.state.read().unwrap_or_else(|e| e.into_inner());
        let mut result: Vec<_> = state.values().map(snapshot).collect();
        result.sort_by(|a, b| a.id.cmp(&b.id));
        result
    }

    pub fn events(&self) -> Vec<AlarmEventRecord> {
        self.events
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn create(&self, definition: AlarmDefinition) -> Result<AlarmSnapshot, String> {
        self.ensure_loaded()?;
        validate_definition(&definition)?;
        let _operation = self
            .operation_lock
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let mut state = self.state.write().unwrap_or_else(|e| e.into_inner());
        if state.contains_key(&definition.id) {
            return Err(format!("alarm '{}' already exists", definition.id));
        }
        let id = definition.id.clone();
        let entry = Entry {
            alarm: definition.alarm(),
            definition,
            quality: "UNKNOWN".to_string(),
            value: None,
            last_event: None,
            updated_unix_ms: 0,
        };
        let answer = snapshot(&entry);
        state.insert(id.clone(), entry);
        drop(state);
        if let Err(error) = self.persist() {
            self.state
                .write()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&id);
            return Err(error);
        }
        Ok(answer)
    }

    pub fn update(&self, id: &str, definition: AlarmDefinition) -> Result<AlarmSnapshot, String> {
        self.ensure_loaded()?;
        validate_definition(&definition)?;
        if definition.id != id {
            return Err("alarm id in body must match the route".into());
        }
        let _operation = self
            .operation_lock
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let mut state = self.state.write().unwrap_or_else(|e| e.into_inner());
        let entry = state
            .get_mut(id)
            .ok_or_else(|| format!("there is no alarm '{id}'"))?;
        let before = entry.clone();
        entry.alarm = definition.alarm();
        entry.definition = definition;
        entry.quality = "UNKNOWN".to_string();
        entry.value = None;
        entry.last_event = None;
        entry.updated_unix_ms = now_ms();
        let answer = snapshot(entry);
        drop(state);
        if let Err(error) = self.persist() {
            self.state
                .write()
                .unwrap_or_else(|e| e.into_inner())
                .insert(id.to_string(), before);
            return Err(error);
        }
        Ok(answer)
    }

    pub fn delete(&self, id: &str) -> Result<(), String> {
        self.ensure_loaded()?;
        let _operation = self
            .operation_lock
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let mut state = self.state.write().unwrap_or_else(|e| e.into_inner());
        let Some(removed) = state.remove(id) else {
            return Err(format!("there is no alarm '{id}'"));
        };
        drop(state);
        if let Err(error) = self.persist() {
            self.state
                .write()
                .unwrap_or_else(|e| e.into_inner())
                .insert(id.to_string(), removed);
            return Err(error);
        }
        Ok(())
    }

    pub fn acknowledge(&self, id: &str) -> Result<AlarmSnapshot, String> {
        self.action(id, |alarm, _| alarm.acknowledge())
    }

    pub fn shelve(&self, id: &str, duration_ms: u64) -> Result<AlarmSnapshot, String> {
        self.action(id, |alarm, monotonic_ms| {
            alarm.shelve(duration_ms, monotonic_ms)
        })
    }

    pub fn unshelve(&self, id: &str) -> Result<AlarmSnapshot, String> {
        self.action(id, |alarm, _| alarm.unshelve())
    }

    /// Feed one canonical tag sample into every alarm bound to that tag.
    pub fn observe(
        &self,
        tag: &str,
        quality: &str,
        value: Option<f32>,
        timestamp_ns: u64,
    ) -> Result<(), String> {
        self.ensure_loaded()?;
        let _operation = self
            .operation_lock
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let mut state = self.state.write().unwrap_or_else(|e| e.into_inner());
        let before = state.clone();
        let events_before = self.events();
        let at_unix_ms = if timestamp_ns == 0 {
            now_ms()
        } else {
            timestamp_ns / 1_000_000
        };
        let monotonic_ms = self.monotonic_ms();
        let mut changed = false;
        for entry in state
            .values_mut()
            .filter(|entry| entry.definition.tag == tag)
        {
            entry.quality = quality.to_string();
            entry.value = value;
            entry.updated_unix_ms = at_unix_ms;
            if quality != "GOOD" {
                continue;
            }
            let Some(value) = value else { continue };
            let event = entry.alarm.update(value, monotonic_ms);
            if event != Event::None {
                if let Err(error) = record_event(
                    &mut entry.last_event,
                    &entry.definition.id,
                    event,
                    at_unix_ms,
                    &self.events,
                ) {
                    *state = before;
                    *self.events.write().unwrap_or_else(|e| e.into_inner()) = events_before;
                    return Err(error);
                }
                changed = true;
            }
        }
        drop(state);
        if changed {
            if let Err(error) = self.persist() {
                *self.state.write().unwrap_or_else(|e| e.into_inner()) = before;
                *self.events.write().unwrap_or_else(|e| e.into_inner()) = events_before;
                return Err(error);
            }
        }
        Ok(())
    }

    fn action<F>(&self, id: &str, action: F) -> Result<AlarmSnapshot, String>
    where
        F: FnOnce(&mut Alarm, u64) -> Event,
    {
        self.ensure_loaded()?;
        let at_unix_ms = now_ms();
        let monotonic_ms = self.monotonic_ms();
        let _operation = self
            .operation_lock
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let mut state = self.state.write().unwrap_or_else(|e| e.into_inner());
        let entry = state
            .get_mut(id)
            .ok_or_else(|| format!("there is no alarm '{id}'"))?;
        let before = entry.clone();
        let events_before = self.events();
        let event = action(&mut entry.alarm, monotonic_ms);
        if event == Event::None {
            return Err(format!(
                "alarm '{id}' cannot perform that action in state {:?}",
                entry.alarm.state()
            ));
        }
        if let Err(error) = record_event(&mut entry.last_event, id, event, at_unix_ms, &self.events)
        {
            entry.alarm = before.alarm;
            entry.last_event = before.last_event;
            return Err(error);
        }
        entry.updated_unix_ms = at_unix_ms;
        let answer = snapshot(entry);
        drop(state);
        if let Err(error) = self.persist() {
            self.state
                .write()
                .unwrap_or_else(|e| e.into_inner())
                .insert(id.to_string(), before);
            *self.events.write().unwrap_or_else(|e| e.into_inner()) = events_before;
            return Err(error);
        }
        Ok(answer)
    }

    fn monotonic_ms(&self) -> u64 {
        self.clock
            .elapsed()
            .as_millis()
            .try_into()
            .unwrap_or(u64::MAX)
    }

    fn persist(&self) -> Result<(), String> {
        let state = self.state.read().unwrap_or_else(|e| e.into_inner());
        let mut definitions: Vec<_> = state
            .values()
            .map(|entry| entry.definition.clone())
            .collect();
        definitions.sort_by(|a, b| a.id.cmp(&b.id));
        drop(state);
        let persisted = Persisted {
            definitions,
            events: self.events(),
        };
        let Ok(bytes) = serde_json::to_vec_pretty(&persisted) else {
            return Err("alarm definitions could not be serialized".into());
        };
        let Some(parent) = self.path.parent() else {
            return Err("alarm storage has no parent directory".into());
        };
        fs::create_dir_all(parent).map_err(|e| format!("cannot create alarm storage: {e}"))?;
        let tmp = self.path.with_extension(format!(
            "json.{}.{}.tmp",
            std::process::id(),
            PERSIST_TMP_SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        fs::write(&tmp, bytes).map_err(|e| format!("cannot write alarm storage: {e}"))?;
        fs::rename(&tmp, &self.path).map_err(|e| format!("cannot replace alarm storage: {e}"))?;
        Ok(())
    }
}

fn validate_definition(definition: &AlarmDefinition) -> Result<(), String> {
    if definition.id.trim().is_empty() || definition.id.len() > 128 {
        return Err("alarm id must be 1 to 128 characters".into());
    }
    if definition.tag.trim().is_empty() {
        return Err("alarm tag is required".into());
    }
    mythos_module::namespace::TagUri::parse(&definition.tag)
        .map_err(|error| format!("alarm tag is not a canonical shared tag URI: {error}"))?;
    if !definition.threshold.is_finite()
        || !definition.deadband.is_finite()
        || definition.deadband < 0.0
    {
        return Err(
            "alarm threshold and deadband must be finite, with a non-negative deadband".into(),
        );
    }
    Ok(())
}

fn record_event(
    last: &mut Option<String>,
    id: &str,
    event: Event,
    at_ms: u64,
    events: &RwLock<Vec<AlarmEventRecord>>,
) -> Result<(), String> {
    let name = format!("{event:?}");
    let mut history = events.write().unwrap_or_else(|e| e.into_inner());
    let sequence = history
        .last()
        .map(|record| record.sequence.checked_add(1))
        .unwrap_or(Some(1))
        .ok_or_else(|| "alarm event sequence exhausted".to_string())?;
    *last = Some(name.clone());
    history.push(AlarmEventRecord {
        sequence,
        id: id.to_string(),
        event: name,
        at_unix_ms: at_ms,
    });
    if history.len() > 1024 {
        let excess = history.len() - 1024;
        history.drain(0..excess);
    }
    Ok(())
}

fn normalize_events(mut events: Vec<AlarmEventRecord>) -> Vec<AlarmEventRecord> {
    let valid = events
        .windows(2)
        .all(|pair| pair[0].sequence < pair[1].sequence);
    if events.first().is_some_and(|event| event.sequence != 1) || !valid {
        for (index, event) in events.iter_mut().enumerate() {
            event.sequence = index as u64 + 1;
        }
    }
    events
}

fn snapshot(entry: &Entry) -> AlarmSnapshot {
    AlarmSnapshot {
        id: entry.definition.id.clone(),
        tag: entry.definition.tag.clone(),
        severity: entry.definition.severity,
        trigger: entry.definition.trigger,
        state: format!("{:?}", entry.alarm.state()),
        acknowledged: entry.alarm.acknowledged(),
        condition_active: entry.alarm.condition_active(),
        quality: entry.quality.clone(),
        value: entry.value,
        last_event: entry.last_event.clone(),
        updated_unix_ms: entry.updated_unix_ms,
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

impl Default for AlarmRegistry {
    fn default() -> Self {
        Self::new(Path::new(".mythos-system"))
    }
}

// A small helper for API clients that need to inspect an arbitrary JSON value safely.
pub fn numeric_value(value: &Value) -> Option<f32> {
    value
        .as_f64()
        .filter(|v| v.is_finite())
        .map(|v| v as f32)
        .or_else(|| value.as_bool().map(|v| if v { 1.0 } else { 0.0 }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn definition() -> AlarmDefinition {
        AlarmDefinition {
            id: "pressure-high".into(),
            tag: "external.Boiler.PT101.pressure".into(),
            severity: AlarmSeverity::Major,
            trigger: AlarmTrigger::High,
            threshold: 10.0,
            deadband: 1.0,
            on_delay_ms: 0,
            off_delay_ms: 0,
            latching: true,
        }
    }

    #[test]
    fn tag_quality_drives_alarm_and_persists_transition() {
        let dir = tempfile::tempdir().unwrap();
        let registry = AlarmRegistry::new(dir.path());
        registry.create(definition()).unwrap();
        let _ = registry.observe(
            "external.Boiler.PT101.pressure",
            "BAD_COMM_FAILURE",
            Some(20.0),
            1_000_000,
        );
        assert_eq!(registry.list()[0].quality, "BAD_COMM_FAILURE");
        assert_eq!(registry.list()[0].state, "Normal");
        let _ = registry.observe(
            "external.Boiler.PT101.pressure",
            "GOOD",
            Some(20.0),
            2_000_000,
        );
        let current = registry.list().pop().unwrap();
        assert_eq!(current.state, "Active");
        assert_eq!(current.last_event.as_deref(), Some("Activated"));
        assert_eq!(registry.events().len(), 1);
        assert_eq!(registry.events()[0].sequence, 1);
        assert!(dir.path().join("alarms.json").exists());
    }

    #[tokio::test]
    async fn alarm_delay_uses_monotonic_host_time_when_source_timestamp_goes_back() {
        let dir = tempfile::tempdir().unwrap();
        let registry = AlarmRegistry::new(dir.path());
        let mut delayed = definition();
        delayed.id = "delayed-pressure".into();
        delayed.on_delay_ms = 1;
        delayed.latching = false;
        registry.create(delayed).unwrap();

        // Deliberately use an old, fixed source timestamp for both observations. A host that
        // uses source Unix time for the delay would leave this pending forever. The registry's
        // monotonic clock advances while the test sleeps and activates deterministically.
        registry
            .observe(
                "external.Boiler.PT101.pressure",
                "GOOD",
                Some(20.0),
                1_000_000_000_000,
            )
            .unwrap();
        assert_eq!(registry.list()[0].state, "Pending");
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        registry
            .observe(
                "external.Boiler.PT101.pressure",
                "GOOD",
                Some(20.0),
                1_000_000_000_000,
            )
            .unwrap();
        assert_eq!(registry.list()[0].state, "Active");
    }

    #[tokio::test]
    async fn scanner_sink_evaluates_in_order_and_preserves_last_value_on_bad_quality() {
        let dir = tempfile::tempdir().unwrap();
        let registry = Arc::new(AlarmRegistry::new(dir.path()));
        registry.create(definition()).unwrap();
        let (sink, task) = AlarmSink::spawn(Arc::clone(&registry), 8);
        sink.try_submit(vec![AlarmObservation {
            tag: definition().tag,
            quality: "GOOD".into(),
            value: Some(20.0),
            timestamp_ns: 2_000_000,
        }]);
        sink.try_submit(vec![AlarmObservation {
            tag: "external.Boiler.PT101.pressure".into(),
            quality: "BAD_COMM_FAILURE".into(),
            value: Some(20.0),
            timestamp_ns: 2_000_000,
        }]);
        for _ in 0..50 {
            if registry.list()[0].quality == "BAD_COMM_FAILURE" {
                break;
            }
            tokio::task::yield_now().await;
        }
        let alarm = registry.list().pop().unwrap();
        assert_eq!(alarm.state, "Active");
        assert_eq!(alarm.quality, "BAD_COMM_FAILURE");
        assert_eq!(alarm.value, Some(20.0));
        assert_eq!(registry.events().len(), 1);
        drop(sink);
        task.await.unwrap();
    }

    #[tokio::test]
    async fn scanner_sink_makes_overflow_and_observe_errors_visible() {
        let dir = tempfile::tempdir().unwrap();
        let registry = Arc::new(AlarmRegistry::new(dir.path()));
        registry.create(definition()).unwrap();
        let (sink, task) = AlarmSink::spawn(Arc::clone(&registry), 1);
        for _ in 0..128 {
            sink.try_submit(vec![AlarmObservation {
                tag: "external.Boiler.PT101.pressure".into(),
                quality: "GOOD".into(),
                value: Some(20.0),
                timestamp_ns: 2_000_000,
            }]);
        }
        sink.try_submit(vec![AlarmObservation {
            tag: "external.Boiler.PT101.pressure".into(),
            quality: "GOOD".into(),
            value: Some(f32::NAN),
            timestamp_ns: 2_000_000,
        }]);
        for _ in 0..50 {
            if sink.status.snapshot().degraded {
                break;
            }
            tokio::task::yield_now().await;
        }
        let status = sink.status.snapshot();
        assert!(status.dropped > 0 || status.observe_errors > 0);
        assert!(status.degraded);
        drop(sink);
        task.await.unwrap();
    }

    #[test]
    fn alarm_operator_actions_are_bounded_and_recover_after_restart() {
        let dir = tempfile::tempdir().unwrap();
        let registry = AlarmRegistry::new(dir.path());
        registry.create(definition()).unwrap();
        let _ = registry.observe(
            "external.Boiler.PT101.pressure",
            "GOOD",
            Some(20.0),
            2_000_000,
        );
        assert!(registry.acknowledge("pressure-high").unwrap().acknowledged);
        assert!(registry.shelve("pressure-high", 10_000).is_ok());
        assert!(registry.unshelve("pressure-high").is_ok());
        let restored = AlarmRegistry::new(dir.path());
        assert_eq!(restored.list().len(), 1);
        assert_eq!(restored.list()[0].tag, "external.Boiler.PT101.pressure");
        assert_eq!(restored.events()[0].sequence, 1);
    }

    #[test]
    fn event_sequence_survives_restart_and_continues_after_legacy_events() {
        let dir = tempfile::tempdir().unwrap();
        let registry = AlarmRegistry::new(dir.path());
        registry.create(definition()).unwrap();
        let _ = registry.observe(
            "external.Boiler.PT101.pressure",
            "GOOD",
            Some(20.0),
            2_000_000,
        );
        let first = registry.events()[0].sequence;
        assert_eq!(first, 1);

        let path = dir.path().join("alarms.json");
        let mut persisted: Persisted = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        persisted.events[0].sequence = 0;
        fs::write(&path, serde_json::to_vec(&persisted).unwrap()).unwrap();

        let restored = AlarmRegistry::new(dir.path());
        assert_eq!(restored.events()[0].sequence, 1);
    }

    #[test]
    fn storage_failure_rolls_back_a_new_alarm_and_event() {
        let dir = tempfile::tempdir().unwrap();
        let registry = AlarmRegistry::new(dir.path());
        let path = dir.path().to_path_buf();
        fs::remove_dir_all(&path).unwrap();
        fs::write(&path, b"not a directory").unwrap();

        let error = registry.create(definition()).unwrap_err();
        assert!(error.contains("cannot create alarm storage"));
        assert!(registry.list().is_empty());
        assert!(registry.events().is_empty());
    }

    #[test]
    fn corrupt_alarm_storage_is_degraded_and_refuses_mutation() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("alarms.json"), b"not json").unwrap();
        let registry = AlarmRegistry::new(dir.path());

        assert!(registry.load_error().is_some());
        assert!(registry.list().is_empty());
        let error = registry.create(definition()).unwrap_err();
        assert!(
            error.starts_with("alarm storage is unavailable:"),
            "{error}"
        );
    }

    #[test]
    fn event_sequence_exhaustion_is_refused_without_mutating_history() {
        let events = RwLock::new(vec![AlarmEventRecord {
            sequence: u64::MAX,
            id: "pressure-high".into(),
            event: "Activated".into(),
            at_unix_ms: 1,
        }]);
        let mut last = None;
        let result = record_event(&mut last, "pressure-high", Event::Acknowledged, 2, &events);
        assert_eq!(result, Err("alarm event sequence exhausted".into()));
        assert!(last.is_none());
        assert_eq!(events.read().unwrap().len(), 1);
    }
}
