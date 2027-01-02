//! Bounded, source-preserving graphical edits. No runtime command is issued here.
mod build;
mod schema;
use super::{error, ProgramEntry, Refusal};
use build::{terminal, Builder};
use roxmltree::{Document, Node};
pub(super) use schema::schema;
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, path::Path};

type Result<T> = std::result::Result<T, Refusal>;
const MAX_BYTES: usize = 1024 * 1024;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Request {
    revision: String,
    operations: Vec<Operation>,
    #[serde(default)]
    apply: Option<String>,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
enum Operation {
    Declare {
        name: String,
        scope: Scope,
        #[serde(rename = "type")]
        ty: String,
    },
    Parallel {
        first: u32,
        last: u32,
        contact: Contact,
    },
    Rung {
        paths: Vec<Vec<Contact>>,
        coil: String,
        call: Option<Call>,
    },
    Step {
        after: String,
        name: String,
        condition: String,
        action: Option<String>,
    },
    Fork {
        after: String,
        mode: Mode,
        paths: Vec<Leg>,
        join: String,
    },
    Set {
        local_id: u32,
        pin: Option<String>,
        text: String,
    },
}
#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum Scope {
    Input,
    Output,
    Local,
}
#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum Mode {
    Alternative,
    Simultaneous,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Contact {
    name: String,
    #[serde(default)]
    negated: bool,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Call {
    name: String,
    instance: Option<String>,
    power_in: String,
    power_out: String,
    #[serde(default)]
    inputs: BTreeMap<String, String>,
    #[serde(default)]
    outputs: Vec<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Leg {
    name: String,
    enter: String,
    exit: String,
    action: Option<String>,
}

fn bad(msg: &str) -> Refusal {
    error(400, msg)
}
fn esc(s: &str) -> String {
    quick_xml::escape::escape(s).into_owned()
}
fn ident(s: &str) -> Result<&str> {
    if super::valid_name(s) {
        Ok(s)
    } else {
        Err(bad(
            "Expected an IEC identifier (up to 64 ASCII characters).",
        ))
    }
}
fn parse_document(source: &str) -> Result<Document<'_>> {
    if source.len() > MAX_BYTES {
        return Err(error(
            413,
            "Diagram exceeds the 1 MiB structured editing limit.",
        ));
    }
    Document::parse_with_options(
        source,
        roxmltree::ParsingOptions {
            nodes_limit: 60000,
            ..Default::default()
        },
    )
    .map_err(|e| error(400, e))
}
fn child<'a>(node: Node<'a, 'a>, tag: &str) -> Result<Node<'a, 'a>> {
    let mut found = node.children().filter(|c| c.has_tag_name(tag));
    found
        .next()
        .filter(|_| found.next().is_none())
        .ok_or_else(|| error(400, format!("Expected exactly one {tag}.")))
}
fn roots<'a>(doc: &'a Document<'a>, lang: &str) -> Result<(Node<'a, 'a>, Node<'a, 'a>)> {
    let pou = child(child(child(doc.root_element(), "types")?, "pous")?, "pou")?;
    let body = child(child(pou, "body")?, &lang.to_uppercase())?;
    Ok((pou, body))
}
fn id(n: Node<'_, '_>) -> Result<u32> {
    n.attribute("localId")
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| bad("Missing or invalid localId."))
}
// Keep the original newline and indentation attached to the following element.
fn insert_xml(source: &mut String, before: usize, xml: &str) {
    let offset = source[..before].trim_end().len();
    source.insert_str(offset, xml);
}

