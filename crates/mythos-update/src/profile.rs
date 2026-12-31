//! Installation of a verified product-profile archive.
//!
//! Product profiles are the common deployment unit for the IDE, runtimes and connector packs.
//! This module deliberately owns only archive verification and atomic placement. The controller
//! and the CLI decide which target is authorized and how an installed component is activated.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{Cursor, Read, Write};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use thiserror::Error;

/// Maximum compressed archive accepted through a profile transport.
pub const MAX_PROFILE_BYTES: usize = 512 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProfileManifest {
    pub schema_version: u32,
    pub profile: String,
    pub version: String,
    pub target: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub components: Vec<String>,
    #[serde(default)]
    pub module_uis: Vec<String>,
    #[serde(default)]
    pub service: Option<String>,
    #[serde(default)]
    pub web: bool,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub limitations: Vec<String>,
}

type ProfileArchiveEntry = (String, Vec<u8>, Option<u32>);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProfileInstallResult {
    pub profile: String,
    pub target: String,
    pub version: String,
    pub sha256: String,
    pub directory: PathBuf,
    pub components: Vec<String>,
    pub module_uis: Vec<String>,
    pub installed_at_ms: u128,
    pub current: bool,
    /// A single rollback slot committed atomically with the selected version.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous: Option<Box<ProfileInstallResult>>,
}

pub type ProfileInstallRecord = ProfileInstallResult;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProfileActivationResult {
    pub modules: Vec<String>,
    pub module_uis: Vec<String>,
}

/// Copy module components and their workbench UIs from an installed profile into the target's
/// supervised directories. Each copy is staged and renamed so a running controller never sees a
/// partially written executable or UI. The caller decides whether a running controller should
/// rescan.
pub fn activate_profile_modules(
    root: &Path,
    record: &ProfileInstallResult,
) -> Result<ProfileActivationResult, ProfileInstallError> {
    let modules_dir = root.join("modules");
    fs::create_dir_all(&modules_dir)?;
    let mut modules = Vec::new();
    for component in &record.components {
        if !component.starts_with("mythos-module-") {
            continue;
        }
        let executable = crate::install::exe(component);
        let source = record.directory.join("bin").join(&executable);
        if !source.is_file() {
            return Err(ProfileInstallError::MissingEntry(format!(
                "bin/{executable}"
            )));
        }
        let staging = modules_dir.join(format!(
            ".profile-{}-{}-{}",
            std::process::id(),
            unique_suffix(),
            executable
        ));
        let destination = modules_dir.join(&executable);
        if let Err(error) =
            fs::copy(&source, &staging).and_then(|_| fs::rename(&staging, &destination))
        {
            let _ = fs::remove_file(&staging);
            return Err(ProfileInstallError::Io(error));
        }
        modules.push(component.clone());
    }
    let module_ui_root = root.join("modules-ui");
    fs::create_dir_all(&module_ui_root)?;
    let mut module_uis = Vec::new();
    for module in &record.module_uis {
        let source = record.directory.join("modules-ui").join(module);
        if !source.join("entry.js").is_file() {
            return Err(ProfileInstallError::MissingEntry(format!(
                "modules-ui/{module}/entry.js"
            )));
        }
        let staging = module_ui_root.join(format!(
            ".profile-{}-{}-{}",
            std::process::id(),
            unique_suffix(),
            module
        ));
        let destination = module_ui_root.join(module);
        let copy_result = (|| {
            fs::create_dir_all(&staging)?;
            copy_profile_tree(&source, &staging)?;
            if destination.exists() {
                fs::remove_dir_all(&destination)?;
            }
            fs::rename(&staging, &destination)
        })();
        if let Err(error) = copy_result {
            let _ = fs::remove_dir_all(&staging);
            return Err(ProfileInstallError::Io(error));
        }
        module_uis.push(module.clone());
    }
    Ok(ProfileActivationResult {
        modules,
        module_uis,
    })
}

fn copy_profile_tree(source: &Path, destination: &Path) -> Result<(), std::io::Error> {
    for entry in fs::read_dir(source)? {
        let entry = entry?;
        let file_type = entry.file_type()?;
        let source_path = entry.path();
        let destination_path = destination.join(entry.file_name());
        if file_type.is_symlink() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                format!("symbolic link in module UI: {}", source_path.display()),
            ));
        }
        if file_type.is_dir() {
            fs::create_dir_all(&destination_path)?;
            copy_profile_tree(&source_path, &destination_path)?;
        } else if file_type.is_file() {
            fs::copy(source_path, destination_path)?;
        } else {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                format!("unsupported module UI entry: {}", source_path.display()),
            ));
        }
    }
    Ok(())
}

