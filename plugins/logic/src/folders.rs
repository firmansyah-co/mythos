//! Project-relative display folders. User paths are keys, never filesystem paths.
//! Only this manifest changes when a source, data object or subtree moves.
use super::*;
use std::collections::{BTreeMap, BTreeSet};

const FILE: &str = "folders.json";
const LIMIT: usize = 1024;

#[derive(Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Layout {
    folders: BTreeSet<String>,
    placements: BTreeMap<String, String>,
}

fn parent(path: &str) -> &str {
    path.rsplit_once('/').map_or("", |(p, _)| p)
}

fn inside(path: &str, root: &str) -> bool {
    root.is_empty()
        || path == root
        || path
            .strip_prefix(root)
            .is_some_and(|suffix| suffix.starts_with('/'))
}

fn check_path(path: &str) -> Result<(), Refusal> {
    if path.len() > 512
        || path.split('/').count() > 12
        || path.split('/').any(|s| {
            s.is_empty()
                || s.trim() != s
                || matches!(s, "." | "..")
                || s.chars().count() > 64
                || s.chars().any(|c| c.is_control() || c == '\\')
        })
    {
        return Err(error(400,"Use 1–64 characters per folder, separated by /, up to 12 levels and 512 bytes. Avoid empty segments, surrounding spaces, backslashes and dot paths."));
    }
    Ok(())
}

impl Layout {
    fn validate(&self) -> Result<(), Refusal> {
        let mut seen = BTreeSet::new();
        if self.folders.len() > LIMIT {
            return Err(error(400, "A project can hold at most 1024 folders."));
        }
        for path in &self.folders {
            check_path(path)?;
            if !seen.insert(path.to_lowercase()) {
                return Err(error(
                    409,
                    format!("A folder named '{path}' already exists."),
                ));
            }
            self.require(parent(path))?;
        }
        for path in self.placements.values() {
            self.require(path)?;
        }
        Ok(())
    }

    fn require(&self, path: &str) -> Result<(), Refusal> {
        if !path.is_empty() && !self.folders.contains(path) {
            return Err(error(404, format!("Folder '{path}' does not exist.")));
        }
        Ok(())
    }

    fn read(data: &Path) -> Result<Self, Refusal> {
        let path = data.join(FILE);
        match std::fs::symlink_metadata(&path) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Self::default()),
            Ok(info) if info.is_file() && info.len() <= 4_194_304 => {}
            _ => {
                return Err(error(
                    409,
                    "Expected logic/folders.json to be a regular file of at most 4 MiB.",
                ))
            }
        }
        let bytes = std::fs::read(path).map_err(|e| error(500, e))?;
        refuse_in_file(FILE, &bytes).map_err(|e| error(409, e))?;
        let layout: Self = serde_json::from_slice(&bytes)
            .map_err(|e| error(409, format!("Cannot read logic/folders.json: {e}")))?;
        layout.validate()?;
        Ok(layout)
    }

    fn encoded(&self) -> Result<String, Refusal> {
        self.validate()?;
        let text = serde_json::to_string_pretty(self).map_err(|e| error(500, e))? + "\n";
        if text.len() > 4_194_304 {
            return Err(error(409, "Folder manifest exceeds 4 MiB."));
        }
        Ok(text)
    }

    fn replace_path(&mut self, path: &str, destination: &str) -> Result<(), Refusal> {
        self.require(path)?;
        check_path(destination)?;
        self.require(parent(destination))?;
        if path.is_empty()
            || inside(parent(destination), path)
            || self.folders.contains(destination)
        {
            return Err(error(409, "Choose a new folder path outside this subtree."));
        }
        let replace = |s: &mut String| {
            if inside(s, path) {
                s.replace_range(..path.len(), destination);
            }
        };
        self.folders = std::mem::take(&mut self.folders)
            .into_iter()
            .map(|mut s| {
                replace(&mut s);
                s
            })
            .collect();
        self.placements.values_mut().for_each(replace);
        self.validate()
    }
}

