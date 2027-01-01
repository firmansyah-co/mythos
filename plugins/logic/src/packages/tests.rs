//! The project's library packages (ADR-015 step 1, stage P1b: the P1 contract R10 to R20, R27,
//! R28), served by [`Logic`] as the server calls it. Every package file is built here in memory
//! with the zip writer; each project is a temporary directory.

use super::*;
use crate::{Event, Logic, LIBRARY_DIR, LOCK_FILE, PACKAGES_CHANGED_EVENT};
use mythos_logic_package::MAX_PACKAGE_BASE64_LEN;
use sha2::{Digest, Sha256};
use std::io::{Cursor, Write};
use std::path::PathBuf;
use zip::write::FileOptions;
use zip::{CompressionMethod, ZipWriter};

// -----------------------------------------------------------------------------
// Projects and calls
// -----------------------------------------------------------------------------

/// A project's directory as the core makes it; `logic` is the module's, made only by a write.
struct Project {
    root: tempfile::TempDir,
    logic: PathBuf,
}

/// A project whose module directory is not made yet.
fn bare() -> Project {
    let root = tempfile::tempdir().unwrap();
    let logic = root.path().join("logic");
    Project { root, logic }
}

/// A project with its module directory.
fn project() -> Project {
    let p = bare();
    std::fs::create_dir_all(&p.logic).unwrap();
    p
}

impl Project {
    /// Every file under the project, with its bytes; not the lock file, which every write
    /// route makes when it takes the lock and which holds nothing (see [`LOCK_FILE`]).
    fn files(&self) -> Vec<(PathBuf, Vec<u8>)> {
        fn walk(dir: &Path, out: &mut Vec<(PathBuf, Vec<u8>)>) {
            for e in std::fs::read_dir(dir).unwrap() {
                let path = e.unwrap().path();
                if path.is_dir() {
                    walk(&path, out);
                } else if !path.ends_with(LOCK_FILE) {
                    let bytes = std::fs::read(&path).unwrap();
                    out.push((path, bytes));
                }
            }
        }
        let mut out = Vec::new();
        walk(self.root.path(), &mut out);
        out.sort();
        out
    }

    fn stored(&self, dir: &str, file: &str) -> PathBuf {
        self.logic.join("packages").join(dir).join(file)
    }

    fn list_file(&self) -> PathBuf {
        self.logic.join("packages.json")
    }
}

struct Answer {
    status: u16,
    body: Value,
    event: Option<Event>,
}

async fn send(
    logic: &Logic,
    p: &Project,
    method: &str,
    route: &str,
    params: &[(&str, &str)],
    body: Option<Value>,
) -> Answer {
    let params: serde_json::Map<String, Value> = params
        .iter()
        .map(|(k, v)| ((*k).to_string(), json!(v)))
        .collect();
    let call: HttpCall = serde_json::from_value(json!({
        "method": method, "route": route, "params": params, "body": body,
        "project": "plant", "data_dir": p.logic.display().to_string(),
    }))
    .unwrap();
    let (reply, event) = logic.serve(&call).await;
    Answer {
        status: reply.status,
        body: reply.body,
        event,
    }
}

fn encoded(file: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(file)
}

async fn add(logic: &Logic, p: &Project, file: &[u8], file_name: Option<&str>) -> Answer {
    let mut body = json!({ "file": encoded(file) });
    if let Some(name) = file_name {
        body["file_name"] = json!(name);
    }
    send(logic, p, "POST", "/packages", &[], Some(body)).await
}

async fn check_file(logic: &Logic, p: &Project, file: &[u8]) -> Answer {
    send(
        logic,
        p,
        "POST",
        "/packages/check",
        &[],
        Some(json!({ "file": encoded(file) })),
    )
    .await
}

async fn get_one(logic: &Logic, p: &Project, id: &str) -> Answer {
    send(
        logic,
        p,
        "GET",
        "/packages/:package",
        &[("package", id)],
        None,
    )
    .await
}

async fn remove_one(logic: &Logic, p: &Project, id: &str) -> Answer {
    send(
        logic,
        p,
        "DELETE",
        "/packages/:package",
        &[("package", id)],
        None,
    )
    .await
}

async fn listed(logic: &Logic, p: &Project) -> Value {
    let a = send(logic, p, "GET", "/packages", &[], None).await;
    assert_eq!(a.status, 200, "{}", a.body);
    a.body
}

fn added(a: &Answer) -> &Value {
    assert_eq!(a.status, 201, "{}", a.body);
    &a.body
}

fn words(a: &Answer) -> &str {
    a.body["error"]
        .as_str()
        .unwrap_or_else(|| panic!("no error: {}", a.body))
}

// -----------------------------------------------------------------------------
// Package files
// -----------------------------------------------------------------------------

const BASE: &str =
    "FUNCTION Twice : INT\nVAR_INPUT x : INT; END_VAR\nTwice := x * 2;\nEND_FUNCTION\n";
const MOTOR: &str = "FUNCTION_BLOCK Motor\nVAR_INPUT start : BOOL; END_VAR\nVAR_OUTPUT speed : INT; END_VAR\nIF start THEN speed := Twice(x := 5); ELSE speed := 0; END_IF;\nEND_FUNCTION_BLOCK\n";

