//! Inspect immutable Git objects. Only explicit fetch may contact GitHub.
mod process;
mod source;
pub(crate) mod vcs;

use super::{
    snapshot::{self, Snapshot, MAX_BYTES, MAX_ENTRIES},
    vault,
};
use crate::{
    plant::{self, Plant, PLANT_FILE},
    storage::ControllerStorage,
};
use anyhow::{ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use quick_xml::{events::Event, Reader};
use serde::Deserialize;
use serde_json::{json, Value};
use source::Source;
use std::{
    collections::BTreeMap,
    io::{BufRead, Read},
    time::Instant,
};

const MAX_DIFF: usize = 1_500_000;
const MAX_XML_DEPTH: usize = 256;
const MAX_XML_EVENTS: usize = 100_000;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "snake_case", tag = "action", deny_unknown_fields)]
pub(super) enum Action {
    Inspect {
        repo: String,
        project: String,
        reference: Option<String>,
    },
    Diff {
        repo: String,
        project: String,
        reference: Option<String>,
        base: Option<String>,
        #[serde(default)]
        include_xml: bool,
    },
    Fetch {
        repo: String,
        remote: Option<String>,
        reference: String,
    },
    Restore {
        repo: String,
        project: String,
        reference: Option<String>,
        destination: String,
        revision: Option<String>,
        #[serde(default)]
        confirm: bool,
    },
}

fn safe_xml(bytes: &[u8]) -> Result<()> {
    let xml = std::str::from_utf8(bytes).context("XML must be UTF-8")?;
    let mut reader = Reader::from_str(xml);
    let mut depth = 0usize;
    for count in 0.. {
        match reader.read_event().context("Invalid XML")? {
            Event::Eof => break,
            Event::Start(_) => depth += 1,
            Event::Empty(_) => ensure!(depth < MAX_XML_DEPTH, "XML is nested too deeply"),
            Event::End(_) => depth = depth.checked_sub(1).context("Unexpected XML close")?,
            Event::DocType(_) => anyhow::bail!("XML DTD is not allowed in recovery files"),
            _ => {}
        }
        ensure!(depth <= MAX_XML_DEPTH, "XML is nested too deeply");
        ensure!(count < MAX_XML_EVENTS, "XML contains too many events");
    }
    // The streaming reader bounds work before the strict parser checks root,
    // namespaces, attribute names, entity references and XML characters.
    roxmltree::Document::parse_with_options(
        xml,
        roxmltree::ParsingOptions {
            allow_dtd: false,
            nodes_limit: MAX_XML_EVENTS as u32 + 1,
            ..Default::default()
        },
    )
    .context("Invalid XML document")?;
    Ok(())
}

type Files = BTreeMap<String, Vec<u8>>;

#[derive(Default)]
struct Tree {
    files: Files,
    bytes: usize,
    entries: usize,
    xml: Vec<String>,
}

impl Tree {
    fn insert(&mut self, path: String, data: Vec<u8>) -> Result<()> {
        if path.to_ascii_lowercase().ends_with(".xml") {
            safe_xml(&data).with_context(|| format!("Rejected XML in {path}"))?;
            self.xml.push(path.clone());
        }
        ensure!(
            self.files.insert(path, data).is_none(),
            "Duplicate Git file"
        );
        Ok(())
    }