#[derive(Debug, Error)]
pub enum ProfileInstallError {
    #[error("profile source is required")]
    MissingSource,
    #[error("profile source must be a file path, file:// URL, HTTP URL or HTTPS URL")]
    InvalidSource,
    #[error("profile source exceeds the {0} byte limit")]
    SourceTooLarge(usize),
    #[error("profile source could not be read: {0}")]
    SourceRead(String),
    #[error("profile source checksum does not match (expected {expected}, got {actual})")]
    ChecksumMismatch { expected: String, actual: String },
    #[error("profile source must include a 64-character SHA-256")]
    InvalidChecksum,
    #[error("profile manifest is invalid: {0}")]
    InvalidManifest(String),
    #[error("profile manifest target '{actual}' does not match this target '{expected}'")]
    WrongTarget { actual: String, expected: String },
    #[error("profile manifest profile '{actual}' does not match requested profile '{expected}'")]
    WrongProfile { actual: String, expected: String },
    #[error("profile archive entry '{0}' would escape the installation directory")]
    UnsafeArchiveEntry(String),
    #[error("profile archive is invalid: {0}")]
    InvalidArchive(String),
    #[error("profile archive is missing {0}")]
    MissingEntry(String),
    #[error("profile path component is unsafe: {0}")]
    UnsafePath(String),
    #[error("profile installation I/O failed: {0}")]
    Io(#[from] std::io::Error),
}

/// Install a profile archive below `root/profiles/<profile>/<version>` and atomically update the
/// profile's `current.json` marker. The caller must enforce authorization and target identity.
pub fn install_profile_bundle(
    root: &Path,
    expected_profile: &str,
    expected_target: Option<&str>,
    source: &str,
    expected_sha256: &str,
    activate: bool,
) -> Result<ProfileInstallResult, ProfileInstallError> {
    if source.trim().is_empty() {
        return Err(ProfileInstallError::MissingSource);
    }
    let expected_sha256 = expected_sha256.trim().to_ascii_lowercase();
    if expected_sha256.len() != 64 || !expected_sha256.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(ProfileInstallError::InvalidChecksum);
    }
    // Refuse a live or concurrently staged profile before fetching the package.
    let _lock = lock_profile(root, expected_profile)?;
    let bytes = read_source(source)?;
    let actual_sha256 = sha256(&bytes);
    if actual_sha256 != expected_sha256 {
        return Err(ProfileInstallError::ChecksumMismatch {
            expected: expected_sha256,
            actual: actual_sha256,
        });
    }

    let target_triple = expected_target.unwrap_or(crate::release::TARGET);
    let (manifest, entries) = read_archive(&bytes, expected_profile, target_triple)?;
    validate_component_path(&manifest.profile)?;
    validate_component_path(&manifest.version)?;
    validate_entries(&entries, &manifest)?;

    let profile_root = root.join("profiles").join(&manifest.profile);
    let current = selected(root, expected_profile)?;
    if let Some(old) = &current {
        if old.version.eq_ignore_ascii_case(&manifest.version) {
            return Err(ProfileInstallError::InvalidManifest(
                "version already selected".into(),
            ));
        }
        if old
            .previous
            .as_ref()
            .is_some_and(|r| r.version.eq_ignore_ascii_case(&manifest.version))
        {
            return Err(ProfileInstallError::InvalidManifest(
                "version retained for rollback".into(),
            ));
        }
    }
    let target = profile_root.join(&manifest.version);
    let staging = profile_root.join(format!(
        ".staging-{}-{}",
        std::process::id(),
        unique_suffix()
    ));
    fs::create_dir_all(&profile_root)?;
    fs::create_dir(&staging)?;
    let result = (|| {
        for (name, data, _mode) in entries {
            let relative = PathBuf::from(&name);
            let path = staging.join(&relative);
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent)?;
            }
            let mut file = fs::File::create(&path)?;
            file.write_all(&data)?;
            #[cfg(unix)]
            if let Some(mode) = _mode {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(&path, fs::Permissions::from_mode(mode & 0o777))?;
            }
        }

