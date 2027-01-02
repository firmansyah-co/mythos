//! Headless deployment and online runtime controls for the MythOS workbench.

mod embedded;
mod hmi;
mod library;
mod recovery;
mod vcs;

use clap::{Parser, Subcommand};
use mythos_update::config::CliConfig;
use mythos_update::profile::{activate_profile_modules, install_profile_bundle};
use serde_json::{json, Value};
use std::net::ToSocketAddrs;
use std::path::PathBuf;
use std::process::ExitCode;

#[derive(Debug, Parser)]
#[command(
    name = "mythosctl",
    version = env!("CARGO_PKG_VERSION"),
    about = "Deploy MythOS profiles and operate controller runtimes"
)]
struct Cli {
    /// Installation root of the target. Defaults to the current MythOS home.
    #[arg(long, global = true)]
    target_dir: Option<PathBuf>,
    /// Emit one stable JSON object instead of human-readable output.
    #[arg(long, global = true)]
    json: bool,
    /// Controller HTTPS host:port. Set MYTHOS_TOKEN to its access token.
    #[arg(long, global = true)]
    controller: Option<String>,
    /// Verified controller SHA-256 certificate fingerprint (or MYTHOS_FINGERPRINT).
    #[arg(long, global = true)]
    fingerprint: Option<String>,
    /// Manage this paired node through the controller.
    #[arg(long, global = true)]
    node: Option<String>,
    #[command(subcommand)]
    command: Command,
}