    fn read_project(
        &mut self,
        git: &process::Git,
        commit: &str,
        prefix: &str,
    ) -> Result<BTreeMap<String, Option<String>>> {
        let raw = git.read(
            &["ls-tree", "-rlz", "--full-tree", commit, "--", prefix],
            vec![],
            8 * 1024 * 1024,
        )?;
        let mut entries = vec![];
        let mut project = BTreeMap::new();
        let mut input = Vec::new();
        let start = self.bytes;
        for record in raw.split(|b| *b == 0).filter(|s| !s.is_empty()) {
            let (meta, path) = std::str::from_utf8(record)?
                .split_once('\t')
                .context("Invalid Git tree entry")?;
            let fields = meta.split_whitespace().collect::<Vec<_>>();
            ensure!(
                fields.len() == 4
                    && matches!(fields[0], "100644" | "100755")
                    && fields[1] == "blob",
                "Git links and submodules are not recovery files"
            );
            let relative = path
                .strip_prefix(prefix)
                .and_then(|s| s.strip_prefix('/'))
                .context("Path outside selected project")?;
            ensure!(
                snapshot::valid_path(relative)
                    && !relative.ends_with(".tmp")
                    && !relative.ends_with(".lock")
                    && !relative.ends_with(".wal"),
                "Unsafe project path"
            );
            let size = fields[3].parse::<usize>()?;
            ensure!(size <= MAX_BYTES - self.bytes, "Plant exceeds 30 MiB");
            self.bytes += size;
            self.entries += 1;
            for (i, _) in relative.match_indices('/') {
                if project.insert(relative[..i].to_string(), None).is_none() {
                    self.entries += 1;
                }
            }
            ensure!(self.entries <= MAX_ENTRIES, "Too many entries in plant");
            input.extend_from_slice(fields[2].as_bytes());
            input.push(b'\n');
            entries.push((relative, path, fields[2], size));
        }
        ensure!(!entries.is_empty(), "Missing Git project {prefix}");
        let output = git.read(
            &["cat-file", "--batch"],
            input,
            self.bytes - start + entries.len() * 80,
        )?;
        let mut bytes = output.as_slice();
        for (relative, path, id, size) in entries {
            let mut header = String::new();
            bytes.read_line(&mut header)?;
            ensure!(
                header == format!("{id} blob {size}\n"),
                "Unexpected Git blob"
            );
            let mut data = vec![0; size];
            bytes.read_exact(&mut data)?;
            bytes = bytes.strip_prefix(b"\n").context("Malformed Git batch")?;
            project.insert(relative.to_owned(), Some(STANDARD.encode(&data)));
            self.insert(path.to_owned(), data)?;
        }
        ensure!(bytes.is_empty(), "Unexpected Git batch data");
        Ok(project)
    }

    fn worktree(&self, source: &Source) -> Result<Self> {
        let mut current = Self::default();
        for path in self.files.keys() {
            ensure!(
                Instant::now() < source.git.deadline,
                "Worktree comparison timed out"
            );
            if let Some(data) = source::file(&source.root, path, MAX_BYTES - current.bytes)? {
                current.bytes += data.len();
                current.insert(path.clone(), data)?;
            }
        }
        Ok(current)
    }
}

fn snapshot(git: &process::Git, project: &str, commit: &str) -> Result<(Snapshot, Tree)> {
    ensure!(
        snapshot::valid_path(project) && !project.starts_with('-') && project.len() <= 512,
        "Unsafe Git project path"
    );
    let (parent, root) = project
        .rsplit_once('/')
        .map_or((String::new(), project), |(dir, id)| {
            (format!("{dir}/"), id)
        });
    let mut tree = Tree::default();
    let files = tree.read_project(git, commit, project)?;
    let plant = match tree.files.get(&format!("{project}/{PLANT_FILE}")) {
        Some(data) => serde_json::from_slice(data).context("Invalid Git plant.json")?,
        None => Plant {
            devices: vec![plant::this_controller(root, None)],
        },
    };
    let mut projects = BTreeMap::from([(root.to_owned(), files)]);
    for id in snapshot::members(root, &plant)?.into_iter().skip(1) {
        let child = tree.read_project(git, commit, &format!("{parent}{id}"))?;
        projects.insert(id, child);
    }
    Ok((
        Snapshot {
            root: root.into(),
            plant,
            projects,
        },
        tree,
    ))
}

// A unified hunk omits unchanged nodes and cannot reconstruct a diagram.
// Carry both complete, already validated revisions or omit the pair entirely.
fn xml_pairs(old: &Files, new: &Files) -> Result<Value> {
    let mut pairs = serde_json::Map::new();
    let mut budget = MAX_DIFF;
    for path in old.keys().chain(new.keys()) {
        if !path.to_ascii_lowercase().ends_with(".xml") || pairs.contains_key(path) {
            continue;
        }
        let (a, b) = (old.get(path), new.get(path));
        let size = a.map_or(0, Vec::len) + b.map_or(0, Vec::len);
        if a == b || size > budget || size > 512 * 1024 {
            continue;
        }
        let text = |data: &Vec<u8>| std::str::from_utf8(data).map(str::to_owned);
        let before = a.map(text).transpose()?;
        let after = b.map(text).transpose()?;
        pairs.insert(path.clone(), json!({"before":before,"after":after}));
        budget -= size;
    }
    Ok(Value::Object(pairs))
}

