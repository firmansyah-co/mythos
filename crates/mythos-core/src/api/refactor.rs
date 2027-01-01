//! Project-wide POU refactoring. The service resolves IEC references, but cannot
//! write outside Logic. The host owns the transaction and the shared file contracts.
use super::{state::HmiEvent, ApiState};
use mythos_module::{
    namespace::TagUri,
    protocol::HttpReply,
    refactor::{Plan, Rename},
    symbols::{self, Policy, Scope},
};
use mythos_pal::PlatformShm;
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
};

type Failure = (u16, String);
fn conflict(reason: impl ToString) -> Failure {
    (409, reason.to_string())
}
fn failed(reason: impl ToString) -> Failure {
    (500, reason.to_string())
}

pub(super) fn finish<S: PlatformShm>(
    state: &ApiState<S>,
    project: &str,
    dir: &Path,
    request: Rename,
    body: Value,
) -> HttpReply {
    let plan: Plan = match serde_json::from_value(body) {
        Ok(plan) => plan,
        Err(_) => {
            return HttpReply::error(502, "The Logic service returned an invalid rename plan.")
        }
    };
    match state
        .storage
        .editing_project(project, || prepare(dir, request, plan))
    {
        Ok(report) => {
            if report["applied"] == true {
                let mut event = report.clone();
                event["project"] = json!(project);
                state.notify_hmi(HmiEvent::new("LOGIC_POU_RENAMED", event));
                if report["kind"] != "program" {
                    state.notify_hmi(HmiEvent::new(
                        "LOGIC_LIBRARY_CHANGED",
                        json!({"project":project,"what":"renamed","name":report["new_name"]}),
                    ));
                }
                if let Some(blocks) = report["blocks"].as_array() {
                    for block in blocks {
                        state.notify_hmi(HmiEvent::new(
                            "DATA_CHANGED",
                            json!({"project":project,"name":block,"what":"block","change":"saved"}),
                        ));
                    }
                }
            }
            HttpReply::json(200, report)
        }
        Err((code, msg)) => HttpReply::error(code, msg),
    }
}

fn identifier(name: &str) -> bool {
    name.len() <= 64
        && name.as_bytes().first().is_some_and(u8::is_ascii_alphabetic)
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
        && !crate::storage::is_windows_device_name(name)
}

fn source(path: &str) -> Option<(&str, &str, &str)> {
    let (folder, file) = path.rsplit_once('/')?;
    let (stem, ext) = file.rsplit_once('.')?;
    (matches!(folder, "logic/programs" | "logic/library")
        && matches!(ext, "st" | "xml")
        && identifier(stem))
    .then_some((folder, stem, ext))
}

fn filesafe(root: &Path, relative: &str) -> Result<bool, Failure> {
    let mut path = root.to_owned();
    for part in relative.split('/') {
        path.push(part);
        match fs::symlink_metadata(&path) {
            Ok(info)
                if if path == root.join(relative) {
                    info.is_file()
                } else {
                    info.is_dir()
                } => {}
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(false),
            _ => return Err(conflict(format!("Cannot safely update {relative}."))),
        }
    }
    Ok(true)
}

