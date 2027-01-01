//! Resolve saved POU references for navigation and rename. No write happens in this process.
//! The controller commits the final files with Data and symbol policies under its lock.
mod find;
pub(super) mod references;
pub(super) use find::find;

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
            "Check {path} before resolving references. {}",
            e["error"].as_str().unwrap_or_default()
        ))
    })?;
    if replacement(path, &obj.name) != path || path.ends_with(".st") != (obj.language == "st") {
        return Err(conflict(format!(
            "Repair the declaration in {path} before resolving references."
        )));
    }
    Ok(obj)
}

// Derive automatic publications from the saved source, including programs that
// have never been loaded. Only the in-memory copy of the entry changes here.
fn derive_publications(
    entry: &mut ProgramEntry,
    source: &str,
    tasks: &runtimes::TaskFile,
    project: &Project,
) -> Result<(), Refusal> {
    let assignment = runtimes::assignment(tasks, &entry.name);
    let target = assignment.map_or(&entry.target, |(runtime, _)| &runtime.target);
    let profile =
        TargetProfile::by_name(target).ok_or_else(|| conflict("Unknown target profile."))?;
    let compiled = compile_entry(entry, source, &profile, project)
        .compiled
        .map_err(|d| diagnostics(&entry.name, d))?;
    let program = entry.name.clone();
    let owner = assignment.map_or(&program, |(runtime, _)| &runtime.id);
    owner_symbols::publish(owner, &program, entry, &compiled.symbols);
    Ok(())
}

fn published_name<'a>(
    item: &'a PublishedBinding,
    project: &'a Project,
    policies: &'a mythos_module::symbols::Policies,
) -> &'a str {
    policies.get(&item.tag).map_or_else(
        || {
            project
                .symbols
                .iter()
                .find(|s| s.uri.as_deref() == Some(&item.tag))
                .map_or(item.tag.as_str(), |s| s.name.as_str())
        },
        |policy| policy.name.as_str(),
    )
}

// Freeze automatically published tag addresses so an HMI, historic record, event task
// or peer continues to use exactly the same wire key on the next build.
fn publication_paths(
    entry: &mut ProgramEntry,
    source: &str,
    tasks: &runtimes::TaskFile,
    project: &Project,
    policies: &mythos_module::symbols::Policies,
    change: &mut references::Resolver<'_>,
    new_name: &str,
) -> Result<BTreeMap<String, String>, Refusal> {
    derive_publications(entry, source, tasks, project)?;
    let runtime = runtimes::assignment(tasks, change.old).map(|(r, _)| r.id.as_str());
    let owner = runtime.unwrap_or(change.old);
    let new_owner = runtime.unwrap_or(new_name);
    let mut aliases = BTreeMap::new();
    for item in &entry.published {
        let old = format!("{owner}.{}.{}", change.old, item.variable);
        let new = format!("{new_owner}.{}.{}", new_name, item.variable);
        let previous = published_name(item, project, policies);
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

struct Snapshot {
    programs: Programs,
    tasks: runtimes::TaskFile,
    project: Project,
    sources: BTreeMap<String, String>,
    names: BTreeSet<String>,
    obj: pou::Identity,
    source: String,
}

fn snapshot(data: &Path, name: &str) -> Result<Snapshot, Refusal> {
    let programs = load(data)?;
    let tasks = runtimes::load(data)?;
    let project = read_project(data)?;
    if !project.problems.is_empty()
        || !project.unreadable_library.is_empty()
        || !project.unreadable_packages.is_empty()
    {
        return Err(conflict(
            "Repair unreadable data, packages or library sources before resolving references.",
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
        if obj.name.eq_ignore_ascii_case(name) {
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
            return Err(conflict(format!(
                "Check {path} before resolving references."
            )));
        }
        if obj.name.eq_ignore_ascii_case(name) {
            selected = Some((obj, path));
        }
        sources.insert(p.name.clone(), text);
    }
    let (obj, source) = selected.ok_or_else(|| error(404, "No project POU has this name."))?;
    Ok(Snapshot {
        programs,
        tasks,
        project,
        sources,
        names,
        obj,
        source,
    })
}

fn kind_name(kind: PouKind) -> &'static str {
    match kind {
        PouKind::Function => "function",
        PouKind::FunctionBlock => "function-block",
        PouKind::Program => "program",
    }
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
    let Snapshot {
        mut programs,
        mut tasks,
        mut project,
        sources,
        names,
        obj,
        source,
    } = snapshot(data, &req.name)?;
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
    let mut change = references::Resolver {
        old,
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
            new,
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
                if name.eq_ignore_ascii_case(old) {
                    name.clone_from(new);
                    assigned = true;
                } else if name.eq_ignore_ascii_case(new) {
                    return Err(conflict("A task already refers to the destination."));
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
        let updated = change.rewrite(text, own, path.ends_with(".xml"), new)?;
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
        let updated = change.rewrite(text, own, path.ends_with(".xml"), new)?;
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
    if let Some(layout) = folders::renamed(data, obj.kind == PouKind::Program, old, new)? {
        edits.insert("logic/folders.json".into(), layout);
    }
    serde_json::to_value(Plan {
        name: obj.name,
        new_name: req.new_name,
        kind: kind_name(obj.kind).into(),
        edits,
        source,
        destination,
        aliases,
    })
    .map_err(|e| error(500, e))
}
