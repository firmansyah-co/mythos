//! Use files for private recovery material. Never put a key in argv or stdout.
use super::{call, Cli};
use clap::{Subcommand, ValueEnum};
use serde_json::{json, Value};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
};

#[derive(Clone, Copy, Debug, ValueEnum)]
pub(super) enum Mode {
    /// Keep the encrypted archive here.
    Local,
    /// Also require a copy on one assigned remote node.
    Replicated,
    /// Also require copies on all assigned remote nodes.
    Mirror,
    /// Also require copies on every --peer.
    Custom,
}

#[derive(Debug, Subcommand)]
pub(super) enum GitAction {
    /// Inspect a saved project at a commit and report XML safety plus a GitHub commit link.
    Inspect {
        #[arg(long)]
        repo: PathBuf,
        project: String,
        #[arg(long)]
        reference: Option<String>,
    },
    /// Compare a commit with its tracked working files, or --base with that commit.
    Diff {
        #[arg(long)]
        repo: PathBuf,
        project: String,
        #[arg(long)]
        reference: Option<String>,
        #[arg(long)]
        base: Option<String>,
        /// Include bounded before/after XML documents for diagram comparison.
        #[arg(long)]
        include_xml: bool,
    },
    /// Cache one ref from a configured GitHub remote. Returns fetched/SHA.
    Fetch {
        #[arg(long)]
        repo: PathBuf,
        reference: String,
        #[arg(long)]
        remote: Option<String>,
    },
    /// Preview a Git restore. Repeat with --confirm REVISION to create an inactive copy.
    Restore {
        #[arg(long)]
        repo: PathBuf,
        project: String,
        #[arg(long)]
        reference: Option<String>,
        #[arg(long = "as")]
        destination: String,
        #[arg(long)]
        confirm: Option<String>,
    },
}

#[derive(Debug, Subcommand)]
pub(super) enum Action {
    /// Generate a kit. Keep the new file offline and separate from the archives.
    Key {
        #[arg(long)]
        out: PathBuf,
    },
    /// Show the project's public key id and backup policy.
    Policy { project: String },
    /// Set a public recipient using a kit generated on this controller.
    Configure {
        project: String,
        #[arg(long)]
        key: PathBuf,
        #[arg(long, value_enum, default_value = "replicated")]
        mode: Mode,
        #[arg(long)]
        peer: Vec<String>,
        /// Require a complete backup before single or whole-plant downloads.
        #[arg(long)]
        before_deploy: bool,
    },
    /// Remove the policy. Existing archives remain available.
    Disable {
        project: String,
        #[arg(long, required = true)]
        yes: bool,
    },
    /// Back up the saved plant and verify replica receipts.
    Backup { project: String },
    /// List local archives or those on a paired node.
    List {
        #[arg(long)]
        from: Option<String>,
    },
    /// Save an encrypted archive to a new file.
    Export {
        id: String,
        #[arg(long)]
        from: Option<String>,
        #[arg(long)]
        out: PathBuf,
    },
    /// Preview an inactive restore. Repeat with --confirm REVISION to apply.
    Restore {
        #[arg(long, conflicts_with = "file", required_unless_present = "file")]
        id: Option<String>,
        #[arg(long, requires = "id")]
        from: Option<String>,
        #[arg(long)]
        file: Option<PathBuf>,
        #[arg(long)]
        key: PathBuf,
        #[arg(long = "as")]
        destination: String,
        /// Extract this device as a standalone project on the connected node.
        #[arg(long)]
        device: Option<String>,
        #[arg(long, value_name = "REVISION")]
        confirm: Option<String>,
    },
    /// Inspect, diff, fetch or recover a project from a local Git/GitHub worktree.
    Git {
        #[command(subcommand)]
        action: GitAction,
    },
    /// Delete one local archive only.
    Remove {
        id: String,
        #[arg(long, required = true)]
        yes: bool,
    },
}

fn load(path: &Path, max: u64) -> Result<Value, String> {
    use std::io::Read;
    let mut bytes = Vec::new();
    fs::File::open(path)
        .and_then(|file| file.take(max + 1).read_to_end(&mut bytes))
        .map_err(|e| format!("{}: {e}", path.display()))?;
    if bytes.len() as u64 > max {
        return Err("Recovery file too large".into());
    }
    serde_json::from_slice(&bytes).map_err(|_| "Invalid recovery file".into())
}

fn save(out: &Path, value: &Value) -> Result<Value, String> {
    let mut options = fs::OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .open(out)
        .map_err(|e| format!("{}: {e}", out.display()))?;
    file.write_all(value.to_string().as_bytes())
        .and_then(|()| file.sync_all())
        .map_err(|e| format!("{}: {e}", out.display()))?;
    Ok(json!({"saved":out}))
}

