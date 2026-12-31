//! Commission the two local, already managed runtime nodes as mutual viewers.
//! Endpoints and certificate pins always come from the supervisor's launch
//! receipts. Neither a caller nor a discovery announcement supplies an address.
use super::{ApiState, Refused};
use crate::{auth::Identity, managed::Endpoint, pairing::Peer};
use axum::{
    extract::{Path, State},
    http::StatusCode,
    Extension, Json,
};
use mythos_pal::PlatformShm;
use serde::Deserialize;
use serde_json::{json, Value};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    logic: String,
    hmi: String,
    #[serde(default)]
    confirm: bool,
}

fn fail(status: StatusCode, why: &str) -> Refused {
    (status, Json(json!({"error":why})))
}

struct Target<'a> {
    endpoint: &'a Endpoint,
    peer: Peer,
    project: &'a str,
}
impl Target<'_> {
    async fn call(&self, path: &'static str, body: Option<Value>) -> Result<Value, Refused> {
        let address = self.endpoint.address();
        let pin = self.endpoint.fingerprint.clone();
        let token = self.peer.token_to_it.clone();
        let answer = tokio::task::spawn_blocking(move || {
            crate::tls::request_pinned(
                address,
                &pin,
                if body.is_some() { "POST" } else { "GET" },
                path,
                Some(&token),
                body.as_ref(),
            )
        })
        .await;
        match answer {
            Ok(Ok(reply)) if (200..300).contains(&reply.status) => Ok(reply.body),
            Ok(Ok(reply)) if matches!(reply.status, 401 | 403) => Err(fail(
                StatusCode::FORBIDDEN,
                "Both runtime pairings must grant the supervisor administrator access.",
            )),
            // Never forward a pairing code or peer response in an error.
            _ => Err(fail(
                StatusCode::BAD_GATEWAY,
                "Check runtime health and pairings before retrying.",
            )),
        }
    }
    async fn has_peer(&self, other: &Endpoint) -> Result<bool, Refused> {
        let project = self.call("/api/v1/projects/active", None).await?;
        if project["project_id"].as_str() != Some(self.project) {
            return Err(fail(
                StatusCode::CONFLICT,
                "Deploy the assigned configurations on both runtimes first.",
            ));
        }
        let answer = self.call("/api/v1/pairings", None).await?;
        let peers = answer["peers"]
            .as_array()
            .ok_or_else(|| fail(StatusCode::BAD_GATEWAY, "Cannot verify runtime pairings."))?;
        let Some(peer) = peers.iter().find(|p| p["id"] == other.id) else {
            return Ok(false);
        };
        if peer["fingerprint"] != other.fingerprint {
            return Err(fail(
                StatusCode::CONFLICT,
                "The existing pairing uses a different certificate.",
            ));
        }
        Ok(true)
    }
}

pub async fn connect<S: PlatformShm>(
    State(state): State<ApiState<S>>,
    Path(id): Path<String>,
    identity: Option<Extension<Identity>>,
    Json(request): Json<Request>,
) -> Result<Json<Value>, Refused> {
    if !request.confirm {
        return Err(fail(
            StatusCode::PRECONDITION_REQUIRED,
            "Confirm the mutual viewer pairing.",
        ));
    }
    if identity.is_some_and(|i| i.via.starts_with("pairing:")) {
        return Err(fail(
            StatusCode::FORBIDDEN,
            "Connect directly to the managing controller.",
        ));
    }
    let project = super::project_at_door(&state.storage, &id)?;
    let manager = state.managed.lock().await;
    let (plant, _) = crate::plant::read(&state.storage, &project, None)
        .map_err(|_| fail(StatusCode::CONFLICT, "Cannot read the plant."))?;
    let target = |profile: &str, node: &str| {
        let changed = || {
            fail(
                StatusCode::CONFLICT,
                "Check the project assignments and the identities of both running services.",
            )
        };
        let endpoint = manager
            .endpoint(profile)
            .filter(|e| e.id == node)
            .ok_or_else(changed)?;
        let mut devices = plant
            .devices
            .iter()
            .filter(|d| d.node.as_deref() == Some(node));
        let device = devices.next().ok_or_else(changed)?;
        if devices.next().is_some() {
            return Err(changed());
        }
        let peer = state
            .pairings
            .as_ref()
            .and_then(|p| p.peer(node))
            .filter(|p| p.fingerprint == endpoint.fingerprint && !p.token_to_it.is_empty())
            .ok_or_else(changed)?;
        Ok(Target {
            endpoint,
            peer,
            project: device.project.as_str(),
        })
    };
    let logic = target("logic-runtime", &request.logic)?;
    let hmi = target("hmi-runtime", &request.hmi)?;
    let existing = match (
        logic.has_peer(hmi.endpoint).await?,
        hmi.has_peer(logic.endpoint).await?,
    ) {
        (true, true) => true,
        (false, false) => false,
        _ => {
            return Err(fail(
                StatusCode::CONFLICT,
                "Incomplete pairing. Review the existing trust on both nodes first.",
            ))
        }
    };
    if !existing {
        // Check both grants before replacing even a pending one-use code.
        for runtime in [&logic, &hmi] {
            if runtime.call("/api/v1/auth/me", None).await?["role"] != "admin" {
                return Err(fail(
                    StatusCode::FORBIDDEN,
                    "Both runtime pairings must grant the supervisor administrator access.",
                ));
            }
        }
        let ticket = logic
            .call("/api/v1/pairing/code", Some(json!({"role":"viewer"})))
            .await?;
        let code = ticket["code"]
            .as_str()
            .ok_or_else(|| fail(StatusCode::BAD_GATEWAY, "No pairing code issued."))?;
        let result = hmi
            .call(
                "/api/v1/pairings",
                Some(json!({"address":logic.endpoint.address().to_string(),
            "fingerprint":logic.endpoint.fingerprint,"code":code,"grant":"viewer"})),
            )
            .await?;
        if result["peer"]["id"] != request.logic
            || result["granted_there"] != "viewer"
            || result["peer"]["granted"] != "viewer"
        {
            return Err(fail(
                StatusCode::CONFLICT,
                "Check the pairing identities and grants on both nodes.",
            ));
        }
    }
    Ok(Json(
        json!({"logic":request.logic,"hmi":request.hmi,"existing":existing}),
    ))
}