        if target.exists() {
            fs::remove_dir_all(&target)?;
        }
        fs::rename(&staging, &target)?;
        let installed_at_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis();
        let mut result = ProfileInstallResult {
            profile: manifest.profile.clone(),
            target: manifest.target.clone(),
            version: manifest.version.clone(),
            sha256: actual_sha256.clone(),
            directory: target.clone(),
            components: manifest.components.clone(),
            module_uis: manifest.module_uis.clone(),
            installed_at_ms,
            current: false,
            previous: None,
        };
        if activate {
            result.current = true;
            result.previous = current.map(|mut r| {
                r.previous = None;
                r.current = false;
                Box::new(r)
            });
            commit_selection(&profile_root, &result)?;
        }
        Ok(result)
    })();
    if result.is_err() {
        let _ = fs::remove_dir_all(&staging);
    }
    result
}

/// A managed runtime owns this lock while running. Offline CLI installs and the
/// controller therefore cannot switch or remove its files behind its back.
pub fn lock_profile(root: &Path, profile: &str) -> Result<fs::File, ProfileInstallError> {
    validate_component_path(profile)?;
    fs::create_dir_all(root)?;
    let file = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(root.join(format!(".{profile}.lock")))?;
    file.try_lock()
        .map_err(|e| std::io::Error::other(format!("profile is busy: {e}")))?;
    Ok(file)
}

fn commit_selection(dir: &Path, record: &ProfileInstallResult) -> Result<(), ProfileInstallError> {
    let tmp = dir.join(format!(
        ".current-{}-{}.tmp",
        std::process::id(),
        unique_suffix()
    ));
    fs::write(
        &tmp,
        serde_json::to_vec_pretty(record).map_err(std::io::Error::other)?,
    )?;
    if let Err(e) = fs::rename(&tmp, dir.join("current.json")) {
        let _ = fs::remove_file(&tmp);
        return Err(e.into());
    }
    Ok(())
}

/// Never execute a path read from a marker. Reconstruct both slots under this installation.
pub fn selected(
    root: &Path,
    profile: &str,
) -> Result<Option<ProfileInstallResult>, ProfileInstallError> {
    validate_component_path(profile)?;
    let dir = root.join("profiles").join(profile);
    let bytes = match fs::read(dir.join("current.json")) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    let mut record: ProfileInstallResult = serde_json::from_slice(&bytes)
        .map_err(|e| ProfileInstallError::InvalidManifest(e.to_string()))?;
    fn resolve(
        dir: &Path,
        profile: &str,
        r: &mut ProfileInstallResult,
    ) -> Result<(), ProfileInstallError> {
        validate_component_path(&r.version)?;
        if r.profile != profile {
            return Err(ProfileInstallError::InvalidManifest(
                "mismatched profile marker".into(),
            ));
        }
        r.directory = dir.join(&r.version);
        Ok(())
    }
    resolve(&dir, profile, &mut record)?;
    if let Some(old) = &mut record.previous {
        resolve(&dir, profile, old)?;
        old.previous = None;
    }
    Ok(Some(record))
}

pub fn is_runtime(profile: &str) -> bool {
    matches!(profile, "logic-runtime" | "hmi-runtime" | "controller")
}

pub fn runtime_executable(record: &ProfileInstallResult) -> Result<PathBuf, ProfileInstallError> {
    let path = record
        .directory
        .join("bin")
        .join(crate::install::exe("mythos-server"));
    if record.target != crate::release::TARGET
        || !is_runtime(&record.profile)
        || !record.components.iter().any(|c| c == "mythos-server")
        || !path.is_file()
    {
        return Err(ProfileInstallError::InvalidManifest(
            "no compatible runtime server in this profile".into(),
        ));
    }
    Ok(path)
}

/// Switch both slots in a single rename, leaving the running data directory intact.
pub fn rollback_runtime(
    root: &Path,
    profile: &str,
) -> Result<ProfileInstallResult, ProfileInstallError> {
    let _lock = lock_profile(root, profile)?;
    let mut active = selected(root, profile)?
        .ok_or_else(|| ProfileInstallError::MissingEntry("current profile".into()))?;
    let mut old = active
        .previous
        .take()
        .ok_or_else(|| ProfileInstallError::MissingEntry("previous version".into()))?;
    runtime_executable(&old)?;
    active.current = false;
    old.current = true;
    old.previous = Some(Box::new(active));
    commit_selection(&root.join("profiles").join(profile), &old)?;
    Ok(*old)
}

