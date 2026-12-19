use crate::api::ApiState;
use axum::extract::{Query, State};
use axum::{response::IntoResponse, Json};
use mythos_pal::PlatformShm;
use serde::Deserialize;

#[derive(Debug, Deserialize)]
pub struct HistoryQuery {
    pub uri: Option<String>,
    pub from_ns: Option<u64>,
    pub to_ns: Option<u64>,
    pub limit: Option<usize>,
}

pub async fn query<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
    Query(query): Query<HistoryQuery>,
) -> impl IntoResponse {
    let request = crate::historian::HistorianQuery {
        uri: query.uri,
        from_ns: query.from_ns,
        to_ns: query.to_ns,
        limit: query.limit.unwrap_or(100),
    };
    match state.historian.query(&request) {
        Ok(samples) => (axum::http::StatusCode::OK, Json(samples)).into_response(),
        Err(error) => (
            axum::http::StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({"error": error.to_string()})),
        )
            .into_response(),
    }
}

pub async fn status<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
) -> impl IntoResponse {
    let (accepted, dropped, write_errors) = state.historian_status.snapshot();
    (
        axum::http::StatusCode::OK,
        Json(serde_json::json!({
            "accepted": accepted,
            "dropped_batches": dropped,
            "write_errors": write_errors,
            "available": write_errors == 0,
        })),
    )
}
