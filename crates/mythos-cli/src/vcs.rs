//! The same reviewed operations as the workbench. No access token in argv.
use super::{call, Cli};
use clap::{Subcommand, ValueEnum};
use serde_json::{json, Value};

#[derive(Debug, Subcommand)]
pub(super) enum Auth {
    /// Authorize GitHub. The default is Device Flow. JSON clients can use auth poll.
    Login {
        /// Optional public ID. Defaults to MYTHOS_GITHUB_CLIENT_ID or FirmansyahCo MythOS.
        #[arg(long)]
        client_id: Option<String>,
        /// Use the callback configured on the host instead of a device code.
        #[arg(long, conflicts_with = "client_id")]
        browser: bool,
        /// Print the URL without opening a browser on this machine.
        #[arg(long)]
        no_browser: bool,
        /// Save or reuse this session's expiring token in the host OS credential store.
        #[arg(long)]
        remember: bool,
    },
    /// Check a pending login once. Respect the returned interval.
    Poll,
    /// Show the GitHub account for this controller session.
    Status,
    /// Forget the credentials held for this controller session.
    Logout {
        /// Also remove a saved login after a server restart.
        #[arg(long)]
        forget: bool,
    },
}

#[derive(Debug, Clone, Copy, ValueEnum)]
pub(super) enum Visibility {
    Private,
    Public,
}

#[derive(Debug, Subcommand)]
pub(super) enum Action {
    /// Enable a local Git repository for the plant, including its devices.
    Init { project: String },
    /// List saved changes, exclusions, repository binding and review revision.
    Status { project: String },
    /// List the latest 100 commits.
    Log {
        project: String,
        #[arg(long)]
        path: Option<String>,
    },
    /// Attribute each saved line to a commit. Null marks an uncommitted line.
    Blame {
        project: String,
        /// Repository-relative path from vcs status, including the project ID.
        path: String,
        #[arg(long)]
        reference: Option<String>,
    },
    /// Compare saved files to HEAD, a commit to its parent, or two revisions.
    Diff {
        project: String,
        #[arg(long)]
        path: Option<String>,
        #[arg(long)]
        reference: Option<String>,
        #[arg(long)]
        base: Option<String>,
    },
    /// Commit the saved files reviewed with vcs status.
    Commit {
        project: String,
        #[arg(short, long)]
        message: String,
        #[arg(long)]
        revision: String,
    },
    /// Restore a selected commit as an inactive copy. Repeat with --confirm REVISION.
    Restore {
        project: String,
        #[arg(long, default_value = "HEAD")]
        reference: String,
        #[arg(long = "as")]
        destination: String,
        #[arg(long)]
        confirm: Option<String>,
    },
    /// Sign in to GitHub without pasting a token.
    Auth {
        #[command(subcommand)]
        command: Auth,
    },
    /// List GitHub repositories the account can access.
    Repositories {
        #[arg(long, default_value_t = 1)]
        page: u16,
    },
    /// Push to a work branch and open a pull request against the bound branch.
    Request {
        project: String,
        #[arg(long)]
        branch: String,
        #[arg(long)]
        title: String,
        #[arg(long)]
        confirm: Option<String>,
        #[arg(long)]
        confirm_public: Option<String>,
    },
    /// Preview linking an existing GitHub repository. Repeat with --confirm REVISION.
    Link {
        project: String,
        repository: String,
        #[arg(long, default_value = "main")]
        branch: String,
        #[arg(long)]
        confirm: Option<String>,
    },
    /// Preview creation and first push. Confirm public sharing with --confirm-public OWNER/REPO.
    Publish {
        project: String,
        repository: String,
        #[arg(long, default_value = "main")]
        branch: String,
        #[arg(long, value_enum, default_value = "private")]
        visibility: Visibility,
        #[arg(long)]
        confirm: Option<String>,
        #[arg(long)]
        confirm_public: Option<String>,
    },
    /// Update the upstream revision without applying it.
    Fetch { project: String },
    /// Preview a non-forced push. Repeat with --confirm REVISION.
    Push {
        project: String,
        #[arg(long)]
        confirm: Option<String>,
        #[arg(long)]
        confirm_public: Option<String>,
    },
    /// Preview a fast-forward and inactive copy. The active project stays unchanged.
    Pull {
        project: String,
        #[arg(long = "as")]
        destination: String,
        #[arg(long)]
        confirm: Option<String>,
    },
    /// Remove this binding only. Repeat with --confirm REVISION.
    Unlink {
        project: String,
        #[arg(long)]
        confirm: Option<String>,
    },
}

