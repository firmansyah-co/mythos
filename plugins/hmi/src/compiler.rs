//! Compile a snapshot under the same HMI module lock as saves and releases.
//! The target binds by URI. Controller slot IDs and live values never enter the file.
use crate::faceplate::{FaceplateStore, FaceplateViewKind, ReadStage, ResolvedInstance};
use crate::screens::{self, Stage};
use crate::{body, error, param};
use base64::{engine::general_purpose::STANDARD, Engine};
use minicbor::Encoder;
use mythos_hmi_runtime_core::screen::{
    Kind, Screen, MAX_BYTES, MAX_ELEMENTS, MAX_FIELDS, MAX_STRING, VERSION,
};
use mythos_module::{namespace::TagUri, protocol::HttpCall};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    path::Path,
};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    view: String,
}

type Build<T> = Result<T, Box<dyn std::error::Error>>;

fn string<'a>(item: &'a Value, key: &str) -> Build<&'a str> {
    let s = item[key]
        .as_str()
        .ok_or_else(|| format!("missing or invalid {key}"))?;
    if s.len() > MAX_STRING || s.contains('\0') {
        return Err(format!("invalid {key} or longer than {MAX_STRING} bytes").into());
    }
    Ok(s)
}

fn pixel(item: &Value, key: &str) -> Build<u16> {
    item[key]
        .as_f64()
        .filter(|v| v.fract() == 0.0 && (0.0..=65535.0).contains(v))
        .map(|v| v as u16)
        .ok_or_else(|| format!("{key} must be a whole pixel value between 0 and 65535").into())
}

fn validate_tag(uri: &str) -> Build<()> {
    if uri.is_empty() {
        return Ok(());
    }
    if let Some((device, local)) = uri.split_once(':') {
        if device.is_empty()
            || device.len() > 32
            || !device
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
            || !TagUri::is_public(local)
        {
            return Err(format!("invalid device tag '{uri}'").into());
        }
    } else {
        TagUri::parse(uri)?;
    }
    Ok(())
}

fn write_element(
    enc: &mut Encoder<Vec<u8>>,
    item: &Value,
    size: (u16, u16),
    instances: &[ResolvedInstance],
) -> Build<usize> {
    let id = string(item, "id")?;
    let (x, y) = (pixel(item, "x")?, pixel(item, "y")?);
    let (w, h) = (pixel(item, "width")?, pixel(item, "height")?);
    if w == 0
        || h == 0
        || x.checked_add(w).is_none_or(|n| n > size.0)
        || y.checked_add(h).is_none_or(|n| n > size.1)
    {
        return Err("empty box or element outside the canvas".into());
    }
    enc.array(10)?.str(id)?.u16(x)?.u16(y)?.u16(w)?.u16(h)?;
    match string(item, "type")? {
        "text" => {
            enc.u8(Kind::Text as u8)?
                .str(string(item, "text")?)?
                .str("")?
                .u32(0)?
                .array(0)?;
            Ok(0)
        }
        "io_field" => {
            let uri = string(item, "tag")?;
            validate_tag(uri)?;
            enc.u8(Kind::IoField as u8)?
                .str(string(item, "label")?)?
                .str("")?
                .u32(0)?
                .array(1)?;
            enc.array(4)?
                .str("")?
                .str("")?
                .str(string(item, "unit")?)?
                .str(uri)?;
            Ok(1)
        }
        "faceplate" => {
            let (kind, view) = match string(item, "view")? {
                "SUMMARY_CARD" => (Kind::SummaryCard, FaceplateViewKind::SummaryCard),
                "PID_SYMBOL" => (Kind::PidSymbol, FaceplateViewKind::PidSymbol),
                _ => return Err("unsupported faceplate view".into()),
            };
            let instance = string(item, "instance")?;
            let mut matching = instances.iter().filter(|i| i.id == instance);
            let found = matching
                .next()
                .ok_or("choose an existing faceplate instance")?;
            if matching.next().is_some() {
                return Err("ambiguous faceplate instance".into());
            }
            let version = found
                .resolved_version
                .ok_or("faceplate has no resolved release")?;
            let selected = found
                .views
                .iter()
                .flatten()
                .find(|v| v.kind == view)
                .ok_or("the released faceplate does not provide this view")?;
            if selected.bindings.len() > MAX_FIELDS {
                return Err("too many faceplate fields".into());
            }
            enc.u8(kind as u8)?
                .str(&found.name)?
                .str(&found.id)?
                .u32(version)?
                .array(selected.bindings.len() as u64)?;
            for field in &selected.bindings {
                let mut matches = found
                    .bindings
                    .iter()
                    .filter(|b| b.faceplate_key == field.faceplate_key);
                let uri = matches.next().map_or("", |b| b.tag_uri.as_str());
                if matches.next().is_some() {
                    return Err("ambiguous faceplate binding".into());
                }
                validate_tag(uri)?;
                enc.array(4)?
                    .str(&field.faceplate_key)?
                    .str(&field.udt_property)?
                    .str(field.unit.as_deref().unwrap_or(""))?
                    .str(uri)?;
            }
            Ok(selected.bindings.len())
        }
        other => Err(format!("unsupported element type '{other}'").into()),
    }
}