fn prepare(dir: &Path, request: Rename, mut plan: Plan) -> Result<Value, Failure> {
    let invalid = || (502, "Invalid paths in the Logic rename plan.".to_owned());
    let (folder, stem, ext) = source(&plan.source).ok_or_else(invalid)?;
    if !stem.eq_ignore_ascii_case(&request.name)
        || stem != plan.name
        || request.new_name != plan.new_name
        || !identifier(&plan.new_name)
        || plan.destination != format!("{folder}/{}.{ext}", plan.new_name)
        || (folder == "logic/programs") != (plan.kind == "program")
        || !matches!(
            plan.kind.as_str(),
            "function" | "function-block" | "program" | "interface" | "gvl"
        )
        || !plan.edits.contains_key(&plan.source)
        || plan.edits.keys().any(|p| {
            source(p).is_none()
                && !matches!(
                    p.as_str(),
                    "logic/programs.json" | "logic/tasks.json" | "logic/folders.json"
                )
        })
    {
        return Err(invalid());
    }
    let parent = dir.join(folder);
    let source_path = dir.join(&plan.source);
    for entry in fs::read_dir(parent).map_err(failed)? {
        let entry = entry.map_err(failed)?;
        // The source itself is expected to compare equal to the destination on a
        // case-insensitive filesystem. It is moved to staging before the new name
        // is installed, so it is safe to ignore this one existing entry here.
        if entry.path() == source_path {
            continue;
        }
        let name = entry.file_name();
        if name
            .to_string_lossy()
            .rsplit_once('.')
            .is_some_and(|(n, e)| {
                n.eq_ignore_ascii_case(&plan.new_name)
                    && (e.eq_ignore_ascii_case("st") || e.eq_ignore_ascii_case("xml"))
            })
        {
            return Err(conflict("A source already occupies this name."));
        }
    }

    // Only an instance type may change. Preserve block names, order, retention and all
    // other fields. The service cannot supply arbitrary data files or policy contents.
    let mut blocks = Vec::new();
    let data = "data/blocks.json";
    if plan.kind == "function-block" && filesafe(dir, data)? {
        let bytes = fs::read(dir.join(data)).map_err(failed)?;
        mythos_module::raw_value::refuse_in_file(data, &bytes).map_err(conflict)?;
        let mut doc: Value = serde_json::from_slice(&bytes).map_err(conflict)?;
        for block in doc["blocks"]
            .as_array_mut()
            .ok_or_else(|| conflict("Invalid data blocks."))?
        {
            if block["type"]
                .as_str()
                .is_some_and(|ty| ty.eq_ignore_ascii_case(&plan.name))
            {
                block["type"] = json!(plan.new_name);
                blocks.push(block["name"].clone());
            }
        }
        if !blocks.is_empty() {
            plan.edits.insert(
                data.to_string(),
                serde_json::to_string_pretty(&doc).map_err(failed)? + "\n",
            );
        }
    }
    if !plan.aliases.is_empty() {
        filesafe(dir, symbols::RULES)?;
        let mut policies = symbols::policies(dir).map_err(conflict)?;
        for (uri, name) in &plan.aliases {
            if plan.kind != "program" || !TagUri::is_public(uri) || !TagUri::is_public(name) {
                return Err(invalid());
            }
            let policy = policies.entry(uri.clone()).or_insert_with(|| Policy {
                name: uri.clone(),
                scope: Scope::Public,
                consumers: vec![],
            });
            policy.name.clone_from(name);
        }
        plan.edits.insert(
            symbols::RULES.to_string(),
            serde_json::to_string_pretty(&policies).map_err(failed)? + "\n",
        );
    }

    let mut previous = BTreeMap::new();
    let mut fingerprint = vec![(
        "destination".to_owned(),
        plan.destination.as_bytes().to_vec(),
    )];
    for (file, content) in &plan.edits {
        if filesafe(dir, file)? {
            let before = fs::read(dir.join(file)).map_err(failed)?;
            fingerprint.push((format!("before/{file}"), before));
            previous.insert(file.clone(), true);
        } else if file == symbols::RULES {
            previous.insert(file.clone(), false);
        } else {
            return Err(conflict(format!("{file} is missing. Refresh the project.")));
        }
        fingerprint.push((format!("after/{file}"), content.as_bytes().to_vec()));
    }
    let revision = crate::plant::hash_of(&fingerprint);
    if request.revision.is_some_and(|v| v != revision) {
        return Err(conflict("The project changed. Preview the rename again."));
    }
    let report = json!({"name":plan.name,"new_name":plan.new_name,"kind":plan.kind,
        "source":plan.source,"destination":plan.destination,"files":plan.edits.keys().collect::<Vec<_>>(),
        "blocks":blocks,"symbols":plan.aliases,"revision":revision,"applied":!request.preview,
        "deployment":"unchanged"});
    if !request.preview {
        commit(dir, &plan, &previous, |a, b| fs::rename(a, b))?;
    }
    Ok(report)
}