fn splice(source: &str, parent: Node<'_, '_>, xml: &str) -> Result<String> {
    let r = parent.range();
    let raw = &source[r.clone()];
    let mut result = source.to_string();
    if raw.ends_with("/>") {
        let name = raw[1..]
            .split([' ', '/', '\r', '\n', '\t'])
            .next()
            .unwrap_or_default();
        result.replace_range(r.end - 2..r.end, &format!(">{xml}</{name}>"));
    } else {
        let close = raw
            .rfind("</")
            .ok_or_else(|| bad("Expected a closing tag."))?;
        insert_xml(&mut result, r.start + close, xml);
    }
    Ok(result)
}
fn graph(source: &str, lang: &str) -> Result<Value> {
    let doc = parse_document(source)?;
    let (pou, body) = roots(&doc, lang)?;
    let mut nodes = Vec::new();
    // Nested graphical action bodies have their own local ID spaces.
    for n in body.descendants().filter(|n| {
        n.has_attribute("localId")
            && (n.parent_element() == Some(body)
                || n.has_tag_name("action")
                    && n.parent_element().and_then(|p| p.parent_element()) == Some(body))
    }) {
        let mut item = json!({"local_id":id(n)?,"kind":n.tag_name().name()});
        for attr in [
            "name",
            "typeName",
            "instanceName",
            "qualifier",
            "duration",
            "targetName",
            "initialStep",
            "negated",
            "edge",
            "storage",
        ] {
            if let Some(v) = n.attribute(attr) {
                item[attr] = json!(v)
            }
        }
        if n.has_tag_name("action") {
            item["block"] = json!(id(n
                .parent_element()
                .ok_or_else(|| bad("Missing action block."))?)?)
        }
        let mut inputs = Vec::new();
        for x in n.descendants().skip(1).filter(|x| x.is_element()) {
            if x.ancestors().find(|a| a.has_attribute("localId")) != Some(n) {
                continue;
            }
            let pin = x.ancestors().find_map(|a| a.attribute("formalParameter"));
            match x.tag_name().name() {
                "connection" => {
                    let input = x
                        .parent_element()
                        .and_then(|p| p.ancestors().find_map(|a| a.attribute("formalParameter")));
                    inputs.push(json!({
                        "from": x.attribute("refLocalId").and_then(|v|v.parse::<u32>().ok()),
                        "output": x.attribute("formalParameter"), "input": input
                    }));
                }
                "variable" | "expression" | "p" if x.text().is_some() => {
                    if let Some(key) = pin {
                        item["pins"][key] = json!(x.text());
                    } else {
                        item["text"] = json!(x.text());
                    }
                }
                "reference" => item["reference"] = json!(x.attribute("name")),
                _ => {}
            }
        }
        item["incoming"] = json!(inputs);
        nodes.push(item);
    }
    let mut declarations = Vec::new();
    for section in pou
        .children()
        .filter(|n| n.has_tag_name("interface"))
        .flat_map(|n| n.children())
        .filter(Node::is_element)
    {
        for var in section.children().filter(|n| n.has_tag_name("variable")) {
            let ty = var
                .children()
                .find(|n| n.has_tag_name("type"))
                .and_then(|n| n.first_element_child());
            declarations.push(
                json!({"scope":section.tag_name().name(),"name":var.attribute("name"),
              "type":ty.map(|t|t.attribute("name").unwrap_or_else(||t.tag_name().name()))}),
            );
        }
    }
    Ok(json!({"nodes":nodes,"declarations":declarations}))
}

