//! MythOS CLI library definitions and commands.

pub mod channel;
pub mod service;

// The updater lives in `mythos-update`, shared with the server; its modules keep their paths here.
pub use mythos_update::{config, install, release, rollback, update, versions};

pub use clap::Parser;
use clap::Subcommand;
use config::{CliConfig, ReleaseChannel};
use std::path::PathBuf;

#[derive(Parser, Debug)]
#[command(
    name = "mythos",
    author = "Adrian Arya Putra & MythOS Team",
    version = env!("CARGO_PKG_VERSION"),
    about = "MythOS Multi-Channel Lifecycle Manager, Distribution Toolchain & Plugin Packager"
)]
pub struct Cli {
    /// Override default base storage directory (~/.mythos)
    #[arg(long, global = true)]
    pub mythos_dir: Option<PathBuf>,

    #[command(subcommand)]
    pub command: Commands,
}

#[derive(Subcommand, Debug)]
pub enum Commands {
    /// Inspect or switch release channels (release, rc, dev)
    Channel {
        #[command(subcommand)]
        action: Option<ChannelSubcommand>,
    },
    /// List installed versions, or with --remote the versions published on the release feed
    Versions {
        /// Query remote distribution catalog
        #[arg(long)]
        remote: bool,
    },
    /// Update local installation to latest or target version
    Update {
        /// Specific SemVer version to install
        #[arg(long)]
        version: Option<String>,
    },
    /// Make the previously current version current again (it is still installed)
    Rollback,
    /// Stay on one version: `update` without --version installs it instead of following the channel
    Pin {
        /// The version to stay on
        version: String,
    },
    /// Follow the channel again
    Unpin,
    /// Module packages (ADR-011): build one from a directory laid out as a package
    Module {
        #[command(subcommand)]
        action: ModuleCommands,
    },
    /// Run mythos-server as a service of this operating system, started at boot (ADR-012)
    Service {
        #[command(subcommand)]
        action: ServiceCommands,
    },
    /// The accounts of the server kept in a storage root: list them, or give one a new
    /// password when its own is lost
    Account {
        #[command(subcommand)]
        action: AccountCommands,
    },
}

/// Where the service is and what it runs; shared by its subcommands.
#[derive(clap::Args, Debug, Clone)]
pub struct ServiceTarget {
    /// The service's name, when several run on one machine
    #[arg(long, default_value = "mythos")]
    pub name: String,
    /// Install for the signed-in user instead of the whole machine (Linux, macOS)
    #[arg(long)]
    pub user: bool,
    /// The storage root of the server (default: the platform's, as mythos-server uses)
    #[arg(long)]
    pub storage: Option<PathBuf>,
}

#[derive(Subcommand, Debug, Clone)]
pub enum AccountCommands {
    /// The accounts kept there: username, role, and whether it is switched off
    List {
        /// The storage root of the server (default: MYTHOS_STORAGE_ROOT, else the platform's,
        /// as mythos-server takes its own)
        #[arg(long)]
        storage: Option<PathBuf>,
    },
    /// Give an account a new password, printed once. For whoever holds the storage: no
    /// password is asked for. It takes effect when the server next starts
    ResetPassword {
        /// The account's username
        username: String,
        /// The storage root of the server (default: MYTHOS_STORAGE_ROOT, else the platform's,
        /// as mythos-server takes its own)
        #[arg(long)]
        storage: Option<PathBuf>,
    },
}

#[derive(Subcommand, Debug, Clone)]
pub enum ServiceCommands {
    /// Install and start it
    Install {
        #[command(flatten)]
        target: ServiceTarget,
        /// The node's role: workstation, edge or server (default: as the node already says,
        /// or edge for a new one)
        #[arg(long)]
        role: Option<String>,
        /// The HTTP port (answered on this computer only, unless the node says otherwise)
        #[arg(long, default_value_t = 8080)]
        port: u16,
        /// The HTTPS port other computers use (default: the server's, 8443; 0 is any free one)
        #[arg(long)]
        https_port: Option<u16>,
        /// The mythos-server to run (default: the installation's current one)
        #[arg(long)]
        server: Option<PathBuf>,
        /// Print what would be written and run, and do nothing
        #[arg(long)]
        dry_run: bool,
    },
    /// Stop and remove it; its storage is kept
    Uninstall {
        #[command(flatten)]
        target: ServiceTarget,
        /// Print what would be removed and run, and do nothing
        #[arg(long)]
        dry_run: bool,
    },
    /// Ask the operating system how it is
    Status {
        #[command(flatten)]
        target: ServiceTarget,
    },
}

