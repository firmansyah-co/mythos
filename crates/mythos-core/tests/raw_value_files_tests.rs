//! The key serde_json keeps for itself, `$serde_json::private::RawValue`, in JSON that reaches a
//! reader without being a request body: a project's file carried as base64 in a slice upload,
//! the same file placed on disk, a module package's `module.json`. Each is refused where it is
//! read, before it is parsed, naming the file; an ordinary one is read as before. Through the
//! real router, in temporary directories, with no port.

use axum::{
    body::Body,
    http::{Request, StatusCode},
    Router,
};
use mythos_core::{
    api::{create_router, ApiState},
    io::IoConfig,
    plant::{self, Slice},
    runtimes::RuntimesConfig,
    storage::{ControllerStorage, ProjectConfig},
    tag::TagCatalog,
};
use serde_json::{json, Value};
use std::path::Path;
use std::sync::Arc;
use tokio::sync::RwLock;
use tower::ServiceExt;

const KEY: &str = "$serde_json::private::RawValue";
const WHY: &str = "which is not taken: a JSON reader may read its object as another value, so what would be read is not the file's text";

/// An `io.json` whose one connection's `config` is the key's object: it says an object, and a
/// reader of a `Value` reads the object its string holds instead.
fn io_with_key() -> String {
    format!(
        r#"{{"connections": [{{"id": "plc", "driver": "modbus", "poll_interval_ms": 100,
            "config": {{"{KEY}": "{{\"host\": \"10.0.0.9\", \"port\": 502}}"}}}}]}}"#
    )
}

fn io_ordinary() -> String {
    json!({"connections": [{"id": "plc", "driver": "modbus", "poll_interval_ms": 100,
        "config": {"host": "10.0.0.1", "port": 502}}]})
    .to_string()
}

/// A runtime whose output's `safe` value is `safe`.
fn runtimes_with_safe(safe: &str) -> String {
    format!(
        r#"{{"instances": [{{"id": "tank", "module": "vm", "run": true, "program": {{
            "name": "P", "version": "1", "interval_ms": 20, "code": "00",
            "inputs": [{{"variable": "a", "tag": "external.A.B.c"}}],
            "outputs": [{{"variable": "b", "tag": "external.A.B.d", "safe": {safe}}}],
            "published": []}}}}]}}"#
    )
}

