//! Safe Git inspection and explicit Git-backed plant recovery.
use super::snapshot::Snapshot;
use crate::plant::{self, Plant, PLANT_FILE};
use anyhow::{ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use quick_xml::{events::Event, Reader};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    process::Command,
};

const MAX_FILE: usize = 30 * 1024 * 1024;
const MAX_FILES: usize = 16_384;
const MAX_DIFF: usize = 1_500_000;
const MAX_XML_DEPTH: usize = 256;
const MAX_XML_EVENTS: usize = 100_000;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "snake_case", tag = "action", deny_unknown_fields)]
pub(super) enum Action {
    Inspect {
        repo: String,
        project: String,
        reference: Option<String>,
    },
    Diff {
        repo: String,
        project: String,
        reference: Option<String>,
        base: Option<String>,
    },
    Fetch {
        repo: String,
        remote: Option<String>,
        reference: String,
    },
    Restore {
        repo: String,
        project: String,
        reference: Option<String>,
        destination: String,
        revision: Option<String>,
        #[serde(default)]
        confirm: bool,
    },
}

fn valid_ref(value: &str) -> Result<()> {
    ensure!(
        !value.is_empty() && value.len() <= 256,
        "Git reference must be 1 to 256 characters"
    );
    ensure!(
        !value.starts_with('-') && !value.bytes().any(|b| b == 0 || b.is_ascii_control()),
        "Unsafe Git reference"
    );
    ensure!(
        !value.contains("..") && !value.contains('@') && !value.contains('\\'),
        "Ambiguous Git reference"
    );
    Ok(())
}

fn valid_relative(value: &str) -> Result<()> {
    ensure!(
        !value.is_empty() && value.len() <= 512 && !value.starts_with('/'),
        "Project path must be relative"
    );
    for part in value.split('/') {
        ensure!(
            !part.is_empty()
                && part != "."
                && part != ".."
                && !part.starts_with('.')
                && !part.chars().any(char::is_control),
            "Unsafe project path"
        );
    }
    Ok(())
}

fn canonical_repo(input: &str) -> Result<PathBuf> {
    ensure!(
        !input.is_empty() && input.len() <= 4096 && !input.bytes().any(|b| b == 0),
        "Invalid repository path"
    );
    let repo = fs::canonicalize(input)
        .with_context(|| format!("Cannot open Git repository path {input}"))?;
    ensure!(repo.is_dir(), "Git repository path is not a directory");
    ensure!(
        repo.join(".git").is_dir() || repo.join(".git").is_file(),
        "Path is not a Git worktree"
    );
    let root = String::from_utf8(git(&repo, &["rev-parse", "--show-toplevel"])?)?;
    ensure!(
        root.trim() == repo.to_string_lossy().as_ref(),
        "Use the Git worktree root, not a nested directory"
    );
    Ok(repo)
}

fn git(repo: &Path, args: &[&str]) -> Result<Vec<u8>> {
    let output = Command::new("git")
        .current_dir(repo)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .args(args)
        .output()
        .context("Cannot start Git")?;
    ensure!(
        output.status.success(),
        "Git command failed: {}",
        String::from_utf8_lossy(&output.stderr).trim()
    );
    Ok(output.stdout)
}

fn git_owned(repo: &Path, args: &[String]) -> Result<Vec<u8>> {
    let output = Command::new("git")
        .current_dir(repo)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .args(args)
        .output()
        .context("Cannot start Git")?;
    ensure!(
        output.status.success(),
        "Git command failed: {}",
        String::from_utf8_lossy(&output.stderr).trim()
    );
    Ok(output.stdout)
}

fn commit(repo: &Path, reference: Option<&str>) -> Result<String> {
    let reference = reference.unwrap_or("HEAD");
    valid_ref(reference)?;
    let value = format!("{reference}^{{commit}}");
    let output = git_owned(
        repo,
        &[
            "rev-parse".into(),
            "--verify".into(),
            "--end-of-options".into(),
            value,
        ],
    )?;
    Ok(String::from_utf8(output)?.trim().to_owned())
}

