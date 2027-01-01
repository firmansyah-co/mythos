//! A publication is a reviewed, non-forced push. GitHub owns visibility.
//! Binding an existing repository never changes its settings.
use super::*;

pub(super) trait Provider {
    fn login(&self) -> &str;
    fn api(&self, path: &str, body: Option<Value>) -> Result<Value>;
    fn transport(&self, git: &Git, args: &[&str]) -> Result<Vec<u8>>;
}

impl Provider for github::Client {
    fn login(&self) -> &str {
        &self.login
    }
    fn api(&self, path: &str, body: Option<Value>) -> Result<Value> {
        self.api(path, body)
    }
    fn transport(&self, git: &Git, args: &[&str]) -> Result<Vec<u8>> {
        self.git(git, args)
    }
}

fn target(repository: &str, branch: &str) -> Result<()> {
    let (owner, name) = repository.split_once('/').context("Use owner/repository")?;
    for part in [owner, name] {
        ensure!(
            !part.is_empty()
                && part.len() <= 100
                && !part.starts_with(['.', '-'])
                && !part.ends_with(['.', ' '])
                && part
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c)),
            "Use a plain GitHub owner and repository name"
        );
    }
    ensure!(
        !name.to_ascii_lowercase().ends_with(".git"),
        "Omit the .git suffix"
    );
    ensure!(branch != "HEAD", "Choose a branch name other than HEAD");
    source::valid_ref(branch)
}

fn descriptor(data: Value, repo: &str, branch: &str) -> Result<Binding> {
    let actual = data["full_name"]
        .as_str()
        .context("Missing GitHub repository name")?;
    ensure!(
        actual.eq_ignore_ascii_case(repo),
        "GitHub repository name changed. Review the binding"
    );
    let visibility = match (data["visibility"].as_str(), data["private"].as_bool()) {
        (Some("public"), Some(false)) => Visibility::Public,
        (Some("private"), Some(true)) => Visibility::Private,
        _ => bail!("Unsupported or unknown GitHub visibility"),
    };
    Ok(Binding {
        id: data["id"]
            .as_u64()
            .context("Missing GitHub repository ID")?,
        repository: actual.into(),
        branch: branch.into(),
        visibility,
        remote_head: None,
        last_sync: None,
    })
}

fn url(binding: &Binding) -> String {
    format!("https://github.com/{}.git", binding.repository)
}
fn branch(binding: &Binding) -> String {
    format!("refs/heads/{}", binding.branch)
}

impl Repo {
    fn save_binding(&mut self, binding: Option<Binding>) -> Result<()> {
        atomic_write_private(
            &self.dir.join("binding.json"),
            &serde_json::to_vec(&binding)?,
        )?;
        self.binding = binding;
        Ok(())
    }

    pub(super) fn unlink(&mut self, confirm: Option<&str>) -> Result<Value> {
        let binding = self.binding.as_ref().context("No linked repository")?;
        let revision = vault::hash(serde_json::to_vec(&(
            "unlink",
            &self.project,
            binding,
            &self.head,
        ))?);
        if let Some(review) = confirm {
            ensure!(review == revision, "Binding changed. Review unlink again");
            self.save_binding(None)?;
            return Ok(json!({"unlinked":true}));
        }
        Ok(json!({"revision":revision,"binding":binding}))
    }

    fn upstream(&self, provider: &dyn Provider, binding: &Binding) -> Result<Option<String>> {
        let reference = branch(binding);
        let output = provider.transport(
            &self.git,
            &["ls-remote", "--refs", "--", &url(binding), &reference],
        )?;
        let line = std::str::from_utf8(&output)?.trim();
        if line.is_empty() {
            return Ok(None);
        }
        let (id, name) = line.split_once('\t').context("Missing remote ref")?;
        ensure!(
            source::oid(id) && name == reference,
            "Unexpected GitHub ref"
        );
        Ok(Some(id.into()))
    }

    fn refresh(&self, provider: &dyn Provider, mut binding: Binding) -> Result<Binding> {
        target(&binding.repository, &binding.branch)?;
        let data = provider.api(&format!("repos/{}", binding.repository), None)?;
        let fresh = descriptor(data, &binding.repository, &binding.branch)?;
        ensure!(
            fresh.id == binding.id && fresh.visibility == binding.visibility,
            "Repository identity or visibility changed. Unlink and review the target again"
        );
        binding.remote_head = self.upstream(provider, &binding)?;
        if let Some(head) = &binding.remote_head {
            provider.transport(
                &self.git,
                &[
                    "fetch",
                    "--no-tags",
                    "--no-recurse-submodules",
                    "--no-auto-maintenance",
                    "--",
                    &url(&binding),
                    &branch(&binding),
                ],
            )?;
            let receipt = fs::read_to_string(self.git.dir.path().join("FETCH_HEAD"))?;
            ensure!(
                receipt.split_once('\t').map(|p| p.0) == Some(head),
                "Remote changed during fetch. Fetch again"
            );
            self.text(&["cat-file", "-e", &format!("{head}^{{commit}}")])?;
        }
        Ok(binding)
    }