/// The output's safe value as the key's object, written with an escape: read, it is `1`.
fn runtimes_with_key() -> String {
    runtimes_with_safe(r#"{"$serde_json::private::RawValue": "1"}"#)
}

fn router(storage: &Arc<ControllerStorage>) -> Router {
    let state = ApiState::<mythos_pal::MemoryShm>::new(
        Arc::clone(storage),
        Arc::new(RwLock::new(TagCatalog::new())),
        None,
    );
    create_router(state)
}

async fn send(
    router: &Router,
    method: &str,
    path: &str,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut request = Request::builder().method(method).uri(path);
    let body = match body {
        Some(body) => {
            request = request.header("content-type", "application/json");
            Body::from(body.to_string())
        }
        None => Body::empty(),
    };
    let response = router
        .clone()
        .oneshot(request.body(body).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
        .await
        .unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

/// The slice of project `p1` in a storage of its own, holding `files` beside its project file.
fn slice_of(files: &[(&str, &str)]) -> Slice {
    let dir = tempfile::tempdir().unwrap();
    let storage = ControllerStorage::new(dir.path()).unwrap();
    storage
        .create_project(&ProjectConfig::new("p1", "Pump house"))
        .unwrap();
    let project = storage.project_dir("p1").unwrap();
    for (name, text) in files {
        std::fs::write(project.join(name), text).unwrap();
    }
    plant::pack(&storage, "p1").unwrap()
}

/// Every file and directory under `root`, with each file's content: what a refusal must leave
/// as it was.
fn listing(root: &Path) -> Vec<(String, Vec<u8>)> {
    fn walk(root: &Path, dir: &Path, out: &mut Vec<(String, Vec<u8>)>) {
        let mut entries: Vec<_> = std::fs::read_dir(dir).unwrap().flatten().collect();
        entries.sort_by_key(|e| e.file_name());
        for entry in entries {
            let path = entry.path();
            let name = path.strip_prefix(root).unwrap().display().to_string();
            if path.is_dir() {
                out.push((format!("{name}/"), Vec::new()));
                walk(root, &path, out);
            } else {
                out.push((name, std::fs::read(&path).unwrap()));
            }
        }
    }
    let mut out = Vec::new();
    walk(root, root, &mut out);
    out
}

async fn upload(router: &Router, slice: &Slice) -> (StatusCode, Value) {
    send(
        router,
        "PUT",
        "/api/v1/slices/p1",
        Some(json!({ "slice": slice, "confirm": true })),
    )
    .await
}

/// Why the files are refused: each one, read without the check, is read as something other
/// than its text. The tests below would be about nothing if this did not hold.
#[test]
fn without_the_check_each_file_is_read_as_something_other_than_its_text() {
    let io: IoConfig = serde_json::from_str(&io_with_key()).unwrap();
    assert_eq!(
        io.connections[0].config,
        json!({"host": "10.0.0.9", "port": 502}),
        "the file shows an object of one key, and the object its string holds is read"
    );
    let runtimes: RuntimesConfig = serde_json::from_str(&runtimes_with_key()).unwrap();
    let read = serde_json::to_value(&runtimes).unwrap();
    assert_eq!(
        read.pointer("/instances/0/program/outputs/0/safe"),
        Some(&json!(1)),
        "the object the file shows is read as the safe value 1: {read}"
    );
}

#[tokio::test]
async fn a_slice_with_the_key_in_a_connection_s_config_or_an_output_s_safe_value_is_refused_and_writes_nothing(
) {
    let dir = tempfile::tempdir().unwrap();
    let storage = Arc::new(ControllerStorage::new(dir.path()).unwrap());
    let router = router(&storage);
    // What the node holds already, which a refused slice must leave as it is.
    let held = slice_of(&[("io.json", &io_ordinary())]);
    let (status, body) = upload(&router, &held).await;
    assert_eq!(status, StatusCode::OK, "{body}");

    for (file, slice) in [
        ("io.json", slice_of(&[("io.json", &io_with_key())])),
        (
            "runtimes.json",
            slice_of(&[
                ("io.json", &io_ordinary()),
                ("runtimes.json", &runtimes_with_key()),
            ]),
        ),
    ] {
        let before = listing(dir.path());
        let (status, body) = upload(&router, &slice).await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{file}: {body}");
        assert_eq!(
            body["error"],
            format!("the slice was not installed: '{file}' holds the key '{KEY}', {WHY}"),
            "{file}"
        );
        assert_eq!(listing(dir.path()), before, "{file}: nothing is written");
        let (_, there) = send(&router, "GET", "/api/v1/slices/p1", None).await;
        assert_eq!(there["hash"], json!(held.hash), "{file}");
    }
}

#[test]
fn installing_a_slice_with_the_key_writes_nothing_whoever_calls_it() {
    let dir = tempfile::tempdir().unwrap();
    let storage = ControllerStorage::new(dir.path()).unwrap();
    let before = listing(dir.path());
    let slice = slice_of(&[("runtimes.json", &runtimes_with_key())]);
    let refused = plant::install(&storage, "p1", &slice).err().unwrap();
    assert_eq!(
        refused.to_string(),
        format!("'runtimes.json' holds the key '{KEY}', {WHY}")
    );
    assert_eq!(listing(dir.path()), before);
}

#[tokio::test]
async fn an_ordinary_slice_uploads_and_reads_back_identically() {
    let slice = slice_of(&[
        ("io.json", &io_ordinary()),
        ("runtimes.json", &runtimes_with_safe("0")),
        // The key's text as a string value is not the key.
        ("notes.json", &json!({ "note": KEY }).to_string()),
    ]);
    let dir = tempfile::tempdir().unwrap();
    let storage = Arc::new(ControllerStorage::new(dir.path()).unwrap());
    let router = router(&storage);
    let (status, body) = upload(&router, &slice).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["hash"], json!(slice.hash));
    let (_, there) = send(&router, "GET", "/api/v1/slices/p1", None).await;
    assert_eq!(there["hash"], json!(slice.hash));
    let project = storage.project_dir("p1").unwrap();
    for file in &slice.files {
        assert_eq!(
            std::fs::read(project.join(&file.path)).unwrap(),
            plant::file_in(&slice, &file.path).unwrap().unwrap(),
            "{}",
            file.path
        );
    }
    let (status, body) = send(&router, "GET", "/api/v1/projects/p1/io", None).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(
        body["config"],
        serde_json::from_str::<Value>(&io_ordinary()).unwrap()
    );
}

#[tokio::test]
async fn a_project_file_on_disk_with_the_key_is_refused_where_it_is_read_naming_it() {
    let dir = tempfile::tempdir().unwrap();
    let storage = Arc::new(ControllerStorage::new(dir.path()).unwrap());
    storage
        .create_project(&ProjectConfig::new("p1", "Pump house"))
        .unwrap();
    let project = storage.project_dir("p1").unwrap();
    let router = router(&storage);
    for (file, text, route) in [
        ("io.json", io_with_key(), "/api/v1/projects/p1/io"),
        (
            "runtimes.json",
            runtimes_with_key(),
            "/api/v1/projects/p1/runtimes",
        ),
    ] {
        let path = project.join(file);
        std::fs::write(&path, &text).unwrap();
        let words = format!("{} holds the key '{KEY}', {WHY}", path.display());
        let (status, body) = send(&router, "GET", route, None).await;
        assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR, "{file}: {body}");
        assert_eq!(body["error"], words, "{file}");
        match file {
            "io.json" => assert_eq!(IoConfig::load(&path).unwrap_err().to_string(), words),
            _ => assert_eq!(RuntimesConfig::load(&path).unwrap_err(), words),
        }
    }
}

/// `mythos module pack` reads the manifest it packs: one with the key is not packed.
#[test]
fn a_module_directory_whose_manifest_holds_the_key_is_not_packed() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(
        dir.path().join("module.json"),
        format!(
            r#"{{"protocol": 1, "id": "notes", "name": "Notes", "version": "1.0.0", "kind": "service",
                "provides": "notes", "description": "d",
                "config_schema": {{"{KEY}": "{{\"type\": \"object\"}}"}}}}"#
        ),
    )
    .unwrap();
    let refused = mythos_core::modules::pack(dir.path()).err().unwrap();
    assert_eq!(
        refused.to_string(),
        format!("module.json holds the key '{KEY}', {WHY}")
    );
}

