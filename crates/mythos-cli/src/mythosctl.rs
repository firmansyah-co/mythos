//! Headless deployment command surface shared with the Deployment Center.

use clap::{Parser, Subcommand};
use mythos_update::config::CliConfig;
use mythos_update::profile::{activate_profile_modules, install_profile_bundle};
use serde_json::json;
use std::path::PathBuf;
use std::process::ExitCode;

#[derive(Debug, Parser)]
#[command(
    name = "mythosctl",
    version = env!("CARGO_PKG_VERSION"),
    about = "Deploy and inspect MythOS product profiles on a target"
)]
struct Cli {
    /// Installation root of the target. Defaults to the current MythOS home.
    #[arg(long, global = true)]
    target_dir: Option<PathBuf>,
    /// Emit one stable JSON object instead of human-readable output.
    #[arg(long, global = true)]
    json: bool,
    #[command(subcommand)]
    command: Command,
}

#[derive(Debug, Subcommand)]
enum Command {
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

fn run(cli: Cli) -> Result<(), Box<dyn std::error::Error>> {
    let target_dir = cli.target_dir.unwrap_or_else(default_target_dir);
    match cli.command {
        Command::Deploy {
            profile,
            source,
            sha256,
            target,
            no_activate,
        } => {
            let result = install_profile_bundle(
                &target_dir,
                &profile,
                target.as_deref(),
                &source,
                &sha256,
                !no_activate,
            )?;
            let activation = if no_activate {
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
                            "status": if no_activate { "skipped" } else { "activated" },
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
    }
    Ok(())
}

fn main() -> ExitCode {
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
