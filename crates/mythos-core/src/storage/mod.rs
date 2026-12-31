//! Multi-project repository for target controllers.

pub mod project;
pub mod wal;

pub use project::*;
pub use wal::*;

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use thiserror::Error;

/// Where a controller keeps its projects when `MYTHOS_STORAGE_ROOT` does not say: the place each
/// operating system sets aside for a service's data.
///
/// * Linux and other Unix: `/var/lib/mythos/projects`
/// * macOS: `/Library/Application Support/MythOS/projects`
/// * Windows: `%ProgramData%\MythOS\projects` (normally `C:\ProgramData\MythOS\projects`)
pub fn default_projects_dir() -> PathBuf {
    #[cfg(windows)]
    {
        let base = std::env::var_os("ProgramData")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(r"C:\ProgramData"));
        base.join("MythOS").join("projects")
    }
    #[cfg(target_os = "macos")]
    {
        PathBuf::from("/Library/Application Support/MythOS/projects")
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        PathBuf::from("/var/lib/mythos/projects")
    }
}

#[derive(Error, Debug)]
pub enum StorageError {
    #[error("I/O error during storage operation: {0}")]
    Io(#[from] std::io::Error),

    #[error("WAL error: {0}")]
    Wal(#[from] WalError),

    #[error("Project '{0}' does not exist in repository")]
    ProjectNotFound(String),

    #[error("Project '{0}' already exists in repository")]
    ProjectAlreadyExists(String),

    #[error("JSON serialization error: {0}")]
    Serialization(#[from] serde_json::Error),

    #[error("No active project currently designated")]
    NoActiveProject,

    #[error(
        "'{0}' is not a valid project id: use 1 to {MAX_PROJECT_ID_LEN} ASCII letters, digits, \
         '_' or '-'; not the reserved name 'active', and no new project in any letter case of \
         it (one stored under such a name before is reached by its exact name only)"
    )]
    InvalidProjectId(String),

    /// A new project's id is, but for letter case, the id of one that exists.
    #[error(
        "'{id}' differs only in letter case from project '{existing}': project ids that differ \
         only in case are one id"
    )]
    ProjectIdDiffersInCase { id: String, existing: String },

    /// A new project's id is a device name on Windows ([`WINDOWS_DEVICE_NAMES`]).
    #[error(
        "'{0}' is a device name on Windows (CON, PRN, AUX, NUL, COM0 to COM9, LPT0 to LPT9): no \
         new project is given it, on any operating system, so the project can be copied to \
         every node; one stored under such a name before is reached by its exact name only"
    )]
    WindowsDeviceName(String),

    /// Something stands under the root with this name (in some letter case) that is not a
    /// directory: a symbolic link, a junction or a file. It is no project: not listed, not
    /// resolved, not followed, and no project is made over it.
    #[error(
        "'{0}' is stored under the storage root as a link, a junction or a file, not as a \
         directory: it is not a project, and nothing is served or made under that name. To keep a \
         project on another disk, move its directory under the storage root or make the storage \
         root itself a link: a link in place of one project is not followed"
    )]
    NotAProjectDirectory(String),

    /// No project is stored under `id` exactly, and more than one is under `id` in another
    /// letter case (directories made on a case-sensitive filesystem before ids were one rule).
    #[error(
        "no project is stored as '{id}' exactly, and {} are stored under it in other letter \
         case: {}; project ids that differ only in case are one id, so name one of these exactly",
        matches.len(),
        matches.iter().map(|m| format!("'{m}'")).collect::<Vec<_>>().join(", ")
    )]
    ProjectIdAmbiguous { id: String, matches: Vec<String> },

    /// A directory stands where the active-project marker belongs (`<root>/active`, or on a
    /// filesystem that folds case a directory `Active` stored before the rule).
    #[error(
        "the active-project marker {} is a directory, not a file naming a project; it is left as \
         it is: move it away to activate a project",
        .0.display()
    )]
    MarkerIsADirectory(PathBuf),
}

/// Longest accepted project id, in bytes.
pub const MAX_PROJECT_ID_LEN: usize = 128;

/// Name of the marker that designates the active project. It lives beside the project
/// directories, so no project may be called this.
const ACTIVE_LINK_NAME: &str = "active";

/// Names that are a device on Windows, compared without regard to letter case: a directory of
/// that name cannot be made there, or opens the device. No new project is given one, on any
/// operating system, so every project can be copied to every node. The logic module refuses the
/// same names for its own (`plugins/logic/src/lib.rs`, `crates/mythos-logic-package`); a test
/// pins the lists equal (`tests/project_id_tests.rs`).
pub const WINDOWS_DEVICE_NAMES: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "COM0", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7",
    "COM8", "COM9", "LPT0", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

