use crate::alarms::{AlarmDefinition, AlarmEventRecord, AlarmRegistry, AlarmSnapshot};
use crate::api::state::ApiState;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::Json;
use mythos_pal::PlatformShm;
use serde::Deserialize;
use serde_json::json;
use std::sync::Arc;

pub async fn list<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
) -> Json<Vec<AlarmSnapshot>> {
    Json(state.alarms.list())
}

pub async fn events<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
) -> Json<Vec<AlarmEventRecord>> {
    Json(state.alarms.events())
}

pub async fn runtime_status<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
) -> Json<crate::alarms::AlarmRuntimeStatusSnapshot> {
    let mut status = state.alarm_runtime_status.snapshot();
    // A corrupt persisted registry is kept out of the live state and all mutations are refused.
    // Include it in the same degraded signal consumed by the banner and faceplate so an empty
    // list cannot be mistaken for a healthy controller with no configured alarms.
    if state.alarms.load_error().is_some() {
        status.degraded = true;
    }
    Json(status)
}

pub async fn create<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
    Json(definition): Json<AlarmDefinition>,
) -> impl IntoResponse {
    answer(
        state.alarms.clone(),
        move |registry| registry.create(definition),
        StatusCode::CREATED,
    )
    .await
}

pub async fn update<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
    Path(id): Path<String>,
    Json(definition): Json<AlarmDefinition>,
) -> impl IntoResponse {
    answer(
        state.alarms.clone(),
        move |registry| registry.update(&id, definition),
        StatusCode::OK,
    )
    .await
}

pub async fn delete<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    match state.alarms.delete(&id) {
        Ok(()) => (StatusCode::NO_CONTENT, Json(serde_json::Value::Null)),
        Err(error) => (StatusCode::NOT_FOUND, Json(json!({"error": error}))),
    }
}

pub async fn acknowledge<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    answer(
        state.alarms.clone(),
        move |registry| registry.acknowledge(&id),
        StatusCode::OK,
    )
    .await
}

#[derive(Debug, Deserialize)]
pub struct ShelveRequest {
    pub duration_ms: u64,
}

pub async fn shelve<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
    Path(id): Path<String>,
    Json(request): Json<ShelveRequest>,
) -> impl IntoResponse {
    answer(
        state.alarms.clone(),
        move |registry| registry.shelve(&id, request.duration_ms),
        StatusCode::OK,
    )
    .await
}

pub async fn unshelve<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    answer(
        state.alarms.clone(),
        move |registry| registry.unshelve(&id),
        StatusCode::OK,
    )
    .await
}

async fn answer<T, F>(
    registry: Arc<AlarmRegistry>,
    action: F,
    success: StatusCode,
) -> (StatusCode, Json<serde_json::Value>)
where
    T: serde::Serialize,
    F: FnOnce(&AlarmRegistry) -> Result<T, String>,
{
    match action(&registry) {
        Ok(answer) => (success, Json(json!(answer))),
        Err(error) => {
            let status = if error.starts_with("there is no alarm") {
                StatusCode::NOT_FOUND
            } else {
                StatusCode::BAD_REQUEST
            };
            (status, Json(json!({"error": error})))
        }
    }
}