fn encode(
    project: &str,
    source: &screens::Screen,
    stage: Stage,
    instances: &[ResolvedInstance],
) -> Build<Vec<u8>> {
    if !source.subscreens.is_empty() {
        return Err("sub-screens require a renderer with navigation support".into());
    }
    let canvas = &source.canvas_data;
    let items = canvas["components"]
        .as_array()
        .ok_or("canvas needs a components array")?;
    if items.len() > MAX_ELEMENTS {
        return Err(format!("more than {MAX_ELEMENTS} elements").into());
    }
    // The editor creates screens without dimensions and uses this canvas until first save.
    let width = if canvas.get("width").is_some() {
        pixel(canvas, "width")?
    } else {
        1280
    };
    let height = if canvas.get("height").is_some() {
        pixel(canvas, "height")?
    } else {
        720
    };
    let mut enc = Encoder::new(Vec::new());
    enc.array(8)?
        .str(project)?
        .str(&source.id)?
        .str(&source.name)?
        .bool(stage == Stage::Active)?
        .bool(source.is_root)?
        .u16(width)?
        .u16(height)?
        .array(items.len() as u64)?;
    let mut ids = HashSet::new();
    let mut fields = 0;
    for (i, item) in items.iter().enumerate() {
        let id = string(item, "id").map_err(|why| format!("Element {}: {why}", i + 1))?;
        if id.trim().is_empty() || !ids.insert(id) {
            return Err(format!("Element {} has a blank or duplicate id '{id}'", i + 1).into());
        }
        fields += write_element(&mut enc, item, (width, height), instances)
            .map_err(|why| format!("Element {} ({id}): {why}", i + 1))?;
        if fields > MAX_FIELDS {
            return Err(format!("more than {MAX_FIELDS} fields").into());
        }
        if enc.writer().len() > MAX_BYTES {
            return Err("screen exceeds 256 KiB".into());
        }
    }
    let payload = enc.into_writer();
    let mut outer = Encoder::new(Vec::new());
    outer
        .array(4)?
        .str("MHMI")?
        .u16(VERSION)?
        .bytes(&payload)?
        .u32(crc32fast::hash(&payload))?;
    Ok(outer.into_writer())
}