pub fn uninstall_runtime(root: &Path, profile: &str) -> Result<(), ProfileInstallError> {
    let _lock = lock_profile(root, profile)?;
    if !is_runtime(profile) || selected(root, profile)?.is_none() {
        return Err(ProfileInstallError::MissingEntry(
            "installed runtime".into(),
        ));
    }
    let dir = root.join("profiles").join(profile);
    let removed = dir.with_file_name(format!(".removed-{profile}-{}", unique_suffix()));
    fs::rename(&dir, &removed)?;
    fs::remove_dir_all(removed)?;
    Ok(())
}

fn read_source(source: &str) -> Result<Vec<u8>, ProfileInstallError> {
    let source = source.trim();
    if source.starts_with("http://") || source.starts_with("https://") {
        return crate::install::download_bytes_limited(source, MAX_PROFILE_BYTES).map_err(
            |error| match error {
                crate::install::InstallError::Download { reason, .. } => {
                    ProfileInstallError::SourceRead(reason)
                }
                other => ProfileInstallError::SourceRead(other.to_string()),
            },
        );
    }
    let path = source
        .strip_prefix("file://")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(source));
    let metadata =
        fs::metadata(&path).map_err(|e| ProfileInstallError::SourceRead(e.to_string()))?;
    if metadata.len() > MAX_PROFILE_BYTES as u64 {
        return Err(ProfileInstallError::SourceTooLarge(MAX_PROFILE_BYTES));
    }
    fs::read(path).map_err(|e| ProfileInstallError::SourceRead(e.to_string()))
}

fn validate_entries(
    entries: &[ProfileArchiveEntry],
    manifest: &ProfileManifest,
) -> Result<(), ProfileInstallError> {
    let has = |name: &str| entries.iter().any(|(entry, _, _)| entry == name);
    if is_runtime(&manifest.profile) {
        let required: &[&str] = match manifest.profile.as_str() {
            "logic-runtime" => &[
                "mythos-server",
                "mythos-module-runtime-vm",
                "mythos-module-logic",
            ],
            "hmi-runtime" => &["mythos-server", "mythos-module-hmi", "mythos-module-data"],
            _ => &[
                "mythos-server",
                "mythos-module-runtime-vm",
                "mythos-module-hmi",
            ],
        };
        if manifest.service.as_deref() != Some("mythos-server")
            || required
                .iter()
                .any(|name| !manifest.components.iter().any(|c| c == name))
        {
            return Err(ProfileInstallError::InvalidManifest(
                "incomplete runtime service package".into(),
            ));
        }
    }
    if manifest.components.is_empty() {
        return Err(ProfileInstallError::InvalidManifest(
            "components must contain at least one executable or module".to_string(),
        ));
    }
    for component in &manifest.components {
        validate_component_path(component)?;
        let name = format!("bin/{component}{}", std::env::consts::EXE_SUFFIX);
        if !has(&name) {
            return Err(ProfileInstallError::MissingEntry(name));
        }
    }
    for module in &manifest.module_uis {
        validate_component_path(module)?;
        let name = format!("modules-ui/{module}/entry.js");
        if !has(&name) {
            return Err(ProfileInstallError::MissingEntry(name));
        }
    }
    if manifest.web && !has("web/index.html") {
        return Err(ProfileInstallError::MissingEntry(
            "web/index.html".to_string(),
        ));
    }
    if !manifest.status.is_empty() && manifest.status != "implemented" {
        return Err(ProfileInstallError::InvalidManifest(format!(
            "status '{}' is not installable",
            manifest.status
        )));
    }
    Ok(())
}