/// Whether `id` is a device name on Windows ([`WINDOWS_DEVICE_NAMES`]) in some letter case.
pub fn is_windows_device_name(id: &str) -> bool {
    WINDOWS_DEVICE_NAMES
        .iter()
        .any(|d| d.eq_ignore_ascii_case(id))
}

/// Whether `id` may name a project.
///
/// A project id becomes a directory name directly under the storage root, so it must be a
/// single, ordinary path component: no separator, no `.` or `..`, nothing absolute. The
/// alphabet is deliberately narrow rather than "anything but `/`", because every character
/// outside it is one somebody would later have to prove harmless.
///
/// This is whether `id` may name a project that is stored: `active` itself never does (it is the
/// marker's name), but a directory `Active` made on a case-sensitive filesystem by a version that
/// refused only `active` stays a project, reached by its exact name
/// ([`ControllerStorage::resolve_project_id`]). A new project is held to
/// [`is_valid_new_project_id`].
pub fn is_valid_project_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= MAX_PROJECT_ID_LEN
        && id != ACTIVE_LINK_NAME
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// Whether a NEW project may be given `id`: [`is_valid_project_id`], not the reserved name in
/// any letter case, and not a device name of Windows in any letter case
/// ([`WINDOWS_DEVICE_NAMES`]). Ids that differ only in ASCII letter case are one id, and on a
/// filesystem that folds case `Active` is the marker's own path.
pub fn is_valid_new_project_id(id: &str) -> bool {
    is_valid_project_id(id) && !is_reserved_in_some_case(id) && !is_windows_device_name(id)
}

/// Whether `id` is the reserved name `active` in some letter case.
fn is_reserved_in_some_case(id: &str) -> bool {
    id.eq_ignore_ascii_case(ACTIVE_LINK_NAME)
}

/// What [`ControllerStorage::root_entries`] finds under the root.
#[derive(Default)]
struct RootEntries {
    /// Real directories: the projects.
    directories: Vec<String>,
    /// Links, junctions and files named like a project: none is one.
    others: Vec<String>,
}

pub struct ControllerStorage {
    root_dir: PathBuf,
    /// Held by everything that makes a project directory, from the check that no project of
    /// that id (in any letter case) exists to the directory being there: without it two creates
    /// at once both pass the check ([`Self::create_project`], [`Self::creating_projects`]).
    creating: std::sync::Mutex<()>,
    /// One lock per project, by its directory name folded to lower case: held by whatever reads
    /// a project's file, checks it and writes it back ([`Self::editing_project`]), so of two
    /// such changes at once neither is lost and neither is checked against what the other
    /// replaces. A lock is made on first use and let go of when no change holds or waits for it
    /// ([`EditLockKept`]), so a name asked for (any name: it is locked before it is known to be a
    /// project) keeps nothing once it is answered.
    editing:
        std::sync::Mutex<std::collections::HashMap<String, std::sync::Arc<std::sync::Mutex<()>>>>,
    /// Serializes controller-wide security file updates such as artifact key rotation. Project
    /// edit locks cannot protect these files because they live beside every project.
    artifact_security: Arc<Mutex<()>>,
}

impl ControllerStorage {
    /// Initialize controller storage manager targeting the given directory.
    pub fn new<P: AsRef<Path>>(root_dir: P) -> Result<Self, StorageError> {
        let path = root_dir.as_ref().to_path_buf();
        fs::create_dir_all(&path)?;
        Ok(Self {
            root_dir: path,
            creating: std::sync::Mutex::new(()),
            editing: std::sync::Mutex::new(std::collections::HashMap::new()),
            artifact_security: Arc::new(Mutex::new(())),
        })
    }

    /// Controller storage in this platform's default place (see [`default_projects_dir`]).
    pub fn default_production() -> Result<Self, StorageError> {
        Self::new(default_projects_dir())
    }

    /// Root directory path.
    pub fn root_dir(&self) -> &Path {
        &self.root_dir
    }

    /// Where the controller keeps what belongs to no project, such as its accounts
    /// (`<root>/.mythos-system`). Its name is not a valid project id, so it is never one.
    pub fn system_dir(&self) -> PathBuf {
        self.root_dir.join(".mythos-system")
    }

    /// Lock shared controller security metadata for one read-modify-write transaction.
    pub(crate) fn artifact_security_lock(&self) -> Arc<Mutex<()>> {
        Arc::clone(&self.artifact_security)
    }

