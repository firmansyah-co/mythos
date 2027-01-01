use super::*;
use std::{collections::BTreeSet, path::Path};

// Never run "git add" against the controller's storage. A private staging area
// contains only the engineering files we explicitly understand.
fn engineering(path: &str) -> bool {
    match path {
        "project.active.json"
        | "project.draft.json"
        | "plant.json"
        | "io.json"
        | "runtimes.json"
        | "tag-exports.json"
        | "tasks.active.json"
        | "tasks.draft.json"
        | "logic/folders.json"
        | "logic/programs.json"
        | "logic/tasks.json"
        | "logic/packages.json"
        | "data/blocks.json"
        | "data/types.json"
        | "hmi/faceplates/instances.json"
        | "hmi/faceplates/active/types.json"
        | "hmi/faceplates/draft/types.json"
        | "hmi/screens/active/screens.json"
        | "hmi/screens/draft/screens.json" => true,
        _ => {
            (path.starts_with("logic/") && (path.ends_with(".st") || path.ends_with(".xml")))
                || (path.starts_with("data/types/") && path.ends_with(".st"))
                || (path.starts_with("notes/") && path.ends_with(".txt"))
        }
    }
}

pub(super) fn check_text(content: &str) -> Result<()> {
    let lower = content.to_ascii_lowercase();
    ensure!(
        !lower.split_whitespace().any(|word| {
            word.split_once("://").is_some_and(|(_, rest)| {
                rest.split('/')
                    .next()
                    .is_some_and(|authority| authority.contains('@'))
            })
        }),
        "Remove credentials from URLs before committing"
    );
    for marker in [
        "private key-----",
        "age-secret-key-",
        "github_pat_",
        "ghp_",
        "gho_",
        "ghs_",
        "ghu_",
        "ghr_",
        "bearer ",
        "authorization: basic ",
        "password=",
        "token=",
    ] {
        ensure!(
            !lower.contains(marker),
            "Potential credential detected. Remove it before committing"
        );
    }
    if let Ok(json) = serde_json::from_str::<Value>(content) {
        fn sensitive(v: &Value) -> bool {
            match v {
                Value::Array(items) => items.iter().any(sensitive),
                Value::Object(fields) => fields.iter().any(|(key, value)| {
                    let k = key.to_ascii_lowercase().replace(['-', '_'], "");
                    ([
                        "password",
                        "token",
                        "secret",
                        "apikey",
                        "privatekey",
                        "passphrase",
                        "credentials",
                        "authorization",
                    ]
                    .iter()
                    .any(|name| k.ends_with(name))
                        && !value.is_null()
                        && value != "")
                        || sensitive(value)
                }),
                _ => false,
            }
        }
        ensure!(
            !sensitive(&json),
            "Remove credentials from engineering configuration before committing"
        );
    }
    Ok(())
}

fn changes(a: &Files, b: &Files) -> Vec<Value> {
    a.keys()
        .chain(b.keys())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .filter_map(|path| {
            let (old, new) = (a.get(path), b.get(path));
            if old == new {
                return None;
            }
            let kind = if old.is_none() {
                "added"
            } else if new.is_none() {
                "deleted"
            } else {
                "modified"
            };
            Some(json!({"path":path,"kind":kind,"bytes":new.map_or(0,Vec::len)}))
        })
        .collect()
}

impl Repo {
    pub(super) fn init(dir: &Path) -> Result<()> {
        if dir.join("HEAD").try_exists()? {
            return Ok(());
        }
        let parent = dir.parent().context("Missing repository parent")?;
        let temp = Git::new(Some(parent))?;
        temp.read(&["--version"], vec![], 256)?;
        fs::create_dir_all(temp.dir.path().join("refs/heads"))?;
        fs::rename(temp.dir.path(), dir)?;
        Ok(())
    }

    pub(super) fn open(dir: PathBuf, project: String) -> Result<Self> {
        let mut git = Git::new(None)?;
        git.objects = dunce::canonicalize(dir.join("objects"))?;
        let head = source::file(&dir, "refs/heads/main", 64)?
            .map(|data| String::from_utf8(data).map(|s| s.trim().to_owned()))
            .transpose()?;
        ensure!(
            head.as_deref().is_none_or(source::oid),
            "Invalid local Git ref"
        );
        let binding: Option<Binding> = source::file(&dir, "binding.json", 8192)?
            .map(|data| serde_json::from_slice::<Option<Binding>>(&data))
            .transpose()?
            .flatten();
        if let Some(b) = &binding {
            ensure!(
                b.remote_head.as_deref().is_none_or(source::oid)
                    && b.last_sync.as_deref().is_none_or(source::oid),
                "Invalid remote metadata"
            );
        }
        Ok(Self {
            project,
            dir,
            git,
            head,
            binding,
        })
    }

