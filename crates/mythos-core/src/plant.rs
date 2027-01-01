//! Plant projects (ADR-012 §2.4, §2.5): one project engineers a whole plant of MythOS devices,
//! each downloaded to its node and compared with what that node runs.
//!
//! A **device** is a slot in the plant: a name, the project that holds its configuration (its
//! I/O, the HMI module's screens, later its logic: a project like any other, so every editor and
//! module works on it unchanged), and the node it is **assigned** to, explicitly, from the nodes
//! this one is paired with (or this node itself). The plant's devices are kept in the plant
//! project's `plant.json`. A project without one is a plant of one device, "this controller",
//! on this node: nothing of an earlier project is lost or moved.
//!
//! A device's **slice** is its project's files. Downloading sends the slice; the node stages it,
//! keeps what it ran before, and makes the new one current, or returns to the old one. Its
//! **hash** (SHA-256 over every file's path and content, in order) is how a plant compares what
//! a node runs with what the project says.

use crate::storage::{is_valid_new_project_id, ControllerStorage, StorageError};
use base64::Engine;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::{Component, Path, PathBuf};

pub const PLANT_FILE: &str = "plant.json";
/// The file a device's slice carries naming every device of its plant and the node each is on,
/// so the node that runs it can read the others' tags (ADR-012 §2.6).
pub const PLANT_DEVICES_FILE: &str = "plant-devices.json";
/// Where a node keeps the slice it ran before the last download, per project.
const PREVIOUS_DIR: &str = "deploy-previous";

/// One device of a plant.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Device {
    /// Unique in the plant: letters, digits, `-`, `_`.
    pub id: String,
    pub name: String,
    /// The project holding its configuration.
    pub project: String,
    /// The node it is assigned to: this node's id, a paired node's, or none yet.
    #[serde(default)]
    pub node: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Plant {
    pub devices: Vec<Device>,
}

/// The devices of a plant as a device carries them, in [`PLANT_DEVICES_FILE`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeviceTable {
    pub plant: String,
    pub devices: Vec<Device>,
}