    /// Path to the marker naming the active project (`<root>/active`).
    pub fn active_marker_path(&self) -> PathBuf {
        self.root_dir.join(ACTIVE_LINK_NAME)
    }

    /// Path to a specific project directory (`<root>/<directory name>`).
    ///
    /// This is the only place a project id is turned into a path, and it refuses any id that is
    /// not a valid one. An id reaches here from request bodies and URL path segments; joined
    /// unchecked, `../x` or an absolute path would name a directory outside the storage root.
    ///
    /// An id that names a stored project is resolved to that project's directory by
    /// [`Self::resolve_project_id`], so `Plant_A` reaches the directory `plant_a` on every
    /// operating system, not only where the filesystem folds case. An id that names no project
    /// is joined as it is (the place a new one would go).
    pub fn project_dir(&self, project_name: &str) -> Result<PathBuf, StorageError> {
        match self.resolve_project_id(project_name) {
            Ok(dir) => Ok(self.root_dir.join(dir)),
            Err(StorageError::ProjectNotFound(_)) => Ok(self.root_dir.join(project_name)),
            Err(e) => Err(e),
        }
    }

    /// The project `id` names: the name of its directory under the root.
    ///
    /// One rule on every operating system: the directory named `id` exactly, else the one
    /// directory whose name equals `id` ignoring ASCII letter case, else
    /// [`StorageError::ProjectNotFound`]. Where two directories differ only in case (made on a
    /// case-sensitive filesystem), the exact match wins, neither is renamed, and an id matching
    /// both only by folding is [`StorageError::ProjectIdAmbiguous`]. The filesystem is never
    /// asked to fold: names are compared as `read_dir` lists them, so a filesystem that folds
    /// case answers the same as one that does not.
    ///
    /// The reserved name is never matched by folding: `Active`, stored before the rule, is
    /// reached by `Active` and by nothing else; `ACTIVE` is [`StorageError::InvalidProjectId`]
    /// whether or not such a directory exists. A device name of Windows is the same: `CON`,
    /// stored before the rule, is reached by `CON` only; any other spelling of a device name, and
    /// one naming no stored project (the name a new one would get), is
    /// [`StorageError::WindowsDeviceName`].
    ///
    /// Only a real directory is a project: a link, a junction or a file of that name (in some
    /// letter case) is [`StorageError::NotAProjectDirectory`], never followed.
    pub fn resolve_project_id(&self, id: &str) -> Result<String, StorageError> {
        if !is_valid_project_id(id) {
            return Err(StorageError::InvalidProjectId(id.to_string()));
        }
        let RootEntries {
            directories: names,
            others,
        } = self.root_entries()?;
        if names.iter().any(|n| n == id) {
            return Ok(id.to_string());
        }
        if is_reserved_in_some_case(id) {
            return Err(StorageError::InvalidProjectId(id.to_string()));
        }
        if is_windows_device_name(id) {
            return Err(StorageError::WindowsDeviceName(id.to_string()));
        }
        let mut matches: Vec<String> = names
            .into_iter()
            .filter(|n| n.eq_ignore_ascii_case(id))
            .collect();
        match matches.len() {
            // A link or a file under that name is said as what it is, never followed.
            0 => match others.into_iter().find(|n| n.eq_ignore_ascii_case(id)) {
                Some(other) => Err(StorageError::NotAProjectDirectory(other)),
                None => Err(StorageError::ProjectNotFound(id.to_string())),
            },
            1 => Ok(matches.remove(0)),
            _ => Err(StorageError::ProjectIdAmbiguous {
                id: id.to_string(),
                matches,
            }),
        }
    }

    /// Whether `a` and `b` name one project by [`Self::resolve_project_id`]'s rule. Ids that
    /// name no stored project are one only when they are equal byte for byte.
    pub fn same_project(&self, a: &str, b: &str) -> bool {
        a == b
            || matches!(
                (self.resolve_project_id(a), self.resolve_project_id(b)),
                (Ok(x), Ok(y)) if x == y
            )
    }

    /// Whether `id` names the active project, by [`Self::same_project`]. `Ok(false)` when no
    /// project is active; an error when the marker cannot be read.
    pub fn is_active_project(&self, id: &str) -> Result<bool, StorageError> {
        Ok(match self.get_active_project()? {
            Some(active) => self.same_project(&active, id),
            None => false,
        })
    }

    /// The directories under the root named like a project, sorted, as `read_dir` lists them.
    fn project_dir_names(&self) -> Result<Vec<String>, StorageError> {
        Ok(self.root_entries()?.directories)
    }