    fn review(&self, op: &str, provider: &dyn Provider, b: &Binding) -> Result<Value> {
        let revision = vault::hash(serde_json::to_vec(&(
            op,
            provider.login(),
            &self.project,
            &self.head,
            b,
        ))?);
        let mut paths: Vec<String> = Vec::new();
        let mut commits = Vec::new();
        let mut historical_paths = std::collections::BTreeSet::new();
        if matches!(op, "publish" | "push") {
            let head = self
                .head
                .as_deref()
                .context("Commit the project locally first")?;
            let mut args = vec!["rev-list", "--max-count=501", head];
            if let Some(upstream) = b.remote_head.as_deref() {
                self.text(&["merge-base", "--is-ancestor", upstream, head])
                    .context("The remote branch is ahead or has diverged. Fetch and compare before publishing")?;
                args.extend(["--not", upstream]);
            } else {
                ensure!(
                    b.last_sync.is_none(),
                    "The remote branch was deleted. Review the binding again"
                );
            }
            let outgoing = self.text(&args)?;
            for id in outgoing.lines() {
                ensure!(
                    source::oid(id) && self.dir.join("reviewed").join(id).is_file(),
                    "An outgoing revision was not checked by MythOS. Review its origin first"
                );
                commits.push(id.to_string());
            }
            ensure!(
                commits.len() <= 500,
                "Publish at most 500 new revisions at a time"
            );
            paths = self.files(Some(head))?.into_keys().collect();
            // A public push also exposes deleted files from earlier commits.
            // Use NUL-delimited paths, including both sides of renames.
            let mut log = vec![
                "log",
                "--format=",
                "--no-renames",
                "--name-only",
                "-z",
                head,
            ];
            if let Some(upstream) = b.remote_head.as_deref() {
                log.extend(["--not", upstream]);
            }
            let output = self.git.read(&log, vec![], 4 * 1024 * 1024)?;
            for name in std::str::from_utf8(&output)?
                .split('\0')
                .filter(|s| !s.is_empty())
            {
                if paths.binary_search_by(|p| p.as_str().cmp(name)).is_err() {
                    historical_paths.insert(name.to_string());
                }
            }
        }
        Ok(
            json!({"revision":revision,"binding":b,"head":self.head,"paths":paths,
            "outgoing":commits,"historical_paths":historical_paths,"login":provider.login(),"project":self.project}),
        )
    }

    fn push(&mut self, provider: &dyn Provider, mut b: Binding) -> Result<Value> {
        let head = self.head.as_deref().context("No local commit")?;
        if b.remote_head.as_deref() != Some(head) {
            let spec = format!("{head}:{}", branch(&b));
            let remote = url(&b);
            let args = [
                "push",
                "--porcelain",
                "--no-follow-tags",
                "--",
                &remote,
                &spec,
            ];
            provider.transport(&self.git, &args).context(
                "Push refused. Local history and binding retained. Check branch policy and fetch before retrying"
            )?;
        }
        ensure!(
            self.upstream(provider, &b)?.as_deref() == Some(head),
            "GitHub did not confirm the selected commit. Fetch again"
        );
        b.remote_head = self.head.clone();
        b.last_sync = self.head.clone();
        self.save_binding(Some(b))?;
        Ok(json!({"pushed":true,"head":self.head,"binding":self.binding}))
    }

