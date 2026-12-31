//! Runtime artifact trust administration.
//!
//! Public keys and the signed-only activation policy live in the controller system directory.
//! Private producer keys are accepted only for the signing request and are never persisted.

use crate::api::state::ApiState;
use crate::runtimes::RetainStore;
use axum::extract::State;
use axum::http::StatusCode;
use axum::Extension;
use axum::Json;
use mythos_pal::PlatformShm;
use serde::Deserialize;
use serde_json::{json, Value};

type ApiError = (StatusCode, Json<Value>);

fn failure(status: StatusCode, message: impl ToString) -> ApiError {
    (status, Json(json!({ "error": message.to_string() })))
}

/// `GET /api/v1/system/artifact-security` — public trust metadata and the activation policy.
pub async fn get<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
) -> Result<Json<Value>, ApiError> {
    let retain = RetainStore::new(state.storage);
    retain
        .artifact_security()
        .map(|snapshot| Json(json!(snapshot)))
        .map_err(|error| failure(StatusCode::INTERNAL_SERVER_ERROR, error))
}

#[derive(Debug, Deserialize)]
#[serde(tag = "operation", rename_all = "snake_case", deny_unknown_fields)]
pub enum EditRequest {
    AddKey {
        key_id: String,
        public_key_b64: String,
    },
    GenerateKey {
        key_id: String,
    },
    RevokeKey {
        key_id: String,
        #[serde(default = "default_true")]
        revoked: bool,
    },
    RemoveKey {
        key_id: String,
    },
    SetPolicy {
        require_signatures: bool,
    },
}

fn default_true() -> bool {
    true
}

/// `POST /api/v1/system/artifact-security` — administer keys and signed-only activation.
pub async fn edit<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
    identity: Option<Extension<crate::auth::Identity>>,
    Json(request): Json<EditRequest>,
) -> Result<Json<Value>, ApiError> {
    let actor = identity
        .map(|Extension(identity)| format!("{} ({})", identity.username, identity.via))
        .unwrap_or_else(|| "an unauthenticated caller".to_string());
    let retain = RetainStore::new(state.storage);
    let answer = match request {
        EditRequest::AddKey {
            key_id,
            public_key_b64,
        } => retain.add_artifact_key(&key_id, &public_key_b64).map(|security| {
            json!({ "security": security, "operation": "add_key", "key_id": key_id })
        }),
        EditRequest::GenerateKey { key_id } => retain
            .generate_artifact_key(&key_id)
            .map(|(security, private_key_b64)| {
                json!({
                    "security": security,
                    "operation": "generate_key",
                    "key_id": key_id,
                    "private_key_pkcs8_b64": private_key_b64,
                    "warning": "Save this private key now. MythOS never stores it and cannot recover it."
                })
            }),
        EditRequest::RevokeKey { key_id, revoked } => retain
            .revoke_artifact_key(&key_id, revoked)
            .map(|security| json!({ "security": security, "operation": "revoke_key", "key_id": key_id, "revoked": revoked })),
        EditRequest::RemoveKey { key_id } => retain
            .remove_artifact_key(&key_id)
            .map(|security| json!({ "security": security, "operation": "remove_key", "key_id": key_id })),
        EditRequest::SetPolicy { require_signatures } => retain
            .require_artifact_signatures(require_signatures)
            .map(|security| json!({ "security": security, "operation": "set_policy" })),
    };
    match answer {
        Ok(answer) => {
            tracing::info!(target: "mythos::audit", actor = %actor, "artifact security configuration changed");
            Ok(Json(answer))
        }
        Err(error) => Err(failure(StatusCode::BAD_REQUEST, error)),
    }
}