    /// The entries under the root named like a project, sorted, as `read_dir` lists them: the
    /// real directories, which are the projects, and the rest.
    ///
    /// An entry's own type is read and never followed: a symbolic link (or on Windows a
    /// junction) to a directory is not a directory, so a link `plant_b` to `plant_a` is not a
    /// second id for one project, and a link out of the root serves nothing from outside it.
    /// The marker `active`, a link when an earlier version wrote it, is no project in any case
    /// ([`is_valid_project_id`]); it is read by [`Self::get_active_project`].
    fn root_entries(&self) -> Result<RootEntries, StorageError> {
        let mut entries = RootEntries::default();
        for entry in fs::read_dir(&self.root_dir)? {
            let entry = entry?;
            // Only names a project could have: the marker and the system directory
            // (`.mythos-system`) live here too and are not projects.
            let Some(name) = entry.file_name().to_str().map(str::to_string) else {
                continue;
            };
            if !is_valid_project_id(&name) {
                continue;
            }
            if entry.file_type()?.is_dir() {
                entries.directories.push(name);
            } else {
                entries.others.push(name);
            }
        }
        entries.directories.sort();
        entries.others.sort();
        Ok(entries)
    }

    /// Create a new project layout on disk with full directory hierarchy.
    ///
    /// Refused when a project of that id exists, or one whose id differs from it only in ASCII
    /// letter case ([`StorageError::ProjectIdDiffersInCase`]): on every operating system, not
    /// only where the filesystem would refuse the second directory.
    ///
    /// The check and the making of the directory are one step for this storage
    /// ([`Self::creating_projects`]): of two creates at once of one id, or of two ids differing
    /// only in case, one succeeds.
    pub fn create_project(&self, config: &ProjectConfig) -> Result<PathBuf, StorageError> {
        if is_valid_project_id(&config.id) && is_windows_device_name(&config.id) {
            return Err(StorageError::WindowsDeviceName(config.id.clone()));
        }
        if !is_valid_new_project_id(&config.id) {
            return Err(StorageError::InvalidProjectId(config.id.clone()));
        }
        let _creating = self.creating_projects();
        let RootEntries {
            directories: names,
            others,
        } = self.root_entries()?;
        if names.contains(&config.id) {
            return Err(StorageError::ProjectAlreadyExists(config.id.clone()));
        }
        if let Some(existing) = names.iter().find(|n| n.eq_ignore_ascii_case(&config.id)) {
            return Err(StorageError::ProjectIdDiffersInCase {
                id: config.id.clone(),
                existing: existing.clone(),
            });
        }
        // A link or a file of that name is left as it is, and no project is made over it.
        if let Some(other) = others
            .into_iter()
            .find(|n| n.eq_ignore_ascii_case(&config.id))
        {
            return Err(StorageError::NotAProjectDirectory(other));
        }
        let pdir = self.root_dir.join(&config.id);
        if pdir.exists() {
            return Err(StorageError::ProjectAlreadyExists(config.id.clone()));
        }

        // Create standard directory tree
        fs::create_dir_all(pdir.join("logic/active"))?;
        fs::create_dir_all(pdir.join("logic/draft"))?;

        // Write initial project.active.json and project.draft.json atomically
        let json_data = serde_json::to_string_pretty(config)?;
        self.atomic_write_file(&pdir.join("project.active.json"), json_data.as_bytes())?;
        self.atomic_write_file(&pdir.join("project.draft.json"), json_data.as_bytes())?;

        Ok(pdir)
    }

