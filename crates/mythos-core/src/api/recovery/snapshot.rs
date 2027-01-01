//! Saved engineering files only. Never traverse the node's system directory or restore
//! a deployed routing table. Rebuild the plant with all assignments cleared.
use crate::plant::{self, Plant, PLANT_DEVICES_FILE, PLANT_FILE};
use crate::storage::{
    is_valid_new_project_id, is_windows_device_name, ControllerStorage, ProjectConfig,
};
use anyhow::{ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashSet},
    fs,
    io::Read,
    path::Path,
};

pub(super) const MAX_BYTES: usize = 30 * 1024 * 1024;
pub(super) const MAX_ENTRIES: usize = 16384;
const ACTIVE: &str = "project.active.json";
const DRAFT: &str = "project.draft.json";
const RUNTIMES: &str = "runtimes.json";

#[derive(Serialize, Deserialize, PartialEq)]
pub(super) struct Snapshot {
    pub root: String,
    pub plant: Plant,
    // A missing payload represents an empty or nonempty directory.
    pub(super) projects: BTreeMap<String, BTreeMap<String, Option<String>>>,
}

#[derive(Default)]
struct Budget {
    bytes: usize,
    entries: usize,
}

pub(super) fn valid_path(path: &str) -> bool {
    path.len() <= 1024
        && path.split('/').count() <= 32
        && path.split('/').all(|part| {
            !part.is_empty()
                && !part.starts_with('.')
                && !part.ends_with([' ', '.'])
                && !part.contains(['\\', ':', '*', '?', '"', '<', '>', '|'])
                && !part.chars().any(char::is_control)
                && !is_windows_device_name(part.split('.').next().unwrap_or_default().trim_end())
        })
}

fn collect(
    dir: &Path,
    prefix: &str,
    files: &mut BTreeMap<String, Option<String>>,
    budget: &mut Budget,
) -> Result<()> {
    for item in fs::read_dir(dir)? {
        let entry = item?;
        let name = entry
            .file_name()
            .into_string()
            .map_err(|_| anyhow::anyhow!("Non-UTF8 project path"))?;
        if name.starts_with('.')
            || name.ends_with(".tmp")
            || name.ends_with(".wal")
            || name.ends_with(".lock")
            || (prefix.is_empty() && name == PLANT_DEVICES_FILE)
        {
            continue;
        }
        let path = format!("{prefix}{name}");
        budget.entries += 1;
        ensure!(
            budget.entries <= MAX_ENTRIES && valid_path(&path),
            "Too many files or unsafe path {path}"
        );
        let kind = entry.file_type()?;
        if kind.is_dir() {
            files.insert(path.clone(), None);
            collect(&entry.path(), &format!("{path}/"), files, budget)?;
        } else {
            ensure!(kind.is_file(), "Link or special file refused at {path}");
            let mut bytes = Vec::new();
            fs::File::open(entry.path())?
                .take((MAX_BYTES + 1 - budget.bytes) as u64)
                .read_to_end(&mut bytes)?;
            budget.bytes += bytes.len();
            ensure!(budget.bytes <= MAX_BYTES, "Saved project exceeds 30 MiB");
            files.insert(path, Some(STANDARD.encode(bytes)));
        }
    }
    Ok(())
}

pub(super) fn members(root: &str, plant: &Plant) -> Result<Vec<String>> {
    ensure!(is_valid_new_project_id(root), "Invalid project id");
    let mut ids = HashSet::new();
    let mut projects = vec![root.to_owned()];
    for device in &plant.devices {
        ensure!(
            plant::valid_device_id(&device.id) && ids.insert(device.id.to_ascii_lowercase()),
            "Invalid or duplicate device id"
        );
        if device.id == "this" && device.project == root {
            continue;
        }
        ensure!(
            device
                .project
                .eq_ignore_ascii_case(&plant::device_project(root, &device.id))
                && is_valid_new_project_id(&device.project),
            "Device {} does not belong to this plant",
            device.id
        );
        projects.push(device.project.clone());
    }
    Ok(projects)
}