fn read_archive(
    bytes: &[u8],
    expected_profile: &str,
    expected_target: &str,
) -> Result<(ProfileManifest, Vec<ProfileArchiveEntry>), ProfileInstallError> {
    let mut archive = zip::ZipArchive::new(Cursor::new(bytes))
        .map_err(|error| ProfileInstallError::InvalidArchive(error.to_string()))?;
    let mut manifest = None;
    let mut entries = Vec::new();
    let mut names = std::collections::HashSet::new();
    let mut remaining = MAX_PROFILE_BYTES * 3;
    for index in 0..archive.len() {
        let mut entry = archive
            .by_index(index)
            .map_err(|error| ProfileInstallError::InvalidArchive(error.to_string()))?;
        if entry.is_dir() {
            continue;
        }
        let Some(relative) = entry.enclosed_name().map(|path| path.to_path_buf()) else {
            return Err(ProfileInstallError::UnsafeArchiveEntry(
                entry.name().to_string(),
            ));
        };
        #[cfg(unix)]
        if entry
            .unix_mode()
            .is_some_and(|mode| mode & 0o170000 == 0o120000)
        {
            return Err(ProfileInstallError::UnsafeArchiveEntry(
                entry.name().to_string(),
            ));
        }
        if !names.insert(relative.to_string_lossy().to_ascii_lowercase())
            || entry.name().contains('\\')
            || entry.name().contains(':')
            || relative
                .components()
                .any(|c| !matches!(c, std::path::Component::Normal(_)))
        {
            return Err(ProfileInstallError::UnsafeArchiveEntry(
                entry.name().to_owned(),
            ));
        }
        let mut data = Vec::new();
        entry
            .by_ref()
            .take(remaining as u64 + 1)
            .read_to_end(&mut data)
            .map_err(|error| ProfileInstallError::InvalidArchive(error.to_string()))?;
        remaining = remaining.checked_sub(data.len()).ok_or_else(|| {
            ProfileInstallError::InvalidArchive("unpacked profile exceeds limit".into())
        })?;
        if relative == Path::new("profile.json") {
            manifest = Some(
                serde_json::from_slice::<ProfileManifest>(&data)
                    .map_err(|error| ProfileInstallError::InvalidManifest(error.to_string()))?,
            );
        }
        entries.push((
            relative.to_string_lossy().to_string(),
            data,
            entry.unix_mode(),
        ));
    }
    let manifest = manifest
        .ok_or_else(|| ProfileInstallError::InvalidManifest("profile.json is missing".into()))?;
    if manifest.schema_version != 1 {
        return Err(ProfileInstallError::InvalidManifest(format!(
            "schema_version {} is unsupported",
            manifest.schema_version
        )));
    }
    if manifest.profile != expected_profile {
        return Err(ProfileInstallError::WrongProfile {
            actual: manifest.profile,
            expected: expected_profile.to_string(),
        });
    }
    if manifest.target != expected_target {
        return Err(ProfileInstallError::WrongTarget {
            actual: manifest.target,
            expected: expected_target.to_string(),
        });
    }
    Ok((manifest, entries))
}

fn validate_component_path(value: &str) -> Result<(), ProfileInstallError> {
    if value.is_empty()
        || value == "."
        || value == ".."
        || value.starts_with('.')
        || value.ends_with([' ', '.'])
        || value.eq_ignore_ascii_case("current.json")
        || value.contains('/')
        || value.contains('\\')
        || value.contains(':')
    {
        return Err(ProfileInstallError::UnsafePath(value.to_string()));
    }
    Ok(())
}