fn public_remote(repo: &Path) -> Option<String> {
    let raw = String::from_utf8(git(repo, &["remote", "get-url", "origin"]).ok()?).ok()?;
    let raw = raw.trim();
    let safe = raw.split_once("//").map_or(raw, |(_, rest)| {
        rest.split_once('@').map_or(rest, |(_, value)| value)
    });
    let clean = safe.strip_prefix("git@github.com:").map_or_else(
        || safe.to_owned(),
        |path| format!("https://github.com/{path}"),
    );
    let clean = clean
        .trim_end_matches('/')
        .trim_end_matches(".git")
        .to_owned();
    Some(clean)
}

fn branch(repo: &Path) -> Option<String> {
    String::from_utf8(git(repo, &["branch", "--show-current"]).ok()?)
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
}

pub(super) fn safe_xml(bytes: &[u8]) -> Result<()> {
    ensure!(
        bytes.len() <= MAX_FILE,
        "XML file exceeds the recovery limit"
    );
    let mut reader = Reader::from_reader(bytes);
    reader.config_mut().trim_text(false);
    let mut buffer = Vec::new();
    let mut depth = 0usize;
    let mut roots = 0usize;
    let mut events = 0usize;
    loop {
        let event = reader.read_event_into(&mut buffer).context("Invalid XML")?;
        events += 1;
        ensure!(events <= MAX_XML_EVENTS, "XML contains too many events");
        match event {
            Event::Start(_) => {
                if depth == 0 {
                    roots += 1;
                    ensure!(roots == 1, "XML has more than one root element");
                }
                depth += 1;
                ensure!(depth <= MAX_XML_DEPTH, "XML is nested too deeply");
            }
            Event::End(_) => depth = depth.checked_sub(1).context("Unbalanced XML")?,
            Event::DocType(_) => anyhow::bail!("XML DTD is not allowed in recovery files"),
            Event::Text(text) if depth == 0 => ensure!(
                text.xml10_content().trim().is_empty(),
                "XML has text outside the root element"
            ),
            Event::CData(_) if depth == 0 => {
                anyhow::bail!("XML has CDATA outside the root element")
            }
            Event::GeneralRef(reference) => {
                let character = reference
                    .resolve_char_ref()
                    .context("Invalid XML character reference")?;
                if character.is_none()
                    && quick_xml::escape::resolve_predefined_entity(&reference).is_none()
                {
                    anyhow::bail!("External XML entities are not allowed in recovery files");
                }
            }
            Event::Eof => break,
            _ => {}
        }
        buffer.clear();
    }
    ensure!(
        depth == 0 && roots == 1,
        "XML must have exactly one root element"
    );
    Ok(())
}

fn xml_report(files: &BTreeMap<String, Option<Vec<u8>>>) -> Value {
    let mut valid = Vec::new();
    let mut errors = Vec::new();
    for (path, bytes) in files {
        if !path.to_ascii_lowercase().ends_with(".xml") {
            continue;
        }
        match bytes.as_deref().map_or_else(|| Ok(()), safe_xml) {
            Ok(()) => valid.push(path.clone()),
            Err(error) => errors.push(json!({"path":path,"error":error.to_string()})),
        }
    }
    json!({"files":valid,"errors":errors,"safe":errors.is_empty()})
}

