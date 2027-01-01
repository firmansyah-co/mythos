//! Read a checkout as data. Resolve only literal branch/tag/remote names or
//! object IDs. Network fetch has a separate object store and no local refspec.
use super::{process::Git, snapshot, vault};
use crate::storage::ControllerStorage;
use anyhow::{bail, ensure, Context, Result};
use serde_json::{json, Value};
use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
};

pub(super) fn valid_ref(name: &str) -> Result<()> {
    ensure!(
        !name.is_empty()
            && name.len() <= 256
            && !name.contains("..")
            && name.split('/').all(|p| !p.is_empty()
                && !p.starts_with(['.', '-'])
                && !p.ends_with('.')
                && !p.ends_with(".lock")
                && p.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b)))
            && snapshot::valid_path(name),
        "Use a literal Git ref or commit id"
    );
    Ok(())
}

pub(super) fn oid(s: &str) -> bool {
    s.len() == 40 && s.bytes().all(|c| c.is_ascii_hexdigit())
}

fn check_path(root: &Path, relative: &str) -> Result<Option<PathBuf>> {
    let mut path = root.to_owned();
    for part in relative.split('/') {
        path.push(part);
        match fs::symlink_metadata(&path) {
            Ok(meta) => {
                #[cfg(windows)]
                {
                    use std::os::windows::fs::MetadataExt;
                    ensure!(
                        meta.file_attributes() & 0x400 == 0,
                        "Git reparse point refused"
                    );
                }
                ensure!(
                    meta.is_dir() || meta.is_file(),
                    "Git link or special file refused"
                );
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e.into()),
        }
    }
    Ok(Some(path))
}

pub(super) fn file(root: &Path, relative: &str, limit: usize) -> Result<Option<Vec<u8>>> {
    let Some(path) = check_path(root, relative)? else {
        return Ok(None);
    };
    ensure!(path.is_file(), "Expected a regular file at {relative}");
    let mut bytes = vec![];
    fs::File::open(path)?
        .take(limit as u64 + 1)
        .read_to_end(&mut bytes)?;
    ensure!(bytes.len() <= limit, "File exceeds recovery budget");
    Ok(Some(bytes))
}

fn text(root: &Path, name: &str, limit: usize) -> Result<Option<String>> {
    file(root, name, limit)?
        .map(|b| Ok(String::from_utf8(b)?.trim().to_owned()))
        .transpose()
}

// Never echo credentials, query parameters or arbitrary schemes into an href.
fn github(url: &str) -> Option<(String, String)> {
    let (path, ssh) = if let Some(path) = url.strip_prefix("https://github.com/") {
        (path, false)
    } else {
        (
            url.strip_prefix("git@github.com:")
                .or_else(|| url.strip_prefix("ssh://git@github.com/"))?,
            true,
        )
    };
    let path = path.trim_end_matches('/').trim_end_matches(".git");
    let (owner, name) = path.split_once('/')?;
    if ![owner, name].iter().all(|s| {
        !s.is_empty()
            && s.len() <= 128
            && !s.starts_with(['.', '-'])
            && s.bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
    }) {
        return None;
    }
    let public = format!("https://github.com/{owner}/{name}");
    let fetch = if ssh {
        format!("ssh://git@github.com/{owner}/{name}.git")
    } else {
        format!("{public}.git")
    };
    Some((public, fetch))
}

pub(super) struct Source {
    pub root: PathBuf,
    meta: PathBuf,
    cache: PathBuf,
    pub git: Git,
    pub branch: Option<String>,
}

impl Source {
    pub fn open(storage: &ControllerStorage, repo: &str) -> Result<Self> {
        ensure!(
            repo.len() <= 4096 && Path::new(repo).is_absolute(),
            "Use an absolute repository path on this host"
        );
        let root = dunce::canonicalize(repo).context("Cannot open Git worktree")?;
        let meta = check_path(&root, ".git")?
            .filter(|p| p.is_dir())
            .context("Use a standalone Git checkout")?;
        let mut git = Git::new(None)?;
        git.objects = check_path(&meta, "objects")?
            .filter(|p| p.is_dir())
            .context("Missing Git objects")?;
        ensure!(
            check_path(&meta, "objects/info/alternates")?.is_none(),
            "Git object alternates are unsupported"
        );
        let head = text(&meta, "HEAD", 512)?.context("Missing Git HEAD")?;
        let branch = head.strip_prefix("ref: refs/heads/").map(str::to_owned);
        if let Some(name) = &branch {
            valid_ref(name)?;
        } else {
            ensure!(oid(&head), "Unsupported Git HEAD");
        }
        let cache = vault::dir(storage)
            .join("git")
            .join(vault::hash(root.as_os_str().as_encoded_bytes()));
        Ok(Self {
            root,
            meta,
            cache,
            git,
            branch,
        })
    }

    fn remote(&self, name: &str) -> Option<(String, String)> {
        if name.len() > 128 || name.contains('/') || valid_ref(name).is_err() {
            return None;
        }
        // Git parses a bounded copy of the config as data, never follows includes.
        let config = file(&self.meta, "config", 256 * 1024).ok()??;
        let bytes = self
            .git
            .read(
                &[
                    "config",
                    "--no-includes",
                    "--file",
                    "-",
                    "--get-all",
                    &format!("remote.{name}.url"),
                ],
                config,
                2048,
            )
            .ok()?;
        github(std::str::from_utf8(&bytes).ok()?.trim())
    }