/// Deleting a source never requires a second write to succeed. On reuse,
/// discard the old key before creating its replacement.
pub(super) fn before_create(data: &Path, kind: &str, name: &str) -> Result<(), Refusal> {
    let mut layout = Layout::read(data)?;
    if layout
        .placements
        .remove(&format!("{kind}:{name}"))
        .is_some()
    {
        write_synced(&data.join(FILE), layout.encoded()?.as_bytes())?;
    }
    Ok(())
}

pub(super) fn renamed(
    data: &Path,
    program: bool,
    old: &str,
    new: &str,
) -> Result<Option<String>, Refusal> {
    let mut layout = Layout::read(data)?;
    let prefix = if program { "program" } else { "library" };
    let current = layout.placements.remove(&format!("{prefix}:{old}"));
    let next = format!("{prefix}:{new}");
    let stale = layout.placements.remove(&next);
    if current.is_none() && stale.is_none() {
        return Ok(None);
    }
    if let Some(path) = current {
        layout.placements.insert(next, path);
    }
    layout.encoded().map(Some)
}

#[derive(Serialize)]
struct Object {
    key: String,
    kind: &'static str,
    name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    language: Option<String>,
}

struct Tree {
    layout: Layout,
    objects: Vec<Object>,
    sources: BTreeMap<String, (pou::Identity, String)>,
}

impl Tree {
    fn read(data: &Path) -> Result<Self, Refusal> {
        let mut layout = Layout::read(data)?;
        let project = read_project_sources(data)?;
        let mut sources = BTreeMap::new();
        if let Some(d) = project
            .problems
            .first()
            .or(project.unreadable_library.first())
        {
            return Err(error(409, &d.message));
        }
        let mut objects = vec![];
        for entry in load(data)?.programs {
            objects.push(Object {
                key: format!("program:{}", entry.name),
                kind: "program",
                name: entry.name,
                language: Some(entry.language),
            });
        }
        for (path, text) in project.library.into_iter().chain(project.library_tc6) {
            let name = stem(&path)?;
            let obj = pou::read(&text).ok().filter(|obj| obj.name == name);
            let kind = match obj.as_ref().map(|obj| obj.kind) {
                Some(PouKind::Function) => "function",
                Some(PouKind::FunctionBlock) => "function-block",
                _ => "source",
            };
            objects.push(Object {
                key: format!("library:{name}"),
                kind,
                name: name.into(),
                language: obj.as_ref().map(|o| o.language.into()),
            });
            if let Some(identity) = obj {
                sources.insert(name.to_owned(), (identity, text));
            }
        }
        for (path, _) in &project.types {
            let name = stem(path)?;
            objects.push(Object {
                key: format!("type:{name}"),
                kind: "type",
                name: name.into(),
                language: None,
            });
        }
        for block in project.blocks {
            objects.push(Object {
                key: format!("block:{}", block.name),
                kind: "block",
                name: block.name,
                language: None,
            });
        }
        objects.sort_by_cached_key(|o| (o.name.to_ascii_lowercase(), o.key.clone()));
        let mut keys = BTreeSet::new();
        for obj in &objects {
            if !keys.insert(obj.key.to_ascii_lowercase()) {
                return Err(error(409, format!("Ambiguous object '{}'.", obj.key)));
            }
        }
        let listed: BTreeSet<_> = objects.iter().map(|o| &o.key).collect();
        layout.placements.retain(|key, _| listed.contains(key));
        Ok(Self {
            layout,
            objects,
            sources,
        })
    }

    fn report(&self) -> Result<Value, Refusal> {
        let mut tree = json!({"folders":self.layout.folders,"placements":self.layout.placements,"objects":self.objects});
        let revision = hex::encode(Sha256::digest(tree.to_string().as_bytes()));
        tree["revision"] = json!(revision);
        Ok(tree)
    }
}

