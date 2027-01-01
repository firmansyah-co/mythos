//! Resolve the edit against one project snapshot. No write happens in this process.
//! The controller commits the final files with Data and symbol policies under its lock.
mod references;

use super::*;
use mythos_module::refactor::{Plan, Rename};
use std::collections::{BTreeMap, BTreeSet};

fn conflict(message: impl ToString) -> Refusal {
    error(409, message)
}

fn path_of(p: &ProgramEntry) -> String {
    format!(
        "logic/programs/{}.{}",
        p.name,
        if p.language == "st" { "st" } else { "xml" }
    )
}

fn replacement(path: &str, new: &str) -> String {
    let (dir, file) = path.rsplit_once('/').expect("project file");
    let (_, ext) = file.rsplit_once('.').expect("source extension");
    format!("{dir}/{new}.{ext}")
}

fn json_file(value: &impl Serialize) -> Result<String, Refusal> {
    serde_json::to_string_pretty(value)
        .map(|s| s + "\n")
        .map_err(|e| error(500, e))
}

fn checked(path: &str, source: &str) -> Result<pou::Identity, Refusal> {
    let obj = pou::read(source).map_err(|(_, e)| {
        conflict(format!(
            "Check {path} before renaming. {}",
            e["error"].as_str().unwrap_or_default()
        ))
    })?;
    if replacement(path, &obj.name) != path || path.ends_with(".st") != (obj.language == "st") {
        return Err(conflict(format!(
            "Repair the declaration in {path} before renaming."
        )));
    }
    Ok(obj)
}

// Freeze automatically published tag addresses so an HMI, historic record, event task
// or peer continues to use exactly the same wire key on the next build.
fn publication_paths(
    entry: &mut ProgramEntry,
    source: &str,
    tasks: &runtimes::TaskFile,
    project: &Project,
    policies: &mythos_module::symbols::Policies,
    change: &mut references::Rename<'_>,
) -> Result<BTreeMap<String, String>, Refusal> {
    let assignment = runtimes::assignment(tasks, &entry.name);
    let (owner, new_owner, target) = assignment.map_or(
        (change.old, change.new, entry.target.as_str()),
        |(runtime, _)| (&runtime.id, &runtime.id, &runtime.target),
    );
    let profile =
        TargetProfile::by_name(target).ok_or_else(|| conflict("Unknown target profile."))?;
    let built = compile_entry(entry, source, &profile, project);
    let compiled = built.compiled.map_err(|d| diagnostics(&entry.name, d))?;
    owner_symbols::publish(owner, change.old, entry, &compiled.symbols);
    let mut aliases = BTreeMap::new();
    for item in &entry.published {
        let old = format!("{owner}.{}.{}", change.old, item.variable);
        let new = format!("{new_owner}.{}.{}", change.new, item.variable);
        let mapped = project
            .symbols
            .iter()
            .find(|s| s.uri.as_deref() == Some(&item.tag));
        let previous = policies.get(&item.tag).map_or_else(
            || mapped.map_or(item.tag.as_str(), |s| s.name.as_str()),
            |policy| policy.name.as_str(),
        );
        if !previous.eq_ignore_ascii_case(&old) {
            continue;
        }
        if policies
            .iter()
            .any(|(uri, policy)| uri != &item.tag && policy.name.eq_ignore_ascii_case(&new))
            || project.symbols.iter().any(|s| {
                s.uri.as_deref() != Some(&item.tag)
                    && (s.name.eq_ignore_ascii_case(&new) || s.id.eq_ignore_ascii_case(&new))
            })
        {
            return Err(conflict(format!("The symbol {new} already exists.")));
        }
        change.paths.insert(old.to_ascii_uppercase(), new.clone());
        aliases.insert(item.tag.clone(), new);
    }
    Ok(aliases)
}

fn diagnostics(file: &str, diags: Vec<Diagnostic>) -> Refusal {
    conflict(format!(
        "{file}: {}",
        diags.first().map_or("check failed", |d| &d.message)
    ))
}

