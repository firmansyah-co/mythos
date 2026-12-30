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
}

pub type ProfileInstallRecord = ProfileInstallResult;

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
    let target = profile_root.join(&manifest.version);
    let staging = profile_root.join(format!(
        ".staging-{}-{}",
        std::process::id(),
        unique_suffix()
    ));
    fs::create_dir_all(&profile_root)?;
    let _ = fs::remove_dir_all(&staging);
    fs::create_dir_all(&staging)?;
    let result = (|| {
        for (name, data, mode) in entries {
            let relative = PathBuf::from(&name);
            let path = staging.join(&relative);
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent)?;
            }
            let mut file = fs::File::create(&path)?;
            file.write_all(&data)?;
            #[cfg(unix)]
            if let Some(mode) = mode {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(&path, fs::Permissions::from_mode(mode & 0o7777))?;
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
        };
        if activate {
            result.current = true;
            let marker = profile_root.join("current.json");
            let marker_tmp = profile_root.join(format!(
                ".current-{}-{}.tmp",
                std::process::id(),
                unique_suffix()
            ));
            fs::write(
                &marker_tmp,
                serde_json::to_vec_pretty(&result).map_err(|e| {
                    std::io::Error::new(std::io::ErrorKind::InvalidData, e.to_string())
                })?,
            )?;
            fs::rename(marker_tmp, marker)?;
        }
        Ok(result)
    })();
    if result.is_err() {
        let _ = fs::remove_dir_all(&staging);
    }
    result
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
    entries: &[(String, Vec<u8>, Option<u32>)],
    manifest: &ProfileManifest,
) -> Result<(), ProfileInstallError> {
    let has = |name: &str| entries.iter().any(|(entry, _, _)| entry == name);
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
) -> Result<(ProfileManifest, Vec<(String, Vec<u8>, Option<u32>)>), ProfileInstallError> {
    let mut archive = zip::ZipArchive::new(Cursor::new(bytes))
        .map_err(|error| ProfileInstallError::InvalidArchive(error.to_string()))?;
    let mut manifest = None;
    let mut entries = Vec::new();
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
        let mut data = Vec::new();
        entry
            .read_to_end(&mut data)
            .map_err(|error| ProfileInstallError::InvalidArchive(error.to_string()))?;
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
    use tempfile::tempdir;
    use zip::write::FileOptions;

    fn bundle(profile: &str, version: &str, target: &str) -> Vec<u8> {
        let mut bytes = Cursor::new(Vec::new());
        let mut archive = zip::ZipWriter::new(&mut bytes);
        let options = FileOptions::default();
        let manifest = serde_json::json!({
            "schema_version": 1,
            "profile": profile,
            "version": version,
            "target": target,
            "components": ["mythos-module-modbus"],
            "module_uis": []
        });
        archive.start_file("profile.json", options).unwrap();
        archive
            .write_all(serde_json::to_string(&manifest).unwrap().as_bytes())
            .unwrap();
        archive
            .start_file("bin/mythos-module-modbus", options)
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
        let bytes = bundle("connector-modbus", "1.2.3", "x86_64-unknown-linux-gnu");
        let source = root.path().join("bundle.zip");
        fs::write(&source, &bytes).unwrap();
        let record = install_profile_bundle(
            root.path(),
            "connector-modbus",
            Some("x86_64-unknown-linux-gnu"),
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
    fn refuses_wrong_checksum_before_writing() {
        let root = tempdir().unwrap();
        let bytes = bundle("connector-modbus", "1.2.3", "x86_64-unknown-linux-gnu");
        let source = root.path().join("bundle.zip");
        fs::write(&source, &bytes).unwrap();
        let error = install_profile_bundle(
            root.path(),
            "connector-modbus",
            Some("x86_64-unknown-linux-gnu"),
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
        let bytes = bundle("hmi-runtime", "1.2.3", "x86_64-unknown-linux-gnu");
        let source = root.path().join("bundle.zip");
        fs::write(&source, &bytes).unwrap();
        let error = install_profile_bundle(
            root.path(),
            "connector-modbus",
            Some("x86_64-unknown-linux-gnu"),
            source.to_str().unwrap(),
            &hash(&bytes),
            true,
        )
        .unwrap_err();
        assert!(matches!(error, ProfileInstallError::WrongProfile { .. }));
        assert!(!root.path().join("profiles").exists());
    }
}
