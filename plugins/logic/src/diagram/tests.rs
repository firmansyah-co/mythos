use super::*;
use crate::{save, source_path, template, write_synced, Programs};

// The editor tests open these exact documents, including the wiring and local IDs.
fn editor_fixture(data: &Path, name: &str) {
    let stored = crate::load(data).unwrap();
    let text = crate::read_source(data, &stored.programs[0])
        .unwrap()
        .replacen(
            concat!("productVersion=\"", env!("CARGO_PKG_VERSION"), "\""),
            "productVersion=\"fixture\"",
            1,
        );
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/diagrams")
        .join(format!("{name}.xml"));
    if std::env::var("MYTHOS_UPDATE_FIXTURES").as_deref() == Ok("1") {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, &text).unwrap();
    }
    assert_eq!(
        std::fs::read_to_string(path).unwrap().replace("\r\n", "\n"),
        text
    );
}

fn setup(lang: &str) -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().join("logic");
    let p: ProgramEntry = serde_json::from_value(json!({
        "name": "Demo", "language": lang, "interval_ms": 20, "runtime": "vm",
        "target": "pc", "run": false, "inputs": [], "outputs": []
    }))
    .unwrap();
    std::fs::create_dir_all(source_path(&data, &p).parent().unwrap()).unwrap();
    write_synced(
        &source_path(&data, &p),
        template("Demo", lang, std::time::UNIX_EPOCH).as_bytes(),
    )
    .unwrap();
    save(&data, &Programs { programs: vec![p] }).unwrap();
    dir
}
fn edit(data: &Path, req: &Value) -> Result<Value> {
    run(
        data,
        "Demo",
        Some(serde_json::from_value(req.clone()).unwrap()),
    )
}
fn preview_apply(data: &Path, ops: Value) -> Value {
    let old = run(data, "Demo", None).unwrap();
    let mut req = json!({"revision":old["revision"],"operations":ops});
    let preview = edit(data, &req).unwrap();
    assert!(preview["preview"].is_string(), "{preview}");
    assert_eq!(old, run(data, "Demo", None).unwrap());
    req["apply"] = json!("wrong");
    assert_eq!(edit(data, &req).unwrap_err().0, 409);
    req["apply"] = preview["preview"].clone();
    let saved = edit(data, &req).unwrap();
    assert_eq!(saved["saved"], true);
    assert_eq!(edit(data, &req).unwrap_err().0, 409);
    let reread = run(data, "Demo", None).unwrap();
    assert_eq!(reread["nodes"], preview["nodes"]);
    assert_eq!(reread["check"]["ok"], true);
    reread
}
#[test]
fn ladder_parallel_timer_round_trip_and_failed_batch() {
    let d = setup("ld");
    let data = &d.path().join("logic");
    let view = preview_apply(
        data,
        json!([
            {"op":"declare","name":"Start","type":"BOOL","scope":"input"},
            {"op":"declare","name":"Run","type":"BOOL","scope":"output"},
            {"op":"declare","name":"Delay","type":"TON","scope":"local"},
            {"op":"rung","paths":[[{"name":"Start"}],[{"name":"Run"}]],"call":{"name":"TON","instance":"Delay","power_in":"IN","power_out":"Q","inputs":{"PT":"T#2s"},"outputs":["ET"]},"coil":"Run"}
        ]),
    );
    assert!(view["check"]["power"].is_array());
    let block = view["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|n| n["kind"] == "block")
        .unwrap();
    assert_eq!(block["pins"]["PT"], "T#2s");
    let updated = preview_apply(
        data,
        json!([{"op":"set","local_id":block["local_id"],"pin":"PT","text":"T#3s"}]),
    );
    editor_fixture(data, "timer");
    let view = updated;
    assert!(view["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .any(|n| n["pins"]["PT"] == "T#3s"));
    assert_eq!(view["declarations"].as_array().unwrap().len(), 3);
    let mut req = json!({"revision":view["revision"],"operations":[{"op":"set","local_id":3,"text":"Missing"}]});
    let preview = edit(data, &req).unwrap();
    assert_eq!(preview["check"]["ok"], false);
    assert!(preview.get("preview").is_none());
    req["apply"] = json!("x");
    assert_eq!(edit(data, &req).unwrap_err().0, 422);
    req["operations"] =
        json!([{"op":"set","local_id":3,"text":"Run"},{"op":"set","local_id":2,"text":"X"}]);
    assert_eq!(edit(data, &req).unwrap_err().0, 400);
    assert_eq!(view, run(data, "Demo", None).unwrap());
}
#[test]
fn stateless_comparison_uses_a_result_pin_and_cannot_overwrite_a_wire() {
    let d = setup("ld");
    let data = &d.path().join("logic");
    let saved = preview_apply(
        data,
        json!([
            {"op":"declare","name":"Enable","type":"BOOL","scope":"input"},
            {"op":"declare","name":"Level","type":"INT","scope":"input"},
            {"op":"declare","name":"High","type":"BOOL","scope":"output"},
            {"op":"rung","paths":[[{"name":"Enable"}]],"coil":"High","call":{
                "name":"GT","power_in":"EN","power_out":"OUT","inputs":{"IN1":"Level","IN2":"5"}
            }}
        ]),
    );
    let nodes = saved["nodes"].as_array().unwrap();
    let block = nodes.iter().find(|n| n["kind"] == "block").unwrap();
    assert!(block.get("instanceName").is_none());
    assert_eq!(block["incoming"][0]["input"], "EN");
    assert_eq!(block["pins"]["IN1"], "Level");
    let coil = nodes.iter().find(|n| n["kind"] == "coil").unwrap();
    assert_eq!(coil["incoming"][0]["output"], "OUT");
    let request = json!({"revision":saved["revision"],"operations":[
        {"op":"set","local_id":block["local_id"],"pin":"EN","text":"TRUE"}
    ]});
    assert_eq!(edit(data, &request).unwrap_err().0, 400);
    assert_eq!(run(data, "Demo", None).unwrap(), saved);
}

#[test]
fn sfc_both_branches_and_inline_actions_compile() {
    for mode in ["alternative", "simultaneous"] {
        let d = setup("sfc");
        let data = &d.path().join("logic");
        let view = preview_apply(
            data,
            json!([
                {"op":"declare","name":"Count","scope":"local","type":"INT"},
                {"op":"step","after":"Start","name":"BeginCycle","condition":"Count < 10","action":"Count := Count + 1;"},
                {"op":"fork","after":"BeginCycle","mode":mode,"join":"Done","paths":[{"name":"First","enter":"TRUE","exit":"TRUE"},{"name":"Second","enter":"TRUE","exit":"TRUE"}]}
            ]),
        );
        assert!(view["check"]["chart"].is_array());
        let changed = preview_apply(data, json!([{"op":"set","local_id":2,"text":"Count > 1"}]));
        assert_eq!(changed["nodes"][1]["text"], "Count > 1");
        editor_fixture(data, mode);
        let req = json!({"revision":changed["revision"],"operations":[{"op":"step","after":"Start","condition":"TRUE","name":"Bad"}]});
        assert_eq!(edit(data, &req).unwrap_err().0, 400);
    }
}

#[test]
fn parallel_rejoins_before_stop_without_modifying_the_series() {
    let d = setup("ld");
    let data = &d.path().join("logic");
    preview_apply(
        data,
        json!([
          {"op":"declare","name":"Start","type":"BOOL","scope":"input"},
          {"op":"declare","name":"Stop","type":"BOOL","scope":"input"},
          {"op":"declare","name":"Run","type":"BOOL","scope":"output"},
          {"op":"rung","paths":[[{"name":"Start"},{"name":"Stop","negated":true}]],"coil":"Run"}
        ]),
    );
    let view = preview_apply(
        data,
        json!([{"op":"parallel","first":3,"last":3,"contact":{"name":"Run"}}]),
    );
    let stop = view["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|n| n["local_id"] == 4)
        .unwrap();
    assert_eq!(stop["text"], "Stop");
    assert_eq!(stop["negated"], "true");
    assert_eq!(stop["incoming"][0]["from"], 3);
    assert_eq!(stop["incoming"][1]["from"], 6);
    editor_fixture(data, "parallel");
    let req = json!({"revision":view["revision"],"operations":[
        {"op":"set","local_id":3,"text":"Run"},
        {"op":"parallel","first":3,"last":4,"contact":{"name":"Run"}}
    ]});
    let (status, report) = edit(data, &req).unwrap_err();
    assert_eq!(status, 400);
    assert_eq!(report["operation_index"], 1);
    assert_eq!(run(data, "Demo", None).unwrap(), view);
}

#[test]
fn editing_inline_text_preserves_foreign_content_and_existing_ids() {
    let src =
        include_str!("../../../../crates/mythos-logic-compiler/tests/sfc/editor_sequence.xml");
    let operation = Operation::Set {
        local_id: 3,
        pin: None,
        text: "batches < 3 AND start".into(),
    };
    let edited = change(src, "sfc", &operation).unwrap();
    assert_eq!(
        edited,
        src.replacen(">start</xhtml:p>", ">batches &lt; 3 AND start</xhtml:p>", 1)
    );
    assert_eq!(
        graph(&edited, "sfc").unwrap()["nodes"][1]["text"],
        "batches < 3 AND start"
    );
    assert!(change(
        src,
        "sfc",
        &Operation::Set {
            local_id: 1,
            pin: None,
            text: "ignored".into()
        }
    )
    .is_err());
    assert!(parse_document(&" ".repeat(MAX_BYTES + 1)).is_err());
}