pub(super) fn capture(
    storage: &ControllerStorage,
    root: &str,
    own: Option<&str>,
) -> Result<Snapshot> {
    let mut projects = BTreeMap::new();
    let mut budget = Budget::default();
    let mut files = BTreeMap::new();
    collect(
        &storage.root_dir().join(storage.resolve_project_id(root)?),
        "",
        &mut files,
        &mut budget,
    )?;
    let plant = match files.get(PLANT_FILE) {
        Some(Some(data)) => serde_json::from_slice(&STANDARD.decode(data)?)?,
        None => Plant {
            devices: vec![plant::this_controller(root, own)],
        },
        _ => anyhow::bail!("Invalid plant.json"),
    };
    projects.insert(root.to_owned(), files);
    for id in members(root, &plant)?.into_iter().skip(1) {
        ensure!(
            storage.resolve_project_id(&id)? == id,
            "Device project case mismatch"
        );
        let mut files = BTreeMap::new();
        collect(&storage.root_dir().join(&id), "", &mut files, &mut budget)?;
        ensure!(
            !files.contains_key(PLANT_FILE),
            "Nested plant {id} is unsupported"
        );
        projects.insert(id, files);
    }
    Ok(Snapshot {
        root: root.into(),
        plant,
        projects,
    })
}

type Files = BTreeMap<String, Option<Vec<u8>>>;
pub(super) struct Plan {
    destination: String,
    projects: BTreeMap<String, Files>,
    pub report: Value,
}

impl Snapshot {
    /// Validate the entire snapshot even when the user needs only one device.
    pub fn plan(&self, destination: &str, device: Option<&str>) -> Result<Plan> {
        let ids = members(&self.root, &self.plant)?;
        ensure!(
            ids.len() == self.projects.len(),
            "Unexpected projects in archive"
        );
        let selected = device
            .map(|d| {
                self.plant
                    .devices
                    .iter()
                    .find(|v| v.id == d)
                    .context("Unknown device")
            })
            .transpose()?;
        let mut plant = if selected.is_some() {
            Plant {
                devices: vec![plant::this_controller(destination, None)],
            }
        } else {
            self.plant.clone()
        };
        let mut mapping = BTreeMap::new();
        if let Some(d) = selected {
            mapping.insert(d.project.clone(), destination.to_owned());
        } else {
            mapping.insert(self.root.clone(), destination.to_owned());
            for d in &mut plant.devices {
                d.node = None;
                if d.project == self.root {
                    d.project = destination.into();
                } else {
                    let new_id = plant::device_project(destination, &d.id);
                    mapping.insert(d.project.clone(), new_id.clone());
                    d.project = new_id;
                }
            }
        }
        members(destination, &plant)?;
        let mut projects = BTreeMap::new();
        let mut report = Vec::new();
        let mut budget = Budget::default();
        for id in ids {
            let source = self.projects.get(&id).context("Missing device project")?;
            let mut names = HashSet::new();
            let mut files = Files::new();
            let mut stopped = Vec::new();
            let mut version = None;
            for (path, entry) in source {
                budget.entries += 1;
                ensure!(
                    budget.entries <= MAX_ENTRIES
                        && valid_path(path)
                        && names.insert(path.to_lowercase())
                        && !path.eq_ignore_ascii_case(PLANT_DEVICES_FILE)
                        && (!path.eq_ignore_ascii_case(PLANT_FILE)
                            || (id == self.root && path == PLANT_FILE)),
                    "Invalid or duplicate path {path}"
                );
                if let Some((parent, _)) = path.rsplit_once('/') {
                    ensure!(
                        matches!(source.get(parent), Some(None)),
                        "Missing parent directory"
                    );
                }
                let Some(data) = entry else {
                    files.insert(path.clone(), None);
                    continue;
                };
                let mut bytes = STANDARD.decode(data)?;
                budget.bytes += bytes.len();
                ensure!(budget.bytes <= MAX_BYTES, "Archive exceeds 30 MiB");
                if path.to_lowercase().ends_with(".json") {
                    mythos_module::raw_value::refuse_in_file(path, &bytes)
                        .map_err(anyhow::Error::msg)?;
                }
                for reserved in [ACTIVE, DRAFT, RUNTIMES] {
                    ensure!(
                        path == reserved || !path.eq_ignore_ascii_case(reserved),
                        "Non-portable configuration filename {path}"
                    );
                }
                match path.as_str() {
                    ACTIVE | DRAFT => {
                        let descriptor: ProjectConfig =
                            serde_json::from_slice(&bytes).context("Invalid project descriptor")?;
                        ensure!(descriptor.id == id, "Project id mismatch in {id}/{path}");
                        if path == ACTIVE {
                            version = Some(descriptor.version);
                        }
                        if let Some(new) = mapping.get(&id) {
                            let mut value: Value = serde_json::from_slice(&bytes)?;
                            value["id"] = json!(new);
                            bytes = serde_json::to_vec_pretty(&value)?;
                        }
                    }
                    RUNTIMES => {
                        let mut config: crate::runtimes::RuntimesConfig =
                            serde_json::from_slice(&bytes).context("Invalid runtimes.json")?;
                        for instance in &mut config.instances {
                            if instance.run {
                                stopped.push(instance.id.clone());
                                instance.run = false;
                            }
                        }
                        if !stopped.is_empty() {
                            bytes = serde_json::to_vec_pretty(&config)?;
                        }
                    }
                    PLANT_FILE => {
                        ensure!(
                            serde_json::from_slice::<Plant>(&bytes)? == self.plant,
                            "Plant manifest mismatch"
                        );
                        continue;
                    }
                    _ => {}
                }
                files.insert(path.clone(), Some(bytes));
            }
            ensure!(version.is_some(), "Missing {ACTIVE} in {id}");
            if let Some(new) = mapping.get(&id) {
                if new == destination {
                    ensure!(!files.contains_key(PLANT_FILE), "Invalid plant file");
                    files.insert(PLANT_FILE.into(), Some(serde_json::to_vec_pretty(&plant)?));
                }
                report.push(json!({
                    "source": id, "destination": new, "version": version,
                    "stopped": stopped, "files": files.values().flatten().count(),
                }));
                projects.insert(new.clone(), files);
            }
        }
        Ok(Plan {
            destination: destination.into(),
            projects,
            report: json!(report),
        })
    }
}