fn tree_files(
    repo: &Path,
    commit: &str,
    prefix: &str,
) -> Result<BTreeMap<String, Option<Vec<u8>>>> {
    valid_relative(prefix)?;
    let raw = git_owned(
        repo,
        &[
            "ls-tree".into(),
            "-r".into(),
            "-z".into(),
            "--full-tree".into(),
            commit.into(),
            "--".into(),
            prefix.into(),
        ],
    )?;
    let prefix = format!("{prefix}/");
    let mut files = BTreeMap::new();
    let mut total = 0usize;
    for record in raw.split(|b| *b == 0).filter(|record| !record.is_empty()) {
        let text = String::from_utf8(record.to_vec()).context("Git path is not UTF-8")?;
        let (meta, path) = text.split_once('\t').context("Malformed Git tree entry")?;
        let mut meta = meta.split_whitespace();
        let mode = meta.next().unwrap_or_default();
        let kind = meta.next().unwrap_or_default();
        ensure!(
            kind == "blob" && mode != "120000",
            "Git links and submodules are not recovery files"
        );
        ensure!(
            path.starts_with(&prefix),
            "Git returned a path outside the project"
        );
        let relative = &path[prefix.len()..];
        ensure!(
            !relative.starts_with('.') && !relative.contains("/."),
            "Hidden Git files are not recovery files"
        );
        valid_relative(relative)?;
        let data = git_owned(repo, &["show".into(), format!("{commit}:{path}")])?;
        total = total
            .checked_add(data.len())
            .context("Git recovery size overflow")?;
        ensure!(
            total <= MAX_FILE && files.len() < MAX_FILES,
            "Git recovery exceeds its file limit"
        );
        let mut parent = Path::new(relative).parent();
        while let Some(value) = parent.filter(|value| !value.as_os_str().is_empty()) {
            let name = value.to_string_lossy().replace('\\', "/");
            files.entry(name).or_insert(None);
            parent = value.parent();
        }
        files.insert(relative.to_owned(), Some(data));
    }
    ensure!(
        files.contains_key("project.active.json"),
        "Git project has no project.active.json"
    );
    Ok(files)
}

fn project_path(repo: &Path, project: &str) -> Result<String> {
    valid_relative(project)?;
    ensure!(
        repo.join(project).is_dir(),
        "Git project path does not exist: {project}"
    );
    Ok(project.to_owned())
}

fn snapshot(repo: &Path, project: &str, commit: &str) -> Result<(Snapshot, Value)> {
    let root_path = project_path(repo, project)?;
    let root_bytes = tree_files(repo, commit, &root_path)?;
    let root_id = Path::new(&root_path)
        .file_name()
        .and_then(|p| p.to_str())
        .context("Project path has no name")?
        .to_owned();
    let plant = match root_bytes.get(PLANT_FILE) {
        Some(Some(data)) => serde_json::from_slice(data).context("Git plant.json is invalid")?,
        _ => Plant {
            devices: vec![plant::this_controller(&root_id, None)],
        },
    };
    let mut projects = BTreeMap::new();
    projects.insert(root_id.clone(), root_bytes);
    let parent = Path::new(&root_path)
        .parent()
        .and_then(|p| p.to_str())
        .unwrap_or_default();
    for device in &plant.devices {
        if device.project == root_id {
            continue;
        }
        let path = if parent.is_empty() {
            device.project.clone()
        } else {
            format!("{parent}/{}", device.project)
        };
        projects.insert(device.project.clone(), tree_files(repo, commit, &path)?);
    }
    let mut xml = Vec::new();
    for files in projects.values() {
        let report = xml_report(files);
        xml.extend(report["files"].as_array().cloned().unwrap_or_default());
        ensure!(
            report["safe"] == true,
            "Git project contains unsafe XML: {}",
            report["errors"]
        );
    }
    let encoded = projects
        .into_iter()
        .map(|(id, files)| {
            let files = files
                .into_iter()
                .map(|(path, data)| (path, data.map(|bytes| STANDARD.encode(bytes))))
                .collect();
            (id, files)
        })
        .collect();
    Ok((
        Snapshot::from_git(root_id, plant, encoded),
        json!({"safe":true,"files":xml}),
    ))
}

fn text_output(bytes: Vec<u8>) -> (String, bool) {
    let truncated = bytes.len() > MAX_DIFF;
    (
        String::from_utf8_lossy(&bytes[..bytes.len().min(MAX_DIFF)]).into_owned(),
        truncated,
    )
}

fn inspect(repo: &Path, project: &str, reference: Option<&str>) -> Result<Value> {
    let commit = commit(repo, reference)?;
    let (_, xml) = snapshot(repo, project, &commit)?;
    let remote = public_remote(repo);
    Ok(
        json!({"repo":repo,"project":project,"reference":reference.unwrap_or("HEAD"),"commit":commit,"branch":branch(repo),"remote":remote,"github_url":remote.as_ref().filter(|u|u.contains("github.com/")).map(|u|format!("{u}/commit/{commit}")),"xml":xml}),
    )
}