// Stage every file before the first live edit. Work synchronously under the project
// lock so a client disconnect cannot cancel the install between two moves.
fn commit(
    dir: &Path,
    plan: &Plan,
    previous: &BTreeMap<String, bool>,
    install: impl Fn(&Path, &Path) -> io::Result<()>,
) -> Result<(), Failure> {
    let staging = tempfile::Builder::new()
        .prefix(".rename-")
        .tempdir_in(
            dir.parent()
                .ok_or_else(|| failed("Missing project parent"))?,
        )
        .map_err(failed)?;
    let mut moves = Vec::new();
    for (index, (file, content)) in plan.edits.iter().enumerate() {
        let original = dir.join(file);
        let destination = if file == &plan.source {
            dir.join(&plan.destination)
        } else {
            original.clone()
        };
        let ready = staging.path().join(format!("stage-{index}"));
        let mut out = fs::File::create(&ready).map_err(failed)?;
        out.write_all(content.as_bytes()).map_err(failed)?;
        if previous[file] {
            out.set_permissions(fs::metadata(&original).map_err(failed)?.permissions())
                .map_err(failed)?;
        }
        out.sync_all().map_err(failed)?;
        moves.push((
            original,
            destination,
            ready,
            previous[file].then(|| staging.path().join(format!("original-{index}"))),
        ));
    }
    let mut undo: Vec<(PathBuf, PathBuf)> = vec![];
    let result = (|| -> io::Result<()> {
        for (original, dest, ready, backup) in moves {
            if let Some(backup) = backup {
                fs::rename(&original, &backup)?;
                undo.push((backup, original));
            }
            if dest.try_exists()? {
                return Err(io::Error::other("A destination changed during rename."));
            }
            install(&ready, &dest)?;
            undo.push((dest, ready));
        }
        Ok(())
    })();
    if let Err(cause) = result {
        let mut failed_restore = false;
        for (from, to) in undo.into_iter().rev() {
            if fs::rename(from, to).is_err() {
                failed_restore = true;
            }
        }
        if failed_restore {
            return Err(failed(format!(
                "Rename failed ({cause}). Restore incomplete. Backups retained at {}.",
                staging.keep().display()
            )));
        }
        return Err(failed(format!(
            "Rename failed and was rolled back: {cause}"
        )));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn has_exact_entry(path: &Path) -> bool {
        let parent = path.parent().unwrap();
        let name = path.file_name().unwrap();
        fs::read_dir(parent)
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .any(|entry| entry == name)
    }

    fn sample() -> Plan {
        Plan {
            name: "Valve".into(),
            new_name: "Feed".into(),
            kind: "function-block".into(),
            source: "logic/library/Valve.st".into(),
            destination: "logic/library/Feed.st".into(),
            edits: BTreeMap::from([
                ("logic/library/Valve.st".into(), "renamed".into()),
                ("logic/programs/Main.st".into(), "updated".into()),
            ]),
            aliases: BTreeMap::new(),
        }
    }
    #[test]
    fn rename_restores_every_file_after_a_late_install_failure() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("project");
        let plan = sample();
        let mut previous = BTreeMap::new();
        for path in plan.edits.keys() {
            fs::create_dir_all(dir.join(path).parent().unwrap()).unwrap();
            fs::write(dir.join(path), path).unwrap();
            previous.insert(path.clone(), true);
        }
        let result = commit(&dir, &plan, &previous, |from, to| {
            if to.ends_with("Main.st") {
                return Err(io::Error::other("simulated refusal"));
            }
            fs::rename(from, to)
        });
        assert!(result.unwrap_err().1.contains("rolled back"));
        for path in plan.edits.keys() {
            assert_eq!(&fs::read_to_string(dir.join(path)).unwrap(), path);
        }
        assert!(!dir.join(&plan.destination).exists());
    }
    #[test]
    fn rename_refuses_a_module_plan_reaching_outside_logic() {
        let tmp = tempfile::tempdir().unwrap();
        for path in [
            "../outside.st",
            "logic/../../bad.st",
            "logic/library/x\\y.st",
            "data/blocks.json",
            "logic/packages/a.st",
            "logic/programs/.lock.tmp",
        ] {
            let mut plan = sample();
            plan.edits.insert(path.into(), "x".into());
            let request = Rename {
                name: "Valve".into(),
                new_name: "Feed".into(),
                preview: false,
                revision: None,
            };
            assert_eq!(prepare(tmp.path(), request, plan).unwrap_err().0, 502);
        }
    }

    #[test]
    fn case_only_source_move_is_safe_after_the_source_is_staged() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("project");
        let source = "FUNCTION Valve : BOOL\n  Valve := TRUE;\nEND_FUNCTION\n";
        fs::create_dir_all(dir.join("logic/library")).unwrap();
        fs::write(dir.join("logic/library/Valve.st"), source).unwrap();
        let make_plan = || Plan {
            name: "Valve".into(),
            new_name: "valve".into(),
            kind: "function".into(),
            source: "logic/library/Valve.st".into(),
            destination: "logic/library/valve.st".into(),
            edits: BTreeMap::from([(
                "logic/library/Valve.st".into(),
                source.replace("Valve", "valve"),
            )]),
            aliases: BTreeMap::new(),
        };
        let request = Rename {
            name: "Valve".into(),
            new_name: "valve".into(),
            preview: true,
            revision: None,
        };
        let preview = prepare(&dir, request, make_plan()).unwrap();
        assert_eq!(preview["applied"], false);
        assert!(has_exact_entry(&dir.join("logic/library/Valve.st")));
        let request = Rename {
            name: "Valve".into(),
            new_name: "valve".into(),
            preview: false,
            revision: Some(preview["revision"].as_str().unwrap().into()),
        };
        let applied = prepare(&dir, request, make_plan()).unwrap();
        assert_eq!(applied["applied"], true);
        assert!(!has_exact_entry(&dir.join("logic/library/Valve.st")));
        assert!(has_exact_entry(&dir.join("logic/library/valve.st")));
        assert_eq!(
            fs::read_to_string(dir.join("logic/library/valve.st")).unwrap(),
            source.replace("Valve", "valve")
        );
    }
}
