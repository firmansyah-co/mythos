//! Attribute saved lines against the reviewed parent. Never send editor buffers
//! to Git or attribute a different version of a file to the displayed text.
use super::*;
use std::collections::BTreeMap;

const MAX_SOURCE: usize = 512 * 1024;
const MAX_LINES: usize = 10000;

impl Repo {
    pub(super) fn blame(
        &self,
        storage: &ControllerStorage,
        path: &str,
        reference: Option<&str>,
    ) -> Result<Value> {
        self.check_path(path)?;
        let selected = reference.map(|r| self.resolve(r)).transpose()?;
        let head = selected.as_ref().or(self.head.as_ref());
        let committed = self.files(head.map(String::as_str))?.remove(path);
        let saved = if selected.is_some() {
            committed
                .as_deref()
                .context("File absent in this revision")?
                .to_vec()
        } else {
            self.saved(storage)?
                .0
                .remove(path)
                .context("No saved file at this path")?
        };
        let source = std::str::from_utf8(&saved)?;
        let n = source.lines().count();
        ensure!(
            saved.len() <= MAX_SOURCE && n <= MAX_LINES,
            "Blame supports UTF-8 files up to 512 KiB and 10000 lines"
        );
        let mut authors = BTreeMap::new();
        let raw;
        let lines = match (head, committed) {
            (Some(id), Some(parent)) if n > 0 => {
                raw = if saved == parent {
                    self.git.read(
                        &["blame", "--porcelain", id, "--", path],
                        vec![],
                        8 * 1024 * 1024,
                    )?
                } else {
                    // --contents takes its parent from HEAD. Set it only in this
                    // request's private Git directory. The live plant is never cwd.
                    let dir = self.git.dir.path();
                    fs::create_dir_all(dir.join("refs/heads"))?;
                    fs::write(dir.join("refs/heads/main"), format!("{id}\n"))?;
                    fs::create_dir(dir.join("work"))?;
                    self.git.read(
                        &[
                            "--work-tree=work",
                            "-c",
                            "core.bare=false",
                            "-c",
                            "core.autocrlf=false",
                            "blame",
                            "--porcelain",
                            "--contents",
                            "-",
                            "--",
                            path,
                        ],
                        saved.clone(),
                        8 * 1024 * 1024,
                    )?
                };
                parse(std::str::from_utf8(&raw)?, source, &mut authors)?
            }
            _ => vec![None; n],
        };
        Ok(json!({"path":path, "head":head, "source":source, "lines":lines, "commits":authors}))
    }
}

// Git's porcelain format repeats the commit ID on every line but emits the
// author and summary only once. A zero ID denotes saved, uncommitted text.
fn parse<'a>(
    raw: &'a str,
    source: &str,
    authors: &mut BTreeMap<String, Value>,
) -> Result<Vec<Option<&'a str>>> {
    let mut rows = raw.lines();
    let mut result = Vec::new();
    for (index, text) in source.lines().enumerate() {
        let mut fields = rows
            .next()
            .context("Missing blame line")?
            .split_whitespace();
        let id = fields.next().context("Missing commit")?;
        let line = fields
            .nth(1)
            .context("Missing line number")?
            .parse::<usize>()?;
        ensure!(
            source::oid(id) && line == index + 1,
            "Unexpected blame position"
        );
        let (mut author, mut timestamp, mut summary) = (None, None, "");
        loop {
            let row = rows.next().context("Incomplete attribution")?;
            if let Some(actual) = row.strip_prefix('\t') {
                ensure!(actual == text, "Git returned different source text");
                break;
            }
            if let Some(name) = row.strip_prefix("author ") {
                author = Some(name);
            } else if let Some(time) = row.strip_prefix("author-time ") {
                timestamp = Some(time.parse::<i64>()?);
            } else if let Some(description) = row.strip_prefix("summary ") {
                summary = description;
            }
        }
        let pending = id.bytes().all(|c| c == b'0');
        if !pending && !authors.contains_key(id) {
            let author = author.context("Missing author")?;
            let timestamp = timestamp.context("Missing author time")?;
            authors.insert(
                id.to_owned(),
                json!({"id":id,"author":author,"timestamp":timestamp,"message":summary}),
            );
        }
        result.push((!pending).then_some(id));
    }
    ensure!(rows.next().is_none(), "Unexpected extra blame lines");
    Ok(result)
}