fn sha(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

/// A package file of this id, version, dependencies and sources (`(stem, text)`), its
/// checksums right; no optional manifest field.
fn package(id: &str, version: &str, depends: &[(&str, &str)], sources: &[(&str, &str)]) -> Vec<u8> {
    let files: Vec<String> = sources.iter().map(|(s, _)| format!("src/{s}.st")).collect();
    let manifest = json!({
        "format": 1, "id": id, "name": format!("{id} blocks"), "version": version,
        "form": "source", "languages": ["st"], "files": files,
        "depends": depends.iter().map(|(i, v)| json!({ "id": i, "version": v })).collect::<Vec<_>>(),
        "license": "MIT",
    });
    let mut entries: Vec<(String, Vec<u8>)> = vec![(
        "manifest.json".into(),
        serde_json::to_vec(&manifest).unwrap(),
    )];
    for (stem, text) in sources {
        entries.push((format!("src/{stem}.st"), text.as_bytes().to_vec()));
    }
    let checksums: serde_json::Map<String, Value> = entries
        .iter()
        .map(|(name, bytes)| (name.clone(), json!(sha(bytes))))
        .collect();
    entries.push((
        "checksums.json".into(),
        serde_json::to_vec(&Value::Object(checksums)).unwrap(),
    ));
    let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
    let options = FileOptions::default().compression_method(CompressionMethod::Deflated);
    for (name, bytes) in &entries {
        writer.start_file(name.as_str(), options).unwrap();
        writer.write_all(bytes).unwrap();
    }
    writer.finish().unwrap().into_inner()
}

fn base() -> Vec<u8> {
    package("org.example.base", "1.0.0", &[], &[("base", BASE)])
}

fn motors() -> Vec<u8> {
    package(
        "org.example.motors",
        "1.2.0",
        &[("org.example.base", "1.0.0")],
        &[("motor", MOTOR)],
    )
}

// -----------------------------------------------------------------------------
// Add, list, read, remove
// -----------------------------------------------------------------------------

#[tokio::test]
async fn a_package_is_added_listed_read_and_removed() {
    let logic = Logic::default();
    // No module directory yet: the add is made under the lock all the same.
    let p = bare();
    let file = base();
    let a = add(&logic, &p, &file, Some("base-1.0.0.zip")).await;
    let body = added(&a);
    let entry = json!({ "id": "org.example.base", "version": "1.0.0", "sha256": sha(&file),
        "origin": { "kind": "file", "file_name": "base-1.0.0.zip" } });
    assert_eq!(body["added"], entry);
    assert_eq!(body["versions_checked"], false);
    assert_eq!(
        body["blocks"],
        json!([{ "name": "Twice", "kind": "function", "inputs": [{ "name": "x", "type": "INT" }],
            "outputs": [], "result": "INT" }])
    );
    assert_eq!(
        a.event,
        Some((
            PACKAGES_CHANGED_EVENT,
            json!({ "project": "plant", "package": "org.example.base", "version": "1.0.0", "what": "added" })
        ))
    );
    // Kept whole, and listed.
    assert_eq!(
        std::fs::read(p.stored("org.example.base", "1.0.0.zip")).unwrap(),
        file
    );
    let list: Value = serde_json::from_slice(&std::fs::read(p.list_file()).unwrap()).unwrap();
    assert_eq!(list, json!({ "packages": [entry] }));

    // An origin's file name only when one was given.
    let motors_file = motors();
    let body = added(&add(&logic, &p, &motors_file, None).await).clone();
    assert_eq!(body["added"]["origin"], json!({ "kind": "file" }));
    assert_eq!(body["blocks"][0]["name"], "Motor");

    let all = listed(&logic, &p).await;
    let ids: Vec<&str> = all["packages"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["id"].as_str().unwrap())
        .collect();
    assert_eq!(ids, ["org.example.base", "org.example.motors"]);
    for e in all["packages"].as_array().unwrap() {
        assert_eq!(e["license"], "MIT", "{e}");
        assert_eq!(e["format"], 1, "{e}");
        assert!(e.get("problem").is_none(), "{e}");
    }
    assert_eq!(all["packages"][1]["name"], "org.example.motors blocks");

    let got = get_one(&logic, &p, "org.example.motors").await;
    assert_eq!(got.status, 200, "{}", got.body);
    assert_eq!(got.body["entry"]["sha256"], sha(&motors_file));
    assert_eq!(
        got.body["manifest"]["depends"],
        json!([{ "id": "org.example.base", "version": "1.0.0" }])
    );
    // An optional field the manifest does not have is answered absent.
    assert!(
        got.body["manifest"].get("description").is_none(),
        "{}",
        got.body
    );
    assert_eq!(
        got.body["sources"],
        json!([{ "path": "src/motor.st", "source": MOTOR }])
    );
    assert_eq!(got.body["blocks"][0]["name"], "Motor");
    assert_eq!(got.body["dependents"], json!([]));
    assert!(got.event.is_none());
    let got = get_one(&logic, &p, "org.example.base").await;
    assert_eq!(got.body["dependents"], json!(["org.example.motors"]));

    let gone = remove_one(&logic, &p, "org.example.motors").await;
    assert_eq!(gone.status, 200, "{}", gone.body);
    assert_eq!(
        gone.body,
        json!({ "removed": { "id": "org.example.motors", "version": "1.2.0" } })
    );
    assert_eq!(
        gone.event,
        Some((
            PACKAGES_CHANGED_EVENT,
            json!({ "project": "plant", "package": "org.example.motors", "version": "1.2.0", "what": "removed" })
        ))
    );
    assert!(!p.logic.join("packages/org.example.motors").exists());
    let gone = remove_one(&logic, &p, "org.example.base").await;
    assert_eq!(gone.status, 200, "{}", gone.body);
    let list: Value = serde_json::from_slice(&std::fs::read(p.list_file()).unwrap()).unwrap();
    assert_eq!(list, json!({ "packages": [] }));
    assert!(!p.logic.join("packages/org.example.base").exists());
}

#[tokio::test]
async fn a_package_whose_id_differs_only_in_case_from_one_in_the_project_is_refused() {
    let logic = Logic::default();
    let p = project();
    added(&add(&logic, &p, &base(), None).await);
    let before = p.files();
    for id in ["Org.Example.BASE", "org.example.base"] {
        let other = package(
            id,
            "2.0.0",
            &[],
            &[("other", "FUNCTION Other : INT\nOther := 1;\nEND_FUNCTION\n")],
        );
        let a = add(&logic, &p, &other, None).await;
        assert_eq!(a.status, 409, "{}", a.body);
        assert_eq!(
            words(&a),
            "the project already has package 'org.example.base' 1.0.0; remove it first (an update is ADR-015 step 3)"
        );
        assert!(a.event.is_none());
        let checked = check_file(&logic, &p, &other).await;
        assert_eq!(checked.body["ok"], false);
        assert_eq!(
            checked.body["present"],
            json!({ "version": "1.0.0", "sha256": sha(&base()) })
        );
    }
    assert_eq!(p.files(), before);
}

#[tokio::test]
async fn a_package_whose_dependency_the_project_lacks_is_refused_naming_it() {
    let logic = Logic::default();
    let p = bare();
    let a = add(&logic, &p, &motors(), None).await;
    assert_eq!(a.status, 409, "{}", a.body);
    assert_eq!(
        words(&a),
        "org.example.motors 1.2.0 depends on org.example.base, which the project does not have: add it first"
    );
    assert_eq!(
        a.body["missing"],
        json!([{ "id": "org.example.base", "version": "1.0.0" }])
    );
    assert_eq!(a.body["versions_checked"], false);
    assert!(a.event.is_none());
    // Nothing written: not even the module's directory.
    assert!(!p.logic.exists());
}

#[tokio::test]
async fn a_package_declaring_a_block_the_projects_library_declares_is_refused_naming_both() {
    let logic = Logic::default();
    let p = project();
    std::fs::create_dir_all(p.logic.join(LIBRARY_DIR)).unwrap();
    // Compared without regard to case.
    std::fs::write(
        p.logic.join(LIBRARY_DIR).join("twice.st"),
        "FUNCTION TWICE : INT\nVAR_INPUT x : INT; END_VAR\nTWICE := x;\nEND_FUNCTION\n",
    )
    .unwrap();
    let before = p.files();
    let a = add(&logic, &p, &base(), None).await;
    assert_eq!(a.status, 409, "{}", a.body);
    assert_eq!(
        words(&a),
        "Twice is declared by org.example.base 1.0.0 in src/base.st and by the library source 'logic/library/twice.st'"
    );
    assert_eq!(
        a.body["clashes"],
        json!([{ "name": "Twice", "package_source": "src/base.st", "other": "the library source 'logic/library/twice.st'" }])
    );
    assert_eq!(p.files(), before);
}

#[tokio::test]
async fn a_package_declaring_a_block_another_package_declares_is_refused_naming_both() {
    let logic = Logic::default();
    let p = project();
    added(&add(&logic, &p, &base(), None).await);
    let before = p.files();
    let other = package(
        "org.example.other",
        "1.0.0",
        &[],
        &[(
            "other",
            "FUNCTION twice : INT\nVAR_INPUT x : INT; END_VAR\ntwice := x;\nEND_FUNCTION\n",
        )],
    );
    let a = add(&logic, &p, &other, None).await;
    assert_eq!(a.status, 409, "{}", a.body);
    assert_eq!(
        words(&a),
        "twice is declared by org.example.other 1.0.0 in src/other.st and by org.example.base 1.0.0 in src/base.st"
    );
    assert_eq!(p.files(), before);
}

#[tokio::test]
async fn a_package_declaring_a_block_named_like_a_user_type_is_refused_naming_both() {
    let logic = Logic::default();
    let p = project();
    let types = p.root.path().join("data").join("types");
    std::fs::create_dir_all(&types).unwrap();
    std::fs::write(
        types.join("Twice.st"),
        "TYPE Twice : STRUCT a : INT; END_STRUCT; END_TYPE\n",
    )
    .unwrap();
    let before = p.files();
    let a = add(&logic, &p, &base(), None).await;
    assert_eq!(a.status, 409, "{}", a.body);
    assert_eq!(
        words(&a),
        "Twice is declared by org.example.base 1.0.0 in src/base.st and by the type 'data/types/Twice.st'"
    );
    assert_eq!(p.files(), before);
}

#[tokio::test]
async fn a_type_in_a_package_is_refused() {
    let logic = Logic::default();
    let p = bare();
    let typed = package(
        "org.example.typed",
        "1.0.0",
        &[],
        &[("speed", "TYPE Speed : INT; END_TYPE\n")],
    );
    let a = add(&logic, &p, &typed, None).await;
    assert_eq!(a.status, 400, "{}", a.body);
    assert_eq!(
        words(&a),
        "Speed is a TYPE in org.example.typed's src/speed.st; types in a package come with ADR-015 step 2"
    );
    let program = package(
        "org.example.program",
        "1.0.0",
        &[],
        &[("main", "PROGRAM Main\nEND_PROGRAM\n")],
    );
    let a = add(&logic, &p, &program, None).await;
    assert_eq!(a.status, 400, "{}", a.body);
    assert_eq!(
        words(&a),
        "Main is a PROGRAM in org.example.program's src/main.st; a package holds functions and function blocks"
    );
    assert!(!p.logic.exists());
}

#[tokio::test]
async fn a_package_that_uses_a_block_of_a_package_it_does_not_depend_on_is_refused() {
    let logic = Logic::default();
    let p = project();
    added(&add(&logic, &p, &base(), None).await);
    // A block of the project's library is not taken either: nothing else of the project.
    std::fs::create_dir_all(p.logic.join(LIBRARY_DIR)).unwrap();
    std::fs::write(
        p.logic.join(LIBRARY_DIR).join("helper.st"),
        "FUNCTION Helper : INT\nHelper := 1;\nEND_FUNCTION\n",
    )
    .unwrap();
    let before = p.files();
    for (name, uses) in [("loose", "Twice(x := 5)"), ("helped", "Helper()")] {
        let text = format!(
            "FUNCTION_BLOCK Loose\nVAR_OUTPUT speed : INT; END_VAR\nspeed := {uses};\nEND_FUNCTION_BLOCK\n"
        );
        let file = package(
            &format!("org.example.{name}"),
            "1.0.0",
            &[],
            &[("loose", &text)],
        );
        let a = add(&logic, &p, &file, None).await;
        assert_eq!(a.status, 400, "{}", a.body);
        assert_eq!(
            words(&a),
            format!("org.example.{name} 1.0.0 does not check")
        );
        assert!(
            !a.body["diagnostics"].as_array().unwrap().is_empty(),
            "{}",
            a.body
        );
        assert_eq!(a.body["versions_checked"], false);
    }
    assert_eq!(p.files(), before);
    // The same use with the dependency declared is added.
    added(&add(&logic, &p, &motors(), None).await);
}

#[tokio::test]
async fn removing_a_package_another_depends_on_is_refused_naming_it() {
    let logic = Logic::default();
    let p = project();
    added(&add(&logic, &p, &base(), None).await);
    added(&add(&logic, &p, &motors(), None).await);
    let before = p.files();
    for id in ["org.example.base", "ORG.EXAMPLE.BASE"] {
        let a = remove_one(&logic, &p, id).await;
        assert_eq!(a.status, 409, "{}", a.body);
        assert_eq!(
            words(&a),
            "package 'org.example.base' is a dependency of org.example.motors: remove those first"
        );
        assert_eq!(a.body["dependents"], json!(["org.example.motors"]));
        assert!(a.event.is_none());
    }
    assert_eq!(p.files(), before);
}

#[tokio::test]
async fn an_absent_package_is_404_and_a_parameter_that_is_not_an_id_is_400_in_the_readers_words() {
    let logic = Logic::default();
    let p = project();
    let a = get_one(&logic, &p, "org.example.base").await;
    assert_eq!(a.status, 404, "{}", a.body);
    assert_eq!(words(&a), "the project has no package 'org.example.base'");
    let a = remove_one(&logic, &p, "org.example.base").await;
    assert_eq!(a.status, 404, "{}", a.body);
    assert!(a.event.is_none());
    for bad in ["motors", "org.CON", "org..x", "org.example.motörs"] {
        for a in [
            get_one(&logic, &p, bad).await,
            remove_one(&logic, &p, bad).await,
        ] {
            assert_eq!(a.status, 400, "{bad}: {}", a.body);
            assert_eq!(words(&a), mythos_logic_package::id_problem(bad).unwrap());
        }
    }
    assert!(!p.list_file().exists());
}

// -----------------------------------------------------------------------------
// The file as given
// -----------------------------------------------------------------------------

#[tokio::test]
async fn a_file_over_the_base64_bound_is_refused_before_it_is_decoded() {
    let logic = Logic::default();
    let p = bare();
    // Not base64 at all: a decode first would say so; the bound is said instead.
    let over = "!".repeat(MAX_PACKAGE_BASE64_LEN + 1);
    for route in ["/packages", "/packages/check"] {
        let a = send(
            &logic,
            &p,
            "POST",
            route,
            &[],
            Some(json!({ "file": over })),
        )
        .await;
        assert_eq!(a.status, 400, "{}", a.body);
        assert_eq!(
            words(&a),
            format!(
                "the file is {} characters of base64; at most {MAX_PACKAGE_BASE64_LEN} are taken, the base64 of {} bytes",
                MAX_PACKAGE_BASE64_LEN + 1,
                mythos_logic_package::MAX_PACKAGE_BYTES
            )
        );
        // At the bound it is decoded, and refused as what it is.
        let at = "!".repeat(MAX_PACKAGE_BASE64_LEN);
        let a = send(&logic, &p, "POST", route, &[], Some(json!({ "file": at }))).await;
        assert_eq!(a.status, 400, "{}", a.body);
        assert_eq!(
            words(&a),
            "the file is not base64 of the standard alphabet with padding"
        );
    }
    assert!(!p.logic.exists());
}

#[tokio::test]
async fn a_file_that_is_not_a_package_is_refused_in_the_readers_words_and_nothing_written() {
    let logic = Logic::default();
    let p = bare();
    let not_a_zip = b"not a zip file at all";
    let said = mythos_logic_package::read(not_a_zip).unwrap_err();
    let a = add(&logic, &p, not_a_zip, Some("x.zip")).await;
    assert_eq!(a.status, 400, "{}", a.body);
    assert_eq!(words(&a), said);
    let a = check_file(&logic, &p, not_a_zip).await;
    assert_eq!(a.status, 400, "{}", a.body);
    assert_eq!(words(&a), said);
    // The file name: as given, within its bound, no control character.
    let long = "a".repeat(MAX_FILE_NAME_LEN + 1);
    for (name, said) in [
        (
            long.as_str(),
            format!(
                "file_name is at most {MAX_FILE_NAME_LEN} characters; this one is {}",
                MAX_FILE_NAME_LEN + 1
            ),
        ),
        (
            "a\nb.zip",
            "file_name holds a control character".to_string(),
        ),
        (
            "",
            "file_name is empty: leave it out when there is none".to_string(),
        ),
    ] {
        let a = add(&logic, &p, &base(), Some(name)).await;
        assert_eq!(a.status, 400, "{}", a.body);
        assert_eq!(words(&a), said);
    }
    let a = send(
        &logic,
        &p,
        "POST",
        "/packages",
        &[],
        Some(json!({ "file": encoded(&base()), "url": "x" })),
    )
    .await;
    assert_eq!(a.status, 400, "{}", a.body);
    assert!(!p.logic.exists());
}

// -----------------------------------------------------------------------------
// The check
// -----------------------------------------------------------------------------

#[tokio::test]
async fn the_check_writes_nothing_takes_no_lock_and_its_ok_is_true_exactly_when_the_add_would_succeed(
) {
    let logic = Logic::default();
    // In a project with no module directory, the check makes none (and so no lock file).
    let p = bare();
    let a = check_file(&logic, &p, &base()).await;
    assert_eq!(a.status, 200, "{}", a.body);
    assert_eq!(a.body["ok"], true, "{}", a.body);
    assert_eq!(a.body["sha256"], sha(&base()));
    assert_eq!(a.body["size"], base().len());
    assert_eq!(a.body["package"]["id"], "org.example.base");
    assert_eq!(a.body["blocks"][0]["name"], "Twice");
    assert_eq!(a.body["present"], Value::Null);
    assert!(a.event.is_none());
    assert!(!p.logic.exists());

    // Each case: the check's ok, then the add's answer, on the same project.
    let p = project();
    let loose = package(
        "org.example.loose",
        "1.0.0",
        &[],
        &[("loose", "FUNCTION_BLOCK Loose\nVAR_OUTPUT s : INT; END_VAR\ns := Twice(x := 1);\nEND_FUNCTION_BLOCK\n")],
    );
    let clash = package("org.example.clash", "1.0.0", &[], &[("c", BASE)]);
    let typed = package(
        "org.example.typed",
        "1.0.0",
        &[],
        &[("t", "TYPE T : INT; END_TYPE\n")],
    );
    let cases: Vec<(&str, Vec<u8>, bool)> = vec![
        ("missing", motors(), false),
        ("fine", base(), true),
        ("present", base(), false),
        ("does not check", loose, false),
        ("clash", clash, false),
        ("type", typed, false),
        ("fine with its dependency", motors(), true),
    ];
    for (case, file, adds) in cases {
        let before = p.files();
        let checked = check_file(&logic, &p, &file).await;
        assert_eq!(checked.status, 200, "{case}: {}", checked.body);
        assert!(checked.event.is_none(), "{case}");
        assert_eq!(p.files(), before, "{case}: the check wrote");
        assert!(
            !p.logic.join(LOCK_FILE).exists() || case != "missing",
            "{case}"
        );
        let a = add(&logic, &p, &file, None).await;
        assert_eq!(
            checked.body["ok"],
            json!(a.status == 201),
            "{case}: {} / {}",
            checked.body,
            a.body
        );
        assert_eq!(a.status == 201, adds, "{case}: {}", a.body);
        if !adds {
            assert_eq!(checked.body["refusal"]["error"], a.body["error"], "{case}");
            assert_eq!(checked.body["refusal"]["status"], a.status, "{case}");
        }
    }
}

// -----------------------------------------------------------------------------
// What is stored, read again
// -----------------------------------------------------------------------------

#[tokio::test]
async fn a_listed_package_whose_file_is_missing_is_answered_with_a_problem_and_no_manifest_fields()
{
    let logic = Logic::default();
    let p = project();
    added(&add(&logic, &p, &base(), None).await);
    std::fs::remove_file(p.stored("org.example.base", "1.0.0.zip")).unwrap();
    let all = listed(&logic, &p).await;
    let e = &all["packages"][0];
    assert_eq!(
        e["problem"],
        "logic/packages/org.example.base/1.0.0.zip is missing: logic/packages.json lists the package and its file is not there"
    );
    for key in ["name", "license", "format"] {
        assert!(e.get(key).is_none(), "{key}: {e}");
    }
    let got = get_one(&logic, &p, "org.example.base").await;
    assert_eq!(got.status, 200, "{}", got.body);
    assert_eq!(got.body.as_object().unwrap().len(), 2, "{}", got.body);
    assert_eq!(got.body["problem"], e["problem"]);
    // It can be removed.
    let gone = remove_one(&logic, &p, "org.example.base").await;
    assert_eq!(gone.status, 200, "{}", gone.body);
    assert_eq!(listed(&logic, &p).await, json!({ "packages": [] }));
}

#[tokio::test]
async fn a_listed_package_whose_file_was_changed_is_answered_with_a_problem_and_can_be_removed() {
    let logic = Logic::default();
    let p = project();
    added(&add(&logic, &p, &base(), None).await);
    let stored = p.stored("org.example.base", "1.0.0.zip");
    // Another valid package of the same id and version: it reads, and is not the one added.
    let changed = package(
        "org.example.base",
        "1.0.0",
        &[],
        &[(
            "base",
            "FUNCTION Twice : INT\nVAR_INPUT x : INT; END_VAR\nTwice := x * 3;\nEND_FUNCTION\n",
        )],
    );
    for (file, said) in [
        (changed, "logic/packages/org.example.base/1.0.0.zip does not have the SHA-256 logic/packages.json records; it was changed after it was added".to_string()),
        (b"garbage".to_vec(), format!(
            "logic/packages/org.example.base/1.0.0.zip no longer reads as a package: {}",
            mythos_logic_package::read(b"garbage").unwrap_err()
        )),
    ] {
        std::fs::write(&stored, &file).unwrap();
        let all = listed(&logic, &p).await;
        assert_eq!(all["packages"][0]["problem"], json!(said));
        assert!(all["packages"][0].get("name").is_none());
        let got = get_one(&logic, &p, "org.example.base").await;
        assert_eq!(got.body["problem"], json!(said));
        assert!(got.body.get("manifest").is_none() && got.body.get("sources").is_none());
    }
    // A package added after it cannot be checked against what it declares: said, not guessed.
    let other = package(
        "org.example.other",
        "1.0.0",
        &[],
        &[("o", "FUNCTION O : INT\nO := 1;\nEND_FUNCTION\n")],
    );
    let a = add(&logic, &p, &other, None).await;
    assert_eq!(a.status, 409, "{}", a.body);
    assert!(
        words(&a).contains("no longer reads as a package"),
        "{}",
        a.body
    );
    let gone = remove_one(&logic, &p, "org.example.base").await;
    assert_eq!(gone.status, 200, "{}", gone.body);
    assert!(!stored.exists());
}

#[tokio::test]
async fn a_stored_file_packages_json_does_not_list_is_not_a_package_and_an_add_writes_over_it() {
    let logic = Logic::default();
    let p = project();
    let stored = p.stored("org.example.base", "1.0.0.zip");
    std::fs::create_dir_all(stored.parent().unwrap()).unwrap();
    std::fs::write(&stored, base()).unwrap();
    assert_eq!(listed(&logic, &p).await, json!({ "packages": [] }));
    assert_eq!(get_one(&logic, &p, "org.example.base").await.status, 404);
    // A list made by no read.
    assert!(!p.list_file().exists());
    std::fs::write(&stored, b"left by a stop between two writes").unwrap();
    added(&add(&logic, &p, &base(), None).await);
    assert_eq!(std::fs::read(&stored).unwrap(), base());
}

#[tokio::test]
async fn an_unreadable_packages_json_is_a_500_naming_it_and_is_not_written_over() {
    let logic = Logic::default();
    let p = project();
    let entry = |id: &str, version: &str| json!({ "id": id, "version": version, "sha256": sha(b"x"), "origin": { "kind": "file" } });
    for (text, said) in [
        ("{ not json".to_string(), "key must be a string"),
        (json!({ "packages": [], "more": 1 }).to_string(), "unknown field `more`"),
        (json!({ "packages": [entry("org.example.base", "../../x")] }).to_string(), "is not a package version"),
        (json!({ "packages": [entry("org..base", "1.0.0")] }).to_string(), "is not a package id"),
        (json!({ "packages": [entry("org.example.a", "1.0.0"), entry("ORG.example.A", "1.0.0")] }).to_string(), "one id"),
        (json!({ "packages": [{ "id": "org.example.a", "version": "1.0.0", "sha256": "AB", "origin": { "kind": "file" } }] }).to_string(), "64 lowercase"),
        (json!({ "packages": [{ "id": "org.example.a", "version": "1.0.0", "sha256": sha(b"x"), "origin": { "kind": "url" } }] }).to_string(), "unknown variant"),
    ] {
        std::fs::write(p.list_file(), &text).unwrap();
        let a = send(&logic, &p, "GET", "/packages", &[], None).await;
        assert_eq!(a.status, 500, "{}", a.body);
        let w = words(&a);
        assert!(w.starts_with("logic/packages.json cannot be read as the project's packages: "), "{w}");
        assert!(w.contains(said), "{said}: {w}");
        let a = add(&logic, &p, &base(), None).await;
        assert_eq!(a.status, 500, "{}", a.body);
        assert_eq!(std::fs::read_to_string(p.list_file()).unwrap(), text);
        assert!(!p.logic.join("packages").exists());
    }
}

#[tokio::test]
async fn the_add_writes_the_file_before_the_list() {
    let logic = Logic::default();
    let p = project();
    // The file cannot be written: a directory that holds a file is where it goes.
    let stored = p.stored("org.example.base", "1.0.0.zip");
    std::fs::create_dir_all(&stored).unwrap();
    std::fs::write(stored.join("in-the-way"), b"").unwrap();
    let a = add(&logic, &p, &base(), None).await;
    assert_eq!(a.status, 500, "{}", a.body);
    assert!(a.event.is_none());
    // So the list was never written: no package without its file.
    assert!(!p.list_file().exists());
}

#[tokio::test]
async fn the_remove_writes_the_list_before_it_removes_the_file() {
    let logic = Logic::default();
    let p = project();
    added(&add(&logic, &p, &base(), None).await);
    let stored = p.stored("org.example.base", "1.0.0.zip");
    // The list cannot be written: its temporary's name is a directory that holds a file.
    let tmp = p
        .logic
        .join(format!(".packages.json.{}.tmp", std::process::id()));
    std::fs::create_dir_all(&tmp).unwrap();
    std::fs::write(tmp.join("in-the-way"), b"").unwrap();
    let a = remove_one(&logic, &p, "org.example.base").await;
    assert_eq!(a.status, 500, "{}", a.body);
    assert!(a.event.is_none());
    // So the file was not removed: the package is still listed and still reads.
    assert_eq!(std::fs::read(&stored).unwrap(), base());
    let all = listed(&logic, &p).await;
    assert_eq!(all["packages"][0]["id"], "org.example.base");
    assert!(all["packages"][0].get("problem").is_none(), "{all}");
    std::fs::remove_dir_all(&tmp).unwrap();
    assert_eq!(remove_one(&logic, &p, "org.example.base").await.status, 200);
    assert!(!stored.exists());
}

#[tokio::test]
async fn ids_that_differ_only_in_case_are_one_id_and_one_directory() {
    let logic = Logic::default();
    let p = project();
    let file = package("Org.Example.Base", "1.0.0-RC1", &[], &[("base", BASE)]);
    let body = added(&add(&logic, &p, &file, None).await).clone();
    // The id answered is the manifest's own spelling; the stored path is lower-cased.
    assert_eq!(body["added"]["id"], "Org.Example.Base");
    assert_eq!(
        std::fs::read(p.stored("org.example.base", "1.0.0-rc1.zip")).unwrap(),
        file
    );
    let got = get_one(&logic, &p, "ORG.EXAMPLE.BASE").await;
    assert_eq!(got.status, 200, "{}", got.body);
    assert_eq!(got.body["entry"]["id"], "Org.Example.Base");
    assert_eq!(got.body["manifest"]["version"], "1.0.0-RC1");
    let gone = remove_one(&logic, &p, "org.example.base").await;
    assert_eq!(gone.status, 200, "{}", gone.body);
    assert_eq!(gone.body["removed"]["id"], "Org.Example.Base");
    assert!(!p.logic.join("packages/org.example.base").exists());
}

#[tokio::test]
async fn an_add_past_the_source_bound_is_refused_stating_it() {
    let logic = Logic::default();
    let p = project();
    let library = p.logic.join(LIBRARY_DIR);
    std::fs::create_dir_all(&library).unwrap();
    for k in 0..MAX_SOURCES {
        std::fs::write(library.join(format!("L{k}.st")), b"").unwrap();
    }
    let before = p.files();
    let a = add(&logic, &p, &base(), None).await;
    assert_eq!(a.status, 409, "{}", a.body);
    assert_eq!(
        words(&a),
        format!(
            "with org.example.base 1.0.0 the project would have {} library sources; at most {MAX_SOURCES} are taken",
            MAX_SOURCES + 1
        )
    );
    assert_eq!(p.files(), before);
}

#[test]
fn the_manifest_declares_the_five_package_routes_each_a_tool_that_says_programs_are_compiled_with_it(
) {
    let manifest = crate::manifest();
    let routes: Vec<String> = manifest
        .routes
        .iter()
        .filter(|r| r.path.starts_with("/packages"))
        .map(|r| {
            format!(
                "{} {} {} {}",
                r.method,
                r.path,
                r.tool,
                r.role.as_deref().unwrap_or("-")
            )
        })
        .collect();
    assert_eq!(
        routes,
        [
            "GET /packages list_logic_packages viewer",
            "GET /packages/:package get_logic_package viewer",
            "POST /packages/check check_logic_package viewer",
            "POST /packages add_logic_package engineer",
            "DELETE /packages/:package remove_logic_package engineer",
        ]
    );
    for r in manifest
        .routes
        .iter()
        .filter(|r| r.path.starts_with("/packages"))
    {
        assert!(
            r.summary.contains(crate::COMPILED_WITH) && !r.summary.contains("not compiled"),
            "{}: {}",
            r.tool,
            r.summary
        );
        if r.method == "POST" {
            for said in [
                format!("at most {MAX_PACKAGE_BASE64_LEN} characters"),
                format!("at most {} bytes", mythos_logic_package::MAX_PACKAGE_BYTES),
                "base64".to_string(),
            ] {
                assert!(r.summary.contains(&said), "{}: {said}", r.tool);
            }
        }
    }
}

// -----------------------------------------------------------------------------
// Review findings of P1b: a remove always has a way out, the base64 bound said in what it
// counts, a clash with what cannot be named is not taken as none, the tools name every refusal
// -----------------------------------------------------------------------------

const FN_A: &str = "FUNCTION FnA : INT\nFnA := FnB();\nEND_FUNCTION\n";
const FN_B: &str = "FUNCTION FnB : INT\nFnB := 2;\nEND_FUNCTION\n";

#[tokio::test]
async fn a_package_whose_dependencys_file_is_lost_is_removed_and_then_the_dependency() {
    let logic = Logic::default();
    let p = project();
    added(
        &add(
            &logic,
            &p,
            &package("org.ex.b", "1.0.0", &[], &[("b", FN_B)]),
            None,
        )
        .await,
    );
    let a = package(
        "org.ex.a",
        "1.0.0",
        &[("org.ex.b", "1.0.0")],
        &[("a", FN_A)],
    );
    added(&add(&logic, &p, &a, None).await);
    std::fs::remove_file(p.stored("org.ex.b", "1.0.0.zip")).unwrap();
    let lost = "logic/packages/org.ex.b/1.0.0.zip is missing: logic/packages.json lists the package and its file is not there";
    // The dependency is still named by a package that reads: refused, as R16 says.
    let b = remove_one(&logic, &p, "org.ex.b").await;
    assert_eq!(b.status, 409, "{}", b.body);
    assert_eq!(b.body["dependents"], json!(["org.ex.a"]));
    // The dependent is removed; that the lost one might depend on it is said, not a refusal.
    let gone = remove_one(&logic, &p, "org.ex.a").await;
    assert_eq!(gone.status, 200, "{}", gone.body);
    assert_eq!(
        gone.body,
        json!({ "removed": { "id": "org.ex.a", "version": "1.0.0" },
            "dependents_unknown": [{ "id": "org.ex.b", "problem": lost }] })
    );
    assert!(gone.event.is_some());
    // Then the lost one, which nothing names any more.
    let gone = remove_one(&logic, &p, "org.ex.b").await;
    assert_eq!(gone.status, 200, "{}", gone.body);
    assert_eq!(
        gone.body,
        json!({ "removed": { "id": "org.ex.b", "version": "1.0.0" } })
    );
    assert_eq!(listed(&logic, &p).await, json!({ "packages": [] }));
    assert!(!p.logic.join("packages/org.ex.a").exists());
}

#[tokio::test]
async fn two_listed_packages_whose_files_are_missing_can_each_be_removed() {
    let logic = Logic::default();
    let p = project();
    added(
        &add(
            &logic,
            &p,
            &package("org.ex.a", "1.0.0", &[], &[("a", FN_B)]),
            None,
        )
        .await,
    );
    let b = package(
        "org.ex.b",
        "1.0.0",
        &[],
        &[("b", "FUNCTION FnC : INT\nFnC := 3;\nEND_FUNCTION\n")],
    );
    added(&add(&logic, &p, &b, None).await);
    std::fs::remove_dir_all(p.logic.join("packages")).unwrap();
    for (id, other) in [("org.ex.a", Some("org.ex.b")), ("org.ex.b", None)] {
        let gone = remove_one(&logic, &p, id).await;
        assert_eq!(gone.status, 200, "{id}: {}", gone.body);
        assert_eq!(
            gone.body["dependents_unknown"]
                .as_array()
                .map(|u| u.iter().map(|d| d["id"].clone()).collect::<Vec<_>>()),
            other.map(|o| vec![json!(o)]),
            "{id}: {}",
            gone.body
        );
    }
    assert_eq!(listed(&logic, &p).await, json!({ "packages": [] }));
}

#[tokio::test]
async fn a_dependency_cycle_made_by_hand_is_removed_one_package_at_a_time() {
    let logic = Logic::default();
    let p = project();
    let a = package(
        "org.ex.a",
        "1.0.0",
        &[("org.ex.b", "1.0.0")],
        &[("a", FN_A)],
    );
    let b = package(
        "org.ex.b",
        "1.0.0",
        &[("org.ex.a", "1.0.0")],
        &[("b", FN_B)],
    );
    // c depends on a and is in no cycle: it still refuses a's remove.
    let c = package(
        "org.ex.c",
        "1.0.0",
        &[("org.ex.a", "1.0.0")],
        &[("c", "FUNCTION FnC : INT\nFnC := FnA();\nEND_FUNCTION\n")],
    );
    let mut entries = Vec::new();
    for (id, f) in [("org.ex.a", &a), ("org.ex.b", &b), ("org.ex.c", &c)] {
        std::fs::create_dir_all(p.logic.join("packages").join(id)).unwrap();
        std::fs::write(p.stored(id, "1.0.0.zip"), f).unwrap();
        entries.push(
            json!({ "id": id, "version": "1.0.0", "sha256": sha(f), "origin": { "kind": "file" } }),
        );
    }
    std::fs::write(p.list_file(), json!({ "packages": entries }).to_string()).unwrap();
    let refused = remove_one(&logic, &p, "org.ex.a").await;
    assert_eq!(refused.status, 409, "{}", refused.body);
    assert_eq!(
        words(&refused),
        "package 'org.ex.a' is a dependency of org.ex.c: remove those first"
    );
    assert_eq!(refused.body["dependents"], json!(["org.ex.c"]));
    added_remove(
        &logic,
        &p,
        "org.ex.c",
        json!({ "removed": { "id": "org.ex.c", "version": "1.0.0" } }),
    )
    .await;
    // Now only b depends on a, and a depends on b: the cycle does not refuse, it is said.
    added_remove(
        &logic,
        &p,
        "org.ex.a",
        json!({ "removed": { "id": "org.ex.a", "version": "1.0.0" },
        "dependents_in_a_cycle": ["org.ex.b"] }),
    )
    .await;
    added_remove(
        &logic,
        &p,
        "org.ex.b",
        json!({ "removed": { "id": "org.ex.b", "version": "1.0.0" } }),
    )
    .await;
    assert_eq!(listed(&logic, &p).await, json!({ "packages": [] }));
}

async fn added_remove(logic: &Logic, p: &Project, id: &str, answer: Value) {
    let gone = remove_one(logic, p, id).await;
    assert_eq!(gone.status, 200, "{id}: {}", gone.body);
    assert_eq!(gone.body, answer);
}

#[tokio::test]
async fn a_file_of_text_that_is_not_ascii_past_the_byte_bound_is_refused_as_not_base64() {
    let logic = Logic::default();
    let p = bare();
    // Fewer characters than the bound, more bytes: no count is said that the text does not have.
    let file = "é".repeat(MAX_PACKAGE_BASE64_LEN / 2 + 1);
    assert!(file.chars().count() < MAX_PACKAGE_BASE64_LEN && file.len() > MAX_PACKAGE_BASE64_LEN);
    for route in ["/packages", "/packages/check"] {
        let a = send(
            &logic,
            &p,
            "POST",
            route,
            &[],
            Some(json!({ "file": file })),
        )
        .await;
        assert_eq!(a.status, 400, "{}", a.body);
        assert_eq!(
            words(&a),
            "the file is not base64 of the standard alphabet with padding"
        );
    }
    assert!(!p.logic.exists());
}

#[tokio::test]
async fn a_package_is_refused_while_a_project_source_declares_what_cannot_be_named() {
    let logic = Logic::default();
    let p = project();
    let file = package(
        "org.ex.m",
        "1.0.0",
        &[],
        &[(
            "m",
            "FUNCTION_BLOCK Motor\nVAR_INPUT go : BOOL; END_VAR\nEND_FUNCTION_BLOCK\n",
        )],
    );
    let library = p.logic.join(LIBRARY_DIR);
    std::fs::create_dir_all(&library).unwrap();
    let types = p.root.path().join("data/types");
    std::fs::create_dir_all(&types).unwrap();
    let unknown =
        "so whether org.ex.m 1.0.0 clashes with it is not known; correct it or take it out first";
    let cases: [(PathBuf, &[u8], String); 4] = [
        (
            library.join("Drives.st"),
            b"NAMESPACE N\nFUNCTION_BLOCK Motor\nEND_FUNCTION_BLOCK\nEND_NAMESPACE\n",
            format!("the library source 'logic/library/Drives.st' declares something whose name cannot be read (inside NAMESPACE, CLASS or INTERFACE, which are not read yet, or a declaration whose name is broken), {unknown}"),
        ),
        (
            library.join("Drives.st"),
            b"FUNCTION_BLOCK Motor\xff\nEND_FUNCTION_BLOCK\n",
            "logic/library/Drives.st cannot be read as a library source: ".to_string(),
        ),
        (
            types.join("Shapes.st"),
            b"TYPE Motor\xff : INT; END_TYPE\n",
            "data/types/Shapes.st cannot be read as a type's source: ".to_string(),
        ),
        (
            types.join("Shapes.st"),
            b"CLASS Motor\nEND_CLASS\n",
            format!("the type 'data/types/Shapes.st' declares something whose name cannot be read (inside NAMESPACE, CLASS or INTERFACE, which are not read yet, or a declaration whose name is broken), {unknown}"),
        ),
    ];
    for (path, text, said) in cases {
        std::fs::write(&path, text).unwrap();
        let checked = check_file(&logic, &p, &file).await;
        assert_eq!(checked.status, 200, "{}", checked.body);
        assert_eq!(checked.body["ok"], false, "{}", checked.body);
        assert_eq!(checked.body["refusal"]["status"], 409, "{}", checked.body);
        let error = checked.body["refusal"]["error"].as_str().unwrap();
        assert!(
            error.starts_with(&said) && error.ends_with(unknown),
            "{error}"
        );
        let before = p.files();
        let a = add(&logic, &p, &file, None).await;
        assert_eq!(a.status, 409, "{}", a.body);
        assert_eq!(words(&a), error);
        assert!(a.event.is_none());
        assert_eq!(p.files(), before);
        std::fs::remove_file(&path).unwrap();
    }
    // With those gone, the same package is added.
    added(&add(&logic, &p, &file, None).await);
}

#[tokio::test]
async fn a_package_is_refused_while_the_project_s_types_cannot_be_listed() {
    // Where the directory of types should be there is a file: which types the project has is
    // not known, so whether the package clashes with one is not known either.
    let logic = Logic::default();
    let p = project();
    let file = package(
        "org.ex.m",
        "1.0.0",
        &[],
        &[(
            "m",
            "FUNCTION_BLOCK Motor\nVAR_INPUT go : BOOL; END_VAR\nEND_FUNCTION_BLOCK\n",
        )],
    );
    let data = p.root.path().join("data");
    std::fs::create_dir_all(&data).unwrap();
    std::fs::write(data.join("types"), b"not a directory").unwrap();
    let said = "data/types cannot be read as the project's types: ";
    let unknown =
        "so whether org.ex.m 1.0.0 clashes with it is not known; correct it or take it out first";
    let checked = check_file(&logic, &p, &file).await;
    assert_eq!(checked.status, 200, "{}", checked.body);
    assert_eq!(checked.body["ok"], false, "{}", checked.body);
    assert_eq!(checked.body["refusal"]["status"], 409, "{}", checked.body);
    let error = checked.body["refusal"]["error"].as_str().unwrap();
    assert!(
        error.starts_with(said) && error.ends_with(unknown),
        "{error}"
    );
    let before = p.files();
    let a = add(&logic, &p, &file, None).await;
    assert_eq!(a.status, 409, "{}", a.body);
    assert_eq!(words(&a), error);
    assert!(a.event.is_none());
    assert_eq!(p.files(), before);
    // With a directory there, the same package is added.
    std::fs::remove_file(data.join("types")).unwrap();
    added(&add(&logic, &p, &file, None).await);
}

#[test]
fn the_package_tools_name_every_refusal_and_the_keys_that_carry_it() {
    let manifest = crate::manifest();
    let summary = |tool: &str| {
        manifest
            .routes
            .iter()
            .find(|r| r.tool == tool)
            .unwrap_or_else(|| panic!("no tool {tool}"))
            .summary
            .clone()
    };
    for (tool, said) in [
        ("add_logic_package", "when another package of the project has a file that does not read"),
        ("add_logic_package", "declares something whose name cannot be read"),
        ("add_logic_package", "Nothing of the package is written when it is refused (the module's lock file, logic/.lock.tmp, is made by every write route)"),
        ("check_logic_package", "When 'ok' is false, 'refusal' holds the add's answer: {'status', 'error'}"),
        ("get_logic_package", "answered with 'entry' and 'problem' only"),
        ("get_logic_package", "'dependents_unknown'"),
        ("remove_logic_package", "'dependents_in_a_cycle'"),
        ("remove_logic_package", "'dependents_unknown'"),
    ] {
        assert!(summary(tool).contains(said), "{tool}: {said}");
    }
}

// -----------------------------------------------------------------------------
// Compiled with the project (stage P1c: the P1 contract R21, R22)
// -----------------------------------------------------------------------------

/// A program of Structured Text that calls `Twice`, the base package's function.
const DOUBLER: &str =
    "PROGRAM Doubler\nVAR_OUTPUT y : INT; END_VAR\n  y := Twice(x := 21);\nEND_PROGRAM\n";

/// A program of Structured Text that uses nothing of a library.
const COUNTER: &str = "PROGRAM Counter\nVAR_OUTPUT n : INT; END_VAR\n  n := n + 1;\nEND_PROGRAM\n";

/// A program `name` of Structured Text with `source` saved, its settings as made.
async fn program(logic: &Logic, p: &Project, name: &str, source: &str) {
    let made = send(
        logic,
        p,
        "POST",
        "/programs",
        &[],
        Some(json!({ "name": name })),
    )
    .await;
    assert_eq!(made.status, 201, "{}", made.body);
    let saved = send(
        logic,
        p,
        "PUT",
        "/programs/:program/source",
        &[("program", name)],
        Some(json!({ "source": source })),
    )
    .await;
    assert_eq!(saved.status, 200, "{}", saved.body);
}

/// The check of program `name`'s saved source.
async fn checked(logic: &Logic, p: &Project, name: &str) -> Value {
    let a = send(
        logic,
        p,
        "POST",
        "/programs/:program/check",
        &[("program", name)],
        None,
    )
    .await;
    assert_eq!(a.status, 200, "{}", a.body);
    a.body
}

async fn build_program(logic: &Logic, p: &Project, name: &str) -> Answer {
    send(
        logic,
        p,
        "POST",
        "/programs/:program/build",
        &[("program", name)],
        None,
    )
    .await
}

/// `POST /library/check` of the stored library.
async fn library_checked(logic: &Logic, p: &Project) -> Value {
    let a = send(logic, p, "POST", "/library/check", &[], None).await;
    assert_eq!(a.status, 200, "{}", a.body);
    a.body
}

async fn library_source(logic: &Logic, p: &Project, name: &str, source: &str) {
    let a = send(
        logic,
        p,
        "PUT",
        "/library/:name",
        &[("name", name)],
        Some(json!({ "source": source })),
    )
    .await;
    assert_eq!(a.status, 200, "{}", a.body);
}

/// The configured runtime `Line` running `programs` in one cyclic task.
async fn runtime(logic: &Logic, p: &Project, programs: &[&str]) {
    let a = send(
        logic,
        p,
        "PUT",
        "/runtimes/:runtime",
        &[("runtime", "Line")],
        Some(json!({ "module": "vm", "target": "pc", "run": true, "tasks": [
            { "name": "t", "kind": { "type": "cyclic", "interval_ms": 10 }, "priority": 1, "programs": programs }
        ]})),
    )
    .await;
    assert_eq!(a.status, 200, "{}", a.body);
}

async fn build_runtime(logic: &Logic, p: &Project) -> Answer {
    send(
        logic,
        p,
        "POST",
        "/runtimes/:runtime/build",
        &[("runtime", "Line")],
        None,
    )
    .await
}

/// The diagnostics of an answer that names `source`.
fn about<'a>(diagnostics: &'a Value, source: &str) -> Vec<&'a Value> {
    diagnostics
        .as_array()
        .unwrap_or_else(|| panic!("no diagnostics: {diagnostics}"))
        .iter()
        .filter(|d| d["source"] == source)
        .collect()
}

