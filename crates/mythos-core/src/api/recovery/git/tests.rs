use super::*;
use crate::storage::ProjectConfig;
use std::{fs, path::Path, process::Command};

fn git(root: &Path, args: &[&str]) {
    assert!(Command::new("git")
        .current_dir(root)
        .args([
            "-c",
            "user.email=test@example.invalid",
            "-c",
            "user.name=Fixture",
            "-c",
            "commit.gpgSign=false",
            "-c",
            "core.autocrlf=false",
            "-c",
            "core.hooksPath=disabled"
        ])
        .args(args)
        .status()
        .unwrap()
        .success());
}

struct Fixture {
    repo: tempfile::TempDir,
    _projects: tempfile::TempDir,
    storage: ControllerStorage,
}

impl Fixture {
    fn new() -> Self {
        let repo = tempfile::tempdir().unwrap();
        let projects = tempfile::tempdir().unwrap();
        let storage = ControllerStorage::new(projects.path()).unwrap();
        storage
            .create_project(&ProjectConfig::new("running", "Running"))
            .unwrap();
        storage.activate_project("running").unwrap();
        let root = repo.path();
        let saved = ControllerStorage::new(root).unwrap();
        saved
            .create_project(&ProjectConfig::new("line", "Line"))
            .unwrap();
        plant::set_device(
            &saved,
            "line",
            Some("pc"),
            "mix",
            "Mixer",
            Some("edge".into()),
        )
        .unwrap();
        fs::write(
            root.join("line--mix/runtimes.json"),
            r#"{"instances":[{"id":"plc","module":"vm","run":true}]}"#,
        )
        .unwrap();
        fs::write(
            root.join("line--mix/logic/mix.xml"),
            "<project><rung/></project>",
        )
        .unwrap();
        git(root, &["init", "-q", "-b", "main", "--object-format=sha1"]);
        git(root, &["add", "."]);
        git(root, &["commit", "-qm", "initial"]);
        git(
            root,
            &[
                "remote",
                "add",
                "origin",
                "https://github.com/example/line.git",
            ],
        );
        Self {
            repo,
            _projects: projects,
            storage,
        }
    }
    fn request(&self, mut body: Value) -> Result<Value> {
        body["repo"] = json!(self.repo.path());
        if body["action"] != "fetch" && body.get("project").is_none() {
            body["project"] = json!("line");
        }
        run(
            &self.storage,
            Some("host".into()),
            serde_json::from_value(body)?,
        )
    }
    fn modify(&self, text: &str) {
        fs::write(self.repo.path().join("line--mix/logic/mix.xml"), text).unwrap();
    }
}

#[test]
fn rejects_dtd_and_undefined_entities_in_attributes_and_text() {
    for xml in [
        "<!DOCTYPE project SYSTEM 'unused'><project/>",
        "<x>&external;</x>",
        "<x value='&external;'/>",
        "<x value='1' value='2'/>",
        "<x></x><y/>",
        "<x>",
        "&amp;<x/>",
        "<x>&#0;</x>",
    ] {
        assert!(safe_xml(xml.as_bytes()).is_err(), "{xml}");
    }
    for xml in ["<project/>", "<project value='&amp;'>&#65;&lt;</project>"] {
        safe_xml(xml.as_bytes()).unwrap();
    }
}

#[test]
fn limits_depth_and_events_including_empty_elements() {
    let nested = |n| format!("{}<leaf/>{}", "<x>".repeat(n), "</x>".repeat(n));
    safe_xml(nested(MAX_XML_DEPTH - 1).as_bytes()).unwrap();
    assert!(safe_xml(nested(MAX_XML_DEPTH).as_bytes())
        .unwrap_err()
        .to_string()
        .contains("deep"));
    let many = format!("<x>{}</x>", "<leaf/>".repeat(MAX_XML_EVENTS));
    assert!(safe_xml(many.as_bytes())
        .unwrap_err()
        .to_string()
        .contains("events"));
}