    pub(super) fn pointer(&mut self, id: &str) -> Result<()> {
        ensure!(source::oid(id), "Invalid commit id");
        atomic_write_private(
            &self.dir.join("refs/heads/main"),
            format!("{id}\n").as_bytes(),
        )?;
        self.head = Some(id.into());
        Ok(())
    }

    pub(super) fn text(&self, args: &[&str]) -> Result<String> {
        Ok(String::from_utf8(self.git.read(args, vec![], 512 * 1024)?)?
            .trim_end()
            .to_string())
    }

    pub(super) fn saved(&self, storage: &ControllerStorage) -> Result<(Files, Vec<String>)> {
        let snap = {
            let _read = CONFIG_SAVES.blocking_read();
            snapshot::capture(storage, &self.project, None)?
        };
        snap.plan(&self.project, None)?;
        let mut files = Files::new();
        let mut excluded = Vec::new();
        for (id, items) in snap.projects {
            for (name, payload) in items {
                let Some(encoded) = payload else { continue };
                let path = format!("{id}/{name}");
                if !engineering(&name) {
                    excluded.push(path);
                    continue;
                }
                let data = STANDARD.decode(encoded)?;
                let text = std::str::from_utf8(&data)
                    .context("Only UTF-8 engineering files can be committed")?;
                check_text(text).with_context(|| format!("Cannot version {path}"))?;
                if name.ends_with(".json") {
                    serde_json::from_str::<Value>(text)
                        .with_context(|| format!("Invalid engineering JSON in {path}"))?;
                }
                if name.ends_with(".xml") {
                    super::super::safe_xml(&data)?;
                }
                files.insert(path, data);
            }
        }
        Ok((files, excluded))
    }

    pub(super) fn files(&self, id: Option<&str>) -> Result<Files> {
        let Some(id) = id else {
            return Ok(Files::new());
        };
        let (saved, tree) = super::super::snapshot(&self.git, &self.project, id)?;
        saved.plan(&self.project, None)?;
        Ok(tree.files)
    }

    fn revision(&self, files: &Files) -> Result<String> {
        let hashes = files
            .iter()
            .map(|(k, v)| (k, vault::hash(v)))
            .collect::<Vec<_>>();
        Ok(vault::hash(serde_json::to_vec(&(
            &self.project,
            &self.head,
            hashes,
        ))?))
    }

    pub(super) fn status(&self, storage: &ControllerStorage) -> Result<Value> {
        let (files, excluded) = self.saved(storage)?;
        let old = self.files(self.head.as_deref())?;
        let changed = changes(&old, &files);
        Ok(
            json!({"project":self.project,"enabled":true,"branch":"main","head":self.head,
            "binding":self.binding,"changes":changed,"excluded":excluded,"files":files.len(),
            "paths":files.keys().collect::<Vec<_>>(),"revision":self.revision(&files)?}),
        )
    }

    pub(super) fn commit(
        &mut self,
        storage: &ControllerStorage,
        user: &str,
        message: &str,
        revision: &str,
    ) -> Result<Value> {
        let message = message.trim();
        ensure!(
            !message.is_empty() && message.len() <= 512 && !message.chars().any(char::is_control),
            "Use a one-line commit message up to 512 bytes"
        );
        check_text(message)?;
        let (files, _) = self.saved(storage)?;
        ensure!(
            revision == self.revision(&files)?,
            "The project changed. Review the saved files again"
        );
        ensure!(
            files != self.files(self.head.as_deref())?,
            "No saved changes to commit"
        );
        let stage = tempfile::tempdir()?;
        for (path, data) in &files {
            let target = stage.path().join(path);
            fs::create_dir_all(target.parent().context("Invalid stage path")?)?;
            atomic_write_private(&target, data)?;
        }
        let work = format!(
            "--work-tree={}",
            dunce::simplified(stage.path())
                .to_str()
                .context("Invalid work path")?
        );
        self.git.read(
            &[
                &work,
                "-c",
                "core.bare=false",
                "-c",
                "core.autocrlf=false",
                "add",
                "--force",
                "--all",
            ],
            vec![],
            4096,
        )?;
        let tree = self.text(&["write-tree"])?;
        ensure!(source::oid(&tree), "Invalid Git tree");
        let author = format!("user.name=MythOS {user}");
        let mut args = vec![
            "-c",
            &author,
            "-c",
            "user.email=engineering@mythos.invalid",
            "commit-tree",
            &tree,
        ];
        if let Some(head) = &self.head {
            args.extend(["-p", head]);
        }
        let raw = self
            .git
            .read(&args, format!("{message}\n").into_bytes(), 128)?;
        let id = std::str::from_utf8(&raw)?.trim();
        ensure!(
            source::oid(id) && self.files(Some(id))? == files,
            "Git did not preserve every saved byte"
        );
        fs::create_dir_all(self.dir.join("reviewed"))?;
        atomic_write_private(&self.dir.join("reviewed").join(id), b"1")?;
        self.pointer(id)?;
        Ok(json!({"commit":id,"project":self.project,"message":message,"files":files.len()}))
    }