pub fn compile(call: &HttpCall, data: &Path) -> Result<Value, (u16, Value)> {
    let request: Request = body(call)?;
    let stage = Stage::from_view(Some(&request.view)).map_err(|e| error(400, e))?;
    let project = call
        .project
        .as_deref()
        .ok_or_else(|| error(400, "missing project"))?;
    let id = param(call, "screen");
    let screens = screens::read(data, stage).map_err(crate::refused)?;
    let mut matching = screens.iter().filter(|s| s.id == id);
    let source = matching
        .next()
        .ok_or_else(|| error(404, "Screen not found in the selected version"))?;
    if matching.next().is_some() {
        return Err(error(409, "ambiguous screen id"));
    }
    let instances = if source.canvas_data["components"]
        .as_array()
        .is_some_and(|items| items.iter().any(|i| i["type"] == "faceplate"))
    {
        FaceplateStore::new(data)
            .resolve_instances(ReadStage::Active)
            .map_err(crate::faceplate_error)?
    } else {
        Vec::new()
    };
    let bytes = encode(project, source, stage, &instances).map_err(|e| error(422, e))?;
    // Validate the exact returned image with the target reader. Catalog checks are diagnostic:
    // a workstation can compile for a target whose tags are unavailable here.
    let screen = Screen::decode(&bytes).map_err(|e| error(422, e))?;
    let catalog = call
        .tags
        .as_ref()
        .ok_or_else(|| error(503, "missing tag catalog"))?;
    let ids: HashMap<_, _> = catalog
        .iter()
        .enumerate()
        .map(|(i, key)| (key.as_str(), i as u32))
        .collect();
    let mut unbound = 0;
    let mut unresolved = std::collections::BTreeSet::new();
    let mut fields = 0;
    let mut faceplates = 0;
    for item in screen.elements() {
        if matches!(item.kind, Kind::SummaryCard | Kind::PidSymbol) {
            faceplates += 1;
        }
        for field in item.fields() {
            fields += 1;
            if field.uri.is_empty() {
                unbound += 1;
            } else if !ids.contains_key(field.uri) {
                unresolved.insert(field.uri);
            }
        }
    }
    if unresolved.is_empty() {
        screen
            .load::<MAX_FIELDS>(|uri| ids.get(uri).copied())
            .map_err(|_| error(422, "portable runtime could not load screen"))?;
    }
    Ok(json!({
        "format": "MHMI", "version": VERSION, "view": request.view,
        "project": screen.project, "id": screen.id, "name": screen.name,
        "width": screen.width, "height": screen.height, "elements": screen.elements().count(),
        "fields": fields, "faceplates": faceplates, "unbound": unbound, "unresolved": unresolved,
        "bytes": bytes.len(), "crc32": format!("{:08x}", screen.checksum),
        "artifact_b64": STANDARD.encode(&bytes)
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use mythos_hmi_runtime_core::{Quality, Value as Sample};

    fn source() -> screens::Screen {
        screens::Screen {
            id: "screen_1".into(),
            name: "Boiler".into(),
            is_root: true,
            subscreens: vec![],
            canvas_data: json!({"width":320,"height":240, "editorOnly": "never exported", "components":[
                {"id":"title","type":"text","x":8,"y":8,"width":180,"height":24,"text":"Boiler 1"},
                {"id":"temperature","type":"io_field","x":8,"y":48,"width":200,"height":56,
                    "label":"Steam","tag":"Line.Steam","unit":"°C"},
                {"id":"spare","type":"io_field","x":8,"y":112,"width":200,"height":56,
                    "label":"Spare","tag":"","unit":""}
            ]}),
        }
    }

    #[test]
    fn compiler_matches_the_independent_portable_fixture() {
        let file = encode("plant_a", &source(), Stage::Active, &[]).unwrap();
        assert_eq!(
            file,
            include_bytes!("../../../crates/mythos-hmi-runtime-core/tests/fixtures/boiler.mhmi")
                .as_slice()
        );
        let draft = encode("plant_a", &source(), Stage::Draft, &[]).unwrap();
        assert!(!Screen::decode(&draft).unwrap().released);
        assert_ne!(draft, file);
    }

    #[test]
    fn malformed_or_excess_elements_never_yield_a_partial_screen() {
        let mut s = source();
        let check = |s: &screens::Screen| assert!(encode("p", s, Stage::Draft, &[]).is_err());
        for (key, value) in [
            ("type", json!("future")),
            ("x", json!(-1)),
            ("x", json!(0.1)),
            ("id", json!("title")),
            ("width", json!(0)),
            ("y", json!(230)),
            ("tag", json!("external.field")),
            ("tag", json!("peer:kernel.runtime.time")),
            ("label", json!("A".repeat(MAX_STRING + 1))),
        ] {
            s.canvas_data["components"][1][key] = value;
            check(&s);
            s = source();
        }
        for (index, count) in [(0, MAX_ELEMENTS + 1), (1, MAX_FIELDS + 1)] {
            let mut item = source().canvas_data["components"][index].clone();
            s.canvas_data["components"] = Value::Array(
                (0..count)
                    .map(|i| {
                        item["id"] = json!(format!("id{i}"));
                        item.clone()
                    })
                    .collect(),
            );
            check(&s);
        }
    }

    #[test]
    fn faceplate_snapshot_contains_only_the_placed_view_and_never_acquires_write_access() {
        let mut s = source();
        s.canvas_data["components"] = json!([{"type":"faceplate","instance":"pump","view":"PID_SYMBOL",
            "id":"motor","x":0,"y":0,"width":200,"height":160}]);
        let instance: ResolvedInstance=serde_json::from_value(json!({
            "id":"pump","name":"Pump 1","typeId":"motor","typeVersion":2,"resolvedVersion":2,"frozen":true,
            "views":[{"kind":"PID_SYMBOL","bindings":[{"faceplateKey":"on","udtProperty":"Running","access":"READ_WRITE"}]},
                     {"kind":"DIAGNOSTIC_POPUP","bindings":[{"faceplateKey":"private","udtProperty":"Popup","access":"READ_ONLY"}]}],
            "bindings":[{"faceplateKey":"on","tagUri":"node:Line.Running"}],"warnings":[]
        })).unwrap();
        assert!(encode("p", &s, Stage::Active, &[]).is_err());
        let file = encode("p", &s, Stage::Active, &[instance]).unwrap();
        let screen = Screen::decode(&file).unwrap();
        let element = screen.elements().next().unwrap();
        assert_eq!(
            (
                element.version,
                element.caption,
                element.instance,
                element.kind
            ),
            (2, "Pump 1", "pump", Kind::PidSymbol)
        );
        assert_eq!(element.fields().count(), 1);
        let field = element.fields().next().unwrap();
        assert_eq!((field.member, field.key), ("Running", "on"));
        let mut runtime = screen
            .load::<1>(|uri| (uri == "node:Line.Running").then_some(5))
            .unwrap();
        runtime.sample(5, Sample::Bool(true), Quality::Good);
        assert!(!runtime.request_write(5, Sample::Bool(false)));
    }
}