impl Action {
    fn body(&self) -> Value {
        use Action::*;
        match self {
            Repositories { page } => json!({"action":"repositories","page":page}),
            Request {
                project,
                branch,
                title,
                confirm,
                confirm_public,
            } => {
                json!({"action":"request","project":project,"branch":branch,"title":title,"confirm":confirm,"confirm_public":confirm_public})
            }
            Init { project } => json!({"action":"init","project":project}),
            Status { project } => json!({"action":"status","project":project}),
            Log { project, path } => json!({"action":"log","project":project,"path":path}),
            Blame {
                project,
                path,
                reference,
            } => json!({"action":"blame","project":project,"path":path,"reference":reference}),
            Diff {
                project,
                reference,
                base,
                path,
            } => {
                json!({"action":"diff","project":project,"reference":reference,"base":base,"path":path})
            }
            Commit {
                project,
                revision,
                message,
            } => json!({"action":"commit","project":project,"message":message,"revision":revision}),
            Restore {
                project,
                reference,
                destination,
                confirm,
            } => {
                json!({"action":"restore","project":project,"reference":reference,"destination":destination,"confirm":confirm})
            }
            Auth { command } => match command {
                self::Auth::Login {
                    client_id,
                    browser,
                    remember,
                    ..
                } => {
                    let client_id = client_id.clone().or_else(|| {
                        std::env::var("MYTHOS_GITHUB_CLIENT_ID")
                            .ok()
                            .filter(|id| !id.trim().is_empty())
                    });
                    let flow = if *browser { "browser" } else { "device" };
                    json!({"action":"auth","command":"login","client_id":client_id,"flow":flow,"remember":remember})
                }
                self::Auth::Poll => json!({"action":"auth","command":"poll"}),
                self::Auth::Status => json!({"action":"auth","command":"status"}),
                self::Auth::Logout { forget } => {
                    json!({"action":"auth","command":"logout","remember":forget})
                }
            },
            Link {
                project,
                repository,
                branch,
                confirm,
            } => {
                json!({"action":"link","project":project,"repository":repository,"branch":branch,"confirm":confirm})
            }
            Publish {
                project,
                repository,
                branch,
                visibility,
                confirm,
                confirm_public,
            } => {
                let access = match visibility {
                    Visibility::Private => "private",
                    Visibility::Public => "public",
                };
                json!({"action":"publish","project":project,"repository":repository,"branch":branch,"visibility":access,"confirm":confirm,"confirm_public":confirm_public})
            }
            Push {
                project,
                confirm,
                confirm_public,
            } => {
                json!({"action":"push","project":project,"confirm":confirm,"confirm_public":confirm_public})
            }
            Fetch { project } => json!({"action":"fetch","project":project}),
            Pull {
                project,
                destination,
                confirm,
            } => {
                json!({"action":"pull","project":project,"destination":destination,"confirm":confirm})
            }
            Unlink { project, confirm } => {
                json!({"action":"unlink","project":project,"confirm":confirm})
            }
        }
    }