    /// Held while a project directory may be made: by [`Self::create_project`], and by whatever
    /// else puts a directory under the root (a slice installed, `crate::plant::install`) from
    /// resolving the id to the directory being in place. One lock for every such path, so a
    /// check that no project of the id exists still holds when the directory is made.
    pub fn creating_projects(&self) -> std::sync::MutexGuard<'_, ()> {
        // A panic while holding it leaves nothing half-checked behind that a later caller
        // relies on: each caller checks the root again under the lock.
        self.creating.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Run `change` holding the lock of the project stored as `dir` (a directory name, as
    /// [`Self::resolve_project_id`] answers it): a read, check and write of one of its files
    /// (`crate::plant`'s `plant.json`) is then one step for this storage. Two changes of one
    /// project wait for each other; changes of two projects do not.
    ///
    /// A closure, not a guard: `change` is synchronous, so the lock is never held across an
    /// await. Inside it a project may be made ([`Self::creating_projects`] is taken after this
    /// lock, never before it).
    pub fn editing_project<T>(&self, dir: &str, change: impl FnOnce() -> T) -> T {
        let name = dir.to_ascii_lowercase();
        let lock = {
            // A panic while holding either lock leaves nothing half-checked behind: each change
            // reads the file again under the lock.
            let mut locks = self.editing.lock().unwrap_or_else(|e| e.into_inner());
            std::sync::Arc::clone(locks.entry(name.clone()).or_default())
        };
        // Let go of when this change ends, however it ends (a panic too).
        let kept = EditLockKept {
            locks: &self.editing,
            name,
            lock: Some(lock),
        };
        let _editing = kept
            .lock
            .as_ref()
            .map(|lock| lock.lock().unwrap_or_else(|e| e.into_inner()));
        change()
    }

    /// How many edit locks are kept now: one for each project a change of which is running
    /// or waiting.
    #[cfg(test)]
    fn edit_locks_kept(&self) -> usize {
        self.editing.lock().unwrap_or_else(|e| e.into_inner()).len()
    }

    /// Write `file` (a name in the project's directory) of the stored project `id` with
    /// `content`, as one step with checking that the project is there: under the project's edit
    /// lock ([`Self::editing_project`], by `id` as given: the lock folds ASCII case, as a name
    /// reaches only a directory equal to it ignoring ASCII case), `id` resolved again, then
    /// [`Self::atomic_write_file`]. A slice installed over the project (`crate::plant::install`,
    /// which takes the same lock) is never written into half way, and a project that is not
    /// there is [`StorageError::ProjectNotFound`]: the write never makes its directory again.
    /// Returns the path written.
    pub fn write_project_file(
        &self,
        id: &str,
        file: &str,
        content: &[u8],
    ) -> Result<PathBuf, StorageError> {
        self.editing_project(id, || {
            let path = self.root_dir.join(self.resolve_project_id(id)?).join(file);
            self.atomic_write_file(&path, content)?;
            Ok(path)
        })
    }

    /// List all project IDs available in the repository.
    pub fn list_projects(&self) -> Result<Vec<String>, StorageError> {
        self.project_dir_names()
    }

    /// Retrieve project configuration descriptor (`project.active.json` or `project.draft.json`).
    pub fn get_project(&self, project_name: &str) -> Result<ProjectConfig, StorageError> {
        let pdir = self.project_dir(project_name)?;
        if !pdir.exists() {
            return Err(StorageError::ProjectNotFound(project_name.to_string()));
        }

        let active_file = pdir.join("project.active.json");
        let draft_file = pdir.join("project.draft.json");

        let target_file = if active_file.exists() {
            active_file
        } else if draft_file.exists() {
            draft_file
        } else {
            return Err(StorageError::ProjectNotFound(project_name.to_string()));
        };

        let content = fs::read_to_string(&target_file)?;
        let config: ProjectConfig = serde_json::from_str(&content)?;
        Ok(config)
    }

    /// Alias for switch_active_project to activate a project.
    pub fn activate_project(&self, project_name: &str) -> Result<String, StorageError> {
        self.switch_active_project(project_name)
    }

    /// The active project, from the `active` marker.
    ///
    /// The marker is a file holding the project's id. Earlier versions made it a symlink to the
    /// project's directory, which Windows refuses to create without administrator rights or
    /// Developer Mode; a symlink left by one of them is still read, and the next activation
    /// replaces it with a file.
    ///
    /// The answer is the project's directory name ([`Self::resolve_project_id`]): a marker an
    /// earlier version wrote as the activation was spelled (`Plant_A` for `plant_a`, which a
    /// filesystem that folds case let through) answers `plant_a`. A marker naming a project that
    /// is no longer stored answers what it says, as before; one that matches two projects only
    /// by folding case is an error, never a guess between them.
    pub fn get_active_project(&self) -> Result<Option<String>, StorageError> {
        let marker = self.active_marker_path();
        let meta = match fs::symlink_metadata(&marker) {
            Ok(meta) => meta,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e.into()),
        };
        if meta.is_dir() {
            return Err(self.marker_is_a_directory());
        }

        let id = if meta.file_type().is_symlink() {
            fs::read_link(&marker)?
                .file_name()
                .and_then(|n| n.to_str())
                .map(str::to_string)
                .unwrap_or_default()
        } else {
            fs::read_to_string(&marker)?.trim().to_string()
        };

        // A marker that does not name a valid project is damaged. Saying "no active project"
        // would hide that; so would guessing one.
        if !is_valid_project_id(&id) {
            return Err(StorageError::Io(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                format!(
                    "the active-project marker {} does not name a valid project: {:?}",
                    marker.display(),
                    id
                ),
            )));
        }
        match self.resolve_project_id(&id) {
            Ok(dir) => Ok(Some(dir)),
            Err(StorageError::ProjectNotFound(_)) => Ok(Some(id)),
            Err(e) => Err(e),
        }
    }

    /// Make `project_name` the active project, atomically: the marker is written beside itself
    /// and renamed over the old one, so a reader sees the old project or the new one, never
    /// neither.
    ///
    /// The marker holds the project's directory name ([`Self::resolve_project_id`]), not the
    /// spelling it was asked by, and that name is returned.
    ///
    /// A directory where the marker belongs (made by hand on a case-sensitive filesystem) is
    /// reported and left as it is, never deleted to make room.
    pub fn switch_active_project(&self, project_name: &str) -> Result<String, StorageError> {
        let dir = self.resolve_project_id(project_name)?;
        if fs::symlink_metadata(self.active_marker_path()).is_ok_and(|m| m.is_dir()) {
            return Err(self.marker_is_a_directory());
        }
        self.atomic_write_file(&self.active_marker_path(), dir.as_bytes())?;
        Ok(dir)
    }

    /// The error for a directory where the active-project marker belongs.
    fn marker_is_a_directory(&self) -> StorageError {
        StorageError::MarkerIsADirectory(self.active_marker_path())
    }

    /// Write file atomically using sibling temporary file and POSIX rename.
    ///
    /// The temporary file is named for this one write: `.<file name>_<process id>_<count>.tmp`,
    /// the count one per write in this process, so two writes of one file at once (two threads,
    /// two requests) never share it and one never renames the other's half-written bytes into
    /// place. Of such writes the last rename wins, whole. The temporary file is removed when the
    /// write fails, and is gone once the rename succeeds. A file already of that name (left by
    /// an earlier run) is left as it is, and the write takes the next count. Its name starts with `.` and ends in
    /// `.tmp`, so no listing takes it for something else: not a project under the root (not a
    /// valid id), not configuration in a slice (`crate::plant`'s `.tmp` rule).
    pub fn atomic_write_file(
        &self,
        target_path: &Path,
        content: &[u8],
    ) -> Result<(), StorageError> {
        let parent = target_path.parent().unwrap_or_else(|| Path::new("."));
        fs::create_dir_all(parent)?;
        Ok(atomic_write(target_path, content)?)
    }

    /// Commit staged drafts to active production with automatic rollback capability.
    pub fn commit_draft_to_active(&self, project_name: &str) -> Result<(), StorageError> {
        let pdir = self.project_dir(project_name)?;
        if !pdir.exists() {
            return Err(StorageError::ProjectNotFound(project_name.to_string()));
        }

        let draft_project = pdir.join("project.draft.json");
        let active_project = pdir.join("project.active.json");
        let backup_project = pdir.join("project.active.json.bak");

        if draft_project.exists() {
            // Backup active for rollback
            if active_project.exists() {
                fs::copy(&active_project, &backup_project)?;
            }

            let draft_content = fs::read(&draft_project)?;
            if let Err(e) = self.atomic_write_file(&active_project, &draft_content) {
                // Rollback if active backup exists
                if backup_project.exists() {
                    let _ = fs::rename(&backup_project, &active_project);
                }
                return Err(e);
            }

            // Cleanup backup upon successful commit
            let _ = fs::remove_file(backup_project);
        }

        // Flushes and clears WAL if present
        let wal_path = pdir.join("project.wal");
        let wal = ProjectWal::new(wal_path);
        wal.truncate()?;

        Ok(())
    }

    /// Get WAL handle for the specified project.
    pub fn get_wal(&self, project_name: &str) -> Result<ProjectWal, StorageError> {
        let wal_path = self.project_dir(project_name)?.join("project.wal");
        Ok(ProjectWal::new(wal_path))
    }

    /// Recover any uncheckpointed WAL edits into active project files.
    pub fn recover_project_wal(&self, project_name: &str) -> Result<usize, StorageError> {
        let pdir = self.project_dir(project_name)?;
        let wal = self.get_wal(project_name)?;

        let entries = wal.replay()?;
        if entries.is_empty() {
            return Ok(0);
        }

        let count = entries.len();
        for entry in entries {
            let target_file = pdir.join(&entry.doc_path);
            self.atomic_write_file(&target_file, &entry.payload)?;
        }

        wal.truncate()?;
        Ok(count)
    }
}

