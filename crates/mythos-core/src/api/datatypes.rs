//! Project-scoped DUT/UDT registry API.
//!
//! Follows the same project-scoped shape as screens and faceplate types. There is no seed data and
//! no default type: a project with no data types returns an empty list, and the editor is expected
//! to render an explicit empty state rather than sample types (SYS-REQ-098).

use super::ApiState;
use crate::datatype::{DataTypeError, DataTypeStore, DataTypeSummary, UdtDefinition};
use crate::storage::ControllerStorage;
use axum::{
    extract::{Path, Query, State},
    http::StatusCode,
    Json,
};
use mythos_pal::PlatformShm;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::Mutex;

// Draft saves and releases are read-modify-write over the same project directory.
static DATATYPE_WRITES: Mutex<()> = Mutex::const_new(());

type ApiError = (StatusCode, Json<Value>);

fn failure(status: StatusCode, message: impl ToString) -> ApiError {
    (status, Json(json!({ "error": message.to_string() })))
}

fn map_error(error: DataTypeError) -> ApiError {
    match error {
        DataTypeError::NotFound(_) => failure(StatusCode::NOT_FOUND, error),
        DataTypeError::Invalid(_) => failure(StatusCode::BAD_REQUEST, error),
        other => failure(StatusCode::INTERNAL_SERVER_ERROR, other),
    }
}

/// The project's data-type store. The id is resolved at the door ([`super::project_at_door`]).
fn store(storage: &ControllerStorage, project: &str) -> Result<DataTypeStore, ApiError> {
    let project = &super::project_at_door(storage, project)?;
    let dir = storage
        .project_dir(project)
        .map_err(|e| failure(StatusCode::BAD_REQUEST, e))?;
    storage.get_project(project).map_err(|_| {
        failure(
            StatusCode::NOT_FOUND,
            format!("Project '{project}' not found"),
        )
    })?;
    Ok(DataTypeStore::new(dir))
}

/// Change the project's data types as one step with a slice installed over the project
/// (`crate::plant::install`): under the project's edit lock, the project looked up inside
/// it, so a write never lands in a directory an install is replacing. Synchronous: the lock is
/// not held across an await.
pub(crate) fn changing<T>(
    storage: &ControllerStorage,
    project: &str,
    change: impl FnOnce(&DataTypeStore) -> Result<T, DataTypeError>,
) -> Result<T, ApiError> {
    // The lock is taken by the id as asked (it folds ASCII case, as an id reaches only a
    // directory equal to it ignoring ASCII case) and the project resolved inside it: resolved
    // before, an id asked in the gap of an install would be refused as no project.
    storage.editing_project(project, || {
        let store = store(storage, project)?;
        change(&store).map_err(map_error)
    })
}

#[derive(Deserialize)]
pub struct ViewQuery {
    view: Option<String>,
}

/// `POST /api/v1/projects/:id/datatypes` body.
#[derive(Deserialize)]
pub struct CreateDataTypeRequest {
    #[serde(flatten)]
    definition: UdtDefinition,
}

/// `PUT /api/v1/projects/:id/datatypes/:dut/draft` body.
#[derive(Deserialize)]
pub struct SaveDataTypeRequest {
    #[serde(flatten)]
    definition: UdtDefinition,
}

/// List the project's data types for the editor's picker, read from the draft stage.
pub async fn list<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
    Path(project): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let store = store(&state.storage, &project)?;
    let types: Vec<DataTypeSummary> = store.summaries().map_err(map_error)?;
    Ok(Json(json!({ "types": types })))
}

/// Create a draft data type. The id is assigned server-side.
pub async fn create<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
    Path(project): Path<String>,
    Json(payload): Json<CreateDataTypeRequest>,
) -> Result<(StatusCode, Json<crate::datatype::DataTypeEntry>), ApiError> {
    let _guard = DATATYPE_WRITES.lock().await;
    // Not while a slice installed over the project may yet be taken away again.
    let _changing = super::CONFIG_SAVES.read().await;
    let created = changing(&state.storage, &project, |store| {
        store.create_type(payload.definition)
    })?;
    Ok((StatusCode::CREATED, Json(created)))
}

/// Read one data type. `?view=draft` returns the authored definition; default is the released one.
pub async fn get<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
    Path((project, dut)): Path<(String, String)>,
    Query(query): Query<ViewQuery>,
) -> Result<Json<crate::datatype::DataTypeEntry>, ApiError> {
    let store = store(&state.storage, &project)?;
    let view = query.view.unwrap_or_else(|| "active".to_owned());
    Ok(Json(store.read_type(&dut, &view).map_err(map_error)?))
}

/// Save the authored definition into the draft stage.
pub async fn save_draft<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
    Path((project, dut)): Path<(String, String)>,
    Json(payload): Json<SaveDataTypeRequest>,
) -> Result<Json<crate::datatype::DataTypeEntry>, ApiError> {
    let _guard = DATATYPE_WRITES.lock().await;
    // Not while a slice installed over the project may yet be taken away again.
    let _changing = super::CONFIG_SAVES.read().await;
    let saved = changing(&state.storage, &project, |store| {
        store.save_draft(&dut, payload.definition)
    })?;
    Ok(Json(saved))
}

/// Promote the draft to a released version.
pub async fn release<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
    Path((project, dut)): Path<(String, String)>,
) -> Result<Json<crate::datatype::DataTypeEntry>, ApiError> {
    let _guard = DATATYPE_WRITES.lock().await;
    // Not while a slice installed over the project may yet be taken away again.
    let _changing = super::CONFIG_SAVES.read().await;
    Ok(Json(changing(&state.storage, &project, |store| {
        store.release(&dut)
    })?))
}

/// Remove a draft data type. Released versions are retained.
pub async fn delete<S: PlatformShm + 'static>(
    State(state): State<ApiState<S>>,
    Path((project, dut)): Path<(String, String)>,
) -> Result<StatusCode, ApiError> {
    let _guard = DATATYPE_WRITES.lock().await;
    // Not while a slice installed over the project may yet be taken away again.
    let _changing = super::CONFIG_SAVES.read().await;
    changing(&state.storage, &project, |store| store.delete_draft(&dut))?;
    Ok(StatusCode::NO_CONTENT)
}