#[derive(Debug, thiserror::Error)]
pub enum PlantError {
    #[error("{0}")]
    Invalid(String),
    #[error("{0}")]
    NotFound(String),
    #[error(transparent)]
    Storage(#[from] StorageError),
    #[error("{0}")]
    Io(#[from] std::io::Error),
}

/// The device a project without `plant.json` is: itself, on this node. Its `node` is this
/// node's id, `None` when that is not known (never an empty id standing for one).
pub fn this_controller(project: &str, own_node: Option<&str>) -> Device {
    Device {
        id: "this".into(),
        name: "This controller".into(),
        project: project.into(),
        node: own_node.map(str::to_string),
    }
}

pub(crate) fn valid_device_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 32
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// The project a new device of `plant` gets: `<plant>--<device>`.
pub fn device_project(plant: &str, device: &str) -> String {
    format!("{plant}--{device}")
}

/// Read a plant: its `plant.json`, or the one device it is. Returns whether it was implicit.
/// `own_node` is this node's id, `None` when not known: the implicit device is then on no node
/// by id, though it is this controller.
///
/// Only of a project that is stored: one that is not is [`StorageError::ProjectNotFound`], never
/// a plant of one device made up for it.
pub fn read(
    storage: &ControllerStorage,
    project: &str,
    own_node: Option<&str>,
) -> Result<(Plant, bool), PlantError> {
    let project = &storage.resolve_project_id(project)?;
    let dir = storage.root_dir().join(project);
    match std::fs::read(dir.join(PLANT_FILE)) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map(|plant| (plant, false))
            .map_err(|e| PlantError::Invalid(format!("{PLANT_FILE} is not readable: {e}"))),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok((
            Plant {
                devices: vec![this_controller(project, own_node)],
            },
            true,
        )),
        Err(e) => Err(e.into()),
    }
}

/// Write a plant's `plant.json` into its project: one that is stored. A project that does not
/// exist is [`StorageError::ProjectNotFound`]; no directory is made for it.
pub fn write(storage: &ControllerStorage, project: &str, plant: &Plant) -> Result<(), PlantError> {
    let dir = storage
        .root_dir()
        .join(storage.resolve_project_id(project)?);
    let bytes = serde_json::to_vec_pretty(plant).map_err(|e| PlantError::Invalid(e.to_string()))?;
    storage.atomic_write_file(&dir.join(PLANT_FILE), &bytes)?;
    Ok(())
}

/// Add a device to the plant, or rename or reassign one. A new device gets a project of its own.
///
/// `plant.json` is read, checked and written under the plant project's lock
/// ([`ControllerStorage::editing_project`]): of two changes at once neither is lost, and two
/// devices whose ids differ only in case cannot both pass the check.
pub fn set_device(
    storage: &ControllerStorage,
    plant_id: &str,
    own_node: Option<&str>,
    device_id: &str,
    name: &str,
    node: Option<String>,
) -> Result<Device, PlantError> {
    let plant_dir = storage.resolve_project_id(plant_id)?;
    storage.editing_project(&plant_dir, || {
        set_device_locked(storage, &plant_dir, own_node, device_id, name, node)
    })
}

/// [`set_device`], under the plant project's lock.
fn set_device_locked(
    storage: &ControllerStorage,
    plant_id: &str,
    own_node: Option<&str>,
    device_id: &str,
    name: &str,
    node: Option<String>,
) -> Result<Device, PlantError> {
    if !valid_device_id(device_id) {
        return Err(PlantError::Invalid(format!(
            "'{device_id}' is not a device id: 1 to 32 letters, digits, '-' or '_'"
        )));
    }
    let name = name.trim();
    if name.is_empty() || name.chars().any(char::is_control) {
        return Err(PlantError::Invalid("a device needs a name".into()));
    }
    let (mut plant, _) = read(storage, plant_id, own_node)?;
    let device = match plant.devices.iter_mut().find(|d| d.id == device_id) {
        Some(device) => {
            device.name = name.to_string();
            device.node = node;
            device.clone()
        }
        None => {
            // Device ids that differ only in case are one id, as project ids are: the device's
            // project would be the other one's directory.
            if let Some(twin) = plant
                .devices
                .iter()
                .find(|d| d.id.eq_ignore_ascii_case(device_id))
            {
                return Err(PlantError::Invalid(format!(
                    "'{device_id}' differs only in letter case from device '{}' of this plant: \
                     device ids that differ only in case are one id, so this device is not added",
                    twin.id
                )));
            }
            let project = device_project(plant_id, device_id);
            if !is_valid_new_project_id(&project) {
                return Err(PlantError::Invalid(format!(
                    "'{project}' cannot be a project id"
                )));
            }
            // The project is the directory the name resolves to: a project kept from a device
            // removed before is the new one's again, by its directory name. A directory that is
            // another device's project is never shared.
            let project = match storage.resolve_project_id(&project) {
                Ok(dir) => {
                    if let Some(holder) = plant
                        .devices
                        .iter()
                        .find(|d| storage.same_project(&d.project, &dir))
                    {
                        return Err(PlantError::Invalid(format!(
                            "device '{device_id}' would hold project '{dir}', which is the \
                             project of device '{}' of this plant: two devices with one project \
                             would download one program to two controllers, so this device is \
                             not added",
                            holder.id
                        )));
                    }
                    dir
                }
                Err(StorageError::ProjectNotFound(_)) => {
                    let base = storage.get_project(plant_id)?;
                    let mut config = base.clone();
                    config.id = project.clone();
                    config.name = format!("{} — {name}", base.name);
                    storage.create_project(&config)?;
                    project
                }
                Err(e) => return Err(e.into()),
            };
            let device = Device {
                id: device_id.to_string(),
                name: name.to_string(),
                project,
                node,
            };
            plant.devices.push(device.clone());
            device
        }
    };
    write(storage, plant_id, &plant)?;
    Ok(device)
}

/// What is wrong with a plant as stored, each in words: two devices whose projects are one
/// directory ([`devices_sharing_a_project`]). A plant file can hold such a pair when it was
/// written by hand or before device ids were one rule (on a filesystem that folds case, two
/// device ids differing only in case always made one directory). Reported only: nothing is
/// renamed, deleted or rewritten.
pub fn problems(storage: &ControllerStorage, plant: &Plant) -> Vec<String> {
    devices_sharing_a_project(storage, plant)
        .into_iter()
        .map(|(_, _, words)| words)
        .collect()
}

/// Each pair of devices of `plant` whose projects are one directory by the one rule for ids
/// ([`ControllerStorage::same_project`]), with words saying so. Neither of such a pair is
/// downloaded: it would send one program to two controllers.
pub fn devices_sharing_a_project(
    storage: &ControllerStorage,
    plant: &Plant,
) -> Vec<(String, String, String)> {
    let mut pairs = Vec::new();
    for (i, a) in plant.devices.iter().enumerate() {
        for b in &plant.devices[i + 1..] {
            if storage.same_project(&a.project, &b.project) {
                let dir = storage
                    .resolve_project_id(&a.project)
                    .unwrap_or_else(|_| a.project.clone());
                pairs.push((
                    a.id.clone(),
                    b.id.clone(),
                    format!(
                        "devices '{}' and '{}' of this plant hold one project, '{dir}': they \
                         would download one program to two controllers, so neither is \
                         downloaded until one of them is removed from the plant (nothing was \
                         renamed or deleted)",
                        a.id, b.id
                    ),
                ));
            }
        }
    }
    pairs
}

/// Why `device` of `plant` is not downloaded, when it shares its project with another device.
pub fn shares_a_project(
    storage: &ControllerStorage,
    plant: &Plant,
    device: &str,
) -> Option<String> {
    devices_sharing_a_project(storage, plant)
        .into_iter()
        .find(|(a, b, _)| a == device || b == device)
        .map(|(_, _, words)| words)
}

/// Take a device out of the plant. Its project is kept. Under the plant project's lock, as
/// [`set_device`].
pub fn remove_device(
    storage: &ControllerStorage,
    plant_id: &str,
    own_node: Option<&str>,
    device_id: &str,
) -> Result<Device, PlantError> {
    let plant_dir = storage.resolve_project_id(plant_id)?;
    storage.editing_project(&plant_dir, || {
        let (mut plant, _) = read(storage, &plant_dir, own_node)?;
        let at = plant
            .devices
            .iter()
            .position(|d| d.id == device_id)
            .ok_or_else(|| {
                PlantError::NotFound(format!("no device '{device_id}' in this plant"))
            })?;
        let device = plant.devices.remove(at);
        write(storage, &plant_dir, &plant)?;
        Ok(device)
    })
}

/// A file of a slice.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SliceFile {
    /// `/`-separated, inside the project.
    pub path: String,
    /// Its bytes, base64.
    pub data: String,
}