#[derive(Debug, Subcommand)]
enum Command {
    /// Track saved plant versions and synchronize a reviewed GitHub repository.
    Vcs {
        #[command(subcommand)]
        action: vcs::Action,
    },
    /// Back up saved plant projects or restore a verified, inactive copy.
    Recovery {
        #[command(subcommand)]
        action: recovery::Action,
    },
    /// Organize saved POUs and Data objects without changing source files.
    Folders {
        project: String,
        /// Apply only to the layout returned by a previous list.
        #[arg(long)]
        revision: Option<String>,
        #[command(subcommand)]
        action: library::Folders,
    },
    /// Manage reusable project libraries.
    Library {
        project: String,
        #[command(subcommand)]
        action: library::Library,
    },
    /// Create one PLC object from its declaration. The input file name is ignored.
    ImportPou {
        project: String,
        file: PathBuf,
        /// Place the saved POU in an existing project folder.
        #[arg(long)]
        folder: Option<String>,
    },
    /// Read an LD/SFC graph and diagnostics, or preview an offline edit.
    Diagram {
        project: String,
        name: String,
        /// JSON file containing revision and operations. Does not save by default.
        #[arg(long)]
        edit: Option<PathBuf>,
        /// Save exactly the reviewed candidate using its preview token.
        #[arg(long, requires = "edit")]
        apply: Option<String>,
    },
    /// Find direct references to a saved PRG, FC or FB in the project.
    FindReferences { project: String, name: String },
    /// Rename a PRG, FC or FB with its project references. Does not deploy.
    RenamePou {
        project: String,
        name: String,
        new_name: String,
        /// List the affected files and revision without writing.
        #[arg(long)]
        preview: bool,
        /// Apply only the plan reviewed with --preview.
        #[arg(long)]
        revision: Option<String>,
    },
    /// List saved HMI screens and compile read-only portable screen files.
    Hmi {
        project: String,
        #[command(subcommand)]
        action: hmi::Action,
    },
    /// Test signed Logic programs in two host slots. No device or field I/O is accessed.
    Embedded {
        project: String,
        #[arg(value_parser = ["rp2040", "esp32"])]
        target: String,
        #[command(subcommand)]
        action: embedded::Action,
    },
    /// List loaded logic runtimes, tasks, scan metrics, forces and output confirmations.
    Runtimes,
    /// Operate a loaded PLC runtime on the connected controller. See runtimes for its project and ID.
    Runtime {
        project: String,
        id: String,
        #[command(subcommand)]
        action: RuntimeAction,
    },
    /// Find declarations, owners, types, permissions and cross references.
    Symbols {
        project: String,
        #[arg(long)]
        search: Option<String>,
    },
    /// Set the display name and sharing policy of an immutable local tag key.
    ConfigureSymbol {
        project: String,
        uri: String,
        #[arg(long)]
        name: String,
        #[arg(long,value_parser=["public","runtime"])]
        scope: String,
        #[arg(long)]
        consumer: Vec<String>,
    },
    /// Import a public symbol into another plant device for read-only access.
    LinkSymbol {
        project: String,
        uri: String,
        #[arg(long)]
        from: String,
        #[arg(long)]
        to: String,
        #[arg(long)]
        name: String,
    },
    /// Remove a read-only import from the receiver project.
    UnlinkSymbol { project: String, route: String },
    /// Browse the controller's global tag catalog and live link states.
    Tags,
    /// Read trusted runtime artifact keys and the signed-only activation policy.
    ArtifactSecurity,
    /// Generate a producer keypair. The private key is returned once in the response.
    ArtifactKeyGenerate { key_id: String },
    /// Add an existing Ed25519 public key to the controller trust store.
    ArtifactKeyAdd {
        key_id: String,
        #[arg(long)]
        public_key_b64: String,
    },
    /// Revoke or restore a trusted producer key.
    ArtifactKeyRevoke {
        key_id: String,
        #[arg(long, action = clap::ArgAction::Set, default_value_t = true)]
        revoked: bool,
    },
    /// Remove a trusted producer key.
    ArtifactKeyRemove { key_id: String },
    /// Enable or disable signed-only runtime activation.
    ArtifactPolicy {
        #[arg(long, action = clap::ArgAction::Set)]
        require_signatures: bool,
    },
    /// Sign every program in a project's runtimes configuration with a PKCS#8 key file.
    SignRuntimes {
        project: String,
        #[arg(long)]
        key_id: String,
        #[arg(long)]
        private_key: PathBuf,
        #[arg(long)]
        artifact_revision: u64,
        #[arg(long)]
        revision: Option<String>,
        #[arg(long)]
        cold: bool,
        #[arg(long)]
        load: Option<String>,
    },
    /// Read a project's OPC UA export rules.
    TagExports { project: String },
    /// Configure one local public tag. Set access to off to remove its rule.
    ShareTag {
        project: String,
        uri: String,
        #[arg(long, value_parser=["R","W","RW","off"])]
        access: String,
        #[arg(long)]
        interval_ms: Option<u64>,
        #[arg(long, value_parser=["cyclic","on_change","on_demand"], default_value="cyclic")]
        mode: String,
    },
    /// Connect two assigned managed runtimes as mutual viewers.
    ConnectRuntimes {
        project: String,
        #[arg(long)]
        logic: String,
        #[arg(long)]
        hmi: String,
        #[arg(long)]
        yes: bool,
    },
    /// Read live mDNS candidates, paired nodes, and controller inventory.
    Discover,
    /// Read installed versions, processes and HTTPS health.
    Status,
    /// Generate a one-use pairing code here. Grant admin for remote deployment.
    PairCode {
        #[arg(long, default_value="viewer", value_parser=["viewer","operator","engineer","admin"])]
        role: String,
    },
    /// Verify a peer certificate and pair. Read its one-use code from stdin.
    Pair {
        #[arg(long)]
        address: String,
        #[arg(long)]
        peer_fingerprint: String,
        #[arg(long, default_value="viewer", value_parser=["viewer","operator","engineer","admin"])]
        grant: String,
        #[arg(long)]
        call_home: bool,
    },
    /// Revoke a pairing.
    Unpair { id: String },
    /// Install or update a stopped runtime on this controller or --node.
    #[command(visible_alias = "update")]
    Install {
        #[arg(long)]
        profile: String,
        #[arg(long)]
        source: String,
        #[arg(long)]
        sha256: String,
    },
    /// Start a runtime. The first start returns its one-time administrator setup code.
    Start { profile: String },
    /// Stop a runtime with normal server shutdown.
    Stop { profile: String },
    /// Stop, then start the same runtime and check its HTTPS health.
    Restart { profile: String },
    /// Select the previous version of a stopped runtime.
    Rollback { profile: String },
    /// Remove a stopped runtime's packages. Its projects and accounts are retained.
    Uninstall {
        profile: String,
        #[arg(long)]
        yes: bool,
    },
    /// Verify and deploy one profile archive to the target installation root.
    Deploy {
        /// Product profile id from profile.json, such as logic-runtime or hmi-runtime.
        #[arg(long)]
        profile: String,
        /// A local path, file:// URL, or HTTP(S) URL for the profile archive.
        #[arg(long)]
        source: String,
        /// SHA-256 checksum of the complete profile archive.
        #[arg(long)]
        sha256: String,
        /// Rust target triple carried by profile.json. Defaults to this host target.
        #[arg(long)]
        target: Option<String>,
        /// Verify and install without changing the profile's current link.
        #[arg(long)]
        no_activate: bool,
    },
}