/// One change's hold on a project's edit lock in the table of them. Dropped after the lock
/// itself is released (it is declared before the guard), it gives up its own hold and takes
/// the lock out of the table when the table is then its only holder: no other change holds
/// or waits for it. Both under the table's lock, where every hold is taken and given up, so
/// none appears in between, and of two changes ending together the second finds itself the
/// last (a hold given up after the table's lock was released would be counted by the other,
/// and neither would take the lock out).
struct EditLockKept<'a> {
    locks: &'a std::sync::Mutex<
        std::collections::HashMap<String, std::sync::Arc<std::sync::Mutex<()>>>,
    >,
    name: String,
    lock: Option<std::sync::Arc<std::sync::Mutex<()>>>,
}

impl Drop for EditLockKept<'_> {
    fn drop(&mut self) {
        let mut locks = self.locks.lock().unwrap_or_else(|e| e.into_inner());
        drop(self.lock.take());
        if locks
            .get(&self.name)
            .is_some_and(|lock| std::sync::Arc::strong_count(lock) == 1)
        {
            locks.remove(&self.name);
        }
    }
}

/// Write `content` to `target_path` through a sibling temporary file and a rename, as
/// [`ControllerStorage::atomic_write_file`] describes; the directory it is in must be there
/// (this makes none). The one writer of stored files, so every one of them has a temporary
/// name of its own.
pub(crate) fn atomic_write(target_path: &Path, content: &[u8]) -> std::io::Result<()> {
    write_through(target_path, content, false)
}

