//! The saved engineering view shared by the project API and the Logic compiler.
//! A wire key stays fixed when the engineer renames a symbol. Only its public
//! spelling is resolved at build time. A completely unbound symbol has no wire key.
use crate::namespace::TagUri;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{collections::BTreeMap, path::Path};

pub const LINKS: &str = "symbol-links.json";

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Link {
    pub name: String,
    pub data_type: Option<String>,
}

pub type Links = BTreeMap<String, Link>;

pub fn links(dir: &Path) -> Result<Links, String> {
    let Some(value) = read(dir, LINKS)? else {
        return Ok(Links::new());
    };
    let links: Links = serde_json::from_value(value).map_err(|e| format!("{LINKS}: {e}"))?;
    for (route, link) in &links {
        let Some((device, uri)) = route.split_once(':') else {
            return Err(format!("Invalid route {route}"));
        };
        if device.is_empty()
            || device.len() > 32
            || !device
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
            || !TagUri::is_public(uri)
            || !TagUri::is_public(&link.name)
        {
            return Err(format!("Invalid route {route}"));
        }
    }
    Ok(links)
}

pub const RULES: &str = "symbol-rules.json";

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Scope {
    Private,
    Runtime,
    #[default]
    Public,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Policy {
    pub name: String,
    pub scope: Scope,
    /// Paired node IDs allowed on the peer data plane. Empty means all paired viewers.
    #[serde(default)]
    pub consumers: Vec<String>,
}

pub type Policies = BTreeMap<String, Policy>;

pub fn policies(dir: &Path) -> Result<Policies, String> {
    let Some(value) = read(dir, RULES)? else {
        return Ok(Policies::new());
    };
    let policies: Policies = serde_json::from_value(value).map_err(|e| format!("{RULES}: {e}"))?;
    if policies.iter().any(|(uri, p)| {
        !TagUri::is_public(uri)
            || !TagUri::is_public(&p.name)
            || p.scope == Scope::Private
            || p.consumers.iter().any(|id| id.trim().is_empty())
    }) {
        return Err(format!("Invalid {RULES}"));
    }
    Ok(policies)
}

pub fn allows(policies: &Policies, uri: &str, peer: Option<&str>) -> bool {
    TagUri::is_public(uri)
        && policies.get(uri).is_none_or(|p| {
            p.scope == Scope::Public
                && peer
                    .is_none_or(|id| p.consumers.is_empty() || p.consumers.iter().any(|c| c == id))
        })
}

#[derive(Debug, Clone, Serialize)]
pub struct Symbol {
    pub id: String,
    pub name: String,
    pub uri: Option<String>,
    pub source: String,
    pub kind: &'static str,
    pub data_type: Option<String>,
    pub scope: Scope,
    pub consumers: Vec<String>,
    pub references: Vec<String>,
    pub mapping: Option<String>,
}

fn read(dir: &Path, file: &str) -> Result<Option<Value>, String> {
    let path = dir.join(file);
    let bytes = match std::fs::read(&path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("{file}: {e}")),
    };
    serde_json::from_slice(&bytes)
        .map(Some)
        .map_err(|e| format!("{file}: {e}"))
}

fn rows(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}
fn text(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}

fn collect_refs(v: &Value, context: &str, refs: &mut BTreeMap<String, Vec<String>>) {
    match v {
        Value::Object(map) => {
            let label = ["name", "id", "label"]
                .iter()
                .find_map(|k| map.get(*k).and_then(Value::as_str))
                .map(|name| format!("{context} / {name}"))
                .unwrap_or_else(|| context.into());
            for (key, child) in map {
                if matches!(key.as_str(), "tag" | "tagUri" | "tag_uri" | "uri")
                    && !text(child).is_empty()
                {
                    refs.entry(text(child).into())
                        .or_default()
                        .push(label.clone());
                } else {
                    collect_refs(child, &label, refs);
                }
            }
        }
        Value::Array(a) => {
            for child in a {
                collect_refs(child, context, refs)
            }
        }
        _ => {}
    }
}