/// What a device runs: its project's files, and their hash.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Slice {
    pub files: Vec<SliceFile>,
    pub hash: String,
}

/// Files that are not configuration: temporary files, and the plant's own device list.
fn excluded(relative: &str) -> bool {
    relative == PLANT_FILE
        || relative.ends_with(".tmp")
        || relative.split('/').any(|s| s.starts_with(".deploy"))
}

fn collect(root: &Path, dir: &Path, out: &mut Vec<(String, Vec<u8>)>) -> std::io::Result<()> {
    let mut entries: Vec<_> = std::fs::read_dir(dir)?.flatten().collect();
    entries.sort_by_key(|e| e.file_name());
    for entry in entries {
        let path = entry.path();
        let kind = entry.file_type()?;
        if kind.is_dir() {
            collect(root, &path, out)?;
        } else if kind.is_file() {
            let relative = path
                .strip_prefix(root)
                .map_err(|e| std::io::Error::other(e.to_string()))?
                .components()
                .map(|c| c.as_os_str().to_string_lossy().into_owned())
                .collect::<Vec<_>>()
                .join("/");
            if !excluded(&relative) {
                out.push((relative, std::fs::read(&path)?));
            }
        }
    }
    Ok(())
}

/// The hash of a slice: SHA-256 over each file's path and the SHA-256 of its content, in path
/// order. Equal on two nodes exactly when they hold the same files.
pub fn hash_of(files: &[(String, Vec<u8>)]) -> String {
    let mut sorted: Vec<&(String, Vec<u8>)> = files.iter().collect();
    sorted.sort_by(|a, b| a.0.cmp(&b.0));
    let mut hasher = Sha256::new();
    for (path, data) in sorted {
        hasher.update(path.as_bytes());
        hasher.update([0]);
        hasher.update(Sha256::digest(data));
    }
    hex::encode(hasher.finalize())
}

/// The slice of a project on this node.
pub fn pack(storage: &ControllerStorage, project: &str) -> Result<Slice, PlantError> {
    pack_with(storage, project, None)
}

/// The slice of `device` of the plant `plant_id`: its project's files and, for a plant of more
/// than the implicit one device, the plant's device table. A change of any device's assignment
/// therefore changes every device's slice: what each was told of the others is part of what it
/// runs.
pub fn pack_device(
    storage: &ControllerStorage,
    plant_id: &str,
    device: &Device,
) -> Result<Slice, PlantError> {
    let (plant, implicit) = read(storage, plant_id, None)?;
    if implicit {
        return pack(storage, &device.project);
    }
    let table = DeviceTable {
        plant: plant_id.to_string(),
        devices: plant.devices,
    };
    pack_with(storage, &device.project, Some(&table))
}

fn pack_with(
    storage: &ControllerStorage,
    project: &str,
    table: Option<&DeviceTable>,
) -> Result<Slice, PlantError> {
    storage.get_project(project)?;
    let dir = storage.project_dir(project)?;
    let mut files = Vec::new();
    collect(&dir, &dir, &mut files)?;
    if let Some(table) = table {
        let bytes =
            serde_json::to_vec_pretty(table).map_err(|e| PlantError::Invalid(e.to_string()))?;
        files.retain(|(path, _)| path != PLANT_DEVICES_FILE);
        files.push((PLANT_DEVICES_FILE.to_string(), bytes));
        files.sort_by(|a, b| a.0.cmp(&b.0));
    }
    let hash = hash_of(&files);
    let engine = base64::engine::general_purpose::STANDARD;
    Ok(Slice {
        files: files
            .into_iter()
            .map(|(path, data)| SliceFile {
                path,
                data: engine.encode(data),
            })
            .collect(),
        hash,
    })
}

/// The plant a node running `project` belongs to, and its devices: the plant itself
/// (`plant.json`), the table a download brought ([`PLANT_DEVICES_FILE`]), or the plant a
/// `<plant>--<device>` project on this node is a device of. `None` for a project of no plant.
pub fn plant_of_running(
    storage: &ControllerStorage,
    project: &str,
) -> Result<Option<DeviceTable>, PlantError> {
    let dir = storage.project_dir(project)?;
    if dir.join(PLANT_FILE).is_file() {
        let (plant, _) = read(storage, project, None)?;
        return Ok(Some(DeviceTable {
            plant: project.to_string(),
            devices: plant.devices,
        }));
    }
    match std::fs::read(dir.join(PLANT_DEVICES_FILE)) {
        Ok(bytes) => {
            return serde_json::from_slice(&bytes).map(Some).map_err(|e| {
                PlantError::Invalid(format!("{PLANT_DEVICES_FILE} is not readable: {e}"))
            })
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e.into()),
    }
    if let Some((plant_id, _)) = project.split_once("--") {
        if storage
            .project_dir(plant_id)
            .is_ok_and(|d| d.join(PLANT_FILE).is_file())
        {
            let (plant, _) = read(storage, plant_id, None)?;
            return Ok(Some(DeviceTable {
                plant: plant_id.to_string(),
                devices: plant.devices,
            }));
        }
    }
    Ok(None)
}