#[derive(Debug, Subcommand)]
enum RuntimeAction {
    /// Enter RUN. A warm restart preserves RETAIN values and can change field outputs.
    Run,
    /// Request STOP and the configured safe output values.
    Stop,
    /// Restart even if running. Resets all variables including RETAIN and releases forces.
    ColdStart {
        #[arg(long)]
        yes: bool,
    },
    /// Read a single scan image for the named variables, including freshness metadata.
    Watch {
        #[arg(required = true, num_args = 1..)]
        variables: Vec<String>,
    },
    /// Inspect one page of loaded variables, runtime status and task metrics.
    Monitor {
        #[arg(long, default_value = "")]
        filter: String,
        #[arg(long, default_value_t = 0)]
        offset: usize,
        #[arg(long,default_value_t=32,value_parser=clap::value_parser!(u8).range(1..=64))]
        limit: u8,
    },
    /// Hold a variable at a JSON number or boolean. This can change field outputs.
    Force {
        variable: String,
        #[arg(allow_negative_numbers = true)]
        value: String,
        #[arg(long)]
        yes: bool,
    },
    /// Release one forced variable or explicitly release all forces.
    Release {
        #[arg(required_unless_present = "all", conflicts_with = "all")]
        variable: Option<String>,
        #[arg(long)]
        all: bool,
        #[arg(long)]
        yes: bool,
    },
}

impl RuntimeAction {
    fn request(&self, project: &str, id: &str) -> Result<(String, Option<Value>), String> {
        if !mythos_core::storage::is_valid_project_id(project)
            || !mythos_core::runtimes::is_valid_runtime_id(id)
        {
            return Err("provide a valid project and runtime ID from mythosctl runtimes".into());
        }
        let (verb, body) = match self {
            Self::Run => ("run", None),
            Self::Stop => ("stop", None),
            Self::ColdStart { yes: false } => {
                return Err("confirm resetting all variables including RETAIN with --yes".into())
            }
            Self::ColdStart { yes: true } => ("cold-start", None),
            Self::Monitor {
                filter,
                offset,
                limit,
            } => (
                "watch",
                Some(json!({"monitor":{"filter":filter,"offset":offset,"limit":limit}})),
            ),
            Self::Watch { variables } => {
                let limit = mythos_core::runtimes::WATCH_LIMIT;
                if variables.len() > limit {
                    return Err(format!("watch at most {limit} variables"));
                }
                ("watch", Some(json!({"variables":variables})))
            }
            Self::Force { yes: false, .. } | Self::Release { yes: false, .. } => {
                return Err("confirm the force change with --yes".into());
            }
            Self::Force {
                variable, value, ..
            } => {
                let value = serde_json::from_str::<Value>(value)
                    .ok()
                    .filter(|v| v.is_boolean() || v.is_number())
                    .ok_or("force requires a JSON number or boolean")?;
                ("force", Some(json!({"variable":variable,"value":value})))
            }
            Self::Release { variable, all, .. } => {
                let body = match (variable, all) {
                    (Some(name), false) => json!({"variable":name}),
                    (None, true) => json!({}),
                    _ => return Err("name one variable or use --all".into()),
                };
                ("release", Some(body))
            }
        };
        Ok((
            format!("/api/v1/runtimes/{id}/{verb}?project_id={project}"),
            body,
        ))
    }
}