#[tokio::test]
async fn a_stored_package_changed_after_it_was_added_refuses_every_program_naming_it() {
    let logic = Logic::default();
    let p = project();
    added(&add(&logic, &p, &base(), None).await);
    // One program uses the package, one does not; a runtime runs the second.
    program(&logic, &p, "Doubler", DOUBLER).await;
    program(&logic, &p, "Counter", COUNTER).await;
    runtime(&logic, &p, &["Counter"]).await;
    for name in ["Doubler", "Counter"] {
        assert_eq!(checked(&logic, &p, name).await["ok"], true, "{name}");
    }
    assert_eq!(library_checked(&logic, &p).await["ok"], true);
    let stored = p.stored("org.example.base", "1.0.0.zip");
    let shown = "logic/packages/org.example.base/1.0.0.zip";
    let changed = package(
        "org.example.base",
        "1.0.0",
        &[],
        &[(
            "base",
            "FUNCTION Twice : INT\nVAR_INPUT x : INT; END_VAR\nTwice := x * 3;\nEND_FUNCTION\n",
        )],
    );
    for (file, why) in [
        // Another valid package of the same id and version: it reads, and is not the one added.
        (Some(changed), format!("{shown} does not have the SHA-256 logic/packages.json records; it was changed after it was added")),
        (Some(b"garbage".to_vec()), format!(
            "{shown} no longer reads as a package: {}",
            mythos_logic_package::read(b"garbage").unwrap_err()
        )),
        (None, format!("{shown} is missing: logic/packages.json lists the package and its file is not there")),
    ] {
        match &file {
            Some(bytes) => std::fs::write(&stored, bytes).unwrap(),
            None => std::fs::remove_file(&stored).unwrap(),
        }
        let said = json!({
            "line": 0, "col": 0, "end_line": 0, "end_col": 0, "source": shown,
            "message": format!("package 'org.example.base' 1.0.0 cannot be compiled with the project's programs: {why}"),
        });
        // Every program, the one that does not use it too, and never compiled without it.
        for name in ["Doubler", "Counter"] {
            let check = checked(&logic, &p, name).await;
            assert_eq!(check["ok"], false, "{name}: {check}");
            assert_eq!(check["diagnostics"], json!([said]), "{name}");
        }
        // Built alone, and in a runtime (Counter is in Line).
        let build = build_program(&logic, &p, "Doubler").await;
        assert_eq!(build.status, 400, "{}", build.body);
        assert_eq!(build.body["diagnostics"], json!([said]));
        let built = build_runtime(&logic, &p).await;
        assert_eq!(built.status, 400, "{}", built.body);
        assert_eq!(built.body["diagnostics"], json!([said]));
        let library = library_checked(&logic, &p).await;
        assert_eq!(
            library,
            json!({ "ok": false, "diagnostics": [said] }),
            "no blocks of a library that does not check"
        );
    }
    // Put back as it was added: every program compiles again.
    std::fs::write(&stored, base()).unwrap();
    for name in ["Doubler", "Counter"] {
        assert_eq!(checked(&logic, &p, name).await["ok"], true, "{name}");
    }
}

