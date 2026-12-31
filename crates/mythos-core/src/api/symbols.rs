//! Engineering catalog. Names can change without rewriting immutable tag keys in screens,
//! bindings, history or the OPC UA address space. Import routes always pin the source device.
use super::{project_at_door, ApiState, Refused, CONFIG_SAVES};
use axum::{
    extract::{Path, State},
    http::StatusCode,
    Json,
};
use mythos_module::{
    namespace::TagUri,
    symbols::{self, Policy, Scope, Symbol},
};
use mythos_pal::PlatformShm;
use serde::Deserialize;
use serde_json::{json, Value};

fn invalid(e: impl ToString) -> Refused {
    (
        StatusCode::UNPROCESSABLE_ENTITY,
        Json(json!({"error": e.to_string()})),
    )
}

pub(crate) fn active_policies<S: PlatformShm>(state: &ApiState<S>) -> Option<symbols::Policies> {
    match state.storage.get_active_project().ok()? {
        Some(id) => symbols::policies(&state.storage.project_dir(&id).ok()?).ok(),
        None => Some(symbols::Policies::new()),
    }
}

fn catalog<S: PlatformShm>(state: &ApiState<S>, project: &str) -> Result<Vec<Symbol>, Refused> {
    let dir = state.storage.project_dir(project).map_err(invalid)?;
    symbols::index(&dir).map_err(invalid)
}

pub async fn list<S: PlatformShm>(
    State(state): State<ApiState<S>>,
    Path(id): Path<String>,
) -> Result<Json<Value>, Refused> {
    let _lock = CONFIG_SAVES.read().await;
    let project = project_at_door(&state.storage, &id)?;
    let items = catalog(&state, &project)?;
    Ok(Json(json!({"project":project,"symbols":items})))
}

#[derive(Deserialize)]
#[serde(tag = "operation", rename_all = "snake_case", deny_unknown_fields)]
pub enum Edit {
    Configure {
        uri: String,
        name: String,
        scope: Scope,
        #[serde(default)]
        consumers: Vec<String>,
    },
    Link {
        from: String,
        to: String,
        uri: String,
        name: String,
    },
    Unlink {
        route: String,
    },
}

fn checked_name(name: &str, id: &str, items: &[Symbol]) -> Result<(), Refused> {
    if !TagUri::is_public(name) {
        return Err(invalid("Use Owner.Variable or Owner.Block.Variable"));
    }
    if items.iter().any(|s| {
        s.id != id && (s.name.eq_ignore_ascii_case(name) || s.id.eq_ignore_ascii_case(name))
    }) {
        return Err(invalid("This name already belongs to another symbol"));
    }
    Ok(())
}

pub async fn edit<S: PlatformShm>(
    State(state): State<ApiState<S>>,
    Path(id): Path<String>,
    Json(edit): Json<Edit>,
) -> Result<Json<Value>, Refused> {
    let _lock = CONFIG_SAVES.write().await;
    let project = project_at_door(&state.storage, &id)?;
    let dir = state.storage.project_dir(&project).map_err(invalid)?;
    let (destination, file, data) = match edit {
        Edit::Configure {
            uri,
            name,
            scope,
            mut consumers,
        } => {
            let items = catalog(&state, &project)?;
            checked_name(&name, &uri, &items)?;
            if !TagUri::is_public(&uri)
                || items
                    .iter()
                    .filter(|s| s.uri.as_ref() == Some(&uri))
                    .count()
                    != 1
            {
                return Err(invalid("Select a unique mapped or published local symbol"));
            }
            if scope == Scope::Private {
                return Err(invalid(
                    "Remove the publication in the program to keep a variable private",
                ));
            }
            consumers.sort();
            consumers.dedup();
            if consumers.len() > 256
                || consumers.iter().any(|s| {
                    s.is_empty()
                        || s.len() > 128
                        || !s
                            .bytes()
                            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
                })
            {
                return Err(invalid("Enter paired node IDs"));
            }
            let mut policies = symbols::policies(&dir).map_err(invalid)?;
            if name == uri && scope == Scope::Public && consumers.is_empty() {
                policies.remove(&uri);
            } else {
                policies.insert(
                    uri,
                    Policy {
                        name,
                        scope,
                        consumers,
                    },
                );
            }
            (project, symbols::RULES, json!(policies))
        }
        Edit::Link {
            from,
            to,
            uri,
            name,
        } => {
            if from == to || !TagUri::is_public(&uri) {
                return Err(invalid(
                    "Choose two different devices and a local public symbol",
                ));
            }
            let (plant, _) = crate::plant::read(&state.storage, &project, None).map_err(invalid)?;
            let device = |id: &str| {
                plant
                    .devices
                    .iter()
                    .find(|d| d.id == id)
                    .ok_or_else(|| invalid("Unknown plant device"))
            };
            let source = device(&from)?;
            let target = device(&to)?;
            let source_project = project_at_door(&state.storage, &source.project)?;
            let target_project = project_at_door(&state.storage, &target.project)?;
            if source_project == target_project {
                return Err(invalid("The source and destination use the same project"));
            }
            let source_symbols = catalog(&state, &source_project)?;
            let mut selected = source_symbols
                .iter()
                .filter(|s| s.uri.as_ref() == Some(&uri));
            let symbol = selected
                .next()
                .ok_or_else(|| invalid("Unknown source symbol"))?;
            if selected.next().is_some()
                || symbol.scope != Scope::Public
                || (!symbol.consumers.is_empty()
                    && !target
                        .node
                        .as_ref()
                        .is_some_and(|n| symbol.consumers.contains(n)))
            {
                return Err(invalid("Ambiguous symbol or consumer not permitted"));
            }
            let route = format!("{from}:{uri}");
            checked_name(&name, &route, &catalog(&state, &target_project)?)?;
            let target_dir = state
                .storage
                .project_dir(&target_project)
                .map_err(invalid)?;
            let mut links = symbols::links(&target_dir).map_err(invalid)?;
            links.insert(
                route,
                symbols::Link {
                    name,
                    data_type: symbol.data_type.clone(),
                },
            );
            (target_project, symbols::LINKS, json!(links))
        }
        Edit::Unlink { route } => {
            let mut links = symbols::links(&dir).map_err(invalid)?;
            if links.remove(&route).is_none() {
                return Err(invalid("Unknown input route"));
            }
            (project, symbols::LINKS, json!(links))
        }
    };
    state
        .storage
        .write_project_file(
            &destination,
            file,
            &serde_json::to_vec_pretty(&data).map_err(invalid)?,
        )
        .map_err(|e| super::write_failed(&destination, e))?;
    Ok(Json(json!({"project":destination,"saved":true})))
}