fn sha256(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn unique_suffix() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::install::exe;
    use crate::release::TARGET;
    use tempfile::tempdir;
    use zip::write::FileOptions;

    fn bundle(profile: &str, version: &str) -> Vec<u8> {
        let mut bytes = Cursor::new(Vec::new());
        let mut archive = zip::ZipWriter::new(&mut bytes);
        let options = FileOptions::default();
        let manifest = serde_json::json!({
            "schema_version": 1,
            "profile": profile,
            "version": version,
            "target": TARGET,
            "components": ["mythos-module-modbus"],
            "module_uis": []
        });
        archive.start_file("profile.json", options).unwrap();
        archive
            .write_all(serde_json::to_string(&manifest).unwrap().as_bytes())
            .unwrap();
        archive
            .start_file(format!("bin/{}", exe("mythos-module-modbus")), options)
            .unwrap();
        archive.write_all(b"module").unwrap();
        archive.finish().unwrap();
        drop(archive);
        bytes.into_inner()
    }

    fn hash(bytes: &[u8]) -> String {
        sha256(bytes)
    }

    #[test]
    fn installs_profile_and_persists_current_marker() {
        let root = tempdir().unwrap();
        let bytes = bundle("connector-modbus", "1.2.3");
        let source = root.path().join("bundle.zip");
        fs::write(&source, &bytes).unwrap();
        let record = install_profile_bundle(
            root.path(),
            "connector-modbus",
            Some(TARGET),
            source.to_str().unwrap(),
            &hash(&bytes),
            true,
        )
        .unwrap();
        assert!(record.current);
        assert!(record.directory.join("profile.json").is_file());
        assert!(root
            .path()
            .join("profiles/connector-modbus/current.json")
            .is_file());
    }

    #[test]
    fn activates_module_binaries_and_uis_from_the_installed_profile() {
        let root = tempdir().unwrap();
        let mut bytes = Cursor::new(Vec::new());
        let mut archive = zip::ZipWriter::new(&mut bytes);
        let options = FileOptions::default();
        let manifest = serde_json::json!({
            "schema_version": 1,
            "profile": "hmi-runtime",
            "version": "1.2.3",
            "target": TARGET,
            "service":"mythos-server",
            "components": ["mythos-server", "mythos-module-data","mythos-module-hmi"],
            "module_uis": ["org.mythos.hmi"]
        });
        archive.start_file("profile.json", options).unwrap();
        archive
            .write_all(serde_json::to_string(&manifest).unwrap().as_bytes())
            .unwrap();
        for name in ["mythos-server", "mythos-module-data"] {
            archive
                .start_file(format!("bin/{}", exe(name)), options)
                .unwrap();
            archive.write_all(b"server").unwrap();
        }
        archive
            .start_file(format!("bin/{}", exe("mythos-module-hmi")), options)
            .unwrap();
        archive.write_all(b"module").unwrap();
        archive
            .start_file("modules-ui/org.mythos.hmi/entry.js", options)
            .unwrap();
        archive.write_all(b"export default {}").unwrap();
        archive.finish().unwrap();
        drop(archive);
        let bytes = bytes.into_inner();
        let source = root.path().join("bundle.zip");
        fs::write(&source, &bytes).unwrap();
        let record = install_profile_bundle(
            root.path(),
            "hmi-runtime",
            Some(TARGET),
            source.to_str().unwrap(),
            &hash(&bytes),
            true,
        )
        .unwrap();
        let activation = activate_profile_modules(root.path(), &record).unwrap();
        assert_eq!(
            activation.modules,
            vec!["mythos-module-data", "mythos-module-hmi"]
        );
        assert_eq!(activation.module_uis, vec!["org.mythos.hmi".to_string()]);
        assert!(root
            .path()
            .join("modules")
            .join(exe("mythos-module-hmi"))
            .is_file());
        assert!(root
            .path()
            .join("modules-ui/org.mythos.hmi/entry.js")
            .is_file());
    }

    #[test]
    fn incomplete_runtime_and_path_like_versions_never_publish_a_marker() {
        let root = tempdir().unwrap();
        let bytes = bundle("logic-runtime", "1.0.0");
        let source = root.path().join("bad.zip");
        fs::write(&source, &bytes).unwrap();
        let error = install_profile_bundle(
            root.path(),
            "logic-runtime",
            None,
            source.to_str().unwrap(),
            &hash(&bytes),
            true,
        )
        .unwrap_err();
        assert!(matches!(error, ProfileInstallError::InvalidManifest(_)));
        assert!(selected(root.path(), "logic-runtime").unwrap().is_none());
        for name in [
            "current.json",
            "CURRENT.JSON",
            "..",
            "../elsewhere",
            ".staging",
            "v1.0.1.",
        ] {
            assert!(validate_component_path(name).is_err());
        }
    }

    #[test]
    fn refuses_wrong_checksum_before_writing() {
        let root = tempdir().unwrap();
        let bytes = bundle("connector-modbus", "1.2.3");
        let source = root.path().join("bundle.zip");
        fs::write(&source, &bytes).unwrap();
        let error = install_profile_bundle(
            root.path(),
            "connector-modbus",
            Some(TARGET),
            source.to_str().unwrap(),
            &"0".repeat(64),
            true,
        )
        .unwrap_err();
        assert!(matches!(
            error,
            ProfileInstallError::ChecksumMismatch { .. }
        ));
        assert!(!root.path().join("profiles").exists());
    }

    #[test]
    fn refuses_wrong_profile_manifest() {
        let root = tempdir().unwrap();
        let bytes = bundle("hmi-runtime", "1.2.3");
        let source = root.path().join("bundle.zip");
        fs::write(&source, &bytes).unwrap();
        let error = install_profile_bundle(
            root.path(),
            "connector-modbus",
            Some(TARGET),
            source.to_str().unwrap(),
            &hash(&bytes),
            true,
        )
        .unwrap_err();
        assert!(matches!(error, ProfileInstallError::WrongProfile { .. }));
        assert!(!root.path().join("profiles").exists());
    }
}