#[derive(Default)]
struct Index {
    items: Vec<Symbol>,
    refs: BTreeMap<String, Vec<String>>,
    rules: Policies,
}

impl Index {
    fn add(
        &mut self,
        uri: &str,
        kind: &'static str,
        source: String,
        ty: Option<String>,
        mapping: Option<String>,
    ) {
        if !TagUri::is_public(uri) {
            return;
        }
        let policy = self.rules.get(uri);
        self.items.push(Symbol {
            id: uri.into(),
            name: policy.map_or_else(|| uri.into(), |p| p.name.clone()),
            uri: Some(uri.into()),
            source,
            kind,
            data_type: ty,
            scope: policy.map(|p| p.scope.clone()).unwrap_or_default(),
            consumers: policy.map(|p| p.consumers.clone()).unwrap_or_default(),
            references: Vec::new(),
            mapping,
        });
    }

    fn io(&mut self, io: &Value) {
        for c in rows(&io["connections"]) {
            let source = text(&c["id"]);
            for m in rows(&c["config"]["mappings"]) {
                let mut ty = None;
                let mut mapping = None;
                if c["driver"] == "modbus" {
                    let kind = m["data_type"].as_str().unwrap_or("u16");
                    ty = if m["scale"].as_f64().is_some_and(|s| s != 1.0) {
                        Some("LREAL".into())
                    } else {
                        match kind {
                            "u16" | "i16" | "i32" => Some("DINT".into()),
                            "u32" => Some("LINT".into()),
                            "f32" => Some("REAL".into()),
                            _ => None,
                        }
                    };
                    if let (Some(fc), Some(address)) =
                        (m["function_code"].as_u64(), m["address"].as_u64())
                    {
                        mapping = Some(format!("Modbus FC{fc:02} · offset {address} · {kind}"));
                    }
                }
                self.add(text(&m["uri"]), "connection", source.into(), ty, mapping);
            }
        }
    }

    fn runtime(&mut self, instance: &Value) {
        let owner = text(&instance["id"]);
        let programs = instance
            .get("program")
            .into_iter()
            .chain(rows(&instance["programs"]));
        for p in programs {
            let program = text(&p["name"]);
            let path = format!("{owner}.{program}");
            let symbols = rows(&p["symbols"]);
            for binding in rows(&p["published"]) {
                let variable = text(&binding["variable"]);
                let ty = symbols
                    .iter()
                    .find(|s| text(&s["path"]).eq_ignore_ascii_case(variable))
                    .and_then(|s| s["type"].as_str())
                    .map(str::to_string);
                self.add(
                    text(&binding["tag"]),
                    "program",
                    format!("{path}.{variable}"),
                    ty,
                    None,
                );
            }
            for (key, direction) in [("inputs", "reads"), ("outputs", "writes")] {
                for b in rows(&p[key]) {
                    self.refs
                        .entry(text(&b["tag"]).into())
                        .or_default()
                        .push(format!("{path}.{} · {direction}", text(&b["variable"])));
                }
            }
            for s in symbols {
                let v = text(&s["path"]);
                if v.is_empty()
                    || v.starts_with("__")
                    || s["private"] == true
                    || rows(&p["published"])
                        .iter()
                        .any(|b| text(&b["variable"]).eq_ignore_ascii_case(v))
                {
                    continue;
                }
                let db = s["section"] == "external";
                let name = if db {
                    format!("{owner}.{v}")
                } else {
                    format!("{path}.{v}")
                };
                if db && self.items.iter().any(|i| i.name == name) {
                    continue;
                }
                let kind = if db {
                    "data block"
                } else if v.contains('.') {
                    "instance member"
                } else {
                    "variable"
                };
                self.items.push(Symbol {
                    id: format!("decl:{name}"),
                    name,
                    uri: None,
                    source: path.clone(),
                    kind,
                    data_type: s["type"].as_str().map(str::to_owned),
                    scope: if db { Scope::Runtime } else { Scope::Private },
                    consumers: vec![],
                    references: vec![],
                    mapping: None,
                });
            }
        }
    }
}