#[test]
fn diff_checks_worktree_and_device_files_without_using_git_drivers() {
    let f = Fixture::new();
    let root = f.repo.path();
    let info = f.request(json!({"action":"inspect"})).unwrap();
    assert_eq!(info["branch"], "main");
    assert_eq!(
        info["github_url"],
        format!(
            "https://github.com/example/line/commit/{}",
            info["commit"].as_str().unwrap()
        )
    );
    f.modify("<project>");
    assert!(f.request(json!({"action":"diff"})).is_err());
    f.modify("<project><coil/></project>");
    git(root, &["config", "diff.external", "missing-driver"]);
    git(root, &["config", "core.fsmonitor", "missing-monitor"]);
    git(root, &["config", "diff.xml.textconv", "missing-converter"]);
    fs::write(root.join(".gitattributes"), "*.xml diff=xml\n").unwrap();
    let diff = f.request(json!({"action":"diff"})).unwrap();
    assert!(diff["diff"].as_str().unwrap().contains("+<project><coil/>"));
    assert_eq!(diff["xml"]["files"], json!(["line--mix/logic/mix.xml"]));
    assert!(diff.get("xml_sources").is_none());
    let diagrams = f
        .request(json!({"action":"diff","include_xml":true}))
        .unwrap();
    let pair = &diagrams["xml_sources"]["line--mix/logic/mix.xml"];
    assert_eq!(pair["before"], "<project><rung/></project>");
    assert_eq!(pair["after"], "<project><coil/></project>");
    git(root, &["config", "--unset", "core.fsmonitor"]);
    git(root, &["commit", "-am", "second", "-q"]);
    git(root, &["pack-refs", "--all"]);
    let changes = f
        .request(json!({"action":"diff","base":info["commit"],"include_xml":true}))
        .unwrap();
    assert_eq!(changes["diff"], diff["diff"]);
    assert_eq!(changes["xml_sources"], diagrams["xml_sources"]);
}

#[test]
fn restore_binds_commit_and_publishes_stopped_unassigned_projects() {
    let f = Fixture::new();
    let preview = f
        .request(json!({"action":"restore","destination":"copy"}))
        .unwrap();
    assert!(f.storage.get_project("copy").is_err());
    let mut apply = json!({"action":"restore","destination":"copy","confirm":true,"revision":preview["revision"]});
    let mut other = apply.clone();
    other["destination"] = json!("other");
    assert!(f.request(other).is_err());
    f.modify("<project><new/></project>");
    git(f.repo.path(), &["commit", "-am", "second", "-q"]);
    assert!(f.request(apply.clone()).is_err());
    assert!(f.storage.get_project("copy").is_err());
    apply["reference"] = preview["commit"].clone();
    let pinned = f
        .request(json!({"action":"restore","reference":preview["commit"],"destination":"copy"}))
        .unwrap();
    apply["revision"] = pinned["revision"].clone();
    assert_eq!(f.request(apply).unwrap()["restored"], true);
    assert_eq!(
        f.storage.get_active_project().unwrap().as_deref(),
        Some("running")
    );
    let (plant, implicit) = plant::read(&f.storage, "copy", Some("pc")).unwrap();
    assert!(
        !implicit && plant.devices.len() == 2 && plant.devices.iter().all(|d| d.node.is_none())
    );
    let child = f.storage.root_dir().join("copy--mix");
    let runtimes: Value =
        serde_json::from_slice(&fs::read(child.join("runtimes.json")).unwrap()).unwrap();
    assert_eq!(runtimes["instances"][0]["run"], false);
    assert_eq!(
        fs::read_to_string(child.join("logic/mix.xml")).unwrap(),
        "<project><rung/></project>"
    );
}

#[test]
fn refuses_unsafe_transport_paths_and_git_links() {
    let f = Fixture::new();
    let root = f.repo.path();
    for path in [
        "../line",
        ":(glob)*",
        "-x",
        "C:\\line",
        "NUL.txt",
        "line/./test",
    ] {
        assert!(f
            .request(json!({"action":"inspect","project":path}))
            .is_err());
    }
    for url in [
        "ext::unsupported",
        "https://example.invalid/repo?test=example",
        "file:///tmp",
    ] {
        git(root, &["remote", "set-url", "origin", url]);
        let info = f.request(json!({"action":"inspect"})).unwrap();
        assert!(info["remote"].is_null() && info["github_url"].is_null());
        assert!(f
            .request(json!({"action":"fetch","reference":"main"}))
            .unwrap_err()
            .to_string()
            .contains("existing GitHub"));
    }
    let id = f.request(json!({"action":"inspect"})).unwrap()["commit"]
        .as_str()
        .unwrap()
        .to_owned();
    git(
        root,
        &[
            "update-index",
            "--add",
            "--cacheinfo",
            "160000",
            &id,
            "line/submodule",
        ],
    );
    git(root, &["commit", "-qm", "submodule"]);
    assert!(f
        .request(json!({"action":"inspect"}))
        .unwrap_err()
        .to_string()
        .contains("submodules"));
}