#[tokio::test]
async fn a_packages_json_that_cannot_be_read_refuses_every_program_naming_it() {
    let logic = Logic::default();
    let p = project();
    program(&logic, &p, "Counter", COUNTER).await;
    std::fs::write(p.list_file(), b"{ \"packages\": 7 }").unwrap();
    let check = checked(&logic, &p, "Counter").await;
    assert_eq!(check["ok"], false, "{check}");
    let said = about(&check["diagnostics"], "logic/packages.json");
    assert_eq!(said.len(), 1, "{check}");
    assert!(
        said[0]["message"]
            .as_str()
            .unwrap()
            .starts_with("logic/packages.json cannot be read as the project's packages: "),
        "{check}"
    );
}

#[tokio::test]
async fn a_project_with_packages_and_no_library_compiles_a_program_that_uses_one() {
    let logic = Logic::default();
    let p = project();
    added(&add(&logic, &p, &base(), None).await);
    added(&add(&logic, &p, &motors(), None).await);
    program(&logic, &p, "Doubler", DOUBLER).await;
    let check = checked(&logic, &p, "Doubler").await;
    assert_eq!(check["ok"], true, "{check}");
    assert_eq!(check["diagnostics"], json!([]));
    let build = build_program(&logic, &p, "Doubler").await;
    assert_eq!(build.status, 200, "{}", build.body);
    assert_eq!(build.body["version"], check["version"]);
    // A block of a package that calls a function of the package it depends on.
    program(
        &logic,
        &p,
        "Drive",
        "PROGRAM Drive\nVAR m : Motor; speed : INT; END_VAR\n  m(start := TRUE);\n  speed := m.speed;\nEND_PROGRAM\n",
    )
    .await;
    assert_eq!(checked(&logic, &p, "Drive").await["ok"], true);
    // The runtime build compiles its programs with the packages as the program build does.
    runtime(&logic, &p, &["Doubler", "Drive"]).await;
    let built = build_runtime(&logic, &p).await;
    assert_eq!(built.status, 200, "{}", built.body);
    // A package a program uses is not removed (R24).
    let refused = remove_one(&logic, &p, "org.example.motors").await;
    assert_eq!(refused.status, 409, "{}", refused.body);
    assert_eq!(
        refused.body["users"],
        json!([{ "program": "Drive", "blocks": ["Motor"] }])
    );
    // Without the packages (the list emptied by hand) the same programs do not compile: they
    // were compiled with them.
    std::fs::write(p.list_file(), b"{ \"packages\": [] }").unwrap();
    let check = checked(&logic, &p, "Doubler").await;
    assert_eq!(check["ok"], false, "{check}");
    let built = build_runtime(&logic, &p).await;
    assert_eq!(built.status, 400, "{}", built.body);
}