fn diff(repo: &Path, project: &str, reference: Option<&str>, base: Option<&str>) -> Result<Value> {
    let commit = commit(repo, reference)?;
    let path = project_path(repo, project)?;
    let args = if let Some(base) = base {
        valid_ref(base)?;
        vec![
            "diff".into(),
            "--no-ext-diff".into(),
            "--no-renames".into(),
            "--unified=3".into(),
            base.to_owned(),
            commit.clone(),
            "--".into(),
            path.clone(),
        ]
    } else {
        vec![
            "diff".into(),
            "--no-ext-diff".into(),
            "--no-renames".into(),
            "--unified=3".into(),
            commit.clone(),
            "--".into(),
            path.clone(),
        ]
    };
    let (text, truncated) = text_output(git_owned(repo, &args)?);
    let (_, xml) = snapshot(repo, project, &commit)?;
    Ok(
        json!({"project":project,"commit":commit,"base":base,"diff":text,"truncated":truncated,"xml":xml,"github_url":public_remote(repo).map(|u|format!("{u}/compare/{commit}"))}),
    )
}

pub(super) fn run(action: Action) -> Result<Value> {
    match action {
        Action::Inspect {
            repo,
            project,
            reference,
        } => {
            let repo = canonical_repo(&repo)?;
            inspect(&repo, &project, reference.as_deref())
        }
        Action::Diff {
            repo,
            project,
            reference,
            base,
        } => {
            let repo = canonical_repo(&repo)?;
            diff(&repo, &project, reference.as_deref(), base.as_deref())
        }
        Action::Fetch {
            repo,
            remote,
            reference,
        } => {
            let repo = canonical_repo(&repo)?;
            let remote = remote.unwrap_or_else(|| "origin".into());
            ensure!(
                !remote.is_empty()
                    && remote.len() <= 128
                    && remote
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-'),
                "Invalid Git remote"
            );
            valid_ref(&reference)?;
            git_owned(
                &repo,
                &[
                    "fetch".into(),
                    "--no-tags".into(),
                    "--depth=1".into(),
                    remote.clone(),
                    reference.clone(),
                ],
            )?;
            Ok(json!({"fetched":true,"remote":remote,"reference":reference}))
        }
        Action::Restore {
            repo,
            project,
            reference,
            destination,
            revision,
            confirm,
            ..
        } => {
            let repo = canonical_repo(&repo)?;
            let commit = commit(&repo, reference.as_deref())?;
            let (saved, xml) = snapshot(&repo, &project, &commit)?;
            let plan = saved.plan(&destination, None)?;
            let reviewed = hex::encode(Sha256::digest(serde_json::to_vec(&(
                commit.clone(),
                project,
                destination,
                &plan.report,
                &xml,
            ))?));
            ensure!(
                !confirm || revision.as_ref() == Some(&reviewed),
                "Preview this exact Git restore first and confirm its revision"
            );
            Ok(
                json!({"commit":commit,"xml":xml,"revision":reviewed,"restored":false,"projects":plan.report,"github_url":public_remote(&repo).map(|u|format!("{u}/commit/{commit}")),"activated":false}),
            )
        }
    }
}