fn default_target_dir() -> PathBuf {
    CliConfig::default_mythos_dir()
}

fn print_error(json_output: bool, error: &dyn std::error::Error) {
    if json_output {
        println!("{}", json!({"status": "error", "error": error.to_string()}));
    } else {
        eprintln!("Deployment failed: {error}");
    }
}

fn call(cli: &Cli, method: &str, path: &str, body: Option<Value>) -> Result<Value, String> {
    let address = cli
        .controller
        .as_deref()
        .unwrap_or("127.0.0.1:8443")
        .to_socket_addrs()
        .map_err(|e| e.to_string())?
        .next()
        .ok_or("cannot resolve controller")?;
    let pin: String = cli
        .fingerprint
        .clone()
        .or_else(|| std::env::var("MYTHOS_FINGERPRINT").ok())
        .ok_or(
            "provide the trusted controller certificate with --fingerprint or MYTHOS_FINGERPRINT",
        )?
        .split_whitespace()
        .collect();
    if pin.len() != 64 || !pin.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("expected a SHA-256 certificate fingerprint".into());
    }
    let token = std::env::var("MYTHOS_TOKEN")
        .map_err(|_| "set MYTHOS_TOKEN to the controller access token")?;
    if token.is_empty() || !token.bytes().all(|b| b.is_ascii_graphic()) {
        return Err("invalid controller token".into());
    }
    let answer =
        mythos_core::tls::request_pinned(address, &pin, method, path, Some(&token), body.as_ref())?;
    if !(200..300).contains(&answer.status) {
        return Err(format!("HTTP {}: {}", answer.status, answer.body));
    }
    Ok(answer.body)
}