/// The hash of what this node holds for `project`, or `None` when it holds no such project.
pub fn hash_here(storage: &ControllerStorage, project: &str) -> Result<Option<String>, PlantError> {
    if storage.get_project(project).is_err() {
        return Ok(None);
    }
    let dir = storage.project_dir(project)?;
    let mut files = Vec::new();
    collect(&dir, &dir, &mut files)?;
    Ok(Some(hash_of(&files)))
}

/// A path of a slice as a path inside the project: refused when it is not plainly inside.
fn inside(path: &str) -> Option<PathBuf> {
    if path.is_empty() || path.contains('\\') || path.contains('\0') {
        return None;
    }
    let candidate = Path::new(path);
    let mut out = PathBuf::new();
    for component in candidate.components() {
        match component {
            Component::Normal(part) => out.push(part),
            _ => return None,
        }
    }
    (!out.as_os_str().is_empty()).then_some(out)
}

// A seam for the tests: run between the two renames of an install or a restore, where the
// project's directory is not there. Test builds only.
#[cfg(test)]
thread_local! {
    static IN_THE_GAP: std::cell::RefCell<Option<Box<dyn FnOnce()>>> =
        const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
fn in_the_gap() {
    if let Some(run) = IN_THE_GAP.with(|gap| gap.borrow_mut().take()) {
        run();
    }
}

/// What a node keeps of the slice it ran before a download, to return to.
pub struct Previous {
    pub dir: Option<PathBuf>,
    /// The directory name the slice was installed as ([`ControllerStorage::resolve_project_id`]
    /// of the name it was sent under, or that name for a new project).
    pub project: String,
}

/// The content of the file at `path` in `slice`, if it holds one.
pub fn file_in(slice: &Slice, path: &str) -> Result<Option<Vec<u8>>, PlantError> {
    let engine = base64::engine::general_purpose::STANDARD;
    slice
        .files
        .iter()
        .find(|f| f.path == path)
        .map(|f| {
            engine
                .decode(&f.data)
                .map_err(|e| PlantError::Invalid(format!("'{path}' is not base64: {e}")))
        })
        .transpose()
}

/// A file of a slice that holds serde_json's own key, refused (`crate::api::raw_value`): the
/// files arrive as base64, which the door of the request bodies does not look into, and a
/// reader of a `serde_json::Value` (a connection's `config`, an output's `safe`) would read such
/// a file as something other than its text.
fn refuse_raw_value_key(path: &str, data: &[u8]) -> Result<(), PlantError> {
    crate::api::raw_value::refuse_in_file(&format!("'{path}'"), data).map_err(PlantError::Invalid)
}

/// Every file of `slice` checked as [`install`] checks it for serde_json's own key, before
/// anything of it is read or written: the first that holds it is the error.
pub fn refuse_raw_value_keys(slice: &Slice) -> Result<(), PlantError> {
    let engine = base64::engine::general_purpose::STANDARD;
    for file in &slice.files {
        let data = engine
            .decode(&file.data)
            .map_err(|e| PlantError::Invalid(format!("'{}' is not base64: {e}", file.path)))?;
        refuse_raw_value_key(&file.path, &data)?;
    }
    Ok(())
}

/// Install `slice` as `project` on this node: checked and written beside the project first,
/// then put in its place, the project it replaces kept to return to ([`restore`]).
///
/// The project's own files that a slice never carries are kept across the install: only
/// [`PLANT_FILE`], the plant's device list, which no slice is packed with ([`pack`]) and which
/// belongs to the plant this node engineers, not to the device's configuration. A slice carrying
/// one is refused. (A slice leaves out temporary files and `.deploy*` entries too; those are
/// not kept: no writer of the project runs while it is installed, so a temporary file is one an
/// interrupted write left behind.)
///
/// Under the project's edit lock ([`ControllerStorage::editing_project`]) and, inside it,
/// [`ControllerStorage::creating_projects`], from resolving `project` to the slice being in
/// place: a write of one of its files ([`set_device`]'s `plant.json`, the I/O and runtimes
/// saves) cannot land between moving the project aside and moving the slice in, where it would
/// make a directory holding only that file and leave the project aside; and a slice that makes a
/// new project cannot race a create of the same id, or of one differing only in case. The edit
/// lock is taken by the name as sent: it folds ASCII case as the lock does, and a name reaches
/// only a directory equal to it ignoring ASCII case, so it is that directory's lock.
pub fn install(
    storage: &ControllerStorage,
    project: &str,
    slice: &Slice,
) -> Result<Previous, PlantError> {
    storage.editing_project(project, || install_locked(storage, project, slice))
}

/// [`install`], under the project's edit lock.
fn install_locked(
    storage: &ControllerStorage,
    project: &str,
    slice: &Slice,
) -> Result<Previous, PlantError> {
    let _creating = storage.creating_projects();
    let target = storage.project_dir(project)?;
    let project = &target
        .file_name()
        .and_then(|n| n.to_str())
        .map(str::to_string)
        .unwrap_or_else(|| project.to_string());
    let engine = base64::engine::general_purpose::STANDARD;
    let mut files = Vec::with_capacity(slice.files.len());
    for file in &slice.files {
        let relative = inside(&file.path).ok_or_else(|| {
            PlantError::Invalid(format!("'{}' is not a path inside a project", file.path))
        })?;
        let data = engine
            .decode(&file.data)
            .map_err(|e| PlantError::Invalid(format!("'{}' is not base64: {e}", file.path)))?;
        refuse_raw_value_key(&file.path, &data)?;
        files.push((file.path.clone(), relative, data));
    }
    let received: Vec<(String, Vec<u8>)> = files
        .iter()
        .map(|(path, _, data)| (path.clone(), data.clone()))
        .collect();
    if hash_of(&received) != slice.hash {
        return Err(PlantError::Invalid(
            "the files do not have the hash sent with them; nothing was installed".into(),
        ));
    }
    if files.iter().any(|(path, _, _)| path == PLANT_FILE) {
        return Err(PlantError::Invalid(format!(
            "a slice never carries {PLANT_FILE}: a plant's device list is the node's own, so \
             nothing was installed"
        )));
    }
    if !files
        .iter()
        .any(|(path, _, _)| path == "project.active.json")
    {
        return Err(PlantError::Invalid(
            "a slice without project.active.json is not a project".into(),
        ));
    }

    let root = storage.root_dir().to_path_buf();
    let staging = root.join(format!(".deploy-staging-{project}"));
    if staging.exists() {
        std::fs::remove_dir_all(&staging)?;
    }
    for (_, relative, data) in &files {
        let path = staging.join(relative);
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        std::fs::write(path, data)?;
    }
    // What the slice does not carry and the install does not own: copied, so the project kept
    // to return to stays as it was.
    carry_plant_file(&target, &staging)?;

    let previous = if target.exists() {
        let keep = storage.system_dir().join(PREVIOUS_DIR).join(project);
        if keep.exists() {
            std::fs::remove_dir_all(&keep)?;
        }
        std::fs::create_dir_all(keep.parent().unwrap_or(&root))?;
        std::fs::rename(&target, &keep)?;
        Some(keep)
    } else {
        None
    };
    #[cfg(test)]
    in_the_gap();
    if let Err(e) = std::fs::rename(&staging, &target) {
        if let Some(keep) = &previous {
            let _ = std::fs::rename(keep, &target);
        }
        return Err(e.into());
    }
    Ok(Previous {
        dir: previous,
        project: project.clone(),
    })
}

/// Copy `from`'s [`PLANT_FILE`] into `to`, when it holds one as a file. A link is not
/// followed and not copied.
fn carry_plant_file(from: &Path, to: &Path) -> std::io::Result<()> {
    let file = from.join(PLANT_FILE);
    match std::fs::symlink_metadata(&file) {
        Ok(meta) if meta.is_file() => {
            std::fs::copy(&file, to.join(PLANT_FILE))?;
            Ok(())
        }
        Ok(_) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e),
    }
}