#[tokio::test]
async fn adding_a_package_no_program_uses_changes_no_programs_version() {
    let logic = Logic::default();
    let p = project();
    program(&logic, &p, "Counter", COUNTER).await;
    let before = checked(&logic, &p, "Counter").await;
    let built_before = build_program(&logic, &p, "Counter").await;
    assert_eq!(built_before.status, 200, "{}", built_before.body);
    // A project of nothing else, then a project with a package and a library source.
    added(&add(&logic, &p, &base(), None).await);
    let after = checked(&logic, &p, "Counter").await;
    assert_eq!(after["ok"], true, "{after}");
    assert_eq!(after["version"], before["version"]);
    let built_after = build_program(&logic, &p, "Counter").await;
    assert_eq!(built_after.status, 200, "{}", built_after.body);
    assert_eq!(built_after.body["version"], built_before.body["version"]);
    assert_eq!(built_after.body["instance"], built_before.body["instance"]);
    library_source(
        &logic,
        &p,
        "Valve",
        "FUNCTION_BLOCK Valve\nVAR_INPUT open : BOOL; END_VAR\nEND_FUNCTION_BLOCK\n",
    )
    .await;
    let with_library = checked(&logic, &p, "Counter").await;
    added(&add(&logic, &p, &motors(), None).await);
    assert_eq!(
        checked(&logic, &p, "Counter").await["version"],
        with_library["version"]
    );
    assert_eq!(with_library["version"], before["version"]);
}