fn online(cli: &Cli) -> Result<Value, String> {
    if cli.target_dir.is_some() {
        return Err("--target-dir is only valid for offline deploy".into());
    }
    let project_route = |id: &str, suffix: &str| -> Result<String, String> {
        if cli.node.is_some() || !mythos_core::storage::is_valid_project_id(id) {
            return Err("provide a valid project on the directly connected controller".into());
        }
        Ok(format!("/api/v1/projects/{id}/{suffix}"))
    };
    let peer = "/api/v1/deployment/peer";
    match &cli.command {
        Command::Recovery { action } => return action.execute(cli),
        Command::Vcs { action } => return action.execute(cli),
        Command::Folders {
            project,
            revision,
            action,
        } => return action.execute(cli, &project_route(project, "logic/folders")?, revision),
        Command::Library { project, action } => {
            return action.execute(cli, &project_route(project, "logic")?)
        }
        Command::FindReferences { project, name } | Command::Diagram { project, name, .. } => {
            if name.len() > 64
                || !name.as_bytes().first().is_some_and(u8::is_ascii_alphabetic)
                || !name.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_')
            {
                return Err("provide a valid POU name".into());
            }
            if let Command::Diagram { edit, apply, .. } = &cli.command {
                let path = project_route(project, &format!("logic/programs/{name}/diagram"))?;
                let Some(file) = edit else {
                    return call(cli, "GET", &path, None);
                };
                let mut body: Value =
                    serde_json::from_slice(&std::fs::read(file).map_err(|e| e.to_string())?)
                        .map_err(|e| e.to_string())?;
                if !body.is_object() || body.get("apply").is_some() {
                    return Err(
                        "Supply a diagram edit object without apply. Only --apply may save.".into(),
                    );
                }
                if let Some(token) = apply {
                    body["apply"] = json!(token)
                }
                let result = call(cli, "POST", &path, Some(body))?;
                if result["saved"] != apply.is_some() {
                    return Err("Unexpected diagram save status.".into());
                }
                return Ok(result);
            }
            let path = project_route(project, &format!("logic/pous/{name}/references"))?;
            return call(cli, "GET", &path, None);
        }
        Command::RenamePou {
            project,
            name,
            new_name,
            preview,
            revision,
        } => {
            let path = project_route(project, "logic/pous/rename")?;
            let result = call(
                cli,
                "POST",
                &path,
                Some(json!({
                    "name":name, "new_name":new_name, "preview":preview, "revision":revision
                })),
            )?;
            if result["applied"] != !preview {
                return Err("The controller did not confirm this rename operation.".into());
            }
            return Ok(result);
        }
        Command::ImportPou {
            project,
            file,
            folder,
        } => {
            return library::import(
                cli,
                &project_route(project, "logic")?,
                file,
                folder.as_deref(),
            );
        }
        Command::Hmi { project, action } => {
            let path = project_route(project, "hmi/screens")?;
            return action.execute(cli, project, &path);
        }
        Command::Embedded {
            project,
            target,
            action,
        } => {
            let path = project_route(project, &format!("embedded/{target}"))?;
            return action.execute(cli, &path, target);
        }
        Command::Runtimes | Command::Runtime { .. } if cli.node.is_some() => {
            return Err("connect directly to the controller that runs the program".into());
        }
        Command::Runtimes => return call(cli, "GET", "/api/v1/runtimes", None),
        Command::Runtime {
            project,
            id,
            action,
        } => {
            let (path, body) = action.request(project, id)?;
            return call(cli, "POST", &path, body);
        }
        Command::Symbols { project, search } => {
            let mut data = call(cli, "GET", &project_route(project, "symbols")?, None)?;
            if let (Some(search), Some(items)) = (search, data["symbols"].as_array_mut()) {
                let needle = search.to_ascii_lowercase();
                items.retain(|r| r.to_string().to_ascii_lowercase().contains(&needle));
            }
            return Ok(data);
        }
        Command::ConfigureSymbol {
            project,
            uri,
            name,
            scope,
            consumer,
        } => {
            return call(
                cli,
                "PUT",
                &project_route(project, "symbols")?,
                Some(
                    json!({"operation":"configure","uri":uri,"name":name,"scope":scope,"consumers":consumer}),
                ),
            )
        }
        Command::LinkSymbol {
            project,
            uri,
            from,
            to,
            name,
        } => {
            return call(
                cli,
                "PUT",
                &project_route(project, "symbols")?,
                Some(json!({"operation":"link","uri":uri,"from":from,"to":to,"name":name})),
            )
        }
        Command::UnlinkSymbol { project, route } => {
            return call(
                cli,
                "PUT",
                &project_route(project, "symbols")?,
                Some(json!({"operation":"unlink","route":route})),
            )
        }
        Command::Tags => {
            if cli.node.is_some() {
                return Err("use --controller for the tag owner".into());
            }
            return call(cli, "GET", "/api/v1/global-tags", None);
        }
        Command::ArtifactSecurity => {
            return call(cli, "GET", "/api/v1/system/artifact-security", None);
        }
        Command::ArtifactKeyGenerate { key_id } => {
            return call(
                cli,
                "POST",
                "/api/v1/system/artifact-security",
                Some(json!({"operation":"generate_key", "key_id":key_id})),
            );
        }
        Command::ArtifactKeyAdd {
            key_id,
            public_key_b64,
        } => {
            return call(
                cli,
                "POST",
                "/api/v1/system/artifact-security",
                Some(
                    json!({"operation":"add_key", "key_id":key_id, "public_key_b64":public_key_b64}),
                ),
            );
        }
        Command::ArtifactKeyRevoke { key_id, revoked } => {
            return call(
                cli,
                "POST",
                "/api/v1/system/artifact-security",
                Some(json!({"operation":"revoke_key", "key_id":key_id, "revoked":revoked})),
            );
        }
        Command::ArtifactKeyRemove { key_id } => {
            return call(
                cli,
                "POST",
                "/api/v1/system/artifact-security",
                Some(json!({"operation":"remove_key", "key_id":key_id})),
            );
        }
        Command::ArtifactPolicy { require_signatures } => {
            return call(
                cli,
                "POST",
                "/api/v1/system/artifact-security",
                Some(json!({"operation":"set_policy", "require_signatures":require_signatures})),
            );
        }
        Command::SignRuntimes {
            project,
            key_id,
            private_key,
            artifact_revision,
            revision,
            cold,
            load,
        } => {
            let private_key_pkcs8_b64 = std::fs::read_to_string(private_key)
                .map_err(|error| format!("cannot read private key file: {error}"))?
                .trim()
                .to_string();
            return call(
                cli,
                "POST",
                &project_route(project, "runtimes/sign")?,
                Some(json!({
                    "key_id": key_id,
                    "private_key_pkcs8_b64": private_key_pkcs8_b64,
                    "artifact_revision": artifact_revision,
                    "revision": revision,
                    "start": if *cold { Some("cold") } else { None::<&str> },
                    "load": load,
                })),
            );
        }
        Command::TagExports { project } => {
            return call(cli, "GET", &project_route(project, "tag-exports")?, None)
        }
        Command::ShareTag {
            project,
            uri,
            access,
            interval_ms,
            mode,
        } => {
            return call(
                cli,
                "PUT",
                &project_route(project, "tag-exports")?,
                Some(json!({"uri":uri,"access":access,"interval_ms":interval_ms,"mode":mode})),
            )
        }
        Command::ConnectRuntimes {
            project,
            logic,
            hmi,
            yes,
        } => {
            if !yes {
                return Err("confirm mutual viewer pairing with --yes".into());
            }
            return call(
                cli,
                "POST",
                &project_route(project, "plant/connect")?,
                Some(json!({"logic":logic,"hmi":hmi,"confirm":true})),
            );
        }
        Command::Status | Command::Discover => {
            return match &cli.node {
                Some(id) => call(
                    cli,
                    "POST",
                    peer,
                    Some(json!({"target":id,"action":"status"})),
                ),
                None => call(cli, "GET", "/api/v1/deployment/discovery", None),
            }
        }
        Command::PairCode { .. } | Command::Pair { .. } | Command::Unpair { .. }
            if cli.node.is_some() =>
        {
            return Err("pairing operations apply directly to --controller".into())
        }
        Command::PairCode { role } => {
            return call(
                cli,
                "POST",
                "/api/v1/pairing/code",
                Some(json!({"role":role})),
            )
        }
        Command::Pair {
            address,
            peer_fingerprint,
            grant,
            call_home,
        } => {
            let mut code = String::new();
            std::io::stdin()
                .read_line(&mut code)
                .map_err(|e| e.to_string())?;
            return call(
                cli,
                "POST",
                "/api/v1/pairings",
                Some(
                    json!({"address":address, "fingerprint":peer_fingerprint, "code":code.trim(), "grant":grant, "call_home":call_home}),
                ),
            );
        }
        Command::Unpair { id } => {
            if id.is_empty()
                || !id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
            {
                return Err("invalid node id".into());
            }
            return call(cli, "DELETE", &format!("/api/v1/pairings/{id}"), None);
        }
        Command::Uninstall { yes: false, .. } => {
            return Err("confirm package removal with --yes".into())
        }
        _ => {}
    }
    let target = match &cli.node {
        Some(id) => id.clone(),
        None => call(cli, "GET", "/api/v1/node", None)?["id"]
            .as_str()
            .ok_or("missing controller identity")?
            .to_owned(),
    };
    let mut body = json!({"target":target});
    let (action, profile) = match &cli.command {
        Command::Start { profile } => ("start", profile),
        Command::Stop { profile } => ("stop", profile),
        Command::Restart { profile } => ("restart", profile),
        Command::Rollback { profile } => ("rollback", profile),
        Command::Uninstall { profile, .. } => ("uninstall", profile),
        Command::Install {
            profile,
            source,
            sha256,
        } => {
            body["source"] = json!(source);
            body["sha256"] = json!(sha256);
            ("install", profile)
        }
        _ => return Err("unknown action".into()),
    };
    body["profile"] = json!(profile);
    if action != "install" || cli.node.is_some() {
        body["action"] = json!(action);
    }
    let path = if cli.node.is_some() {
        peer
    } else if action == "install" {
        "/api/v1/deployment/install"
    } else {
        "/api/v1/deployment/runtime"
    };
    call(cli, "POST", path, Some(body))
}