/// A package as `mythos module pack` lays one out, with `manifest` as its `module.json` and a
/// stand-in executable for this platform; every file listed in `checksums.json`.
fn package_with(manifest: &str) -> Vec<u8> {
    use sha2::Digest;
    use std::io::Write;
    let exe = format!(
        "bin/{}/{}notes{}",
        mythos_core::modules::TARGET,
        mythos_module::MODULE_FILE_PREFIX,
        std::env::consts::EXE_SUFFIX
    );
    let files: Vec<(String, Vec<u8>)> = vec![
        ("module.json".into(), manifest.as_bytes().to_vec()),
        (exe, b"not run by unpack".to_vec()),
    ];
    let sums: serde_json::Map<String, Value> = files
        .iter()
        .map(|(name, bytes)| {
            (
                name.clone(),
                json!(hex::encode(sha2::Sha256::digest(bytes))),
            )
        })
        .collect();
    let mut out = std::io::Cursor::new(Vec::new());
    let mut writer = zip::ZipWriter::new(&mut out);
    for (name, bytes) in files.iter().chain(
        [(
            "checksums.json".to_string(),
            Value::Object(sums).to_string().into_bytes(),
        )]
        .iter(),
    ) {
        writer
            .start_file(name.as_str(), zip::write::FileOptions::default())
            .unwrap();
        writer.write_all(bytes).unwrap();
    }
    writer.finish().unwrap();
    drop(writer);
    out.into_inner()
}

fn zip_with_names(names: impl IntoIterator<Item = String>) -> Vec<u8> {
    use std::io::Write;
    let mut out = std::io::Cursor::new(Vec::new());
    let mut writer = zip::ZipWriter::new(&mut out);
    for name in names {
        writer
            .start_file(name, zip::write::FileOptions::default())
            .unwrap();
        writer.write_all(b"x").unwrap();
    }
    writer.finish().unwrap();
    drop(writer);
    out.into_inner()
}

#[test]
fn a_module_package_rejects_backslash_path_traversal_before_normalizing_files() {
    let package = zip_with_names([r"ui\..\..\escaped.txt".to_string()]);
    let error = mythos_core::modules::unpack(&package).unwrap_err();
    assert!(
        error.to_string().contains("would be written outside"),
        "{error}"
    );
}

#[test]
fn a_module_package_rejects_an_archive_with_too_many_entries() {
    let package = zip_with_names(
        (0..=mythos_core::modules::MAX_PACKAGE_ENTRIES).map(|index| format!("file-{index}")),
    );
    let error = mythos_core::modules::unpack(&package).unwrap_err();
    assert_eq!(
        error.to_string(),
        format!(
            "package has more than {} entries",
            mythos_core::modules::MAX_PACKAGE_ENTRIES
        )
    );
}

#[test]
fn a_module_package_rejects_manifest_names_that_could_escape_install_directories() {
    for value in ["../escaped", r"ui\module", "ui/module"] {
        let text = manifest("{}").replace(
            r#""id": "notes""#,
            &format!(r#""id": {}"#, serde_json::to_string(value).unwrap()),
        );
        let error = mythos_core::modules::unpack(&package_with(&text)).unwrap_err();
        assert!(
            error
                .to_string()
                .contains("id is not a safe single path component"),
            "{value}: {error}"
        );
    }
}

fn manifest(config_schema: &str) -> String {
    format!(
        r#"{{"protocol": 1, "id": "notes", "name": "Notes", "version": "1.0.0", "kind": "service",
            "provides": "notes", "description": "d", "config_schema": {config_schema}}}"#
    )
}

/// The package's `module.json` is read into a manifest whose `config_schema` is a
/// `serde_json::Value`: one holding the key is a bad package, which the install route answers
/// 422 like any other, before anything is written.
#[test]
fn a_module_package_whose_manifest_holds_the_key_is_a_bad_package() {
    let ordinary = mythos_core::modules::unpack(&package_with(&manifest(r#"{"type": "object"}"#)));
    assert_eq!(
        ordinary.unwrap().manifest.config_schema,
        json!({"type": "object"})
    );
    let keyed = package_with(&manifest(&format!(
        r#"{{"{KEY}": "{{\"type\": \"object\"}}"}}"#
    )));
    match mythos_core::modules::unpack(&keyed) {
        Err(mythos_core::modules::ModuleError::BadPackage(words)) => {
            assert_eq!(words, format!("module.json holds the key '{KEY}', {WHY}"))
        }
        Err(other) => panic!("refused otherwise: {other}"),
        Ok(unpacked) => panic!("unpacked: {}", unpacked.manifest.config_schema),
    }
}