fn change(source: &str, lang: &str, op: &Operation) -> Result<String> {
    let doc = parse_document(source)?;
    let (pou, body) = roots(&doc, lang)?;
    if body.tag_name().namespace().is_some()
        && doc.root_element().default_namespace() != body.tag_name().namespace()
    {
        return Err(bad(
            "This diagram uses prefixed PLCopen elements. Use the source editor.",
        ));
    }
    match op {
        Operation::Declare { name, scope, ty } => {
            let interface = child(pou, "interface")?;
            let group = match scope {
                Scope::Input => "inputVars",
                Scope::Output => "outputVars",
                Scope::Local => "localVars",
            };
            let typ = match ty.as_str() {
                "BOOL" | "SINT" | "INT" | "DINT" | "LINT" | "REAL" | "LREAL" | "TIME" => {
                    format!("<{ty}/>")
                }
                _ => format!(r#"<derived name="{}"/>"#, ident(ty)?),
            };
            let xml = format!(
                r#"<variable name="{}"><type>{typ}</type></variable>"#,
                ident(name)?
            );
            // A separate variable section avoids inheriting RETAIN or CONSTANT.
            splice(
                source,
                interface,
                &format!("\n          <{group}>{xml}</{group}>"),
            )
        }
        Operation::Set {
            local_id,
            pin,
            text,
        } => {
            let mut ids = body
                .children()
                .chain(
                    body.children()
                        .filter(|n| n.has_tag_name("actionBlock"))
                        .flat_map(|n| n.children()),
                )
                .filter(|&x| id(x) == Ok(*local_id));
            let n = ids
                .next()
                .filter(|_| ids.next().is_none())
                .ok_or_else(|| bad("Expected one top-level node or action for this local_id."))?;
            if text.trim().is_empty() || (pin.is_some() && !n.has_tag_name("block")) {
                return Err(bad("Provide non-empty text. Only a call takes a pin."));
            }
            let target = match n.tag_name().name() {
                "block" => {
                    let pin = pin.as_deref().ok_or_else(|| bad("Name an input pin."))?;
                    let variables = child(n, "inputVariables")?;
                    let mut matches = variables.children().filter(|v| {
                        v.has_tag_name("variable")
                            && v.attribute("formalParameter")
                                .is_some_and(|p| p.eq_ignore_ascii_case(pin))
                    });
                    let var = matches
                        .next()
                        .filter(|_| matches.next().is_none())
                        .ok_or_else(|| bad("Unknown or ambiguous call input."))?;
                    let point = child(var, "connectionPointIn")?;
                    if point.children().any(|c| c.has_tag_name("connection")) {
                        return Err(bad("Cannot replace a wired input with text."));
                    }
                    child(point, "expression")?
                }
                "contact" | "coil" => child(n, "variable")?,
                "action" | "transition" => {
                    let container = if n.has_tag_name("transition") {
                        child(n, "condition")?
                    } else {
                        n
                    };
                    child(child(child(container, "inline")?, "ST")?, "p")?
                }
                _ => {
                    return Err(bad(
                        "Set takes a contact, coil, inline ST action or transition.",
                    ))
                }
            };
            let t = target
                .first_child()
                .filter(|c| c.is_text() && c.next_sibling().is_none())
                .ok_or_else(|| bad("Text must be a single editable value."))?;
            let mut result = source.to_string();
            result.replace_range(t.range(), &esc(text));
            Ok(result)
        }
        _ => {
            let mut max = 0;
            for n in pou.descendants().filter(|x| x.has_attribute("localId")) {
                max = max.max(id(n)?)
            }
            let record = pou.descendants().find(|n| {
                n.has_tag_name("localIds")
                    && n.tag_name().namespace() == Some("urn:mythos:logic:ld-editor")
            });
            let mut next = max
                .checked_add(1)
                .ok_or_else(|| bad("No free local IDs."))?;
            if let Some(rec) = record {
                next = next.max(
                    rec.attribute("next")
                        .and_then(|v| v.parse().ok())
                        .ok_or_else(|| bad("Invalid next local ID."))?,
                );
            }
            if next > 2_000_000_000 {
                return Err(bad("No free local IDs."));
            }
            let y = body
                .children()
                .filter_map(|n| {
                    child(n, "position")
                        .ok()?
                        .attribute("y")?
                        .parse::<i32>()
                        .ok()
                })
                .max()
                .unwrap_or_default();
            if y > 1_000_000 {
                return Err(bad("Diagram too tall."));
            }
            let mut b = Builder {
                next,
                y: y + 100,
                xml: String::new(),
            };
            let result = match op {
                Operation::Parallel {
                    first,
                    last,
                    contact,
                } if lang == "ld" => b.parallel(source, body, *first, *last, contact)?,
                Operation::Rung { paths, coil, call } if lang == "ld" => {
                    b.rung(source, body, paths, coil, call.as_ref())?
                }
                Operation::Step {
                    after,
                    name,
                    condition,
                    action,
                } if lang == "sfc" => {
                    let from = terminal(body, after)?;
                    let t = b.transition(from, condition, 0);
                    b.step(t, name, action.as_deref(), 0)?;
                    splice(source, body, &b.xml)?
                }
                Operation::Fork {
                    after,
                    mode,
                    paths,
                    join,
                } if lang == "sfc" => {
                    b.fork(terminal(body, after)?, mode, paths, join)?;
                    splice(source, body, &b.xml)?
                }
                _ => return Err(bad("Operation does not apply to this program language.")),
            };
            if record.is_none() {
                return Ok(result);
            }
            let d = parse_document(&result)?;
            let (new_pou, _) = roots(&d, lang)?;
            let next_attr = new_pou
                .descendants()
                .find(|n| {
                    n.has_tag_name("localIds")
                        && n.tag_name().namespace() == Some("urn:mythos:logic:ld-editor")
                })
                .and_then(|n| n.attribute_node("next"))
                .ok_or_else(|| bad("Missing next local ID."))?;
            let r = next_attr.range_value();
            let mut result = result;
            result.replace_range(r, &b.next.to_string());
            Ok(result)
        }
    }
}

fn revision(entry: &ProgramEntry, source: &str) -> String {
    let mut h = Sha256::new();
    h.update(entry.name.as_bytes());
    h.update([0]);
    h.update(entry.created.as_deref().unwrap_or_default());
    h.update([0]);
    h.update(source);
    hex::encode(h.finalize())
}
pub(super) fn run(data: &Path, name: &str, edit: Option<Request>) -> Result<Value> {
    let programs = super::load(data)?;
    let entry = super::find(&programs, name)?;
    let lang = &entry.language;
    if !matches!(lang.as_str(), "ld" | "sfc") {
        return Err(bad("Structured tools accept LD and SFC programs."));
    }
    let mut source = super::read_source(data, entry)?;
    let rev = revision(entry, &source);
    if let Some(req) = &edit {
        if req.revision != rev {
            return Err(error(409, "Diagram changed. Read it again."));
        }
        if !(1..=32).contains(&req.operations.len()) {
            return Err(bad("Use 1–32 operations."));
        }
        for (index, op) in req.operations.iter().enumerate() {
            source = change(&source, lang, op).map_err(|(status, mut detail)| {
                detail["operation_index"] = json!(index);
                (status, detail)
            })?;
        }
        super::pou::verify(&source, name, lang, true)?;
    }
    let graph = graph(&source, lang)?;
    let check = super::check_program(data, entry, &source)?;
    let ready = check["ok"] == true
        && check["binding_problems"]
            .as_array()
            .is_some_and(Vec::is_empty)
        && check.get("project_problems").is_none();
    let mut result = graph;
    result["language"] = json!(lang);
    result["program"] = json!(name);
    result["revision"] = json!(rev);
    result["check"] = check;
    result["saved"] = json!(false);
    if let Some(req) = edit {
        let target = revision(entry, &source);
        let token = hex::encode(Sha256::digest(format!(
            "{rev}:{target}:{}",
            result["check"]["version"]
        )));
        if let Some(apply) = req.apply {
            if !ready {
                return Err((
                    422,
                    json!({"error":"The candidate failed checks.","check":result["check"]}),
                ));
            }
            if apply != token {
                return Err(error(
                    409,
                    "The candidate or build changed. Preview it again.",
                ));
            }
            super::write_synced(&super::source_path(data, entry), source.as_bytes())?;
            result["revision"] = json!(target);
            result["saved"] = json!(true);
        } else if ready {
            result["preview"] = json!(token);
        }
    }
    Ok(result)
}

#[cfg(test)]
mod tests;
