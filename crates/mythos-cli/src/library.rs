//! Project organization and checked library packages on the pinned controller.
use super::{call, Cli};
use base64::{engine::general_purpose::STANDARD, Engine};
use clap::Subcommand;
use serde_json::{json, Value};
use std::{
    fs::File,
    io::{Read, Write},
    path::{Path, PathBuf},
};

#[derive(Debug, Subcommand)]
pub(super) enum Folders {
    /// Show folders, placement keys and saved objects. Empty destination means root.
    List {
        #[arg(long,value_parser=["program","function","function-block","interface","gvl","source","type","block"])]
        kind: Option<String>,
    },
    /// Create one path under an existing parent.
    Create { path: String },
    /// Move or rename a complete subtree. Include the new name in the destination.
    Move { path: String, destination: String },
    /// Move an existing object by key, for example library:Pump or program:Main.
    Place { object: String, destination: String },
    /// Remove an empty folder.
    Remove { path: String },
}

impl Folders {
    pub(super) fn execute(
        &self,
        cli: &Cli,
        path: &str,
        revision: &Option<String>,
    ) -> Result<Value, String> {
        let mut cmd = match self {
            Self::List { kind } => {
                let mut tree = call(cli, "GET", path, None)?;
                if let Some(kind) = kind {
                    tree["objects"]
                        .as_array_mut()
                        .ok_or("missing objects")?
                        .retain(|o| o["kind"] == *kind);
                }
                return Ok(tree);
            }
            Self::Create { path } => json!({"action":"create","path":path}),
            Self::Move { path, destination } => {
                json!({"action":"move","path":path,"destination":destination})
            }
            Self::Place {
                object,
                destination,
            } => json!({"action":"place","object":object,"destination":destination}),
            Self::Remove { path } => json!({"action":"remove","path":path}),
        };
        cmd["revision"] = match revision {
            Some(revision) => json!(revision),
            None => call(cli, "GET", path, None)?["revision"].take(),
        };
        call(cli, "POST", path, Some(cmd))
    }
}

#[derive(Debug, Subcommand)]
pub(super) enum Library {
    /// Check all saved declarations including interfaces, GVLs and implementations.
    Validate,
    /// Read a saved ST or graphical library declaration.
    Source { name: String },
    /// Update a saved declaration from a local file, keeping the name and kind.
    Update {
        name: String,
        file: PathBuf,
        #[arg(long,default_value="st",value_parser=["st","ld","fbd","sfc"])]
        language: String,
    },
    /// Show installed packages and their pinned versions.
    List,
    /// Read the manifest, dependencies, blocks and source files.
    Show { id: String },
    /// Validate a zip and its compatibility without installing.
    Check { file: PathBuf },
    /// Install the checked zip without replacing another version.
    Install { file: PathBuf },
    /// Remove an unused package from this project.
    Remove {
        id: String,
        #[arg(long)]
        yes: bool,
    },
    /// Compile-check and export reusable FC/FB sources from a project folder.
    Export {
        folder: String,
        #[arg(long)]
        id: String,
        #[arg(long)]
        name: String,
        #[arg(long)]
        version: String,
        #[arg(long)]
        license: String,
        /// Optional dotted namespace. Call exported blocks as Plant.Motion.Start.
        #[arg(long)]
        namespace: Option<String>,
        /// Installed package ID. Repeat for multiple dependencies.
        #[arg(long)]
        depend: Vec<String>,
        /// Omit to preview the manifest and the excluded objects.
        #[arg(long)]
        out: Option<PathBuf>,
        /// Allow a mixed folder export that omits programs and Data objects.
        #[arg(long)]
        allow_excluded: bool,
    },
}

pub(super) fn import(
    cli: &Cli,
    root: &str,
    file: &Path,
    folder: Option<&str>,
) -> Result<Value, String> {
    let source = std::fs::read_to_string(file).map_err(|e| format!("{}: {e}", file.display()))?;
    let path = format!("{root}/folders");
    if let Some(folder) = folder.filter(|s| !s.is_empty()) {
        let tree = call(cli, "GET", &path, None)?;
        if !tree["folders"]
            .as_array()
            .is_some_and(|folders| folders.iter().any(|s| s == folder))
        {
            return Err(format!("Folder '{folder}' does not exist."));
        }
    }
    let mut result = call(
        cli,
        "POST",
        &format!("{root}/pous"),
        Some(json!({"source":source})),
    )?;
    if let Some(destination) = folder {
        let name = result["name"]
            .as_str()
            .ok_or("Missing imported POU name.")?;
        let kind = match result["kind"].as_str() {
            Some("program") => "program",
            Some("function" | "function-block" | "interface" | "gvl") => "library",
            _ => return Err("Unknown imported POU kind.".into()),
        };
        let object = format!("{kind}:{name}");
        Folders::Place {
            object: object.clone(),
            destination: destination.into(),
        }
        .execute(cli, &path, &None)
        .map_err(|why| {
            format!("{object} was saved but placement failed. Use folders place to retry. {why}")
        })?;
        result["folder"] = json!(destination);
    }
    Ok(result)
}