impl Plan {
    fn check(&self, storage: &ControllerStorage) -> Result<()> {
        let mut used = HashSet::new();
        for entry in fs::read_dir(storage.root_dir())? {
            used.insert(entry?.file_name().to_string_lossy().to_ascii_lowercase());
        }
        // A removed project's retained values or deployment revisions must never
        // become the initial state of the newly recovered project.
        for directory in ["retain", "activation"] {
            let base = storage.system_dir().join(directory);
            if base.try_exists()? {
                for entry in fs::read_dir(base)? {
                    used.insert(entry?.file_name().to_string_lossy().to_ascii_lowercase());
                }
            }
        }
        if let Some(id) = storage.get_active_project()? {
            used.insert(id.to_ascii_lowercase());
        }
        for id in self.projects.keys() {
            ensure!(
                !used.contains(&id.to_ascii_lowercase()),
                "Destination {id} already exists, has stored runtime state or is active"
            );
        }
        Ok(())
    }

    pub fn restore(&self, storage: &ControllerStorage, apply: bool) -> Result<()> {
        self.check(storage)?;
        if !apply {
            return Ok(());
        }
        let stage = tempfile::Builder::new()
            .prefix(".recovery-")
            .tempdir_in(storage.root_dir())?;
        for (id, files) in &self.projects {
            let root = stage.path().join(id);
            fs::create_dir(&root)?;
            for (path, data) in files {
                let path = root.join(path);
                if let Some(bytes) = data {
                    use std::io::Write;
                    let mut file = fs::File::create_new(path)?;
                    file.write_all(bytes)?;
                    file.sync_all()?;
                } else {
                    fs::create_dir(path)?;
                }
            }
        }
        let _creating = storage.creating_projects();
        self.check(storage)?;
        // Publish children first. Roll back only directories this operation moved.
        let mut moved = Vec::new();
        for id in self
            .projects
            .keys()
            .filter(|id| **id != self.destination)
            .chain(std::iter::once(&self.destination))
        {
            let target = storage.root_dir().join(id);
            if let Err(error) = fs::rename(stage.path().join(id), &target) {
                for previous in moved.into_iter().rev() {
                    fs::rename(
                        storage.root_dir().join(previous),
                        stage.path().join(previous),
                    )
                    .context("Restore rollback failed. Check staged projects")?;
                }
                return Err(error.into());
            }
            moved.push(id);
        }
        Ok(())
    }
}