fn difference(old: &Files, new: &Files, deadline: Instant) -> Result<(String, bool)> {
    use std::{collections::BTreeSet, fmt::Write};
    let mut out = String::new();
    let mut lines = 0;
    for path in old.keys().chain(new.keys()).collect::<BTreeSet<_>>() {
        let (a, b) = (old.get(path), new.get(path));
        if a == b {
            continue;
        }
        ensure!(Instant::now() < deadline, "Comparison timed out");
        if out.len() + 2 * path.len() + 128 > MAX_DIFF || lines >= 10000 {
            return Ok((out, true));
        }
        writeln!(out, "diff --git a/{path} b/{path}")?;
        fn text(opt: Option<&Vec<u8>>) -> std::result::Result<&str, std::str::Utf8Error> {
            std::str::from_utf8(opt.map_or(&[], Vec::as_slice))
        }
        let (a, b) = match (text(a), text(b)) {
            (Ok(left), Ok(right)) if !left.contains('\0') && !right.contains('\0') => (left, right),
            _ => {
                out.push_str("Binary contents changed\n");
                lines += 2;
                continue;
            }
        };
        if a.len() + b.len() > MAX_DIFF || a.lines().count() + b.lines().count() > 100_000 {
            out.push_str("Large text change omitted\n");
            return Ok((out, true));
        }
        let diff = similar::TextDiff::configure()
            .deadline(deadline)
            .diff_lines(a, b);
        let patch = diff
            .unified_diff()
            .header(&format!("a/{path}"), &format!("b/{path}"))
            .to_string();
        lines += 1 + patch.lines().count();
        if out.len() + patch.len() > MAX_DIFF || lines > 10000 {
            return Ok((out, true));
        }
        out.push_str(&patch);
    }
    Ok((out, false))
}

pub(super) fn run(
    storage: &ControllerStorage,
    node: Option<String>,
    action: Action,
) -> Result<Value> {
    let (repo, project, reference) = match &action {
        Action::Fetch {
            repo,
            remote,
            reference,
        } => {
            return Source::open(storage, repo)?
                .fetch(remote.as_deref().unwrap_or("origin"), reference)
        }
        Action::Inspect {
            repo,
            project,
            reference,
        }
        | Action::Diff {
            repo,
            project,
            reference,
            ..
        }
        | Action::Restore {
            repo,
            project,
            reference,
            ..
        } => (repo, project, reference.as_deref().unwrap_or("HEAD")),
    };
    let mut source = Source::open(storage, repo)?;
    let commit = source.select(reference)?;
    let (saved, tree) = snapshot(&source.git, project, &commit)?;
    let mut result = source.summary(&commit);
    result["project"] = json!(project);
    result["reference"] = json!(reference);
    result["xml"] = json!({"safe":true,"files":tree.xml});
    if let Action::Restore {
        destination,
        revision,
        confirm,
        ..
    } = &action
    {
        let plan = saved.plan(destination, None)?;
        let contents = vault::hash(serde_json::to_vec(&saved)?);
        let reviewed = vault::hash(serde_json::to_vec(&(
            &source.root,
            node,
            &commit,
            contents,
            reference,
            project,
            destination,
            &plan.report,
        ))?);
        ensure!(
            !confirm || revision.as_ref() == Some(&reviewed),
            "Preview this exact Git restore first and confirm its revision"
        );
        let _changing = confirm.then(|| super::super::CONFIG_SAVES.blocking_write());
        plan.restore(storage, *confirm)?;
        result["revision"] = json!(reviewed);
        result["restored"] = json!(confirm);
        result["activated"] = json!(false);
        result["projects"] = plan.report;
        result["destination"] = json!(destination);
        return Ok(result);
    }
    saved.plan(&saved.root, None)?;
    if let Action::Diff {
        base, include_xml, ..
    } = &action
    {
        let (patch, truncated) = if let Some(base) = base {
            let baseline = source.select(base)?;
            let (prior, old) = snapshot(&source.git, project, &baseline)?;
            prior.plan(&prior.root, None)?;
            result["base"] = json!(baseline);
            if *include_xml {
                result["xml_sources"] = xml_pairs(&old.files, &tree.files)?;
            }
            difference(&old.files, &tree.files, source.git.deadline)?
        } else {
            let work = tree.worktree(&source)?;
            result["worktree"] = json!(true);
            result["xml"]["files"] = json!(work.xml);
            if *include_xml {
                result["xml_sources"] = xml_pairs(&tree.files, &work.files)?;
            }
            difference(&tree.files, &work.files, source.git.deadline)?
        };
        result["diff"] = json!(patch);
        result["truncated"] = json!(truncated);
    }
    Ok(result)
}

#[cfg(test)]
mod tests;