fn upload(file: &Path) -> Result<Value, String> {
    let mut bytes = vec![];
    File::open(file)
        .and_then(|f| {
            f.take(mythos_logic_package::MAX_PACKAGE_BYTES as u64 + 1)
                .read_to_end(&mut bytes)
        })
        .map_err(|e| format!("{}: {e}", file.display()))?;
    mythos_logic_package::read(&bytes)?;
    Ok(json!({"file":STANDARD.encode(bytes),"file_name":file.file_name().and_then(|n|n.to_str())}))
}

impl Library {
    pub(super) fn execute(&self, cli: &Cli, root: &str) -> Result<Value, String> {
        let path = format!("{root}/packages");
        match self {
            Self::Validate => call(
                cli,
                "POST",
                &format!("{root}/library/check"),
                Some(json!({})),
            ),
            Self::Source { name } | Self::Update { name, .. } => {
                if let Some(why) = mythos_logic_package::source_name_problem(name) {
                    return Err(why);
                }
                let url = format!("{root}/library/{name}");
                if let Self::Update { file, language, .. } = self {
                    let source = std::fs::read_to_string(file).map_err(|e| e.to_string())?;
                    let draft = json!({"name":name,"source":source,"language":language});
                    let check = call(cli, "POST", &format!("{root}/library/check"), Some(draft))?;
                    if check["ok"] != true {
                        return Err(format!(
                            "Declaration check failed: {}",
                            check["diagnostics"]
                        ));
                    }
                    call(cli, "GET", &url, None)?;
                    call(
                        cli,
                        "PUT",
                        &url,
                        Some(json!({"source":source,"language":language})),
                    )
                } else {
                    call(cli, "GET", &url, None)
                }
            }
            Self::List => call(cli, "GET", &path, None),
            Self::Show { id } | Self::Remove { id, .. } => {
                if let Some(why) = mythos_logic_package::id_problem(id) {
                    return Err(why);
                }
                let method = match self {
                    Self::Remove { yes: false, .. } => {
                        return Err("confirm package removal with --yes".into())
                    }
                    Self::Remove { .. } => "DELETE",
                    _ => "GET",
                };
                call(cli, method, &format!("{path}/{id}"), None)
            }
            Self::Check { file } => {
                call(cli, "POST", &format!("{path}/check"), Some(upload(file)?))
            }
            Self::Install { file } => call(cli, "POST", &path, Some(upload(file)?)),
            Self::Export {
                folder,
                id,
                name,
                version,
                license,
                namespace,
                depend,
                out,
                allow_excluded,
            } => {
                let mut result = call(
                    cli,
                    "POST",
                    &format!("{root}/folders/export"),
                    Some(json!({
                        "path":folder,"id":id,"name":name,"version":version,"license":license,"depends":depend,"namespace":namespace.as_deref().unwrap_or("")
                    })),
                )?;
                let encoded = result
                    .as_object_mut()
                    .and_then(|o| o.remove("file"))
                    .ok_or("Missing library archive")?;
                let bytes = STANDARD
                    .decode(encoded.as_str().ok_or("Invalid archive")?)
                    .map_err(|e| e.to_string())?;
                let archive = mythos_logic_package::read(&bytes)?;
                if result["sha256"] != archive.sha256()
                    || archive.manifest().id != *id
                    || archive.manifest().version != *version
                    || result["package"] != json!(archive.manifest())
                {
                    return Err("Export did not match the requested library.".into());
                }
                if let Some(out) = out {
                    if !allow_excluded
                        && !result["excluded"]
                            .as_array()
                            .ok_or("Missing exclusions")?
                            .is_empty()
                    {
                        return Err(format!(
                            "Excluded objects: {}. Review and retry with --allow-excluded.",
                            result["excluded"]
                        ));
                    }
                    let mut file =
                        File::create_new(out).map_err(|e| format!("{}: {e}", out.display()))?;
                    if let Err(e) = file.write_all(&bytes).and_then(|_| file.sync_all()) {
                        drop(file);
                        let _ = std::fs::remove_file(out);
                        return Err(e.to_string());
                    }
                    result["file"] = json!(out);
                }
                Ok(result)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser;
    #[test]
    fn project_commands_guard_target_and_removal() {
        for args in [
            vec!["folders", "p", "move", "Line", "A/B"],
            vec!["folders", "p", "place", "program:Main", ""],
            vec!["library", "p", "install", "file.zip"],
            vec![
                "library",
                "p",
                "export",
                "Line",
                "--id",
                "org.line",
                "--name",
                "Line",
                "--version",
                "1.0.0",
                "--license",
                "MIT",
            ],
        ] {
            let cli = Cli::try_parse_from(["mythosctl", "--node", "other"].into_iter().chain(args))
                .unwrap();
            assert!(super::super::online(&cli)
                .unwrap_err()
                .contains("directly connected"));
        }
        let cli =
            Cli::try_parse_from(["mythosctl", "library", "plant", "remove", "org.line"]).unwrap();
        assert!(super::super::online(&cli).unwrap_err().contains("--yes"));
    }
}
