//! Settings → Updates: the server's version and installation, the published releases, and
//! installing one (`crate::updates`).

use super::ApiState;
use crate::updates::{Updates, UpdatesError};
use axum::body::Bytes;
use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use mythos_pal::PlatformShm;
use mythos_update::config::ReleaseChannel;
use serde::Deserialize;
use serde_json::json;
use std::sync::Arc;

fn error(status: StatusCode, message: impl Into<String>) -> Response {
    (status, Json(json!({ "error": message.into() }))).into_response()
}

fn failed(e: UpdatesError) -> Response {
    let status = match e {
        UpdatesError::NoInstallation(_) => StatusCode::CONFLICT,
        UpdatesError::Refused(_) => StatusCode::CONFLICT,
        UpdatesError::Failed(_) => StatusCode::BAD_GATEWAY,
    };
    error(status, e.to_string())
}

// A handler returns the `Response` at once; boxing it only to unbox it on the next line gains nothing.
#[allow(clippy::result_large_err)]
fn updates_of<S: PlatformShm + 'static>(state: &ApiState<S>) -> Result<Arc<Updates>, Response> {
    state.updates.clone().ok_or_else(|| {
        error(
            StatusCode::SERVICE_UNAVAILABLE,
            "this server does not manage updates",
        )
    })
}

/// `GET /api/v1/updates`
pub async fn status<S: PlatformShm + 'static>(State(state): State<ApiState<S>>) -> Response {
    match updates_of(&state) {
        Ok(updates) => Json(updates.status()).into_response(),
        Err(r) => r,
    }
}

#[derive(Deserialize)]
pub struct ReleasesQuery {
    #[serde(default)]
    refresh: bool,
}

/// `GET /api/v1/updates/releases`: what the release feed publishes. A feed that cannot be read
/// is a 502 saying why, never a list.
pub async fn releases<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
    Query(query): Query<ReleasesQuery>,
) -> Response {
    let updates = match updates_of(&state) {
        Ok(u) => u,
        Err(r) => return r,
    };
    match updates.releases(query.refresh).await {
        Ok(list) => Json(list).into_response(),
        Err(e) => error(StatusCode::BAD_GATEWAY, e),
    }
}

#[derive(Deserialize)]
pub struct Follow {
    channel: ReleaseChannel,
    #[serde(default)]
    pinned_version: Option<String>,
}

/// `PUT /api/v1/updates/follow`: follow a channel, or stay on one version.
pub async fn follow<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
    Json(body): Json<Follow>,
) -> Response {
    let updates = match updates_of(&state) {
        Ok(u) => u,
        Err(r) => return r,
    };
    match updates.follow(body.channel, body.pinned_version.as_deref()) {
        Ok(status) => Json(status).into_response(),
        Err(e) => failed(e),
    }
}

#[derive(Deserialize, Default)]
pub struct InstallRequest {
    #[serde(default)]
    version: Option<String>,
}

/// The version an install request names: `None` (what is followed) only for an empty body or
/// one that names none. A body that cannot be read is an error and installs nothing: taken as
/// "no body", it would install the followed version for a request that asked for something
/// else. The body is taken as `Bytes`, so a body that fails while it is read (the raw-value
/// door, a limit, a client gone) never reaches this.
fn wanted(body: &[u8]) -> Result<Option<String>, String> {
    if body.iter().all(u8::is_ascii_whitespace) {
        return Ok(None);
    }
    // An object only: serde would read an array as the fields in order, and `[]` as no version.
    match serde_json::from_slice::<serde_json::Value>(body) {
        Ok(value) if value.is_object() => serde_json::from_value::<InstallRequest>(value)
            .map(|b| b.version)
            .map_err(|e| format!("nothing was installed: the body is not an install request: {e}")),
        Ok(_) => Err(
            "nothing was installed: the body is not an install request: it is not an object"
                .to_string(),
        ),
        Err(e) => Err(format!(
            "nothing was installed: the body is not an install request: {e}"
        )),
    }
}

/// `POST /api/v1/updates/install`: install a version (or what is followed) and make it current.
pub async fn install<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
    body: Bytes,
) -> Response {
    let version = match wanted(&body) {
        Ok(v) => v,
        Err(why) => return error(StatusCode::BAD_REQUEST, why),
    };
    let updates = match updates_of(&state) {
        Ok(u) => u,
        Err(r) => return r,
    };
    match updates.install(version).await {
        Ok(done) => Json(done).into_response(),
        Err(e) => failed(e),
    }
}

/// `POST /api/v1/updates/rollback`
pub async fn rollback<S: PlatformShm + 'static>(State(state): State<ApiState<S>>) -> Response {
    let updates = match updates_of(&state) {
        Ok(u) => u,
        Err(r) => return r,
    };
    match updates.rollback().await {
        Ok(done) => Json(done).into_response(),
        Err(e) => failed(e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_install_names_what_is_followed_only_when_the_body_says_no_version() {
        assert_eq!(wanted(b""), Ok(None));
        assert_eq!(wanted(b" \n"), Ok(None));
        assert_eq!(wanted(b"{}"), Ok(None));
        assert_eq!(wanted(br#"{"version":null}"#), Ok(None));
        assert_eq!(
            wanted(br#"{"version":"1.2.3"}"#),
            Ok(Some("1.2.3".to_string()))
        );
    }

    #[test]
    fn a_body_that_cannot_be_read_installs_nothing() {
        for body in [
            &br#"{"version":5}"#[..],
            b"{",
            b"[]",
            b"\"1.2.3\"",
            b"version=1",
        ] {
            let why = wanted(body).expect_err("not an install request");
            assert!(why.starts_with("nothing was installed"), "{why}");
        }
    }

    /// A body extractor inside `Option` turns a failed read into "no body" and runs the handler:
    /// the raw-value door (`raw_value.rs`) ends a body in an error to keep a handler from
    /// running, so no handler of the API may take its body that way.
    #[test]
    fn no_handler_of_the_api_takes_its_body_as_an_option() {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/api");
        let mut read = 0;
        for entry in std::fs::read_dir(&dir).expect("src/api") {
            let path = entry.expect("an entry").path();
            if path.extension().and_then(|e| e.to_str()) != Some("rs") {
                continue;
            }
            let text = std::fs::read_to_string(&path).expect("a source");
            read += 1;
            for (n, line) in text.lines().enumerate() {
                let code = line.split("//").next().unwrap_or("");
                for body in ["Json<", "Bytes>", "Form<"] {
                    let taken = format!("Option<{body}");
                    assert!(
                        !code.contains(&taken),
                        "{}:{} takes a body as {taken}",
                        path.display(),
                        n + 1
                    );
                }
            }
        }
        assert!(read > 10, "only {read} sources of the API were read");
    }
}