fn stem(path: &str) -> Result<&str, Refusal> {
    path.rsplit('/')
        .next()
        .and_then(|s| s.rsplit_once('.'))
        .map(|(s, _)| s)
        .ok_or_else(|| error(409, "Invalid project file name."))
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
enum Edit {
    Create { path: String },
    Move { path: String, destination: String },
    Remove { path: String },
    Place { object: String, destination: String },
}

pub(super) fn list(data: &Path) -> Result<Value, Refusal> {
    Tree::read(data)?.report()
}

pub(super) fn edit(data: &Path, mut request: Value) -> Result<Value, Refusal> {
    let revision = request
        .as_object_mut()
        .and_then(|o| o.remove("revision"))
        .ok_or_else(|| error(400, "Read folders first and submit the revision."))?;
    let command: Edit = serde_json::from_value(request).map_err(|e| error(400, e))?;
    let mut tree = Tree::read(data)?;
    if revision != tree.report()?["revision"] {
        return Err(error(
            409,
            "Project objects or folders changed. Refresh and try again.",
        ));
    }
    let layout = &mut tree.layout;
    match command {
        Edit::Create { path } => {
            check_path(&path)?;
            layout.require(parent(&path))?;
            if !layout.folders.insert(path) {
                return Err(error(409, "Folder already exists."));
            }
        }
        Edit::Move { path, destination } => layout.replace_path(&path, &destination)?,
        Edit::Remove { path } => {
            if !layout.folders.remove(&path) {
                return Err(error(404, "Folder does not exist."));
            }
            if layout.folders.iter().any(|s| inside(s, &path))
                || layout.placements.values().any(|s| s == &path)
            {
                return Err(error(
                    409,
                    "Move the contents first. Only empty folders can be removed.",
                ));
            }
        }
        Edit::Place {
            object,
            destination,
        } => {
            layout.require(&destination)?;
            let obj = tree
                .objects
                .iter()
                .find(|o| o.key.eq_ignore_ascii_case(&object))
                .ok_or_else(|| error(404, format!("Unknown saved object '{object}'.")))?;
            if destination.is_empty() {
                layout.placements.remove(&obj.key);
            } else {
                layout.placements.insert(obj.key.clone(), destination);
            }
        }
    }
    write_synced(&data.join(FILE), layout.encoded()?.as_bytes())?;
    tree.report()
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Export {
    path: String,
    id: String,
    name: String,
    version: String,
    license: String,
    #[serde(default)]
    namespace: String,
    #[serde(default)]
    depends: Vec<String>,
}

pub(super) fn export(data: &Path, request: Export) -> Result<Value, Refusal> {
    use base64::Engine;
    use mythos_logic_package::{MAX_PACKAGE_ENTRIES, MAX_UNPACKED_BYTES};
    use std::io::Cursor;
    let mut tree = Tree::read(data)?;
    tree.layout.require(&request.path)?;
    if !request.namespace.is_empty()
        && (!valid_name(&request.namespace)
            || !type_name(&request.namespace)
            || mythos_logic_ir::is_keyword(&request.namespace))
    {
        return Err(error(
            400,
            "Use an IEC name for the optional namespace prefix.",
        ));
    }
    let installed = packages::load(data)?;
    let mut dependencies = vec![];
    for id in &request.depends {
        let p = installed
            .packages
            .iter()
            .find(|e| e.id.eq_ignore_ascii_case(id))
            .ok_or_else(|| error(409, format!("Dependency '{id}' is not installed.")))?;
        dependencies.push(json!({"id":p.id,"version":p.version}));
    }
    let mut excluded = vec![];
    let mut selected = vec![];
    let mut total = 0;
    for obj in &tree.objects {
        let path = tree
            .layout
            .placements
            .get(&obj.key)
            .map_or("", String::as_str);
        if !inside(path, &request.path) {
            continue;
        }
        if obj.kind == "source" {
            return Err(error(
                409,
                format!("Repair library source '{}' before export.", obj.name),
            ));
        }
        if !matches!(obj.kind, "function" | "function-block") {
            excluded.push(&obj.key);
            continue;
        }
        let (identity, text) = tree
            .sources
            .remove(&obj.name)
            .ok_or_else(|| error(409, "Missing library declaration."))?;
        total += text.len() as u64;
        if total > MAX_UNPACKED_BYTES || selected.len() >= MAX_PACKAGE_ENTRIES - 2 {
            return Err(error(400, "The folder exceeds the package source limits."));
        }
        selected.push((identity, text));
    }
    if selected.is_empty() {
        return Err(error(400, "Choose a folder containing a saved FC or FB."));
    }
    let mut languages = BTreeSet::new();
    let mut files = BTreeMap::new();
    // Longer names first: prefixing X cannot make the result a match for a later edit of Prefix_X.
    selected.sort_by_key(|(o, _)| std::cmp::Reverse(o.name.len()));
    let exported = |s: &str| {
        if request.namespace.is_empty() {
            s.to_owned()
        } else {
            format!("{}_{s}", request.namespace)
        }
    };
    for (obj, text) in &selected {
        let xml = obj.language != "st";
        let name = exported(&obj.name);
        if !valid_name(&name) || !type_name(&name) {
            return Err(error(400, format!("Invalid exported IEC name '{name}'.")));
        }
        let mut output = text.clone();
        if !request.namespace.is_empty() {
            let folded = text.to_ascii_lowercase();
            for (target, _) in &selected {
                // XML identifiers may contain character references.
                if !xml && !folded.contains(&target.name.to_ascii_lowercase()) {
                    continue;
                }
                let resolver = rename::references::Resolver {
                    old: &target.name,
                    kind: target.kind,
                    paths: BTreeMap::new(),
                };
                output = resolver.rewrite(
                    &output,
                    obj.name == target.name,
                    xml,
                    &exported(&target.name),
                )?;
            }
        }
        languages.insert(obj.language);
        let ext = if xml { "xml" } else { "st" };
        files.insert(format!("src/{name}.{ext}"), output.into_bytes());
    }
    let mut manifest = json!({"format":2,"form":"source","id":request.id,"name":request.name,"version":request.version,
        "license":request.license,"languages":languages,"depends":dependencies,"files":files.keys().collect::<Vec<_>>()});
    if !request.namespace.is_empty() {
        manifest["namespace"] = json!(request.namespace);
    }
    files.insert("manifest.json".into(), manifest.to_string().into_bytes());
    let checksums: BTreeMap<_, _> = files
        .iter()
        .map(|(k, v)| (k.clone(), hex::encode(Sha256::digest(v))))
        .collect();
    files.insert(
        "checksums.json".into(),
        json!(checksums).to_string().into_bytes(),
    );
    let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
    for (path, bytes) in files {
        zip.start_file(
            path,
            zip::write::FileOptions::default().compression_method(zip::CompressionMethod::Deflated),
        )
        .map_err(|e| error(500, e))?;
        zip.write_all(&bytes).map_err(|e| error(500, e))?;
    }
    let bytes = zip.finish().map_err(|e| error(500, e))?.into_inner();
    let package = mythos_logic_package::read(&bytes).map_err(|e| error(400, e))?;
    packages::check_export(data, &package)?;
    Ok(
        json!({"package":package.manifest(),"excluded":excluded,"sha256":package.sha256(),"size":bytes.len(),
        "file":base64::engine::general_purpose::STANDARD.encode(bytes)}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn nested_paths_are_portable_and_move_as_a_unit() {
        for path in [
            "", "A/..", "/Line", "A//B", " A", "A/B ", "A/.", "A\\B", "a\nb",
        ] {
            assert!(check_path(path).is_err(), "{path}");
        }
        let mut layout = Layout::default();
        layout
            .folders
            .extend(["Line", "Line/Drives", "Line2", "Lab"].map(str::to_string));
        layout
            .placements
            .insert("library:Valve".into(), "Line/Drives".into());
        assert!(layout.replace_path("Line", "Line/Drives/X").is_err());
        assert!(layout.replace_path("Line", "Line2").is_err());
        layout.replace_path("Line", "Lab/Feed").unwrap();
        assert_eq!(layout.placements["library:Valve"], "Lab/Feed/Drives");
        assert!(layout.folders.contains("Line2"));
        layout.folders.insert("LAB".into());
        assert!(layout.validate().is_err());
    }
}