/// Put back what `project` was before [`install`], with the plant's device list as it is now
/// (a change made to it since the install is kept). Under the same locks as [`install`].
pub fn restore(
    storage: &ControllerStorage,
    project: &str,
    previous: &Previous,
) -> Result<(), PlantError> {
    storage.editing_project(project, || restore_locked(storage, project, previous))
}

/// [`restore`], under the project's edit lock.
fn restore_locked(
    storage: &ControllerStorage,
    project: &str,
    previous: &Previous,
) -> Result<(), PlantError> {
    let _creating = storage.creating_projects();
    let target = storage.project_dir(project)?;
    if let Some(keep) = &previous.dir {
        carry_plant_file(&target, keep)?;
    }
    if target.exists() {
        std::fs::remove_dir_all(&target)?;
    }
    #[cfg(test)]
    in_the_gap();
    if let Some(keep) = &previous.dir {
        std::fs::rename(keep, &target)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::ProjectConfig;

    fn a_plant() -> (tempfile::TempDir, ControllerStorage) {
        let dir = tempfile::tempdir().unwrap();
        let storage = ControllerStorage::new(dir.path()).unwrap();
        storage
            .create_project(&ProjectConfig::new("plant_a", "Boiler House"))
            .unwrap();
        (dir, storage)
    }

    #[test]
    fn a_project_is_a_plant_of_one_device_until_one_is_added() {
        let (_dir, storage) = a_plant();
        let (plant, implicit) = read(&storage, "plant_a", Some("node-1")).unwrap();
        assert!(implicit);
        assert_eq!(
            plant.devices,
            vec![this_controller("plant_a", Some("node-1"))]
        );
        assert!(matches!(
            read(&storage, "ghost", Some("node-1")),
            Err(PlantError::Storage(StorageError::ProjectNotFound(id))) if id == "ghost"
        ));

        let added = set_device(
            &storage,
            "plant_a",
            Some("node-1"),
            "edge1",
            "Boiler edge 1",
            None,
        )
        .unwrap();
        assert_eq!(added.project, "plant_a--edge1");
        assert_eq!(
            storage.get_project("plant_a--edge1").unwrap().name,
            "Boiler House — Boiler edge 1"
        );
        let (plant, implicit) = read(&storage, "plant_a", Some("node-1")).unwrap();
        assert!(!implicit);
        assert_eq!(
            plant.devices.len(),
            2,
            "this controller, and the device added"
        );

        let assigned = set_device(
            &storage,
            "plant_a",
            Some("node-1"),
            "edge1",
            "Boiler edge 1",
            Some("node-2".into()),
        )
        .unwrap();
        assert_eq!(assigned.node.as_deref(), Some("node-2"));
        assert!(set_device(&storage, "plant_a", Some("node-1"), "../x", "x", None).is_err());

        remove_device(&storage, "plant_a", Some("node-1"), "edge1").unwrap();
        assert!(
            storage.get_project("plant_a--edge1").is_ok(),
            "its project is kept"
        );
    }

    #[test]
    fn a_slice_installs_where_it_says_and_the_old_one_can_come_back() {
        let (_dir, storage) = a_plant();
        let dir = storage.project_dir("plant_a").unwrap();
        std::fs::write(dir.join("io.json"), r#"{"connections":[]}"#).unwrap();
        std::fs::create_dir_all(dir.join("hmi/screens/draft")).unwrap();
        std::fs::write(dir.join("hmi/screens/draft/screens.json"), "[]").unwrap();
        std::fs::write(dir.join("io.json.tmp"), "half").unwrap();
        let slice = pack(&storage, "plant_a").unwrap();
        let paths: Vec<&str> = slice.files.iter().map(|f| f.path.as_str()).collect();
        assert!(
            paths.contains(&"hmi/screens/draft/screens.json"),
            "{paths:?}"
        );
        assert!(
            !paths.contains(&"io.json.tmp"),
            "temporary files are not configuration"
        );

        let (_other, target) = a_plant();
        let before = hash_here(&target, "plant_a").unwrap().unwrap();
        assert_ne!(before, slice.hash);
        let previous = install(&target, "plant_a", &slice).unwrap();
        assert_eq!(hash_here(&target, "plant_a").unwrap().unwrap(), slice.hash);
        restore(&target, "plant_a", &previous).unwrap();
        assert_eq!(hash_here(&target, "plant_a").unwrap().unwrap(), before);
        assert_eq!(hash_here(&target, "nothing").unwrap(), None);
    }

    #[test]
    fn a_slice_that_reaches_outside_its_project_or_is_not_what_it_says_installs_nothing() {
        let (_dir, storage) = a_plant();
        let good = pack(&storage, "plant_a").unwrap();
        for path in ["../escape", "/etc/passwd", "a/../../b", "a\\b", ""] {
            let mut bad = good.clone();
            bad.files.push(SliceFile {
                path: path.into(),
                data: String::new(),
            });
            assert!(
                matches!(
                    install(&storage, "plant_a", &bad),
                    Err(PlantError::Invalid(_))
                ),
                "{path:?}"
            );
        }
        let mut tampered = good.clone();
        tampered.files[0].data = base64::engine::general_purpose::STANDARD.encode(b"other");
        assert!(matches!(
            install(&storage, "plant_a", &tampered),
            Err(PlantError::Invalid(_))
        ));
        assert_eq!(
            hash_here(&storage, "plant_a").unwrap().unwrap(),
            good.hash,
            "untouched"
        );
    }

    #[test]
    fn a_device_carries_its_plants_device_table_and_its_node_knows_its_plant_from_it() {
        let (_dir, storage) = a_plant();
        // A project of no plant carries no table, so its slice is what it always was.
        let alone = pack(&storage, "plant_a").unwrap();
        let device = this_controller("plant_a", Some("me"));
        assert_eq!(pack_device(&storage, "plant_a", &device).unwrap(), alone);
        assert_eq!(plant_of_running(&storage, "plant_a").unwrap(), None);

        let edge = set_device(
            &storage,
            "plant_a",
            Some("me"),
            "edge1",
            "Edge 1",
            Some("n1".into()),
        )
        .unwrap();
        let slice = pack_device(&storage, "plant_a", &edge).unwrap();
        assert!(slice.files.iter().any(|f| f.path == PLANT_DEVICES_FILE));
        let here = plant_of_running(&storage, "plant_a--edge1")
            .unwrap()
            .unwrap();
        assert_eq!(here.plant, "plant_a");
        assert!(here.devices.iter().any(|d| d.id == "edge1"));

        // On the node it is downloaded to, the table it brought says what the plant is.
        let node_dir = tempfile::tempdir().unwrap();
        let node = ControllerStorage::new(node_dir.path()).unwrap();
        install(&node, "plant_a--edge1", &slice).unwrap();
        assert_eq!(
            plant_of_running(&node, "plant_a--edge1").unwrap(),
            Some(here)
        );
        assert_eq!(
            hash_here(&node, "plant_a--edge1").unwrap(),
            Some(slice.hash.clone())
        );

        // Another device assigned elsewhere changes what edge1 was told, so its slice.
        set_device(
            &storage,
            "plant_a",
            Some("me"),
            "edge2",
            "Edge 2",
            Some("n2".into()),
        )
        .unwrap();
        assert_ne!(
            pack_device(&storage, "plant_a", &edge).unwrap().hash,
            slice.hash
        );
    }

    /// A write of `plant_a`'s `plant.json` under the project's edit lock, made in the gap of an
    /// install or a restore (between its two renames), the path resolved before the gap as a
    /// writer resolves it before writing. Whether it finished within `wait`, and the thread.
    fn edit_in_the_gap(
        storage: &Arc<ControllerStorage>,
        wait: std::time::Duration,
    ) -> std::sync::mpsc::Receiver<std::thread::JoinHandle<bool>> {
        let path = storage.project_dir("plant_a").unwrap().join(PLANT_FILE);
        let storage = Arc::clone(storage);
        let (tx, rx) = std::sync::mpsc::channel();
        IN_THE_GAP.with(|gap| {
            *gap.borrow_mut() = Some(Box::new(move || {
                let (done_tx, done_rx) = std::sync::mpsc::channel();
                let writer = std::thread::spawn(move || {
                    let wrote = storage.editing_project("plant_a", || {
                        storage
                            .atomic_write_file(&path, br#"{"devices":[]}"#)
                            .is_ok()
                    });
                    let _ = done_tx.send(());
                    wrote
                });
                // Without the lock the write lands now, in the gap; with it, it waits.
                let _ = done_rx.recv_timeout(wait);
                let _ = tx.send(writer);
            }));
        });
        rx
    }

    use std::sync::Arc;

    #[test]
    fn an_edit_of_the_project_waits_for_an_install_and_nothing_is_left_aside() {
        let (_src, source) = a_plant();
        std::fs::write(
            source.project_dir("plant_a").unwrap().join("io.json"),
            r#"{"connections":[]}"#,
        )
        .unwrap();
        let slice = pack(&source, "plant_a").unwrap();
        let (dir, storage) = a_plant();
        let storage = Arc::new(storage);

        let writer = edit_in_the_gap(&storage, std::time::Duration::from_millis(500));
        let installed = install(&storage, "plant_a", &slice);
        let wrote = writer.recv().unwrap().join().unwrap();
        assert!(installed.is_ok(), "{:?}", installed.err());
        assert!(wrote, "the edit is made, after the install");
        assert_eq!(
            hash_here(&storage, "plant_a").unwrap().unwrap(),
            slice.hash,
            "the slice is in place, whole"
        );
        assert!(dir.path().join("plant_a").join("io.json").is_file());
        assert!(dir.path().join("plant_a").join(PLANT_FILE).is_file());

        // A restore, the same: what was before comes back whole, the edit after it.
        let previous = installed.unwrap();
        let writer = edit_in_the_gap(&storage, std::time::Duration::from_millis(500));
        let restored = restore(&storage, "plant_a", &previous);
        let wrote = writer.recv().unwrap().join().unwrap();
        assert!(restored.is_ok(), "{:?}", restored.err());
        assert!(wrote);
        assert!(
            !dir.path().join("plant_a").join("io.json").exists(),
            "the project as it was before the install"
        );
        assert!(dir
            .path()
            .join("plant_a")
            .join("project.active.json")
            .is_file());
    }

    /// The saves of the I/O and runtimes configurations write through
    /// [`ControllerStorage::write_project_file`]: one in the gap of an install waits for it and
    /// lands in the installed project, never in a directory made again for it.
    #[test]
    fn a_save_of_a_project_file_waits_for_an_install() {
        let (_src, source) = a_plant();
        let slice = pack(&source, "plant_a").unwrap();
        let (dir, storage) = a_plant();
        let storage = Arc::new(storage);
        let saved = {
            let storage = Arc::clone(&storage);
            let (tx, rx) = std::sync::mpsc::channel();
            IN_THE_GAP.with(|gap| {
                *gap.borrow_mut() = Some(Box::new(move || {
                    let (done_tx, done_rx) = std::sync::mpsc::channel();
                    let writer = std::thread::spawn(move || {
                        let saved = storage
                            .write_project_file("plant_a", "io.json", br#"{"connections":[]}"#)
                            .map_err(|e| e.to_string());
                        let _ = done_tx.send(());
                        saved
                    });
                    let _ = done_rx.recv_timeout(std::time::Duration::from_millis(500));
                    let _ = tx.send(writer);
                }));
            });
            rx
        };
        let installed = install(&storage, "plant_a", &slice);
        let saved = saved.recv().unwrap().join().unwrap();
        assert!(installed.is_ok(), "{:?}", installed.err());
        assert_eq!(
            saved,
            Ok(dir.path().join("plant_a").join("io.json")),
            "the save waited for the install and was made in the project"
        );
        assert!(dir
            .path()
            .join("plant_a")
            .join("project.active.json")
            .is_file());
    }

    /// A change of the project's data types is made under the same lock: one in the gap of an
    /// install waits for it and lands in the installed project.
    #[test]
    fn a_change_of_the_data_types_waits_for_an_install() {
        use crate::datatype::{UdtDefinition, UdtKind};
        let (_src, source) = a_plant();
        let slice = pack(&source, "plant_a").unwrap();
        let (dir, storage) = a_plant();
        let storage = Arc::new(storage);
        let made = {
            let storage = Arc::clone(&storage);
            let (tx, rx) = std::sync::mpsc::channel();
            IN_THE_GAP.with(|gap| {
                *gap.borrow_mut() = Some(Box::new(move || {
                    let (done_tx, done_rx) = std::sync::mpsc::channel();
                    let writer = std::thread::spawn(move || {
                        let definition = UdtDefinition {
                            name: "Mode".into(),
                            kind: UdtKind::Enum,
                            members: Vec::new(),
                            enum_constants: vec!["OFF".into(), "ON".into()],
                            base_type: None,
                        };
                        // Asked in another case than the directory's: the same project, so the same lock.
                        let made = crate::api::datatypes::changing(&storage, "PLANT_A", |store| {
                            store.create_type(definition)
                        })
                        .map(|entry| entry.definition.name)
                        .map_err(|(status, body)| format!("{status} {}", body.0));
                        let _ = done_tx.send(());
                        made
                    });
                    let _ = done_rx.recv_timeout(std::time::Duration::from_millis(500));
                    let _ = tx.send(writer);
                }));
            });
            rx
        };
        let installed = install(&storage, "plant_a", &slice);
        let made = made.recv().unwrap().join().unwrap();
        assert!(installed.is_ok(), "{:?}", installed.err());
        assert_eq!(made, Ok("Mode".to_string()));
        let types = dir.path().join("plant_a/datatypes/draft/types.json");
        assert!(
            std::fs::read_to_string(&types).unwrap().contains("Mode"),
            "the type was made in the installed project"
        );
    }

    #[test]
    fn a_slice_installed_over_a_plant_keeps_the_plants_device_list() {
        let (_src, source) = a_plant();
        let slice = pack(&source, "plant_a").unwrap();
        let (dir, storage) = a_plant();
        set_device(&storage, "plant_a", Some("me"), "edge1", "Edge 1", None).unwrap();
        let list = std::fs::read(dir.path().join("plant_a").join(PLANT_FILE)).unwrap();

        let previous = install(&storage, "plant_a", &slice).unwrap();
        assert_eq!(
            std::fs::read(dir.path().join("plant_a").join(PLANT_FILE)).unwrap(),
            list,
            "the plant is still a plant of two devices"
        );
        let (plant, implicit) = read(&storage, "plant_a", Some("me")).unwrap();
        assert!(!implicit);
        assert_eq!(plant.devices.len(), 2);
        assert_eq!(hash_here(&storage, "plant_a").unwrap().unwrap(), slice.hash);

        restore(&storage, "plant_a", &previous).unwrap();
        assert_eq!(
            std::fs::read(dir.path().join("plant_a").join(PLANT_FILE)).unwrap(),
            list
        );

        // A slice carrying a plant's device list of its own is not one a node packs: refused.
        let mut carrying = slice.clone();
        carrying.files.push(SliceFile {
            path: PLANT_FILE.into(),
            data: base64::engine::general_purpose::STANDARD.encode(br#"{"devices":[]}"#),
        });
        let mut files: Vec<(String, Vec<u8>)> = Vec::new();
        for f in &carrying.files {
            files.push((
                f.path.clone(),
                base64::engine::general_purpose::STANDARD
                    .decode(&f.data)
                    .unwrap(),
            ));
        }
        carrying.hash = hash_of(&files);
        assert!(matches!(
            install(&storage, "plant_a", &carrying),
            Err(PlantError::Invalid(why)) if why.contains(PLANT_FILE)
        ));
        assert_eq!(
            std::fs::read(dir.path().join("plant_a").join(PLANT_FILE)).unwrap(),
            list
        );
    }

    /// A device added to the plant after an install is still in the plant once the project
    /// kept from before the install is put back: the restore carries the list as it is now.
    #[test]
    fn a_restore_keeps_a_device_added_to_the_plant_since_the_install() {
        let (_src, source) = a_plant();
        let slice = pack(&source, "plant_a").unwrap();
        let (dir, storage) = a_plant();
        set_device(&storage, "plant_a", Some("me"), "edge1", "Edge 1", None).unwrap();

        let previous = install(&storage, "plant_a", &slice).unwrap();
        set_device(&storage, "plant_a", Some("me"), "edge2", "Edge 2", None).unwrap();
        let list = std::fs::read(dir.path().join("plant_a").join(PLANT_FILE)).unwrap();

        restore(&storage, "plant_a", &previous).unwrap();
        assert_eq!(
            std::fs::read(dir.path().join("plant_a").join(PLANT_FILE)).unwrap(),
            list,
            "the list of the restored project is the one of now, not the one kept"
        );
        let (plant, implicit) = read(&storage, "plant_a", Some("me")).unwrap();
        assert!(!implicit);
        assert!(
            plant.devices.iter().any(|d| d.id == "edge2"),
            "{:?}",
            plant.devices
        );
        assert_eq!(plant.devices.len(), 3);
    }
}