#[derive(Subcommand, Debug, Clone)]
pub enum ModuleCommands {
    /// Pack a directory holding module.json, bin/<target>/mythos-module-<name>[.exe] and an
    /// optional ui/ into a module package, with the checksum of every file
    Pack {
        /// The directory to pack
        dir: PathBuf,
        /// Where to write the package (default: <id>-<version>.zip in the current directory)
        #[arg(long)]
        out: Option<PathBuf>,
    },
}

#[derive(Subcommand, Debug, Clone)]
pub enum ChannelSubcommand {
    /// Switch active channel to release, rc, or dev
    Switch {
        /// Target channel (release, rc, dev)
        channel: String,
    },
}

fn home_dir() -> PathBuf {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
}

fn this_uid() -> Option<u32> {
    let out = std::process::Command::new("id").arg("-u").output().ok()?;
    String::from_utf8_lossy(&out.stdout).trim().parse().ok()
}

fn service_spec(target: &ServiceTarget, server: PathBuf, port: u16) -> service::ServiceSpec {
    service::ServiceSpec {
        name: target.name.clone(),
        server,
        storage: target
            .storage
            .clone()
            .unwrap_or_else(mythos_core::storage::default_projects_dir),
        port,
        https_port: None,
        user: target.user,
        home: home_dir(),
        uid: if target.user { this_uid() } else { None },
    }
}

/// The storage root an account command works on: the one named, else `MYTHOS_STORAGE_ROOT`
/// (`from_env`), else the platform's. The order `mythos-server` takes its own in.
fn account_root(named: Option<PathBuf>, from_env: Option<std::ffi::OsString>) -> PathBuf {
    named
        .or_else(|| from_env.filter(|v| !v.is_empty()).map(PathBuf::from))
        .unwrap_or_else(mythos_core::storage::default_projects_dir)
}

/// The system directory of the storage root `root`, and the accounts kept there. A root that
/// keeps none is said so, and nothing is made there: not the root, not an empty account file.
fn accounts_in(
    root: &std::path::Path,
) -> Result<(PathBuf, Vec<mythos_core::auth::UserView>), String> {
    let system = root.join(".mythos-system");
    match mythos_core::auth::accounts_kept(&system).map_err(|e| e.to_string())? {
        Some(users) if !users.is_empty() => Ok((system, users)),
        _ => Err(format!(
            "no accounts are kept in {}: the server run with this storage root has no account yet (name another root with --storage, or set MYTHOS_STORAGE_ROOT)",
            root.display()
        )),
    }
}

/// `mythos account …`. What it says is returned, for `execute_command` to print.
pub fn execute_account(action: AccountCommands) -> Result<String, String> {
    let from_env = std::env::var_os("MYTHOS_STORAGE_ROOT");
    match action {
        AccountCommands::List { storage } => {
            let (_, users) = accounts_in(&account_root(storage, from_env))?;
            Ok(users
                .iter()
                .map(|u| {
                    format!(
                        "{} ({}){}\n",
                        u.username,
                        u.role,
                        if u.disabled { ", switched off" } else { "" }
                    )
                })
                .collect())
        }
        AccountCommands::ResetPassword { username, storage } => {
            let root = account_root(storage, from_env);
            let (system, known) = accounts_in(&root)?;
            // As sign-in takes a username.
            let username = username.trim().to_ascii_lowercase();
            let Some(user) = known.iter().find(|u| u.username == username) else {
                let names: Vec<&str> = known.iter().map(|u| u.username.as_str()).collect();
                return Err(format!(
                    "there is no account '{username}' in {}; the accounts are: {}",
                    root.display(),
                    names.join(", ")
                ));
            };
            let password = mythos_core::auth::ask_password_reset(&system, &username)
                .map_err(|e| e.to_string())?;
            let off = if user.disabled {
                "\nThe account is switched off: it cannot sign in until an administrator switches it on."
            } else {
                ""
            };
            Ok(format!(
                "New password of '{username}': {password}\n\
                 It is shown this once and kept only as its hash; change it after signing in.\n\
                 It becomes the account's password when the server on {} next starts: restart \
                 the server now. Until then the server takes the old password. Two things \
                 take its place before that start: this command run again for the account \
                 (the newer password holds), and a password set for the account, or the \
                 account removed, in the workbench.{off}\n",
                root.display()
            ))
        }
    }
}