fn run(cli: Cli) -> Result<(), Box<dyn std::error::Error>> {
    if !matches!(cli.command, Command::Deploy { .. }) {
        let answer = online(&cli)?;
        if cli.json {
            println!("{answer}");
        } else if matches!(
            cli.command,
            Command::Vcs {
                action: vcs::Action::Blame { .. }
            }
        ) {
            vcs::print_blame(&answer)?;
        } else {
            println!("{}", serde_json::to_string_pretty(&answer)?);
        }
        return Ok(());
    }
    if cli.node.is_some() || cli.controller.is_some() || cli.fingerprint.is_some() {
        return Err("deploy is offline. Use install to target a controller or paired node".into());
    }
    let target_dir = cli.target_dir.unwrap_or_else(default_target_dir);
    if let Command::Deploy {
        profile,
        source,
        sha256,
        target,
        no_activate,
    } = cli.command
    {
        let result = install_profile_bundle(
            &target_dir,
            &profile,
            target.as_deref(),
            &source,
            &sha256,
            !no_activate,
        )?;
        let runtime = mythos_update::profile::is_runtime(&profile);
        let activation = if no_activate || runtime {
            mythos_update::profile::ProfileActivationResult {
                modules: Vec::new(),
                module_uis: Vec::new(),
            }
        } else {
            activate_profile_modules(&target_dir, &result)?
        };
        if cli.json {
            println!(
                "{}",
                serde_json::to_string(&json!({
                    "status": "installed",
                    "profile": result.profile,
                    "version": result.version,
                    "target": result.target,
                    "directory": result.directory,
                    "current": result.current,
                    "components": result.components,
                    "module_activation": {
                        "status": if no_activate { "skipped" } else if runtime { "on_start" } else { "activated" },
                        "activated": activation.modules,
                        "module_uis": activation.module_uis,
                    },
                }))?
            );
        } else {
            println!(
                "Installed {} {} for {} in {}.",
                result.profile,
                result.version,
                result.target,
                result.directory.display()
            );
            if result.current {
                println!("The profile is now current for this target.");
            } else {
                println!("The profile was verified without changing the current profile.");
            }
            if activation.modules.is_empty() && activation.module_uis.is_empty() {
                println!("No module components were activated.");
            } else {
                println!(
                    "Activated module components: {} and module UIs: {}.",
                    activation.modules.join(", "),
                    activation.module_uis.join(", ")
                );
            }
        }
    }
    Ok(())
}