/// [`atomic_write`] for a file that holds secrets (tokens, password hashes): where the
/// system has owners, the file is its owner's alone from the moment it is made, so it is at
/// no time readable by another, not even as the temporary file.
pub(crate) fn atomic_write_private(target_path: &Path, content: &[u8]) -> std::io::Result<()> {
    write_through(target_path, content, true)
}

fn write_through(target_path: &Path, content: &[u8], private: bool) -> std::io::Result<()> {
    static WRITES: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

    let parent = target_path.parent().unwrap_or_else(|| Path::new("."));
    let filename = target_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("tmp");
    // `create_new`: a file of the name (left by a process of the same id before a restart,
    // cut off between making it and the rename) is never written into and never removed.
    // The write takes the next name instead, so what an earlier run left refuses no write
    // and no start; after `TRIES` names all taken, it fails and names the last.
    const TRIES: usize = 16;
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    if private {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    #[cfg(not(unix))]
    let _ = private;
    let mut tried = 0;
    let (tmp_path, mut file) = loop {
        let count = WRITES.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let tmp_path = parent.join(format!(".{}_{}_{count}.tmp", filename, std::process::id()));
        tried += 1;
        match options.open(&tmp_path) {
            Ok(file) => break (tmp_path, file),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists && tried >= TRIES => {
                return Err(std::io::Error::new(
                    e.kind(),
                    format!(
                        "{}: a temporary file of that name exists already, as do the {} tried before it; they are left by an earlier run and can be removed",
                        tmp_path.display(),
                        TRIES - 1
                    ),
                ));
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(e) => return Err(e),
        }
    };
    // From here the temporary file is this call's own, so a failure removes it.
    let written = (|| -> std::io::Result<()> {
        file.write_all(content)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&tmp_path, target_path)
    })();
    if written.is_err() {
        let _ = fs::remove_file(&tmp_path);
    }
    written
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The entries of `dir` that are not `keep`: a temporary file left behind, or anything else.
    fn others_in(dir: &Path, keep: &str) -> Vec<String> {
        fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|n| n != keep)
            .collect()
    }

    /// A name is locked before it is known to be a project, so any name asked for takes a
    /// lock: none is kept once its change has ended, whatever the name and however many.
    #[test]
    fn an_edit_lock_is_kept_only_while_a_change_holds_it() {
        let dir = tempfile::tempdir().unwrap();
        let storage = ControllerStorage::new(dir.path()).unwrap();
        for n in 0..1000 {
            let kept = storage.editing_project(&format!("no_such_project_{n}"), || {
                storage.edit_locks_kept()
            });
            assert_eq!(kept, 1, "while change {n} runs");
        }
        assert_eq!(storage.edit_locks_kept(), 0);
        // A change that panics lets go of its lock too, and the project can be changed after.
        let panicked = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            storage.editing_project("plant_a", || panic!("a change that fails"))
        }));
        assert!(panicked.is_err());
        assert_eq!(storage.edit_locks_kept(), 0);
        assert_eq!(storage.editing_project("PLANT_A", || 7), 7);
    }

    /// Two changes of one name that end together leave nothing in the table: each of many
    /// names is changed by two threads at once, with nothing to do inside.
    #[test]
    fn two_changes_of_one_name_ending_together_leave_no_edit_lock() {
        const NAMES: usize = 2000;
        let dir = tempfile::tempdir().unwrap();
        let storage = std::sync::Arc::new(ControllerStorage::new(dir.path()).unwrap());
        for n in 0..NAMES {
            let start = std::sync::Arc::new(std::sync::Barrier::new(2));
            let name = format!("p{n}");
            let changers: Vec<_> = (0..2)
                .map(|_| {
                    let (storage, start, name) = (storage.clone(), start.clone(), name.clone());
                    std::thread::spawn(move || {
                        start.wait();
                        storage.editing_project(&name, || ());
                    })
                })
                .collect();
            for changer in changers {
                changer.join().unwrap();
            }
        }
        assert_eq!(
            storage.edit_locks_kept(),
            0,
            "locks left behind of {NAMES} names"
        );
    }

    /// Letting go of a lock never lets two changes of one project run at once: a change that
    /// ends while others wait leaves them the same lock. Many changes of one project, in two
    /// letter cases, each staying inside long enough for the others to arrive.
    #[test]
    fn changes_of_one_project_still_run_one_at_a_time_when_locks_are_let_go() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        const CHANGERS: usize = 8;
        const CHANGES: usize = 200;
        let dir = tempfile::tempdir().unwrap();
        let storage = std::sync::Arc::new(ControllerStorage::new(dir.path()).unwrap());
        let inside = std::sync::Arc::new(AtomicUsize::new(0));
        let together = std::sync::Arc::new(AtomicUsize::new(0));
        let start = std::sync::Arc::new(std::sync::Barrier::new(CHANGERS));
        let changers: Vec<_> = (0..CHANGERS)
            .map(|c| {
                let (storage, inside, together, start) = (
                    storage.clone(),
                    inside.clone(),
                    together.clone(),
                    start.clone(),
                );
                std::thread::spawn(move || {
                    let name = if c % 2 == 0 { "plant_a" } else { "Plant_A" };
                    start.wait();
                    for _ in 0..CHANGES {
                        storage.editing_project(name, || {
                            if inside.fetch_add(1, Ordering::SeqCst) != 0 {
                                together.fetch_add(1, Ordering::SeqCst);
                            }
                            std::thread::yield_now();
                            inside.fetch_sub(1, Ordering::SeqCst);
                        });
                    }
                })
            })
            .collect();
        for changer in changers {
            changer.join().unwrap();
        }
        assert_eq!(
            together.load(Ordering::SeqCst),
            0,
            "two changes ran at once"
        );
        assert_eq!(storage.edit_locks_kept(), 0);
    }

    #[test]
    fn of_many_writes_of_one_file_at_once_one_whole_version_is_left_and_no_temporary_file() {
        const WRITERS: usize = 8;
        const SIZE: usize = 1 << 20;
        let dir = tempfile::tempdir().unwrap();
        let storage = std::sync::Arc::new(ControllerStorage::new(dir.path()).unwrap());
        let file = dir.path().join("io.json");
        for round in 0..10 {
            let barrier = std::sync::Arc::new(std::sync::Barrier::new(WRITERS));
            let handles: Vec<_> = (0..WRITERS)
                .map(|writer| {
                    let storage = std::sync::Arc::clone(&storage);
                    let barrier = std::sync::Arc::clone(&barrier);
                    let file = file.clone();
                    std::thread::spawn(move || {
                        let bytes = vec![b'a' + writer as u8; SIZE];
                        barrier.wait();
                        storage
                            .atomic_write_file(&file, &bytes)
                            .map_err(|e| e.to_string())
                    })
                })
                .collect();
            let results: Vec<_> = handles.into_iter().map(|h| h.join().unwrap()).collect();
            assert!(
                results.iter().all(Result::is_ok),
                "round {round}: {results:?}"
            );
            let written = fs::read(&file).unwrap();
            assert_eq!(written.len(), SIZE, "round {round}");
            assert!(
                written.iter().all(|b| *b == written[0]),
                "round {round}: the file holds parts of two writes"
            );
            assert_eq!(
                others_in(dir.path(), "io.json"),
                Vec::<String>::new(),
                "round {round}"
            );
        }
    }

    #[test]
    fn a_write_that_fails_leaves_no_temporary_file() {
        let dir = tempfile::tempdir().unwrap();
        let storage = ControllerStorage::new(dir.path()).unwrap();
        // A directory where the file goes: the rename over it fails on every OS.
        fs::create_dir(dir.path().join("io.json")).unwrap();
        fs::write(dir.path().join("io.json").join("inside"), "x").unwrap();
        assert!(storage
            .atomic_write_file(&dir.path().join("io.json"), b"{}")
            .is_err());
        assert_eq!(others_in(dir.path(), "io.json"), Vec::<String>::new());
    }
}