/// `mythos service …`
pub fn execute_service(
    action: ServiceCommands,
    mythos_dir: &std::path::Path,
) -> Result<(), Box<dyn std::error::Error>> {
    let os = service::Os::this();
    match action {
        ServiceCommands::Install {
            target,
            role,
            port,
            https_port,
            server,
            dry_run,
        } => {
            let role = role
                .map(|r| {
                    mythos_core::node::NodeRole::parse(&r).ok_or_else(|| {
                        format!("'{r}' is not a role; use workstation, edge or server")
                    })
                })
                .transpose()?;
            let server = server
                .or_else(|| service::default_server(mythos_dir))
                .ok_or("no mythos-server found: install MythOS first (`mythos update`), or name one with --server")?;
            let mut spec = service_spec(&target, server, port);
            spec.https_port = https_port;
            let plan = service::plan_install(os, &spec)?;
            let node_file = spec.storage.join(".mythos-system").join("node.json");
            if dry_run {
                print!("{}", service::describe(&plan));
                if let Some(role) = role {
                    println!("set role {} in {}", role.as_str(), node_file.display());
                }
                return Ok(());
            }
            // The role is the node's, kept with its storage: set it before the server starts.
            let storage = mythos_core::storage::ControllerStorage::new(&spec.storage)?;
            let node = mythos_core::node::Node::open(
                &storage.system_dir(),
                role.unwrap_or(mythos_core::node::NodeRole::Edge),
            )?;
            if let Some(role) = role {
                node.update(mythos_core::node::NodeChange {
                    role: Some(role.as_str().to_string()),
                    ..Default::default()
                })?;
            }
            let identity = node.identity();
            service::carry_out(&plan, true)?;
            println!(
                "Installed and started {}: node '{}' ({}), role {}.",
                spec.name,
                identity.name,
                identity.id,
                identity.role.as_str()
            );
            for note in &plan.notes {
                println!("{note}");
            }
        }
        ServiceCommands::Uninstall { target, dry_run } => {
            let spec = service_spec(&target, PathBuf::new(), 0);
            let plan = service::plan_uninstall(os, &spec)?;
            if dry_run {
                print!("{}", service::describe(&plan));
                return Ok(());
            }
            let failures = service::carry_out(&plan, false)?;
            for failure in &failures {
                eprintln!("{failure}");
            }
            println!("Removed {}.", spec.name);
            for note in &plan.notes {
                println!("{note}");
            }
        }
        ServiceCommands::Status { target } => {
            let spec = service_spec(&target, PathBuf::new(), 0);
            service::valid_name(&spec.name)?;
            let command = service::status_command(os, &spec);
            let status = std::process::Command::new(&command[0])
                .args(&command[1..])
                .status()?;
            if !status.success() {
                return Err(format!(
                    "`{}` says the service is not running or not installed",
                    command.join(" ")
                )
                .into());
            }
        }
    }
    Ok(())
}