#[tokio::test]
async fn a_library_source_that_clashes_with_a_package_is_told_at_the_library_source() {
    let logic = Logic::default();
    let p = project();
    added(&add(&logic, &p, &base(), None).await);
    program(&logic, &p, "Counter", COUNTER).await;
    // Saved as any text is (the P1 contract H4): then every program is refused, told at the
    // library source in the compiler's words.
    library_source(
        &logic,
        &p,
        "Twice",
        "FUNCTION Twice : INT\nVAR_INPUT x : INT; END_VAR\nTwice := x;\nEND_FUNCTION\n",
    )
    .await;
    let told = "Twice is declared twice: in the library source 'logic/packages/org.example.base/1.0.0/src/base.st' and in the library source 'logic/library/Twice.st'";
    let at_the_library_source = |diagnostics: &Value| {
        let found = about(diagnostics, "logic/library/Twice.st");
        assert_eq!(found.len(), 1, "{diagnostics}");
        assert_eq!(found[0]["message"], told, "{diagnostics}");
        assert!(
            about(
                diagnostics,
                "logic/packages/org.example.base/1.0.0/src/base.st"
            )
            .is_empty(),
            "{diagnostics}"
        );
    };
    // With the stored data checking, and with it not checking (the types left out).
    for data_problem in [false, true] {
        if data_problem {
            let data = p.root.path().join("data");
            std::fs::create_dir_all(&data).unwrap();
            std::fs::write(data.join("blocks.json"), b"not json").unwrap();
        }
        let library = library_checked(&logic, &p).await;
        assert_eq!(library["ok"], false, "{library}");
        at_the_library_source(&library["diagnostics"]);
        let check = checked(&logic, &p, "Counter").await;
        assert_eq!(check["ok"], false, "{check}");
        assert_eq!(
            check.get("project_problems").is_some(),
            data_problem,
            "{check}"
        );
        at_the_library_source(&check["diagnostics"]);
    }
    // A draft is told at its own source too.
    let a = send(
        &logic,
        &p,
        "POST",
        "/library/check",
        &[],
        Some(json!({ "name": "Draft", "source": "FUNCTION_BLOCK TWICE\nEND_FUNCTION_BLOCK\n" })),
    )
    .await;
    assert_eq!(a.status, 200, "{}", a.body);
    assert_eq!(
        about(&a.body["diagnostics"], "logic/library/Draft.st").len(),
        1,
        "{}",
        a.body
    );
}

#[tokio::test]
async fn the_library_check_answers_a_packages_blocks_with_its_id_and_the_projects_own_without() {
    let logic = Logic::default();
    let p = project();
    added(&add(&logic, &p, &base(), None).await);
    added(&add(&logic, &p, &motors(), None).await);
    // A library source that uses a package's block checks with the packages.
    library_source(
        &logic,
        &p,
        "Valve",
        "FUNCTION_BLOCK Valve\nVAR_INPUT open : BOOL; END_VAR\nVAR_OUTPUT pos : INT; END_VAR\npos := Twice(x := 1);\nEND_FUNCTION_BLOCK\n",
    )
    .await;
    let library = library_checked(&logic, &p).await;
    assert_eq!(
        library,
        json!({ "ok": true, "diagnostics": [], "blocks": [
            { "name": "Twice", "kind": "function", "inputs": [{ "name": "x", "type": "INT" }],
              "outputs": [], "result": "INT", "package": "org.example.base" },
            { "name": "Motor", "kind": "function_block", "inputs": [{ "name": "start", "type": "BOOL" }],
              "outputs": [{ "name": "speed", "type": "INT" }], "result": null, "package": "org.example.motors" },
            { "name": "Valve", "source": "logic/library/Valve.st", "kind": "function_block", "inputs": [{ "name": "open", "type": "BOOL" }],
              "outputs": [{ "name": "pos", "type": "INT" }], "result": null },
        ]})
    );
}

// -----------------------------------------------------------------------------
// The add and the remove look at the programs; a build says what it was built with (stage
// P1c: the P1 contract R23, R24, R25)
// -----------------------------------------------------------------------------

/// A program that declares its own `Twice`, as the base package does, and calls it.
const OWN_TWICE: &str = "FUNCTION Twice : INT\nVAR_INPUT x : INT; END_VAR\nTwice := x + x;\nEND_FUNCTION\nPROGRAM Mine\nVAR_OUTPUT y : INT; END_VAR\n  y := Twice(x := 2);\nEND_PROGRAM\n";

/// A program that does not compile, with the project or without it.
const BROKEN: &str = "PROGRAM Broken\nVAR_OUTPUT y : INT; END_VAR\n  y := ;\nEND_PROGRAM\n";

/// A package no other uses, of one function.
fn spare() -> Vec<u8> {
    package(
        "org.example.spare",
        "2.0.0",
        &[],
        &[(
            "spare",
            "FUNCTION Spare : INT\nVAR_INPUT x : INT; END_VAR\nSpare := x - 1;\nEND_FUNCTION\n",
        )],
    )
}

/// A program that calls `Spare`, the spare package's function.
const SPARING: &str =
    "PROGRAM Sparing\nVAR_OUTPUT y : INT; END_VAR\n  y := Spare(x := 3);\nEND_PROGRAM\n";

fn sorted_keys(v: &Value) -> Vec<String> {
    let mut keys: Vec<String> = v
        .as_object()
        .unwrap_or_else(|| panic!("not an object: {v}"))
        .keys()
        .cloned()
        .collect();
    keys.sort();
    keys
}

#[tokio::test]
async fn a_package_that_would_stop_a_program_from_compiling_is_refused_naming_the_program() {
    let logic = Logic::default();
    let p = project();
    // Old projects can contain private functions alongside PROGRAM. A new save cannot.
    program(&logic, &p, "Mine", "PROGRAM Mine END_PROGRAM").await;
    std::fs::write(p.logic.join("programs/Mine.st"), OWN_TWICE).unwrap();
    // A program that does not compile today is not one the package would stop.
    program(&logic, &p, "Broken", BROKEN).await;
    program(&logic, &p, "Counter", COUNTER).await;
    assert_eq!(checked(&logic, &p, "Mine").await["ok"], true);
    assert_eq!(checked(&logic, &p, "Broken").await["ok"], false);
    let before = p.files();
    let file = base();
    let a = add(&logic, &p, &file, None).await;
    assert_eq!(a.status, 409, "{}", a.body);
    let error = words(&a).to_string();
    assert!(
        error.starts_with(
            "org.example.base 1.0.0 would stop program(s) Mine from compiling; nothing was added: Mine: "
        ),
        "{error}"
    );
    assert!(error.contains("Twice is declared twice"), "{error}");
    let stopped = a.body["programs"].as_array().unwrap();
    assert_eq!(stopped.len(), 1, "{}", a.body);
    assert_eq!(stopped[0]["program"], "Mine");
    let diagnostics = stopped[0]["diagnostics"].as_array().unwrap();
    assert!(
        diagnostics.iter().any(|d| d["message"]
            .as_str()
            .unwrap()
            .starts_with("Twice is declared twice")),
        "{}",
        a.body
    );
    assert!(a.event.is_none());
    // Nothing written.
    assert_eq!(p.files(), before);
    // The check says the same, with 'ok' false.
    let c = check_file(&logic, &p, &file).await;
    assert_eq!(c.status, 200, "{}", c.body);
    assert_eq!(c.body["ok"], false);
    assert_eq!(c.body["refusal"], json!({ "status": 409, "error": error }));
    assert_eq!(c.body["programs"], a.body["programs"]);
    assert_eq!(p.files(), before);
    // The program's own function renamed: the package is added, and the check said so first.
    let saved = send(
        &logic,
        &p,
        "PUT",
        "/programs/:program/source",
        &[("program", "Mine")],
        Some(json!({ "source": OWN_TWICE.replace("Twice", "Double") })),
    )
    .await;
    assert_eq!(saved.status, 400, "{}", saved.body);
    assert_eq!(
        std::fs::read_to_string(p.logic.join("programs/Mine.st")).unwrap(),
        OWN_TWICE
    );
    std::fs::write(
        p.logic.join("programs/Mine.st"),
        OWN_TWICE.replace("Twice", "Double"),
    )
    .unwrap();
    let c = check_file(&logic, &p, &file).await;
    assert_eq!(c.body["ok"], true, "{}", c.body);
    assert!(c.body.get("programs").is_none(), "{}", c.body);
    added(&add(&logic, &p, &file, None).await);
}