/// Configuration only. Never infer a process sample or the state of a remote node.
pub fn index(dir: &Path) -> Result<Vec<Symbol>, String> {
    let mut index = Index {
        rules: policies(dir)?,
        ..Index::default()
    };
    if let Some(io) = read(dir, "io.json")? {
        index.io(&io);
    }
    if let Some(cfg) = read(dir, "runtimes.json")? {
        for i in rows(&cfg["instances"]) {
            index.runtime(i);
        }
    }
    for (route, link) in links(dir)? {
        index.items.push(Symbol {
            id: route.clone(),
            name: link.name,
            uri: Some(route.clone()),
            source: route,
            kind: "peer input",
            data_type: link.data_type,
            scope: Scope::Runtime,
            consumers: vec![],
            references: vec![],
            mapping: None,
        });
    }
    for (file, kind) in [
        ("hmi/screens.json", "HMI"),
        ("hmi/faceplates.json", "Faceplate"),
        ("alarms.json", "Alarm"),
        ("tag-exports.json", "OPC UA"),
    ] {
        if let Some(v) = read(dir, file)? {
            if kind == "OPC UA" {
                if let Some(rules) = v.as_object() {
                    for uri in rules.keys() {
                        index.refs.entry(uri.clone()).or_default().push(kind.into());
                    }
                }
            } else {
                collect_refs(&v, kind, &mut index.refs);
            }
        }
    }
    for item in &mut index.items {
        if let Some(uri) = &item.uri {
            item.references = index.refs.get(uri).cloned().unwrap_or_default();
        }
        item.references.sort();
        item.references.dedup();
    }
    index
        .items
        .sort_by_cached_key(|s| s.name.to_ascii_lowercase());
    Ok(index.items)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn tempdir() -> PathBuf {
        let path = std::env::temp_dir().join(format!("mythos-symbols-{}", std::process::id()));
        std::fs::create_dir_all(&path).unwrap();
        path
    }

    #[test]
    fn policies_allow_public_consumers_and_reject_runtime_scope_for_export() {
        let dir = tempdir();
        std::fs::write(
            dir.join(RULES),
            r#"{"Line1.Counter":{"name":"Logic_Line1.Main.Count","scope":"public","consumers":["panel"]}}"#,
        ).unwrap();
        let rules = policies(&dir).unwrap();
        assert!(allows(&rules, "Line1.Counter", Some("panel")));
        assert!(!allows(&rules, "Line1.Counter", Some("other")));
        assert_eq!(rules["Line1.Counter"].name, "Logic_Line1.Main.Count");
    }

    #[test]
    fn index_discovers_modbus_runtime_hmi_and_links() {
        let dir = tempdir();
        std::fs::write(dir.join("io.json"), r#"{"connections":[{"id":"vfd","driver":"modbus","config":{"mappings":[{"uri":"VFD_Conveyor.ActualSpeed","address":0,"function_code":3,"data_type":"u16"}]}}]}"#).unwrap();
        std::fs::write(dir.join("runtimes.json"), r#"{"instances":[{"id":"logic1","module":"vm","run":true,"program":{"name":"Main","symbols":[{"path":"Speed","type":"REAL","private":false,"section":"var"}],"published":[{"variable":"Speed","tag":"Logic_Line1.Main.Speed"}]}}]}"#).unwrap();
        std::fs::write(
            dir.join(LINKS),
            r#"{"panel:Logic_Line1.Main.Speed":{"name":"Line1.Speed","data_type":"REAL"}}"#,
        )
        .unwrap();
        let items = index(&dir).unwrap();
        assert!(items.iter().any(|s| s.name == "VFD_Conveyor.ActualSpeed"
            && s.mapping.as_deref() == Some("Modbus FC03 · offset 0 · u16")));
        assert!(items
            .iter()
            .any(|s| s.name == "Logic_Line1.Main.Speed" && s.kind == "program"));
        assert!(items
            .iter()
            .any(|s| s.name == "Line1.Speed" && s.kind == "peer input"));
    }
}
