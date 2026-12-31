//! The HMI service owns released canvases. Only the controller can authorize and dispatch a
//! write. No quality, force flag or permission supplied by a browser is used as evidence.
use super::ApiState;
use crate::auth::Identity;
use crate::io::{
    runtime::{now_unix_ns, DispatchCheck},
    ConnectionState, ExecutionMode,
};
use crate::namespace::TagCommunicationScope;
use crate::services::{forward, Forward};
use crate::tag::AccessMode;
use axum::http::StatusCode;
use mythos_module::protocol::RouteScope;
use mythos_pal::PlatformShm;
use mythos_shm::{QualityCode, TagFlags};
use serde::Deserialize;
use serde_json::{json, Value};

#[derive(Debug, Deserialize)]
pub(super) struct Context {
    pub project_id: String,
    pub screen_id: String,
    pub element_id: String,
    pub reason: String,
}

type Failure = (StatusCode, String);

fn unavailable(reason: impl ToString) -> Failure {
    (StatusCode::SERVICE_UNAVAILABLE, reason.to_string())
}

fn conflict(reason: &str) -> Failure {
    (StatusCode::CONFLICT, reason.into())
}

fn current(timestamp_ns: u64, now_ns: u64, interval_ms: u64, timeout_ms: u64) -> bool {
    let limit = interval_ms
        .saturating_add(timeout_ms)
        .saturating_mul(1_000_000);
    timestamp_ns != 0
        && now_ns
            .checked_sub(timestamp_ns)
            .is_some_and(|age| age <= limit)
}

struct Sample {
    value: Value,
    source: String,
    timestamp_ns: u64,
    valid_for: std::time::Duration,
}

fn valid_runtime(
    runtimes: &crate::runtimes::RuntimeStates,
    source: &str,
    project: &str,
    uri: &str,
) -> bool {
    let states = runtimes.snapshot();
    runtimes.problem().is_none()
        && states
            .iter()
            .all(|r| r.forced.is_some() && !r.forced_tags.iter().any(|tag| tag == uri))
        && source
            .strip_prefix(crate::runtimes::CONNECTION_PREFIX)
            .is_none_or(|id| {
                states
                    .iter()
                    .any(|r| r.id == id && r.mode == "run" && r.project.as_deref() == Some(project))
            })
}

async fn live_sample<S: PlatformShm + 'static>(
    state: &ApiState<S>,
    uri: &str,
    value: &Value,
    project: &str,
) -> Result<Sample, Failure> {
    let io = state
        .io_manager
        .as_ref()
        .ok_or_else(|| unavailable("no I/O manager"))?;
    let catalog = state.tag_catalog.read().await;
    let tag = catalog
        .get_by_uri(uri)
        .ok_or_else(|| (StatusCode::NOT_FOUND, "unknown HMI tag".into()))?;
    if tag.communication_scope() != TagCommunicationScope::Public
        || tag.access_mode != AccessMode::ReadWrite
    {
        return Err(conflict("this field needs a public READ_WRITE tag"));
    }
    let status = state.io_status.snapshot();
    let source = status
        .connections
        .iter()
        .find(|connection| connection.tags.iter().any(|name| name == uri))
        .ok_or_else(|| unavailable("no live connection for this tag"))?;
    if source.mode == ExecutionMode::ManualSimulation {
        return Err(conflict("simulation cannot dispatch HMI writes"));
    }
    if source.state != ConnectionState::Running
        || source.last_cycle_error.is_some()
        || source.last_cycle_unix_ms.is_none()
        || source.faults.iter().any(|fault| fault.uri == uri)
    {
        return Err(conflict("the connection has no healthy poll for this tag"));
    }
    let slot = {
        let mut reader = state
            .shm_reader
            .as_ref()
            .ok_or_else(|| unavailable("no tag bus"))?
            .write()
            .await;
        reader.update();
        reader.read_tag(tag.slot_id as usize).map_err(unavailable)?
    };
    let now_ns = now_unix_ns();
    if slot.quality != QualityCode::GOOD
        || slot.flags & TagFlags::SIMULATION_ACTIVE != 0
        || !current(
            slot.timestamp_ns,
            now_ns,
            source.poll_interval_ms,
            source.cycle_timeout_ms,
        )
    {
        return Err(conflict(
            "the HMI needs a fresh GOOD sample outside simulation",
        ));
    }
    let runtimes = io.runtimes();
    if !valid_runtime(&runtimes, &source.id, project, uri) {
        return Err(conflict("tag is forced or runtime force status is unknown"));
    }
    let (_, sample) = super::telemetry::decode_slot_value(slot.type_code, &slot.value);
    if !((sample.is_number() && value.is_number()) || (sample.is_boolean() && value.is_boolean())) {
        return Err((
            StatusCode::UNPROCESSABLE_ENTITY,
            "use the field's numeric or boolean type".into(),
        ));
    }
    let limit_ms = source
        .poll_interval_ms
        .saturating_add(source.cycle_timeout_ms);
    Ok(Sample {
        value: sample,
        source: source.id.clone(),
        timestamp_ns: slot.timestamp_ns,
        valid_for: std::time::Duration::from_millis(limit_ms)
            .saturating_sub(std::time::Duration::from_nanos(now_ns - slot.timestamp_ns)),
    })
}