#[tokio::test]
async fn removing_a_package_a_program_uses_is_refused_naming_the_program_and_the_blocks() {
    let logic = Logic::default();
    let p = project();
    added(&add(&logic, &p, &base(), None).await);
    added(&add(&logic, &p, &motors(), None).await);
    program(&logic, &p, "Doubler", DOUBLER).await;
    program(
        &logic,
        &p,
        "Drive",
        "PROGRAM Drive\nVAR m : Motor; speed : INT; END_VAR\n  m(start := TRUE);\n  speed := m.speed;\nEND_PROGRAM\n",
    )
    .await;
    program(&logic, &p, "Counter", COUNTER).await;
    let before = p.files();
    let refused = remove_one(&logic, &p, "Org.Example.Motors").await;
    assert_eq!(refused.status, 409, "{}", refused.body);
    assert_eq!(
        refused.body,
        json!({
            "error": "package 'org.example.motors' is used by program(s) Drive: Motor; take them out of the programs first",
            "users": [{ "program": "Drive", "blocks": ["Motor"] }],
        })
    );
    assert!(refused.event.is_none());
    assert_eq!(p.files(), before);
    // Drive no longer uses Motor: the package is removed.
    let saved = send(
        &logic,
        &p,
        "PUT",
        "/programs/:program/source",
        &[("program", "Drive")],
        Some(json!({ "source": "PROGRAM Drive\nVAR speed : INT; END_VAR\n  speed := Twice(x := 4);\nEND_PROGRAM\n" })),
    )
    .await;
    assert_eq!(saved.status, 200, "{}", saved.body);
    let gone = remove_one(&logic, &p, "org.example.motors").await;
    assert_eq!(gone.status, 200, "{}", gone.body);
    assert_eq!(
        gone.body,
        json!({ "removed": { "id": "org.example.motors", "version": "1.2.0" } })
    );
    // Base is used by two programs, through the same block.
    let refused = remove_one(&logic, &p, "org.example.base").await;
    assert_eq!(refused.status, 409, "{}", refused.body);
    assert_eq!(
        refused.body,
        json!({
            "error": "package 'org.example.base' is used by program(s) Doubler, Drive: Twice; take them out of the programs first",
            "users": [
                { "program": "Doubler", "blocks": ["Twice"] },
                { "program": "Drive", "blocks": ["Twice"] },
            ],
        })
    );
}

#[tokio::test]
async fn a_program_that_does_not_compile_does_not_refuse_the_remove_and_is_answered_unknown() {
    let logic = Logic::default();
    let p = project();
    added(&add(&logic, &p, &base(), None).await);
    program(&logic, &p, "Doubler", DOUBLER).await;
    program(&logic, &p, "Broken", BROKEN).await;
    let unknown_why = "it does not compile with the project, so whether it uses package 'org.example.base' is not known: ";
    // Used by Doubler: refused, and Broken said beside it.
    let refused = remove_one(&logic, &p, "org.example.base").await;
    assert_eq!(refused.status, 409, "{}", refused.body);
    assert_eq!(
        refused.body["users"],
        json!([{ "program": "Doubler", "blocks": ["Twice"] }])
    );
    let unknown = refused.body["unknown"].as_array().unwrap();
    assert_eq!(unknown.len(), 1, "{}", refused.body);
    assert_eq!(unknown[0]["program"], "Broken");
    assert!(
        unknown[0]["why"].as_str().unwrap().starts_with(unknown_why),
        "{}",
        refused.body
    );
    // The stored file changed: no program compiles, which uses it is not known, and it is
    // removed with each program in 'unknown', never as not using it.
    std::fs::write(p.stored("org.example.base", "1.0.0.zip"), b"garbage").unwrap();
    let gone = remove_one(&logic, &p, "org.example.base").await;
    assert_eq!(gone.status, 200, "{}", gone.body);
    assert_eq!(
        gone.body["removed"],
        json!({ "id": "org.example.base", "version": "1.0.0" })
    );
    let unknown = gone.body["unknown"].as_array().unwrap();
    let names: Vec<&str> = unknown
        .iter()
        .map(|u| u["program"].as_str().unwrap())
        .collect();
    assert_eq!(names, ["Doubler", "Broken"], "{}", gone.body);
    for u in unknown {
        let why = u["why"].as_str().unwrap();
        assert!(why.starts_with(unknown_why), "{why}");
    }
    assert!(
        unknown[0]["why"]
            .as_str()
            .unwrap()
            .contains("logic/packages/org.example.base/1.0.0.zip no longer reads as a package"),
        "{}",
        gone.body
    );
}

#[tokio::test]
async fn a_build_answers_the_logic_modules_version_and_the_packages_the_program_used_and_not_the_others(
) {
    let logic = Logic::default();
    let p = project();
    let (base_file, motors_file, spare_file) = (base(), motors(), spare());
    added(&add(&logic, &p, &base_file, None).await);
    added(&add(&logic, &p, &motors_file, None).await);
    added(&add(&logic, &p, &spare_file, None).await);
    program(&logic, &p, "Doubler", DOUBLER).await;
    program(
        &logic,
        &p,
        "Drive",
        "PROGRAM Drive\nVAR m : Motor; speed : INT; END_VAR\n  m(start := TRUE);\n  speed := m.speed;\nEND_PROGRAM\n",
    )
    .await;
    program(&logic, &p, "Counter", COUNTER).await;
    program(&logic, &p, "Sparing", SPARING).await;
    let base_used =
        json!({ "id": "org.example.base", "version": "1.0.0", "sha256": sha(&base_file) });
    let motors_used =
        json!({ "id": "org.example.motors", "version": "1.2.0", "sha256": sha(&motors_file) });
    let spare_used =
        json!({ "id": "org.example.spare", "version": "2.0.0", "sha256": sha(&spare_file) });
    let with = |packages: Value| json!({ "module": "org.mythos.logic", "module_version": env!("CARGO_PKG_VERSION"), "packages": packages });
    for (name, packages) in [
        ("Doubler", json!([base_used])),
        // Motor calls Twice: a block used through another is used.
        ("Drive", json!([base_used, motors_used])),
        ("Counter", json!([])),
        ("Sparing", json!([spare_used])),
    ] {
        let built = build_program(&logic, &p, name).await;
        assert_eq!(built.status, 200, "{name}: {}", built.body);
        assert_eq!(built.body["built_with"], with(packages), "{name}");
    }
    // A runtime of two programs: each its own, and their union at the top.
    runtime(&logic, &p, &["Doubler", "Sparing"]).await;
    let built = build_runtime(&logic, &p).await;
    assert_eq!(built.status, 200, "{}", built.body);
    assert_eq!(built.body["programs"][0]["name"], "Doubler");
    assert_eq!(built.body["programs"][0]["packages"], json!([base_used]));
    assert_eq!(built.body["programs"][1]["name"], "Sparing");
    assert_eq!(built.body["programs"][1]["packages"], json!([spare_used]));
    assert_eq!(
        built.body["built_with"],
        with(json!([base_used, spare_used]))
    );
}

#[tokio::test]
async fn the_instance_of_a_build_with_a_package_has_exactly_the_keys_it_had() {
    let logic = Logic::default();
    let p = project();
    program(&logic, &p, "Counter", COUNTER).await;
    let alone = build_program(&logic, &p, "Counter").await;
    assert_eq!(alone.status, 200, "{}", alone.body);
    runtime(&logic, &p, &["Counter"]).await;
    let in_runtime = build_runtime(&logic, &p).await;
    assert_eq!(in_runtime.status, 200, "{}", in_runtime.body);
    // The same program, using a package's block.
    let file = base();
    added(&add(&logic, &p, &file, None).await);
    let saved = send(
        &logic,
        &p,
        "PUT",
        "/programs/:program/source",
        &[("program", "Counter")],
        Some(json!({ "source": "PROGRAM Counter\nVAR_OUTPUT n : INT; END_VAR\n  n := Twice(x := n);\nEND_PROGRAM\n" })),
    )
    .await;
    assert_eq!(saved.status, 200, "{}", saved.body);
    let used = json!([{ "id": "org.example.base", "version": "1.0.0", "sha256": sha(&file) }]);
    let built_in_runtime = build_runtime(&logic, &p).await;
    assert_eq!(built_in_runtime.status, 200, "{}", built_in_runtime.body);
    assert_eq!(built_in_runtime.body["built_with"]["packages"], used);
    // Taken out of the runtime, built alone.
    let a = send(
        &logic,
        &p,
        "DELETE",
        "/runtimes/:runtime",
        &[("runtime", "Line")],
        None,
    )
    .await;
    assert_eq!(a.status, 200, "{}", a.body);
    let built = build_program(&logic, &p, "Counter").await;
    assert_eq!(built.status, 200, "{}", built.body);
    assert_eq!(built.body["built_with"]["packages"], used);
    for (before, after) in [
        (&alone.body, &built.body),
        (&in_runtime.body, &built_in_runtime.body),
    ] {
        let (was, is) = (&before["instance"], &after["instance"]);
        assert_eq!(sorted_keys(is), sorted_keys(was), "{is}");
        assert_eq!(
            sorted_keys(&is["program"]),
            sorted_keys(&was["program"]),
            "{is}"
        );
        // Nothing of what it was built with is in the instance, at any depth.
        let text = is.to_string();
        assert!(!text.contains("built_with"), "{text}");
        assert!(!text.contains(&sha(&file)), "{text}");
        assert!(!text.contains("org.example.base"), "{text}");
        // `built_with` is beside the instance, in both answers.
        assert_eq!(sorted_keys(after), sorted_keys(before));
        assert!(after.get("built_with").is_some(), "{after}");
        assert_eq!(before["built_with"]["packages"], json!([]));
    }
}

#[tokio::test]
async fn a_programs_list_that_cannot_be_read_neither_refuses_the_remove_nor_is_taken_as_no_program()
{
    let logic = Logic::default();
    let p = project();
    added(&add(&logic, &p, &base(), None).await);
    program(&logic, &p, "Doubler", DOUBLER).await;
    std::fs::write(p.logic.join("programs.json"), b"{ not json").unwrap();
    let gone = remove_one(&logic, &p, "org.example.base").await;
    assert_eq!(gone.status, 200, "{}", gone.body);
    let unknown = gone.body["unknown"].as_array().unwrap();
    assert_eq!(unknown.len(), 1, "{}", gone.body);
    assert_eq!(unknown[0]["program"], Value::Null);
    let why = unknown[0]["why"].as_str().unwrap();
    assert!(
        why.contains("cannot be read as the project's programs")
            && why.ends_with("; so which programs use package 'org.example.base' is not known"),
        "{why}"
    );
}