pub(super) fn plan(data: &Path, req: Rename) -> Result<Value, Refusal> {
    let new = &req.new_name;
    if library_name_problem(&req.name).is_some()
        || !valid_name(new)
        || !type_name(new)
        || device_name(new)
        || mythos_logic_ir::is_keyword(new)
    {
        return Err(error(
            400,
            "Choose a valid, non-reserved IEC name of up to 64 characters.",
        ));
    }
    let mut programs = load(data)?;
    let mut tasks = runtimes::load(data)?;
    let mut project = read_project(data)?;
    if !project.problems.is_empty()
        || !project.unreadable_library.is_empty()
        || !project.unreadable_packages.is_empty()
    {
        return Err(conflict(
            "Repair unreadable data, packages or library sources before renaming.",
        ));
    }
    let mut sources = BTreeMap::new();
    let mut names = BTreeSet::new();
    let mut selected = None;
    for (path, text) in project.library.iter().chain(&project.library_tc6) {
        let obj = checked(path, text)?;
        if obj.kind == PouKind::Program || !names.insert(obj.name.to_ascii_uppercase()) {
            return Err(conflict(format!("Ambiguous library source {path}.")));
        }
        if obj.name.eq_ignore_ascii_case(&req.name) {
            selected = Some((obj, path.clone()));
        }
    }
    for p in &programs.programs {
        if !valid_name(&p.name)
            || device_name(&p.name)
            || !names.insert(p.name.to_ascii_uppercase())
        {
            return Err(conflict("Invalid or ambiguous project program name."));
        }
        let path = path_of(p);
        let text = read_source(data, p)?;
        let obj = checked(&path, &text)?;
        if obj.kind != PouKind::Program || obj.language != p.language {
            return Err(conflict(format!("Check {path} before renaming.")));
        }
        if obj.name.eq_ignore_ascii_case(&req.name) {
            selected = Some((obj, path));
        }
        sources.insert(p.name.clone(), text);
    }
    let (obj, source) = selected.ok_or_else(|| error(404, "No editable POU has this name."))?;
    let old = &obj.name;
    let upper = new.to_ascii_uppercase();
    // IEC identifiers compare without regard to ASCII case. A case-only change is
    // still useful as a spelling normalization, but a different object with the
    // same folded name must remain a conflict.
    let case_only = old != new && old.eq_ignore_ascii_case(new);
    if (names.contains(&upper) && !case_only)
        || is_project_type(&project, new)
        || project
            .blocks
            .iter()
            .any(|b| b.name.eq_ignore_ascii_case(new))
        || tasks
            .runtimes
            .iter()
            .any(|r| r.id.eq_ignore_ascii_case(new))
        || mythos_logic_st::library::declares(&upper)
    {
        return Err(conflict(format!("'{new}' is already in use. Choose a distinct name, including on case-insensitive file systems.")));
    }
    let mut change = references::Rename {
        old,
        new,
        kind: obj.kind,
        paths: BTreeMap::new(),
    };
    let mut edits = BTreeMap::new();
    let mut aliases = BTreeMap::new();
    if obj.kind == PouKind::Program {
        let entry = programs
            .programs
            .iter_mut()
            .find(|e| &e.name == old)
            .expect("selected program");
        let policies = mythos_module::symbols::policies(
            data.parent()
                .ok_or_else(|| conflict("Missing project directory."))?,
        )
        .map_err(conflict)?;
        aliases = publication_paths(
            entry,
            &sources[old],
            &tasks,
            &project,
            &policies,
            &mut change,
        )?;
        for symbol in &mut project.symbols {
            if let Some(name) = symbol.uri.as_ref().and_then(|uri| aliases.get(uri)) {
                symbol.name.clone_from(name);
            }
        }
        entry.name.clone_from(new);
        edits.insert("logic/programs.json".to_string(), json_file(&programs)?);
        let mut assigned = false;
        for task in tasks.runtimes.iter_mut().flat_map(|r| &mut r.tasks) {
            for name in &mut task.programs {
                if name.eq_ignore_ascii_case(new) {
                    return Err(conflict("A task already refers to the destination."));
                }
                if name.eq_ignore_ascii_case(old) {
                    name.clone_from(new);
                    assigned = true;
                }
            }
        }
        if assigned {
            edits.insert("logic/tasks.json".to_string(), json_file(&tasks)?);
        }
    }
    let destination = replacement(&source, new);
    if obj.kind == PouKind::FunctionBlock {
        for block in &mut project.blocks {
            if block.ty.eq_ignore_ascii_case(old) {
                block.ty.clone_from(new);
            }
        }
    }
    for (path, text) in project.library.iter_mut().chain(&mut project.library_tc6) {
        let own = *path == source;
        let updated = change.rewrite(text, own, path.ends_with(".xml"))?;
        if *text != updated {
            edits.insert(path.clone(), updated.clone());
            if own {
                path.clone_from(&destination);
            }
            checked(path, &updated)?;
            *text = updated;
        }
    }
    // The library is compiled as a unit. A collision with an imported package or
    // a data type, or a dangling instance type, must fail before proposing edits.
    let library = check_library(project.clone(), None);
    if library["ok"] != true || library.get("project_problems").is_some() {
        let why = library["diagnostics"][0]["message"]
            .as_str()
            .unwrap_or("Check the project's data and library first.");
        return Err(conflict(format!(
            "Cannot validate the renamed library. {why}"
        )));
    }
    for entry in &programs.programs {
        let own = obj.kind == PouKind::Program && entry.name == *new;
        let prev = if own { old } else { &entry.name };
        let path = if own { source.clone() } else { path_of(entry) };
        let text = &sources[prev];
        let updated = change.rewrite(text, own, path.ends_with(".xml"))?;
        if *text != updated {
            checked(&path_of(entry), &updated)?;
            let target =
                runtimes::assignment(&tasks, &entry.name).map_or(&entry.target, |(r, _)| &r.target);
            let profile = TargetProfile::by_name(target)
                .ok_or_else(|| conflict("Unknown target profile."))?;
            compile_entry(entry, &updated, &profile, &project)
                .compiled
                .map_err(|d| diagnostics(&path, d))?;
            edits.insert(path, updated);
        }
    }
    if !edits.contains_key(&source) {
        return Err(conflict("The declaration could not be rewritten."));
    }
    let kind = match obj.kind {
        PouKind::Function => "function",
        PouKind::FunctionBlock => "function-block",
        PouKind::Program => "program",
    };
    serde_json::to_value(Plan {
        name: obj.name,
        new_name: req.new_name,
        kind: kind.into(),
        edits,
        source,
        destination,
        aliases,
    })
    .map_err(|e| error(500, e))
}