    pub(super) fn check_path(&self, path: &str) -> Result<()> {
        let (project, name) = path.split_once('/').context("Select a project file")?;
        ensure!(
            snapshot::valid_path(path)
                && (project == self.project || project.starts_with(&format!("{}--", self.project)))
                && engineering(name),
            "Select an engineering file in this plant"
        );
        Ok(())
    }

    pub(super) fn history(&self, path: Option<&str>) -> Result<Value> {
        if let Some(file) = path {
            self.check_path(file)?;
        }
        let mut commits = Vec::new();
        if let Some(head) = &self.head {
            let mut args = vec!["log", "-100", "--format=%H%x00%ct%x00%an%x00%s", head, "--"];
            args.extend(path);
            let raw = self.text(&args)?;
            for line in raw.lines() {
                let mut parts = line.splitn(4, '\0');
                let id = parts.next().context("Missing commit")?;
                let time = parts.next().context("Missing timestamp")?.parse::<u64>()?;
                let author = parts.next().context("Missing author")?;
                let message = parts.next().context("Missing message")?;
                commits.push(json!({"id":id,"timestamp":time,"author":author,"message":message}));
            }
        }
        Ok(json!({"commits":commits}))
    }

    pub(super) fn resolve(&self, reference: &str) -> Result<String> {
        if reference == "upstream" {
            return self
                .binding
                .as_ref()
                .and_then(|b| b.remote_head.clone())
                .context("Fetch a remote branch first");
        }
        let head = self.head.as_deref().context("Commit saved changes first")?;
        if reference == "HEAD" {
            return Ok(head.into());
        }
        ensure!(
            source::oid(reference),
            "Select a commit from this project's history"
        );
        self.text(&["merge-base", "--is-ancestor", reference, head])
            .context("Commit is outside project history")?;
        Ok(reference.into())
    }

    pub(super) fn diff(
        &self,
        storage: &ControllerStorage,
        reference: Option<String>,
        base: Option<String>,
        path: Option<&str>,
    ) -> Result<Value> {
        let (mut a, mut b, from, to) = if let Some(reference) = reference {
            let id = self.resolve(&reference)?;
            let parent = if let Some(base) = base {
                Some(self.resolve(&base)?)
            } else {
                self.text(&["rev-list", "--parents", "-n", "1", &id])?
                    .split_whitespace()
                    .nth(1)
                    .map(str::to_owned)
            };
            (
                self.files(parent.as_deref())?,
                self.files(Some(&id))?,
                parent,
                Some(id),
            )
        } else {
            let parent = base
                .map(|base| self.resolve(&base))
                .transpose()?
                .or_else(|| self.head.clone());
            (
                self.files(parent.as_deref())?,
                self.saved(storage)?.0,
                parent,
                None,
            )
        };
        if let Some(path) = path {
            self.check_path(path)?;
            a.retain(|name, _| name == path);
            b.retain(|name, _| name == path);
            ensure!(!a.is_empty() || !b.is_empty(), "File absent on both sides");
        }
        let (patch, truncated) = super::super::difference(&a, &b, self.git.deadline)?;
        Ok(
            json!({"diff":patch,"truncated":truncated,"base":from,"commit":to,"changes":changes(&a,&b),
        "xml_sources":super::super::xml_pairs(&a,&b)?}),
        )
    }

    pub(super) fn restore(
        &self,
        storage: &ControllerStorage,
        reference: &str,
        destination: &str,
        confirm: Option<&str>,
        pull: bool,
    ) -> Result<Value> {
        let id = self.resolve(reference)?;
        let (saved, tree) = super::super::snapshot(&self.git, &self.project, &id)?;
        let plan = saved.plan(destination, None)?;
        let revision = vault::hash(serde_json::to_vec(&(
            &self.project,
            &self.head,
            &self.binding,
            &id,
            destination,
            pull,
            &plan.report,
        ))?);
        ensure!(
            confirm.is_none_or(|v| v == revision),
            "Review this exact restore again"
        );
        let _lock = confirm.map(|_| CONFIG_SAVES.blocking_write());
        plan.restore(storage, confirm.is_some())?;
        Ok(
            json!({"revision":revision,"commit":id,"destination":destination,"restored":confirm.is_some(),
        "projects":plan.report,"files":tree.files.len(),"activated":false}),
        )
    }
}