// The nested clap derive exceeds a 1 MiB main stack in unoptimised builds.
// Give parsing and dispatch the same stack budget on all supported hosts.
fn main() -> ExitCode {
    match std::thread::Builder::new()
        .stack_size(8 * 1024 * 1024)
        .spawn(dispatch)
    {
        Ok(thread) => thread.join().unwrap_or(ExitCode::FAILURE),
        Err(error) => {
            eprintln!("Cannot start mythosctl: {error}");
            ExitCode::FAILURE
        }
    }
}

fn dispatch() -> ExitCode {
    let cli = Cli::parse();
    let json_output = cli.json;
    match run(cli) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            print_error(json_output, error.as_ref());
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn diagram_edits_require_explicit_apply_and_direct_scope() {
        let command = |args: &[&str]| {
            Cli::try_parse_from(
                ["mythosctl", "diagram", "Plant", "Main"]
                    .into_iter()
                    .chain(args.iter().copied()),
            )
        };
        assert!(command(&["--apply", "token"]).is_err());
        let cli = command(&["--edit", "ops.json", "--apply", "token"]).unwrap();
        assert!(matches!(cli.command,Command::Diagram{apply:Some(t),..} if t=="token"));
        let mut cli = command(&[]).unwrap();
        cli.node = Some("peer".into());
        assert!(online(&cli).unwrap_err().contains("directly connected"));
        let cli = Cli::try_parse_from(["mythosctl", "diagram", "Plant", "../Main"]).unwrap();
        assert!(online(&cli).unwrap_err().contains("POU name"));
    }

    #[test]
    fn find_references_is_scoped_to_a_direct_project_and_one_identifier() {
        let command = |project, name| {
            Cli::try_parse_from(["mythosctl", "--json", "find-references", project, name]).unwrap()
        };
        let mut cli = command("Plant", "Pump_1");
        assert!(cli.json);
        assert!(
            matches!(&cli.command, Command::FindReferences { project, name } if project == "Plant" && name == "Pump_1")
        );
        cli.node = Some("other".into());
        assert!(online(&cli).unwrap_err().contains("directly connected"));
        assert!(online(&command("../Plant", "Pump"))
            .unwrap_err()
            .contains("valid project"));
        for invalid in ["../x", "Pump?x", "bad%2fpath", "0bad", ""] {
            assert!(online(&command("Plant", invalid))
                .unwrap_err()
                .contains("POU name"));
        }
    }

    #[test]
    fn pou_import_takes_only_a_direct_project_and_source_file() {
        let cli = Cli::try_parse_from(["mythosctl", "import-pou", "plant", "input.st"]).unwrap();
        assert!(
            matches!(cli.command, Command::ImportPou { project, file, folder: None } if project == "plant" && file == std::path::Path::new("input.st"))
        );
        let mut cli =
            Cli::try_parse_from(["mythosctl", "import-pou", "plant", "input.st"]).unwrap();
        cli.node = Some("remote".into());
        assert!(online(&cli).unwrap_err().contains("directly connected"));
        assert!(
            Cli::try_parse_from(["mythosctl", "import-pou", "plant", "input.st", "OtherName"])
                .is_err()
        );
    }

    fn runtime_request(args: &[&str]) -> Result<(String, Option<Value>), String> {
        let cli = Cli::try_parse_from(
            ["mythosctl", "runtime", "Plant_A", "Line-1"]
                .into_iter()
                .chain(args.iter().copied()),
        )
        .map_err(|error| error.to_string())?;
        let Command::Runtime {
            project,
            id,
            action,
        } = cli.command
        else {
            unreachable!()
        };
        action.request(&project, &id)
    }

    #[test]
    fn plc_commands_always_name_the_project_and_preserve_typed_values() {
        for (args, verb, body) in [
            (vec!["run"], "run", None),
            (vec!["stop"], "stop", None),
            (vec!["cold-start", "--yes"], "cold-start", None),
            (
                vec!["watch", "A.n", "B.x[2]"],
                "watch",
                Some(json!({"variables":["A.n","B.x[2]"]})),
            ),
            (
                vec!["force", "A.n", "-3", "--yes"],
                "force",
                Some(json!({"variable":"A.n","value":-3})),
            ),
            (
                vec!["force", "A.x", "false", "--yes"],
                "force",
                Some(json!({"variable":"A.x","value":false})),
            ),
            (
                vec!["release", "A.n", "--yes"],
                "release",
                Some(json!({"variable":"A.n"})),
            ),
            (
                vec!["release", "--all", "--yes"],
                "release",
                Some(json!({})),
            ),
        ] {
            assert_eq!(
                runtime_request(&args).unwrap(),
                (
                    format!("/api/v1/runtimes/Line-1/{verb}?project_id=Plant_A"),
                    body
                )
            );
        }
    }

    #[test]
    fn ambiguous_or_unconfirmed_runtime_controls_are_rejected_before_dispatch() {
        for args in [
            vec!["cold-start"],
            vec!["watch"],
            vec!["force", "x", "1"],
            vec!["force", "x", "null", "--yes"],
            vec!["release", "--yes"],
            vec!["release", "x", "--all", "--yes"],
            vec!["release", "--all"],
        ] {
            assert!(runtime_request(&args).is_err(), "{args:?}");
        }
        assert!(RuntimeAction::Run.request("P&extra=1", "line").is_err());
        assert!(RuntimeAction::Stop.request("P", "../line").is_err());
        let cli = Cli::try_parse_from([
            "mythosctl",
            "--node",
            "remote",
            "runtime",
            "P",
            "line",
            "run",
        ])
        .unwrap();
        assert!(online(&cli).unwrap_err().contains("directly"));
    }
}