    pub(super) fn execute(&self, cli: &Cli) -> Result<Value, String> {
        if cli.node.is_some() {
            return Err("Version control requires a directly connected engineering host".into());
        }
        let post = |body| call(cli, "POST", "/api/v1/vcs", Some(body));
        let mut answer = post(self.body())?;
        let Self::Auth {
            command: Auth::Login { no_browser, .. },
        } = self
        else {
            return Ok(answer);
        };
        if !cli.json && answer["state"] == "pending" {
            let url = if answer["flow"] == "browser" {
                answer["authorization_uri"]
                    .as_str()
                    .filter(|url| mythos_core::auth::github_login_url(url))
                    .ok_or("Invalid GitHub authorization URL")?
            } else {
                let code = answer["user_code"]
                    .as_str()
                    .filter(|s| {
                        s.len() <= 32 && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
                    })
                    .ok_or("Invalid GitHub device code")?;
                eprintln!("Enter {code} on GitHub to approve your login.");
                "https://github.com/login/device"
            };
            if *no_browser || open::that_detached(url).is_err() {
                eprintln!("Open {url}");
            }
            eprintln!("Waiting for authorization…");
            while answer["state"] == "pending" {
                std::thread::sleep(std::time::Duration::from_secs(
                    answer["interval"].as_u64().unwrap_or(5).clamp(2, 900),
                ));
                answer = post(json!({"action":"auth","command":"poll"}))?;
            }
            if answer["state"] != "signed_in" {
                return Err("GitHub login expired or cancelled".into());
            }
        }
        Ok(answer)
    }
}

/// Render trusted formatting only. Source and Git identities can contain
/// terminal control characters even when the original file is valid UTF-8.
pub(super) fn print_blame(answer: &Value) -> Result<(), String> {
    fn printable(text: &str) -> String {
        text.chars()
            .map(|ch| {
                if ch.is_control() && ch != '\t' {
                    '�'
                } else {
                    ch
                }
            })
            .collect()
    }
    let source = answer["source"].as_str().ok_or("Missing blame source")?;
    let ids = answer["lines"].as_array().ok_or("Missing line history")?;
    if source.lines().count() != ids.len() {
        return Err("Incomplete line history".into());
    }
    for (index, (text, id)) in source.lines().zip(ids).enumerate() {
        let (short, author) = if id.is_null() {
            ("-", "Uncommitted")
        } else {
            let hash = id.as_str().ok_or("Invalid commit ID")?;
            (
                hash.get(..10).ok_or("Invalid commit ID")?,
                answer["commits"][hash]["author"]
                    .as_str()
                    .ok_or("Missing author")?,
            )
        };
        println!(
            "{:<10}  {:<22} {:>5}  {}",
            printable(short),
            printable(author),
            index + 1,
            printable(text)
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser;
    #[test]
    fn login_is_ready_without_a_client_id_and_only_opens_github() {
        let parse = |options: &[&str]| {
            let cli = Cli::try_parse_from(
                ["mythosctl", "vcs", "auth", "login"]
                    .into_iter()
                    .chain(options.iter().copied()),
            )
            .unwrap();
            let super::super::Command::Vcs { action } = cli.command else {
                panic!()
            };
            action.body()
        };
        assert_eq!(parse(&[])["flow"], "device");
        let web = parse(&["--browser", "--remember", "--no-browser"]);
        assert_eq!(web["flow"], "browser");
        assert_eq!(web["remember"], true);
        for value in [
            "https://github.com@other.invalid/login/device",
            "file:///secret",
            "https://github.com/login/oauth/authorize?client_id=x",
            "https://github.com/login/device?x=1",
        ] {
            assert!(!mythos_core::auth::github_login_url(value));
        }
    }

    #[test]
    fn private_default_and_explicit_public_confirmation() {
        let args = ["mythosctl", "vcs", "publish", "plant", "org/project"];
        let parse = |extra: &[&str]| {
            let cli =
                Cli::try_parse_from(args.iter().copied().chain(extra.iter().copied())).unwrap();
            let super::super::Command::Vcs { action } = cli.command else {
                panic!()
            };
            action.body()
        };
        assert_eq!(parse(&[])["visibility"], "private");
        assert!(parse(&[])["confirm"].is_null());
        let public = parse(&[
            "--visibility",
            "public",
            "--confirm",
            "review",
            "--confirm-public",
            "org/project",
        ]);
        assert_eq!(public["confirm_public"], "org/project");
        assert_eq!(public["visibility"], "public");
    }
}