pub(super) fn restore_local(
    storage: &crate::storage::ControllerStorage,
    action: Action,
) -> Result<Value> {
    let Action::Restore {
        repo,
        project,
        reference,
        destination,
        revision,
        confirm,
    } = action
    else {
        anyhow::bail!("Not a Git restore")
    };
    let repo = canonical_repo(&repo)?;
    let commit = commit(&repo, reference.as_deref())?;
    let (saved, xml) = snapshot(&repo, &project, &commit)?;
    let plan = saved.plan(&destination, None)?;
    let reviewed = hex::encode(Sha256::digest(serde_json::to_vec(&(
        commit.clone(),
        project,
        destination,
        &plan.report,
        &xml,
    ))?));
    ensure!(
        !confirm || revision.as_ref() == Some(&reviewed),
        "Preview this exact Git restore first and confirm its revision"
    );
    plan.restore(storage, confirm)?;
    Ok(
        json!({"commit":commit,"xml":xml,"revision":reviewed,"restored":confirm,"projects":plan.report,"github_url":public_remote(&repo).map(|u|format!("{u}/commit/{commit}")),"activated":false}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::{ControllerStorage, ProjectConfig};
    use std::sync::Arc;

    fn repo() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        let project = dir.path().join("line");
        std::fs::create_dir_all(project.join("logic")).unwrap();
        std::fs::write(
            project.join("project.active.json"),
            serde_json::to_vec(&ProjectConfig::new("line", "Line")).unwrap(),
        )
        .unwrap();
        std::fs::write(
            project.join("project.draft.json"),
            serde_json::to_vec(&ProjectConfig::new("line", "Line")).unwrap(),
        )
        .unwrap();
        std::fs::write(
            project.join("logic/ladder.xml"),
            b"<?xml version=\"1.0\"?><project><rung/></project>",
        )
        .unwrap();
        std::process::Command::new("git")
            .current_dir(dir.path())
            .args(["init", "-q"])
            .status()
            .unwrap();
        std::process::Command::new("git")
            .current_dir(dir.path())
            .args(["config", "user.email", "test@mythos.invalid"])
            .status()
            .unwrap();
        std::process::Command::new("git")
            .current_dir(dir.path())
            .args(["config", "user.name", "MythOS Test"])
            .status()
            .unwrap();
        std::process::Command::new("git")
            .current_dir(dir.path())
            .args(["add", "."])
            .status()
            .unwrap();
        std::process::Command::new("git")
            .current_dir(dir.path())
            .args(["commit", "-qm", "initial"])
            .status()
            .unwrap();
        dir
    }

    #[test]
    fn inspect_and_diff_report_commit_remote_and_safe_xml() {
        let repo = repo();
        let inspected = run(Action::Inspect {
            repo: repo.path().display().to_string(),
            project: "line".into(),
            reference: None,
        })
        .unwrap();
        assert_eq!(inspected["xml"]["safe"], true);
        assert_eq!(inspected["xml"]["files"].as_array().unwrap().len(), 1);
        std::fs::write(
            repo.path().join("line/logic/ladder.xml"),
            b"<?xml version=\"1.0\"?><project><rung changed=\"1\"/></project>",
        )
        .unwrap();
        let diff = run(Action::Diff {
            repo: repo.path().display().to_string(),
            project: "line".into(),
            reference: None,
            base: None,
        })
        .unwrap();
        assert!(diff["diff"].as_str().unwrap().contains("changed"));
        assert_eq!(diff["truncated"], false);
    }

    #[test]
    fn xml_dtd_and_entity_are_refused_before_recovery() {
        assert!(safe_xml(b"<!DOCTYPE project SYSTEM 'file:///etc/passwd'><project/>").is_err());
        assert!(safe_xml(b"<project>&external;</project>").is_err());
        assert!(safe_xml(b"<project>&amp;<rung/></project>").is_ok());
        assert!(safe_xml(b"<project><rung/></project>").is_ok());
    }

    #[test]
    fn git_restore_requires_review_and_leaves_active_project_unchanged() {
        let repo = repo();
        let root = tempfile::tempdir().unwrap();
        let storage = Arc::new(ControllerStorage::new(root.path()).unwrap());
        storage
            .create_project(&ProjectConfig::new("running", "Running"))
            .unwrap();
        storage.activate_project("running").unwrap();
        let preview = restore_local(
            &storage,
            Action::Restore {
                repo: repo.path().display().to_string(),
                project: "line".into(),
                reference: None,
                destination: "copy".into(),
                revision: None,
                confirm: false,
            },
        )
        .unwrap();
        assert_eq!(preview["restored"], false);
        assert!(storage.get_project("copy").is_err());
        let revision = preview["revision"].as_str().unwrap().to_owned();
        let restored = restore_local(
            &storage,
            Action::Restore {
                repo: repo.path().display().to_string(),
                project: "line".into(),
                reference: None,
                destination: "copy".into(),
                revision: Some(revision),
                confirm: true,
            },
        )
        .unwrap();
        assert_eq!(restored["restored"], true);
        assert_eq!(
            storage.get_active_project().unwrap().as_deref(),
            Some("running")
        );
    }
}