// -----------------------------------------------------------------------------
// What the reviews of P1c found (the remove and the library, the words after the fact)
// -----------------------------------------------------------------------------

/// A library source that calls the base package's `Twice`.
const WRAP: &str =
    "FUNCTION Wrap : INT\nVAR_INPUT x : INT; END_VAR\nWrap := Twice(x := x) + 1;\nEND_FUNCTION\n";

#[tokio::test]
async fn removing_a_package_only_a_library_source_uses_is_refused_naming_the_source_and_the_blocks()
{
    let logic = Logic::default();
    let p = project();
    added(&add(&logic, &p, &base(), None).await);
    library_source(&logic, &p, "Wrap", WRAP).await;
    // Counter uses neither the library source nor the package.
    program(&logic, &p, "Counter", COUNTER).await;
    assert_eq!(checked(&logic, &p, "Counter").await["ok"], true);
    assert_eq!(library_checked(&logic, &p).await["ok"], true);
    let before = p.files();
    let refused = remove_one(&logic, &p, "org.example.base").await;
    assert_eq!(refused.status, 409, "{}", refused.body);
    assert_eq!(
        refused.body,
        json!({
            "error": "package 'org.example.base' is used by library source(s) logic/library/Wrap.st: Twice; every program is compiled with the whole library, so none would compile without it; take them out of the library first",
            "library_users": [{ "source": "logic/library/Wrap.st", "blocks": ["Twice"] }],
        })
    );
    assert!(refused.event.is_none());
    assert_eq!(p.files(), before);
    assert_eq!(checked(&logic, &p, "Counter").await["ok"], true);
    // A program that uses it too: both said, in one refusal.
    program(&logic, &p, "Doubler", DOUBLER).await;
    let before = p.files();
    let refused = remove_one(&logic, &p, "org.example.base").await;
    assert_eq!(refused.status, 409, "{}", refused.body);
    assert_eq!(
        refused.body,
        json!({
            "error": "package 'org.example.base' is used by program(s) Doubler: Twice and by library source(s) logic/library/Wrap.st: Twice; take them out of the programs and of the library first",
            "users": [{ "program": "Doubler", "blocks": ["Twice"] }],
            "library_users": [{ "source": "logic/library/Wrap.st", "blocks": ["Twice"] }],
        })
    );
    assert_eq!(p.files(), before);
    // The library source and the program no longer call it: the package is removed.
    send(
        &logic,
        &p,
        "DELETE",
        "/library/:name",
        &[("name", "Wrap")],
        None,
    )
    .await;
    send(
        &logic,
        &p,
        "DELETE",
        "/programs/:program",
        &[("program", "Doubler")],
        None,
    )
    .await;
    let gone = remove_one(&logic, &p, "org.example.base").await;
    assert_eq!(gone.status, 200, "{}", gone.body);
    assert_eq!(checked(&logic, &p, "Counter").await["ok"], true);
}

#[tokio::test]
async fn a_library_that_does_not_check_today_does_not_refuse_the_remove_and_is_answered_unknown() {
    let logic = Logic::default();
    let p = project();
    added(&add(&logic, &p, &base(), None).await);
    library_source(&logic, &p, "Wrap", WRAP).await;
    library_source(
        &logic,
        &p,
        "Bad",
        "FUNCTION Bad : INT\nBad := ;\nEND_FUNCTION\n",
    )
    .await;
    assert_eq!(library_checked(&logic, &p).await["ok"], false);
    let gone = remove_one(&logic, &p, "org.example.base").await;
    assert_eq!(gone.status, 200, "{}", gone.body);
    assert_eq!(
        gone.body["removed"],
        json!({ "id": "org.example.base", "version": "1.0.0" })
    );
    let unknown = gone.body["unknown"].as_array().unwrap();
    assert_eq!(unknown.len(), 1, "{}", gone.body);
    assert_eq!(unknown[0]["library"], "logic/library");
    let why = unknown[0]["why"].as_str().unwrap();
    assert!(
        why.starts_with("the project's library does not check, so whether a library source uses package 'org.example.base' is not known: logic/library/Bad.st: "),
        "{why}"
    );
}

#[tokio::test]
async fn a_remove_while_the_library_directory_cannot_be_listed_goes_through_and_says_what_is_not_known(
) {
    let logic = Logic::default();
    let p = project();
    added(&add(&logic, &p, &base(), None).await);
    std::fs::write(p.logic.join(LIBRARY_DIR), b"not a directory").unwrap();
    let gone = remove_one(&logic, &p, "org.example.base").await;
    assert_eq!(gone.status, 200, "{}", gone.body);
    assert_eq!(
        gone.body["removed"],
        json!({ "id": "org.example.base", "version": "1.0.0" })
    );
    let unknown = gone.body["unknown"].as_array().unwrap();
    assert_eq!(unknown.len(), 1, "{}", gone.body);
    assert_eq!(unknown[0]["program"], Value::Null);
    let why = unknown[0]["why"].as_str().unwrap();
    assert!(
        // The words carry the path as the operating system writes it.
        why.replace('\\', "/").contains("logic/library")
            && why.ends_with(
                "; so which programs and library sources use package 'org.example.base' is not known"
            ),
        "{why}"
    );
    assert_eq!(listed(&logic, &p).await, json!({ "packages": [] }));
}

#[tokio::test]
async fn a_dependency_the_list_no_longer_names_refuses_every_program_naming_both_packages() {
    let logic = Logic::default();
    let p = project();
    added(&add(&logic, &p, &base(), None).await);
    added(&add(&logic, &p, &motors(), None).await);
    program(&logic, &p, "Counter", COUNTER).await;
    // base taken out of the list, as a remove leaves it while motors' file does not read.
    let list: Value = serde_json::from_slice(&std::fs::read(p.list_file()).unwrap()).unwrap();
    let kept: Vec<Value> = list["packages"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|e| e["id"] != "org.example.base")
        .cloned()
        .collect();
    std::fs::write(p.list_file(), json!({ "packages": kept }).to_string()).unwrap();
    let words = "package 'org.example.motors' 1.2.0 cannot be compiled with the project's programs: it depends on package 'org.example.base' 1.0.0, which logic/packages.json does not list; add that package again or remove this one";
    let source = "logic/packages/org.example.motors/1.2.0.zip";
    let counter = checked(&logic, &p, "Counter").await;
    assert_eq!(counter["ok"], false, "{counter}");
    let said = about(&counter["diagnostics"], source);
    assert_eq!(said.len(), 1, "{counter}");
    assert_eq!(said[0]["message"], words);
    let library = library_checked(&logic, &p).await;
    assert_eq!(library["ok"], false, "{library}");
    assert_eq!(about(&library["diagnostics"], source)[0]["message"], words);
    let build = build_program(&logic, &p, "Counter").await;
    assert_eq!(build.status, 400, "{}", build.body);
    // Put back: Counter compiles again.
    std::fs::write(p.list_file(), list.to_string()).unwrap();
    assert_eq!(checked(&logic, &p, "Counter").await["ok"], true);
}

/// The orchestrator's ruling on a review finding (the P1 contract R24, Q4): another package's
/// damage refuses every program, so the remove of a package a program used goes through, and
/// each program is answered in `unknown` with why. Pinned so that the answer says it.
#[tokio::test]
async fn a_used_package_is_removed_while_another_packages_file_does_not_read_and_each_program_says_why(
) {
    let logic = Logic::default();
    let p = project();
    added(&add(&logic, &p, &base(), None).await);
    added(&add(&logic, &p, &spare(), None).await);
    program(&logic, &p, "Sparing", SPARING).await;
    assert_eq!(
        remove_one(&logic, &p, "org.example.spare").await.status,
        409
    );
    std::fs::write(p.stored("org.example.base", "1.0.0.zip"), b"garbage").unwrap();
    let gone = remove_one(&logic, &p, "org.example.spare").await;
    assert_eq!(gone.status, 200, "{}", gone.body);
    let unknown = gone.body["unknown"].as_array().unwrap();
    assert_eq!(unknown.len(), 1, "{}", gone.body);
    assert_eq!(unknown[0]["program"], "Sparing");
    let why = unknown[0]["why"].as_str().unwrap();
    assert!(
        why.starts_with("it does not compile with the project, so whether it uses package 'org.example.spare' is not known: logic/packages/org.example.base/1.0.0.zip: package 'org.example.base' 1.0.0 cannot be compiled with the project's programs: logic/packages/org.example.base/1.0.0.zip no longer reads as a package"),
        "{why}"
    );
    assert_eq!(
        gone.body["dependents_unknown"][0]["id"], "org.example.base",
        "{}",
        gone.body
    );
}

#[tokio::test]
async fn the_library_check_answers_blocks_in_the_order_and_sources_its_tool_description_states() {
    let manifest = crate::manifest();
    let summary = manifest
        .routes
        .iter()
        .find(|r| r.tool == "check_logic_library")
        .unwrap()
        .summary
        .clone();
    for said in [
        "first the packages' blocks, package by package in the order of their ids without regard to case and in each by the path of its source, then the project's own library sources by file name",
        "logic/packages/<id>/<version>/src/<name>.st",
        "logic/packages/<id>/<version>.zip",
        "logic/packages.json",
    ] {
        assert!(summary.contains(said), "{said}");
    }
    assert!(!summary.contains("in the order of the sources by file name"));
    let logic = Logic::default();
    let p = project();
    added(&add(&logic, &p, &base(), None).await);
    // logic/library/Valve.st sorts before logic/packages/... by file name; it comes after.
    library_source(
        &logic,
        &p,
        "Valve",
        "FUNCTION_BLOCK Valve\nVAR_INPUT open : BOOL; END_VAR\nVAR_OUTPUT pos : INT; END_VAR\npos := 0;\nEND_FUNCTION_BLOCK\n",
    )
    .await;
    let library = library_checked(&logic, &p).await;
    let names: Vec<&str> = library["blocks"]
        .as_array()
        .unwrap()
        .iter()
        .map(|b| b["name"].as_str().unwrap())
        .collect();
    assert_eq!(names, ["Twice", "Valve"]);
}

/// A `packages.json` holding serde_json's own key (`mythos_module::raw_value`) is a 500 naming
/// the file, as one that does not read; the same list with the id written plainly is read.
#[tokio::test]
async fn a_packages_json_holding_serde_json_s_own_key_is_a_500_naming_it() {
    let logic = Logic::default();
    let p = project();
    let key = mythos_module::raw_value::RAW_VALUE_KEY;
    let list = |id: &str| {
        format!(
            r#"{{"packages": [{{"id": {id}, "version": "1.0.0", "sha256": "{}",
                "origin": {{"kind": "file"}}}}]}}"#,
            sha(b"x")
        )
    };
    std::fs::write(
        p.list_file(),
        list(&format!(r#"{{"{key}": "\"org.example.base\""}}"#)),
    )
    .unwrap();
    let a = send(&logic, &p, "GET", "/packages", &[], None).await;
    assert_eq!(a.status, 500, "{}", a.body);
    assert_eq!(
        words(&a),
        format!(
            "logic/packages.json holds the key '{key}', which is not taken: a JSON reader may \
             read its object as another value, so what would be read is not the file's text"
        )
    );
    std::fs::write(p.list_file(), list(r#""org.example.base""#)).unwrap();
    let a = send(&logic, &p, "GET", "/packages", &[], None).await;
    assert_eq!(a.status, 200, "{}", a.body);
}