impl Action {
    pub(super) fn execute(&self, cli: &Cli) -> Result<Value, String> {
        if cli.node.is_some() {
            return Err(
                "Connect directly to the destination. Use --from to read paired archives".into(),
            );
        }
        if let Self::Git { action } = self {
            let post = |body| call(cli, "POST", "/api/v1/recovery/git", Some(body));
            let body = match action {
                GitAction::Inspect {
                    repo,
                    project,
                    reference,
                } => {
                    json!({"action":"inspect","repo":repo,"project":project,"reference":reference})
                }
                GitAction::Diff {
                    repo,
                    project,
                    reference,
                    base,
                    include_xml,
                } => {
                    json!({"action":"diff","repo":repo,"project":project,"reference":reference,"base":base,"include_xml":include_xml})
                }
                GitAction::Fetch {
                    repo,
                    reference,
                    remote,
                } => json!({"action":"fetch","repo":repo,"reference":reference,"remote":remote}),
                GitAction::Restore {
                    repo,
                    project,
                    reference,
                    destination,
                    confirm,
                } => {
                    json!({"action":"restore","repo":repo,"project":project,"reference":reference,"destination":destination,"revision":confirm,"confirm":confirm.is_some()})
                }
            };
            return post(body);
        }
        let post = |body| call(cli, "POST", "/api/v1/recovery", Some(body));
        let body = match self {
            Self::Key { out } => return save(out, &post(json!({"action":"key"}))?),
            Self::Policy { project } => json!({"action":"policy","project":project}),
            Self::Configure {
                project,
                key,
                mode,
                peer,
                before_deploy,
            } => {
                let kit = load(key, 16384)?;
                let public = &kit["public"];
                if !kit["identity"].is_string() {
                    return Err("Choose a recovery kit".into());
                }
                let mode = mode.to_possible_value().ok_or("Unknown recovery mode")?;
                json!({
                    "action": "configure", "project": project,
                    "policy": {
                        "public": {"recipient": public["recipient"], "signer": public["signer"]},
                        "mode": mode.get_name(), "peers": peer, "before_deploy": before_deploy,
                    }
                })
            }
            Self::Disable { project, yes } => {
                json!({"action":"disable","project":project,"confirm":yes})
            }
            Self::Backup { project } => json!({"action":"backup","project":project}),
            Self::List { from } => json!({"action":"list","from":from}),
            Self::Export { id, from, out } => {
                return save(out, &post(json!({"action":"export","id":id,"from":from}))?)
            }
            Self::Remove { id, yes } => json!({"action":"remove","id":id,"confirm":yes}),
            Self::Git { .. } => unreachable!("Git recovery handled above"),
            Self::Restore {
                id,
                file,
                from,
                key,
                destination,
                device,
                confirm,
            } => {
                let archive = file
                    .as_ref()
                    .map(|p| load(p, 60 * 1024 * 1024))
                    .transpose()?;
                json!({
                    "action": "restore", "id": id, "archive": archive, "from": from,
                    "key": load(key, 16384)?, "destination": destination, "device": device,
                    "revision": confirm, "confirm": confirm.is_some(),
                })
            }
        };
        let value = post(body)?;
        if matches!(self, Self::Backup { .. }) && value["complete"] != true {
            return Err(format!(
                "Backup replication incomplete. Local archive retained: {value}"
            ));
        }
        Ok(value)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser;

    #[test]
    fn recovery_requires_one_source_and_explicit_deletion() {
        let parse =
            |args: &[&str]| Cli::try_parse_from(["mythosctl", "recovery"].iter().chain(args));
        assert!(parse(&["restore", "--as", "new", "--key", "kit"]).is_err());
        assert!(parse(&[
            "restore", "--as", "new", "--key", "kit", "--id", "a", "--file", "archive"
        ])
        .is_err());
        assert!(
            parse(&["restore", "--as", "new", "--key", "kit", "--from", "peer", "--id", "a"])
                .is_ok()
        );
        assert!(parse(&["remove", "archive"]).is_err());
        assert!(parse(&["disable", "project"]).is_err());
        assert!(parse(&["git", "inspect", "--repo", ".", "line"]).is_ok());
        assert!(parse(&["git", "restore", "--repo", ".", "line", "--as", "copy"]).is_ok());
    }

    #[test]
    fn recovery_outputs_are_private_and_never_overwrite_a_kit() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("kit.json");
        let secret = json!({"identity":"offline"});
        let report = save(&file, &secret).unwrap();
        assert!(!report.to_string().contains("offline"));
        assert!(save(&file, &json!({})).is_err());
        assert_eq!(load(&file, 16384).unwrap(), secret);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(&file).unwrap().permissions().mode() & 0o077, 0);
        }
    }
}