    pub(super) fn remote(
        &mut self,
        storage: &ControllerStorage,
        provider: &dyn Provider,
        action: Action,
    ) -> Result<Value> {
        use Action::*;
        let bound = || {
            self.binding
                .clone()
                .context("Link or publish this project first")
        };
        let (op, b, confirm, public) = match action {
            Publish {
                repository,
                branch,
                visibility,
                confirm,
                confirm_public,
                ..
            } => {
                ensure!(self.binding.is_none(), "This project is already linked");
                target(&repository, &branch)?;
                (
                    "publish",
                    Binding {
                        id: 0,
                        repository,
                        branch,
                        visibility,
                        remote_head: None,
                        last_sync: None,
                    },
                    confirm,
                    confirm_public,
                )
            }
            Link {
                repository,
                branch,
                confirm,
                ..
            } => {
                ensure!(
                    self.binding.is_none(),
                    "Unlink the current repository first"
                );
                target(&repository, &branch)?;
                let b = descriptor(
                    provider.api(&format!("repos/{repository}"), None)?,
                    &repository,
                    &branch,
                )?;
                let b = self.refresh(provider, b)?;
                if b.remote_head.is_some() {
                    self.files(b.remote_head.as_deref()).context(
                        "The target branch must contain a MythOS plant matching this project ID",
                    )?;
                }
                ("link", b, confirm, None)
            }
            Fetch { .. } => {
                let b = self.refresh(provider, bound()?)?;
                self.save_binding(Some(b))?;
                return Ok(json!({"fetched":true,"binding":self.binding}));
            }
            Pull {
                destination,
                confirm,
                ..
            } => {
                let b = self.refresh(provider, bound()?)?;
                let upstream = b
                    .remote_head
                    .as_deref()
                    .context("No remote commit on this branch")?;
                if let Some(head) = &self.head {
                    self.text(&["merge-base", "--is-ancestor", head, upstream])
                        .context(
                            "Local history diverges. Fetch and restore an upstream copy instead",
                        )?;
                    ensure!(
                        self.saved(storage)?.0 == self.files(Some(head))?,
                        "Commit the saved changes before pulling"
                    );
                }
                let id = upstream.to_owned();
                self.save_binding(Some(b.clone()))?;
                let result =
                    self.restore(storage, "upstream", &destination, confirm.as_deref(), true)?;
                if confirm.is_some() {
                    self.pointer(&id)?;
                    let mut synced = b;
                    synced.last_sync = Some(id);
                    self.save_binding(Some(synced))?;
                }
                return Ok(result);
            }
            Request {
                branch: work,
                title,
                confirm,
                confirm_public,
                ..
            } => {
                let b = self.refresh(provider, bound()?)?;
                target(&b.repository, &work)?;
                ensure!(
                    work != b.branch && b.remote_head.is_some(),
                    "Select a new work branch and an existing base branch"
                );
                ensure!(
                    !title.trim().is_empty()
                        && title.len() <= 200
                        && !title.chars().any(char::is_control),
                    "Enter a pull request title, at most 200 bytes"
                );
                local::check_text(&title)?;
                let mut plan = self.review("push", provider, &b)?;
                let head = self.head.as_deref().context("Commit the project first")?;
                ensure!(
                    b.remote_head.as_deref() != Some(head),
                    "There are no outgoing commits"
                );
                let mut other = b.clone();
                other.branch = work.clone();
                let work_head = self.upstream(provider, &other)?;
                ensure!(
                    work_head.is_none() || work_head.as_deref() == Some(head),
                    "Work branch exists with a different commit"
                );
                let revision = vault::hash(serde_json::to_vec(&(
                    "request",
                    &plan["revision"],
                    &work,
                    &title,
                    &work_head,
                ))?);
                plan["revision"] = json!(revision);
                plan["work_branch"] = json!(work);
                plan["title"] = json!(title);
                let Some(confirm) = confirm else {
                    return Ok(plan);
                };
                ensure!(revision == confirm, "Review the current pull request again");
                ensure!(
                    b.visibility != Visibility::Public
                        || confirm_public.as_ref() == Some(&b.repository),
                    "Confirm public sharing with the exact owner/repository name"
                );
                if work_head.is_none() {
                    let spec = format!("{head}:{}", branch(&other));
                    provider.transport(
                        &self.git,
                        &[
                            "push",
                            "--porcelain",
                            "--no-follow-tags",
                            "--",
                            &url(&b),
                            &spec,
                        ],
                    )?;
                }
                ensure!(
                    self.upstream(provider, &other)?.as_deref() == Some(head),
                    "GitHub did not confirm the work branch"
                );
                let receipt = provider
                    .api(
                        &format!("repos/{}/pulls", b.repository),
                        Some(json!({"head":work,"base":b.branch,"title":title})),
                    )
                    .context("Work branch pushed. Check for an existing pull request or missing GitHub permission")?;
                let number = receipt["number"]
                    .as_u64()
                    .context("Missing pull request receipt")?;
                return Ok(
                    json!({"pull_request":number,"url":format!("https://github.com/{}/pull/{number}",b.repository),"head":head}),
                );
            }
            Push {
                confirm,
                confirm_public,
                ..
            } => (
                "push",
                self.refresh(provider, bound()?)?,
                confirm,
                confirm_public,
            ),
            _ => bail!("Not a GitHub operation"),
        };
        let review = self.review(op, provider, &b)?;
        let Some(confirm) = confirm else {
            return Ok(review);
        };
        ensure!(
            review["revision"] == confirm,
            "The project or GitHub target changed. Review again"
        );
        if op == "link" {
            self.save_binding(Some(b))?;
            return Ok(json!({"linked":true,"binding":self.binding}));
        }
        if b.visibility == Visibility::Public {
            ensure!(
                public.as_deref() == Some(&b.repository),
                "Confirm public sharing with the exact owner/repository name"
            );
        }
        let binding = if op == "publish" {
            let (owner, name) = b.repository.split_once('/').context("Missing repository")?;
            let endpoint = if provider.login().eq_ignore_ascii_case(owner) {
                "user/repos".to_owned()
            } else {
                format!("orgs/{owner}/repos")
            };
            let create = json!({"name":name, "private":b.visibility==Visibility::Private, "auto_init":false});
            let data = provider.api(&endpoint, Some(create))?;
            let made = descriptor(data, &b.repository, &b.branch)?;
            ensure!(
                made.visibility == b.visibility,
                "GitHub returned a different visibility. Nothing pushed"
            );
            self.save_binding(Some(made.clone()))?;
            let checked = self.refresh(provider, made)?;
            ensure!(
                checked.remote_head.is_none(),
                "New repository already contains commits. Review before pushing"
            );
            checked
        } else {
            b
        };
        self.push(provider, binding)
    }
}