    pub fn summary(&self, commit: &str) -> Value {
        let origin = if self.git.objects.starts_with(&self.cache) {
            text(&self.cache, &format!("{commit}/github-origin"), 512)
                .ok()
                .flatten()
                .and_then(|url| github(&url))
                .map(|pair| pair.0)
        } else {
            self.remote("origin").map(|v| v.0)
        };
        json!({"commit":commit,"branch":self.branch,"remote":origin,
            "github_url":origin.as_ref().map(|url|format!("{url}/commit/{commit}"))})
    }

    fn resolve(&self, reference: &str) -> Result<String> {
        valid_ref(reference)?;
        let value = if reference == "HEAD" {
            match &self.branch {
                Some(name) => format!("refs/heads/{name}"),
                None => text(&self.meta, "HEAD", 512)?.context("Missing HEAD")?,
            }
        } else {
            reference.to_owned()
        };
        if (7..=40).contains(&value.len()) && value.bytes().all(|c| c.is_ascii_hexdigit()) {
            return Ok(value);
        }
        let candidates = if value.starts_with("refs/") {
            vec![value]
        } else {
            ["heads", "tags", "remotes"]
                .map(|kind| format!("refs/{kind}/{value}"))
                .to_vec()
        };
        let packed = text(&self.meta, "packed-refs", 4 * 1024 * 1024)?.unwrap_or_default();
        let mut found = None;
        for name in candidates {
            ensure!(
                name.starts_with("refs/heads/")
                    || name.starts_with("refs/tags/")
                    || name.starts_with("refs/remotes/"),
                "Unsupported ref"
            );
            let loose = text(&self.meta, &name, 512)?;
            if let Some(id) = loose.or_else(|| {
                packed.lines().find_map(|line| {
                    let (hash, key) = line.split_once(' ')?;
                    (key == name).then(|| hash.to_owned())
                })
            }) {
                ensure!(oid(&id), "Expected a SHA-1 object id");
                ensure!(
                    found.replace(id).is_none(),
                    "Ambiguous ref. Use a qualified name"
                );
            }
        }
        found.context("Unknown Git ref")
    }

    pub fn select(&mut self, reference: &str) -> Result<String> {
        let id = if let Some(id) = reference.strip_prefix("fetched/") {
            ensure!(oid(id), "Invalid fetched commit");
            self.git.objects = check_path(&self.cache, &format!("{id}/objects"))?
                .context("Fetched commit unavailable")?;
            id.to_owned()
        } else {
            self.git.objects = self.meta.join("objects");
            self.resolve(reference)?
        };
        let raw = self.git.read(
            &[
                "rev-parse",
                "--verify",
                "--end-of-options",
                &format!("{id}^{{commit}}"),
            ],
            vec![],
            128,
        )?;
        let commit = String::from_utf8(raw)?.trim().to_owned();
        ensure!(oid(&commit), "Expected a Git commit");
        Ok(commit)
    }

    pub(super) fn fetch_scratch(&self) -> Result<Git> {
        Git::new(Some(&self.cache))
    }

    pub fn fetch(&self, name: &str, reference: &str) -> Result<Value> {
        valid_ref(reference)?;
        let (public, url) = self.remote(name).context(
            "Choose an existing GitHub HTTPS or SSH remote without embedded credentials",
        )?;
        let scratch = self.fetch_scratch()?;
        scratch.read(
            &[
                "-c",
                "credential.helper=manager",
                "-c",
                "fetch.fsckObjects=true",
                "fetch",
                "--no-tags",
                "--no-recurse-submodules",
                "--no-auto-maintenance",
                "--depth=1",
                "--",
                &url,
                reference,
            ],
            vec![],
            4096,
        )?;
        self.publish(scratch, &public)
    }

    pub(super) fn publish(&self, scratch: Git, public: &str) -> Result<Value> {
        let head =
            text(scratch.dir.path(), "FETCH_HEAD", 4096)?.context("Missing fetch receipt")?;
        let commit = head.split_once('\t').context("Invalid Git receipt")?.0;
        if !oid(commit) || head.lines().count() != 1 {
            bail!("Expected one fetched commit");
        }
        let verified = scratch.read(
            &[
                "rev-parse",
                "--verify",
                "--end-of-options",
                &format!("{commit}^{{commit}}"),
            ],
            vec![],
            128,
        )?;
        let commit = std::str::from_utf8(&verified)?.trim();
        ensure!(oid(commit), "Invalid fetched commit");
        fs::write(scratch.dir.path().join("github-origin"), public)?;
        let target = self.cache.join(commit);
        if !target.try_exists()? {
            fs::rename(scratch.dir.path(), target)?;
        }
        Ok(
            json!({"fetched":true,"commit":commit,"remote":public,"reference":format!("fetched/{commit}"),
            "github_url":format!("{public}/commit/{commit}")}),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_literal_names_and_known_github_origins() {
        for s in [
            "-v",
            "a:refs/heads/main",
            "../outside",
            "main~2",
            "a/*",
            "@{1}",
            "main\\bad",
            "",
        ] {
            assert!(valid_ref(s).is_err(), "{s}");
        }
        for url in [
            "ext::transport",
            "file:///tmp/repo",
            "https://example.org/github.com/a/b",
            "https://user@github.com/a/b",
            "https://github.com/a/b?token=example",
            "git@github.com:a/b#frag",
        ] {
            assert!(github(url).is_none(), "{url}");
        }
        assert_eq!(
            github("git@github.com:a/b.git").unwrap().0,
            "https://github.com/a/b"
        );
    }
}