pub(super) async fn validate<S: PlatformShm + 'static>(
    state: &ApiState<S>,
    identity: Option<Identity>,
    context: &Context,
    uri: &str,
    value: &Value,
) -> Result<DispatchCheck, Failure> {
    if !(1..=512).contains(&context.reason.trim().chars().count())
        || [&context.project_id, &context.screen_id, &context.element_id]
            .iter()
            .any(|id| id.trim().is_empty())
    {
        return Err((
            StatusCode::UNPROCESSABLE_ENTITY,
            "provide project_id, screen_id, element_id and a reason of 1–512 characters".into(),
        ));
    }
    let active = state.storage.get_active_project().map_err(unavailable)?;
    if active.as_deref() != Some(context.project_id.as_str()) {
        return Err(conflict("this HMI project is not active"));
    }
    let dir = state
        .storage
        .project_dir(&context.project_id)
        .map_err(unavailable)?;
    let service = state
        .services
        .as_ref()
        .and_then(|host| host.get("hmi"))
        .ok_or_else(|| unavailable("the HMI service is unavailable"))?;
    let sample = live_sample(state, uri, value, &context.project_id).await?;
    let expected = json!({"screen_id":context.screen_id, "element_id":context.element_id, "uri":uri, "value":value});
    let mut body = expected.clone();
    body["sample"] = sample.value;
    body["quality"] = json!(QualityCode::GOOD.class_str());
    let reply = forward(
        &service,
        Forward {
            scope: RouteScope::Project,
            method: "POST".into(),
            rest: "/runtime/prepare-write".into(),
            query: Default::default(),
            body: Some(body),
            identity,
            project: Some((context.project_id.clone(), dir)),
            catalog: Some(state.tag_catalog.clone()),
        },
    )
    .await;
    if reply.status != 200 {
        return Err(match reply.status {
            409 | 422 => conflict(
                reply.body["error"]
                    .as_str()
                    .unwrap_or("released binding refused"),
            ),
            _ => unavailable("cannot verify the released field with the HMI service"),
        });
    }
    if reply.body != expected {
        return Err(conflict(
            "the released HMI intent does not match the requested write",
        ));
    }
    // Another poll may have finished while the service resolved the released screen.
    dispatch_check(state, &context.project_id, uri, value).await
}

/// Both command adapters keep the same freshness, force and ownership checks
/// through dispatch. Each validates its own authorization before reaching here.
pub(super) async fn dispatch_check<S: PlatformShm + 'static>(
    state: &ApiState<S>,
    project: &str,
    uri: &str,
    value: &Value,
) -> Result<DispatchCheck, Failure> {
    let started = std::time::Instant::now();
    let sample = live_sample(state, uri, value, project).await?;
    let status = state.io_status.clone();
    let runtimes = state
        .io_manager
        .as_ref()
        .ok_or_else(|| unavailable("no I/O manager"))?
        .runtimes();
    let project = project.to_string();
    let uri = uri.to_owned();
    Ok(Box::new(move |id| {
        id == sample.source
            && started.elapsed() <= sample.valid_for
            && status.snapshot().connections.iter().any(|s| {
                s.id == id
                    && s.state == ConnectionState::Running
                    && s.mode == ExecutionMode::PhysicalHardware
                    && s.last_cycle_error.is_none()
                    && s.last_cycle_unix_ms.is_some()
                    && s.tags.contains(&uri)
                    && !s.faults.iter().any(|f| f.uri == uri)
                    && current(
                        sample.timestamp_ns,
                        now_unix_ns(),
                        s.poll_interval_ms,
                        s.cycle_timeout_ms,
                    )
            })
            && valid_runtime(&runtimes, id, &project, &uri)
    }))
}

#[cfg(test)]
mod tests {
    use super::current;

    #[test]
    fn hmi_samples_expire_after_the_next_poll_deadline_and_cannot_come_from_the_future() {
        assert!(current(1, 120_000_001, 20, 100));
        assert!(!current(1, 120_000_002, 20, 100));
        assert!(!current(0, 1, 20, 100));
        assert!(!current(2, 1, 20, 100));
    }
}
