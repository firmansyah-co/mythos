//! Requests to a service module's routes (ADR-011 §2.2), forwarded by `crate::services`.
//!
//! Two routes take every module route: `/api/v1/projects/:id/:module/*rest` for a project's data
//! and `/api/v1/m/:module/*rest` for the rest. The accounts middleware lets any signed-in
//! account through to here; the role each route needs is the one its module declares, and is
//! checked in `crate::services::forward` before the module sees the request.

use super::ApiState;
use crate::auth::Identity;
use crate::services::{forward, Forward};
use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::http::{Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::{Extension, Json};
use mythos_module::protocol::{HttpReply, RouteScope};
use mythos_pal::PlatformShm;
use serde_json::json;
use std::collections::BTreeMap;

fn reply(r: HttpReply) -> Response {
    let status = StatusCode::from_u16(r.status).unwrap_or(StatusCode::BAD_GATEWAY);
    // A 204 has no body: HTTP forbids one, and a client must not be handed `null` to parse.
    if status == StatusCode::NO_CONTENT {
        return status.into_response();
    }
    (status, Json(r.body)).into_response()
}

fn error(status: StatusCode, message: String) -> Response {
    (status, Json(json!({ "error": message }))).into_response()
}

/// Why no module answers for `module`: it is switched off, or there is none.
fn not_served<S: PlatformShm + 'static>(state: &ApiState<S>, module: &str) -> Response {
    let disabled = state.io_manager.as_ref().and_then(|io| {
        io.disabled_modules().into_iter().find(|m| {
            m.manifest.kind == mythos_module::protocol::ModuleKind::Service
                && m.manifest.provides == module
        })
    });
    match disabled {
        Some(m) => error(
            StatusCode::SERVICE_UNAVAILABLE,
            format!(
                "module '{}' serves '{module}' but is disabled in Settings → Modules",
                m.manifest.id
            ),
        ),
        None => error(
            StatusCode::NOT_FOUND,
            format!("no module serves '{module}'"),
        ),
    }
}

// A handler returns the `Response` at once; boxing it only to unbox it on the next line gains nothing.
#[allow(clippy::result_large_err)]
fn body_of(bytes: &Bytes) -> Result<Option<serde_json::Value>, Response> {
    if bytes.is_empty() {
        return Ok(None);
    }
    serde_json::from_slice(bytes).map(Some).map_err(|e| {
        error(
            StatusCode::BAD_REQUEST,
            format!("the body is not JSON: {e}"),
        )
    })
}

/// `/api/v1/projects/:id/:module/*rest`
pub async fn project_route<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
    Path((id, module, rest)): Path<(String, String, String)>,
    method: Method,
    Query(query): Query<BTreeMap<String, String>>,
    identity: Option<Extension<Identity>>,
    bytes: Bytes,
) -> Response {
    // The project id first: one that names a place outside the storage root is refused
    // whether or not a module of that name exists. The module is given the project by its
    // directory name, the one id it is stored as, however the request spelled it (ids that
    // differ only in letter case are one id).
    // A request that may change the project's files waits for a change of what this node runs
    // (`super::CONFIG_SAVES`): the module writes them from its own process, and a slice being
    // installed over the project may yet be taken away again. Taken before the project is
    // resolved: the directory is then the one the request is answered from.
    let rename =
        method == Method::POST && module == "logic" && rest.trim_matches('/') == "pous/rename";
    // One snapshot from resolving references to publishing the committed files. Reads
    // of Logic and Data must not observe the middle of a multi-file install either.
    let _rename = if rename {
        if identity
            .as_ref()
            .is_some_and(|who| who.role < crate::auth::Role::Engineer)
        {
            return error(
                StatusCode::FORBIDDEN,
                "Renaming requires an engineer".into(),
            );
        }
        Some(super::CONFIG_SAVES.write().await)
    } else {
        None
    };
    let _changing = if rename
        || ((method == Method::GET || method == Method::HEAD)
            && !matches!(module.as_str(), "logic" | "data"))
    {
        None
    } else {
        Some(super::CONFIG_SAVES.read().await)
    };
    let _release =
        if method == Method::POST && module == "hmi" && rest.trim_matches('/') == "commit" {
            Some(state.hmi_commands.write().await)
        } else {
            None
        };
    let id = match super::project_at_door(&state.storage, &id) {
        Ok(id) => id,
        Err(refused) => return refused.into_response(),
    };
    let dir = match state.storage.project_dir(&id) {
        Ok(dir) if dir.is_dir() => dir,
        Ok(_) => return error(StatusCode::NOT_FOUND, format!("there is no project '{id}'")),
        Err(e) => return error(StatusCode::BAD_REQUEST, e.to_string()),
    };
    let Some(service) = state.services.as_ref().and_then(|s| s.get(&module)) else {
        return not_served(&state, &module);
    };
    let body = match body_of(&bytes) {
        Ok(b) => b,
        Err(r) => return r,
    };
    let request = if rename {
        match serde_json::from_value(body.clone().unwrap_or_default()) {
            Ok(request) => Some(request),
            Err(e) => return error(StatusCode::BAD_REQUEST, e.to_string()),
        }
    } else {
        None
    };
    let result = forward(
        &service,
        Forward {
            scope: RouteScope::Project,
            method: method.to_string(),
            rest: format!("/{rest}"),
            query,
            body,
            identity: identity.map(|Extension(i)| i),
            project: Some((id.clone(), dir.clone())),
            catalog: Some(state.tag_catalog.clone()),
        },
    )
    .await;
    if let Some(request) = request {
        if result.status == 200 {
            return reply(super::refactor::finish(
                &state,
                &id,
                &dir,
                request,
                result.body,
            ));
        }
    }
    reply(result)
}

/// `/api/v1/m/:module/*rest`
pub async fn global_route<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
    Path((module, rest)): Path<(String, String)>,
    method: Method,
    Query(query): Query<BTreeMap<String, String>>,
    identity: Option<Extension<Identity>>,
    bytes: Bytes,
) -> Response {
    let Some(service) = state.services.as_ref().and_then(|s| s.get(&module)) else {
        return not_served(&state, &module);
    };
    let body = match body_of(&bytes) {
        Ok(b) => b,
        Err(r) => return r,
    };
    reply(
        forward(
            &service,
            Forward {
                scope: RouteScope::Global,
                method: method.to_string(),
                rest: format!("/{rest}"),
                query,
                body,
                identity: identity.map(|Extension(i)| i),
                project: None,
                catalog: Some(state.tag_catalog.clone()),
            },
        )
        .await,
    )
}