#[cfg(unix)]
#[test]
fn rejects_worktree_and_committed_symlinks() {
    let f = Fixture::new();
    let root = f.repo.path();
    let file = root.join("line--mix/logic/mix.xml");
    fs::remove_file(&file).unwrap();
    std::os::unix::fs::symlink("../runtimes.json", &file).unwrap();
    assert!(f.request(json!({"action":"diff"})).is_err());
    git(root, &["commit", "-am", "link", "-q"]);
    assert!(f.request(json!({"action":"inspect"})).is_err());
}

#[test]
fn bounded_diff_and_repository_identity_are_enforced() {
    let f = Fixture::new();
    let preview = f
        .request(json!({"action":"restore","destination":"other"}))
        .unwrap();
    let twin = Fixture::new();
    // Even if a second repo contains the exact same commit, require a new review.
    let root = twin.repo.path();
    git(
        root,
        &["fetch", "--quiet", f.repo.path().to_str().unwrap(), "main"],
    );
    git(root, &["reset", "--soft", "FETCH_HEAD"]);
    let body = json!({"action":"restore","repo":root,"project":"line","destination":"other","confirm":true,"revision":preview["revision"]});
    let action = serde_json::from_value(body).unwrap();
    assert!(run(&f.storage, Some("host".into()), action).is_err());
    f.modify(&format!("<project>{}</project>", " ".repeat(MAX_DIFF)));
    let d = f.request(json!({"action":"diff"})).unwrap();
    assert_eq!(d["truncated"], true);
    assert!(d["diff"].as_str().unwrap().len() <= MAX_DIFF);
}

#[test]
fn an_existing_commit_can_be_recovered_without_the_working_directory() {
    let f = Fixture::new();
    fs::rename(f.repo.path().join("line"), f.repo.path().join("unused")).unwrap();
    let preview = f
        .request(json!({"action":"restore","destination":"other"}))
        .unwrap();
    assert_eq!(preview["restored"], false);
    assert_eq!(preview["projects"].as_array().unwrap().len(), 2);
}

#[test]
fn fetched_receipt_selects_cached_objects_without_moving_checkout() {
    let f = Fixture::new();
    let checkout = f.repo.path();
    let original = f.request(json!({"action":"inspect"})).unwrap();
    let donor = Fixture::new();
    donor.modify("<x/>");
    git(donor.repo.path(), &["commit", "-qam", "cache fixture"]);
    let source = Source::open(&f.storage, checkout.to_str().unwrap()).unwrap();
    let scratch = source.fetch_scratch().unwrap();
    // Populate the private bare repo without credentials or an external service.
    git(
        scratch.dir.path(),
        &[
            "--git-dir=.",
            "fetch",
            "-q",
            "--depth=1",
            "--",
            donor.repo.path().to_str().unwrap(),
            "main",
        ],
    );
    let result = source
        .publish(scratch, "https://github.com/example/backup")
        .unwrap();
    let cached = f
        .request(json!({"action":"inspect","reference":result["reference"]}))
        .unwrap();
    assert_eq!(cached["commit"], result["commit"]);
    assert_eq!(cached["remote"], "https://github.com/example/backup");
    assert_ne!(cached["commit"], original["commit"]);
    assert_eq!(
        f.request(json!({"action":"inspect"})).unwrap()["commit"],
        original["commit"]
    );
}

#[test]
fn full_xml_pairs_are_optional_bounded_and_never_partial() {
    let mut files = Files::new();
    for id in 0..4 {
        files.insert(format!("{id}.xml"), vec![b'x'; 500_000]);
    }
    files.insert("large.xml".into(), vec![b'x'; 512 * 1024 + 1]);
    files.insert("plain.st".into(), b"text".to_vec());
    let pairs = xml_pairs(&files, &Files::new()).unwrap();
    assert_eq!(pairs.as_object().unwrap().len(), 3);
    assert!(pairs["0.xml"]["after"].is_null());
    assert_eq!(pairs["0.xml"]["before"].as_str().unwrap().len(), 500_000);
    assert_eq!(xml_pairs(&files, &files).unwrap(), json!({}));
}
