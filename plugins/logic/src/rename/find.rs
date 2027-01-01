//! Direct references in the saved project, independent of the running build.
//! Return locations only. Never send source text, a rename plan or draft edits.
use super::*;

pub(crate) fn find(data: &Path, name: &str) -> Result<Value, Refusal> {
    let Snapshot {
        mut programs,
        tasks,
        project,
        sources,
        obj,
        source,
        ..
    } = snapshot(data, name)?;
    // A type or package can shadow a declaration in older hand-edited projects.
    // In particular, Data gives a user type priority over an FB of the same name.
    if obj.kind != PouKind::Program
        && (is_project_type(&project, name)
            || mythos_logic_st::library::declares(&name.to_ascii_uppercase())
            || project
                .packages
                .iter()
                .any(|p| p.blocks().iter().any(|b| b.eq_ignore_ascii_case(name))))
    {
        return Err(conflict(format!(
            "Ambiguous project declaration '{}'.",
            obj.name
        )));
    }
    let mut resolver = references::Resolver {
        old: &obj.name,
        kind: obj.kind,
        paths: BTreeMap::new(),
    };
    let mut assignments = Vec::new();
    let mut blocks = Vec::new();
    match obj.kind {
        PouKind::Program => {
            for runtime in &tasks.runtimes {
                for task in &runtime.tasks {
                    if task.programs.iter().any(|p| p.eq_ignore_ascii_case(name)) {
                        assignments.push(json!({"runtime":runtime.id, "task":task.name}));
                    }
                }
            }
            let entry = programs
                .programs
                .iter_mut()
                .find(|e| e.name == obj.name)
                .expect("selected program");
            let policies = mythos_module::symbols::policies(
                data.parent()
                    .ok_or_else(|| conflict("Missing project directory."))?,
            )
            .map_err(conflict)?;
            derive_publications(entry, &sources[&obj.name], &tasks, &project)?;
            for item in &entry.published {
                let alias = published_name(item, &project, &policies);
                if project.symbols.iter().any(|s| {
                    s.uri.as_ref().is_some_and(|u| u != &item.tag)
                        && s.name.eq_ignore_ascii_case(alias)
                }) || resolver
                    .paths
                    .insert(alias.to_ascii_uppercase(), alias.into())
                    .is_some()
                {
                    return Err(conflict(format!("Ambiguous project symbol {alias}.")));
                }
            }
        }
        PouKind::FunctionBlock => {
            blocks.extend(
                project
                    .blocks
                    .iter()
                    .filter(|b| b.ty.eq_ignore_ascii_case(name))
                    .map(|b| &b.name),
            );
        }
        PouKind::Function | PouKind::Interface | PouKind::Globals => {}
    }

    let mut files = Vec::new();
    let mut inspect = |path: &str, text: &str| -> Result<(), Refusal> {
        let sites = resolver
            .sites(text, path.ends_with(".xml"))
            .map_err(|(code, body)| {
                error(
                    code,
                    format!(
                        "{path}: {}",
                        body["error"]
                            .as_str()
                            .unwrap_or("Cannot resolve references.")
                    ),
                )
            })?;
        if !sites.is_empty() {
            let caller = pou::read(text)?;
            files.push(json!({
                "name":caller.name, "kind":kind_name(caller.kind), "language":caller.language,
                "source":path, "sites":sites
            }));
        }
        Ok(())
    };
    for (path, text) in project.library.iter().chain(&project.library_tc6) {
        inspect(path, text)?;
    }
    for entry in &programs.programs {
        inspect(&path_of(entry), &sources[&entry.name])?;
    }

    Ok(json!({
        "name":obj.name, "kind":kind_name(obj.kind), "language":obj.language, "source":source,
        "files":files, "tasks":assignments, "blocks":blocks
    }))
}