pub async fn execute_command(
    command: Commands,
    mythos_dir: &std::path::Path,
) -> Result<(), Box<dyn std::error::Error>> {
    match command {
        Commands::Service { action } => execute_service(action, mythos_dir)?,
        Commands::Account { action } => print!("{}", execute_account(action)?),
        Commands::Channel { action } => match action {
            None => {
                let ch = channel::ChannelManager::get_channel(mythos_dir)?;
                println!("Active channel: {}", ch);
            }
            Some(ChannelSubcommand::Switch { channel }) => {
                let target: ReleaseChannel = channel.parse()?;
                let switched = channel::ChannelManager::switch_channel(mythos_dir, target)?;
                println!("Successfully switched to channel: {}", switched);
            }
        },
        Commands::Versions { remote } => {
            let config = CliConfig::load_from(mythos_dir)?;
            if remote {
                let feed = config.feed_url();
                let releases = versions::VersionManager::fetch_remote_versions(&feed)?;
                println!("Published versions ({feed}):");
                let following = release::on_channel(&releases, config.channel);
                if following.is_empty() {
                    println!("  (nothing on the {} channel)", config.channel);
                }
                for (i, r) in following.iter().enumerate() {
                    let latest = if i == 0 { " [latest]" } else { "" };
                    let platform = if r.bundle_for(release::TARGET).is_some() {
                        ""
                    } else {
                        " (no bundle for this platform)"
                    };
                    println!("  - {} ({}){latest}{platform}", r.version, r.channel);
                }
                println!(
                    "Channel: {}. This platform: {}.",
                    config.channel,
                    release::TARGET
                );
            } else {
                let local = versions::VersionManager::list_local_versions(mythos_dir);
                println!("Installed versions:");
                if local.is_empty() {
                    println!(
                        "  (none in {})",
                        install::versions_dir(mythos_dir).display()
                    );
                }
                let current = install::current_version(mythos_dir);
                for v in &local {
                    let marker = if current.as_deref() == Some(v.as_str()) {
                        " [current]"
                    } else {
                        ""
                    };
                    println!("  - {v}{marker}");
                }
            }
        }
        Commands::Update { version } => {
            let res = update::UpdateManager::update(mythos_dir, version)?;
            match &res.reported {
                Some(reported) => {
                    println!(
                        "Installed {} and made it current; it reports: {reported} ({:.0} ms)",
                        res.version, res.duration_ms
                    );
                    if !update::reports_release(reported, &res.version) {
                        println!(
                            "Warning: the installed mythos reports \"{reported}\", not release {}. \
                             The release was built from manifests that disagree with its tag.",
                            res.version
                        );
                    }
                }
                None => println!(
                    "{} was already installed; it is now current ({:.0} ms)",
                    res.version, res.duration_ms
                ),
            }
            println!(
                "Run it from {}",
                install::current_link(mythos_dir).join("bin").display()
            );
        }
        Commands::Pin { version } => {
            let parsed = semver::Version::parse(version.trim().trim_start_matches('v'))
                .map_err(|_| format!("'{version}' is not a version"))?;
            let mut config = CliConfig::load_from(mythos_dir)?;
            config.pinned_version = Some(parsed.to_string());
            config.save_to(mythos_dir)?;
            println!("Pinned to {parsed}: `mythos update` installs it until `mythos unpin`.");
        }
        Commands::Unpin => {
            let mut config = CliConfig::load_from(mythos_dir)?;
            config.pinned_version = None;
            config.save_to(mythos_dir)?;
            println!("Following the {} channel again.", config.channel);
        }
        Commands::Rollback => {
            let res = rollback::RollbackManager::rollback(mythos_dir)?;
            println!(
                "Rolled back from {} to {} in {:.0} ms",
                res.from_version, res.to_version, res.duration_ms
            );
        }
        Commands::Module { action } => match action {
            ModuleCommands::Pack { dir, out } => {
                let package = mythos_core::modules::pack(&dir)?;
                let manifest = mythos_core::modules::unpack(&package)
                    .map(|u| u.manifest)
                    .ok();
                let out = out.unwrap_or_else(|| {
                    let m = manifest.as_ref();
                    PathBuf::from(format!(
                        "{}-{}.zip",
                        m.map(|m| m.id.as_str()).unwrap_or("module"),
                        m.map(|m| m.version.as_str()).unwrap_or("0")
                    ))
                });
                std::fs::write(&out, &package)?;
                println!("Module package written to {}", out.display());
                if manifest.is_none() {
                    println!(
                        "Note: it has no executable for this platform ({}), so it cannot be installed here.",
                        mythos_core::modules::TARGET
                    );
                }
            }
        },
    }
    Ok(())
}

#[cfg(test)]
mod account_tests {
    use super::*;

    /// The root is taken in the order the server takes its own: named, the environment's,
    /// the platform's. An empty environment value names none.
    #[test]
    fn an_account_command_works_on_the_root_the_server_would_take() {
        let named = Some(PathBuf::from("/named"));
        let env = Some(std::ffi::OsString::from("/from-env"));
        assert_eq!(account_root(named, env.clone()), PathBuf::from("/named"));
        assert_eq!(account_root(None, env), PathBuf::from("/from-env"));
        let platform = mythos_core::storage::default_projects_dir();
        assert_eq!(account_root(None, None), platform);
        assert_eq!(
            account_root(None, Some(std::ffi::OsString::new())),
            platform
        );
    }
}
