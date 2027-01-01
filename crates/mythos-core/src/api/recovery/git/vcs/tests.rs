use super::*;
use crate::{plant, storage::ProjectConfig};
use std::{
    cell::{Cell, RefCell},
    process::Command,
};

struct Fixture {
    _tmp: tempfile::TempDir,
    storage: ControllerStorage,
}
fn action(data: Value) -> Action {
    serde_json::from_value(data).unwrap()
}
impl Fixture {
    fn new() -> Self {
        let tmp = tempfile::tempdir().unwrap();
        let storage = ControllerStorage::new(tmp.path()).unwrap();
        storage
            .create_project(&ProjectConfig::new("plant", "Plant"))
            .unwrap();
        storage.activate_project("plant").unwrap();
        plant::set_device(
            &storage,
            "plant",
            Some("pc"),
            "mix",
            "Mixer",
            Some("line".into()),
        )
        .unwrap();
        let f = Self { _tmp: tmp, storage };
        f.write("plant--mix/logic/main.xml", "<project/>");
        f
    }
    fn write(&self, path: &str, data: &str) {
        fs::write(self.storage.root_dir().join(path), data).unwrap();
    }
    fn call(&self, mut data: Value) -> Result<Value> {
        data["project"] = json!("plant");
        run(&self.storage, "token", "tester", action(data))
    }
    fn repo(&self) -> Repo {
        Repo::open(
            self.storage.system_dir().join("vcs/plant.git"),
            "plant".into(),
        )
        .unwrap()
    }
    fn commit(&self, message: &str) -> Value {
        let status = self.call(json!({"action":"init"})).unwrap();
        self.call(json!({"action":"commit","message":message,"revision":status["revision"]}))
            .unwrap()["commit"]
            .clone()
    }
}

#[test]
fn whole_plant_history_diff_and_reviewed_restore() {
    let f = Fixture::new();
    assert_eq!(
        f.call(json!({"action":"status"})).unwrap()["enabled"],
        false
    );
    f.write("plant/log.txt", "excluded");
    let first = f.commit("Initial plant");
    let status = f.call(json!({"action":"status"})).unwrap();
    assert_eq!(status["changes"], json!([]));
    assert_eq!(status["excluded"], json!(["plant/log.txt"]));
    f.write("plant--mix/logic/main.xml", "<project><LD/></project>");
    assert!(f
        .call(json!({"action":"commit","revision":status["revision"],"message":"old"}))
        .is_err());
    let diff = f.call(json!({"action":"diff"})).unwrap();
    assert_eq!(
        diff["xml_sources"]["plant--mix/logic/main.xml"]["before"],
        "<project/>"
    );
    let second = f.commit("Change mixer");
    assert_ne!(first, second);
    assert_eq!(
        f.call(json!({"action":"diff","reference":second})).unwrap()["diff"],
        diff["diff"]
    );
    let log = f.call(json!({"action":"log"})).unwrap();
    assert_eq!(log["commits"][1]["id"], first);
    let mut body = json!({"action":"restore","reference":first,"destination":"copy"});
    let plan = f.call(body.clone()).unwrap();
    assert_eq!(plan["projects"].as_array().unwrap().len(), 2);
    assert!(f.storage.get_project("copy").is_err());
    body["confirm"] = json!("stale");
    assert!(f.call(body.clone()).is_err());
    body["confirm"] = plan["revision"].clone();
    assert_eq!(f.call(body).unwrap()["activated"], false);
    assert_eq!(
        fs::read_to_string(f.storage.root_dir().join("copy--mix/logic/main.xml")).unwrap(),
        "<project/>"
    );
    assert_eq!(
        f.storage.get_active_project().unwrap().as_deref(),
        Some("plant")
    );
    assert_eq!(
        run(
            &f.storage,
            "token",
            "user",
            action(json!({"action":"status","project":"copy"}))
        )
        .unwrap()["enabled"],
        false
    );
}

#[test]
fn blocked_inputs_never_reach_a_commit() {
    let f = Fixture::new();
    f.write("plant/io.json", r#"{"nested":[{"api_key":"not-for-git"}]}"#);
    assert!(f.call(json!({"action":"init"})).is_err());
    assert!(f.repo().head.is_none());
    for path in ["../plant", "-x", ".mythos-system"] {
        assert!(run(
            &f.storage,
            "key",
            "user",
            action(json!({"action":"init","project":path}))
        )
        .is_err());
    }
    assert!(serde_json::from_value::<Action>(
        json!({"action":"status","project":"plant","token":"x"})
    )
    .is_err());
    assert!(local::check_text("-----BEGIN PRIVATE KEY-----").is_err());
}

// Only the fixture translates the fixed GitHub URL to a disposable bare repo.
// The production transport cannot contact a local path.
struct TestHub {
    dir: tempfile::TempDir,
    calls: RefCell<Vec<(String, Value)>>,
    public: Cell<bool>,
    id: Cell<u64>,
    refuse: Cell<bool>,
}
impl TestHub {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        assert!(Command::new("git")
            .current_dir(dir.path())
            .args(["init", "-q", "--bare", "-b", "main", "--object-format=sha1"])
            .status()
            .unwrap()
            .success());
        Self {
            dir,
            calls: RefCell::new(vec![]),
            public: Cell::new(false),
            id: Cell::new(42),
            refuse: Cell::new(false),
        }
    }
}
impl remote::Provider for TestHub {
    fn login(&self) -> &str {
        "engineer"
    }
    fn api(&self, path: &str, body: Option<Value>) -> Result<Value> {
        if let Some(input) = body {
            if path.ends_with("/pulls") {
                self.calls.borrow_mut().push((path.into(), input));
                return Ok(json!({"number":8}));
            }
            self.public.set(input["private"] == false);
            self.calls.borrow_mut().push((path.into(), input));
        }
        Ok(
            json!({"full_name":"team/plant","id":self.id.get(),"private":!self.public.get(),"visibility":if self.public.get(){"public"}else{"private"}}),
        )
    }
    fn transport(&self, git: &Git, args: &[&str]) -> Result<Vec<u8>> {
        ensure!(!self.refuse.get() || args[0] != "push", "simulated refusal");
        let args = args.iter().map(|arg| {
            if *arg == "https://github.com/team/plant.git" {
                self.dir.path().to_str().unwrap()
            } else {
                arg
            }
        });
        let output = Command::new("git")
            .current_dir(git.dir.path())
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", git.dir.path().join("absent"))
            .env("GIT_ALLOW_PROTOCOL", "file")
            .env("GIT_DIR", git.dir.path())
            .env("GIT_OBJECT_DIRECTORY", &git.objects)
            .args(args)
            .output()?;
        ensure!(
            output.status.success(),
            "Test transport failure: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        Ok(output.stdout)
    }
}

fn send(f: &Fixture, hub: &TestHub, mut data: Value) -> Result<Value> {
    data["project"] = json!("plant");
    f.repo().remote(&f.storage, hub, action(data))
}
#[test]
fn public_requires_exact_review_and_retry_never_recreates_repository() {
    let f = Fixture::new();
    let id = f.commit("Local snapshot");
    let hub = TestHub::new();
    let mut publish =
        json!({"action":"publish","repository":"team/plant","branch":"main","visibility":"public"});
    let plan = send(&f, &hub, publish.clone()).unwrap();
    assert_eq!(plan["outgoing"], json!([id]));
    assert!(hub.calls.borrow().is_empty());
    publish["confirm"] = plan["revision"].clone();
    assert!(send(&f, &hub, publish.clone()).is_err());
    assert!(hub.calls.borrow().is_empty());
    publish["confirm_public"] = json!("team/plant");
    hub.refuse.set(true);
    assert!(send(&f, &hub, publish.clone()).is_err());
    assert_eq!(hub.calls.borrow()[0].0, "orgs/team/repos");
    assert_eq!(hub.calls.borrow()[0].1["private"], false);
    assert!(send(&f, &hub, publish).is_err());
    assert_eq!(hub.calls.borrow().len(), 1);
    hub.refuse.set(false);
    let plan = send(&f, &hub, json!({"action":"push"})).unwrap();
    let pushed = send(
        &f,
        &hub,
        json!({"action":"push","confirm":plan["revision"],"confirm_public":"team/plant"}),
    )
    .unwrap();
    assert_eq!(pushed["binding"]["last_sync"], id);
    let fetched = send(&f, &hub, json!({"action":"fetch"})).unwrap();
    assert_eq!(fetched["binding"]["remote_head"], id);
    hub.id.set(43);
    assert!(send(&f, &hub, json!({"action":"push"})).is_err());
    hub.id.set(42);
    hub.public.set(false);
    assert!(send(&f, &hub, json!({"action":"fetch"})).is_err());
}

#[test]
fn private_default_and_remote_review_block_changed_heads() {
    let f = Fixture::new();
    f.commit("Original");
    let hub = TestHub::new();
    let mut publish = json!({"action":"publish","repository":"team/plant","branch":"main"});
    let plan = send(&f, &hub, publish.clone()).unwrap();
    publish["confirm"] = plan["revision"].clone();
    f.write("plant--mix/logic/main.xml", "<new/>");
    f.commit("Changed");
    assert!(send(&f, &hub, publish.clone()).is_err());
    assert!(hub.calls.borrow().is_empty());
    publish["confirm"] = Value::Null;
    publish["confirm"] = send(&f, &hub, publish.clone()).unwrap()["revision"].clone();
    send(&f, &hub, publish).unwrap();
    assert_eq!(hub.calls.borrow()[0].1["private"], true);
    let other = Fixture::new();
    other.call(json!({"action":"init"})).unwrap();
    let mut link = json!({"action":"link","repository":"team/plant","branch":"main"});
    link["confirm"] = send(&other, &hub, link.clone()).unwrap()["revision"].clone();
    send(&other, &hub, link).unwrap();
    let mut pull = json!({"action":"pull","destination":"upstream_copy"});
    pull["confirm"] = send(&other, &hub, pull.clone()).unwrap()["revision"].clone();
    send(&other, &hub, pull).unwrap();
    assert_eq!(
        fs::read_to_string(
            other
                .storage
                .root_dir()
                .join("upstream_copy--mix/logic/main.xml")
        )
        .unwrap(),
        "<new/>"
    );
    assert_eq!(
        other.storage.get_active_project().unwrap().as_deref(),
        Some("plant")
    );
}

#[test]
fn rejected_targets_and_deleted_files_in_public_history() {
    let f = Fixture::new();
    let hub = TestHub::new();
    f.write("plant/logic/archived.st", "(* draft *)");
    f.commit("First version");
    fs::remove_file(f.storage.root_dir().join("plant/logic/archived.st")).unwrap();
    f.commit("Remove draft");
    for name in [
        "-o/line",
        "https://github.com/team/line",
        "org/repo.git",
        "a/b/c",
        "org/.git",
        "org/invalid?",
    ] {
        assert!(send(
            &f,
            &hub,
            json!({"action":"publish","repository":name,"branch":"main"})
        )
        .is_err());
    }
    let plan = send(
        &f,
        &hub,
        json!({"action":"publish","repository":"team/plant","branch":"main","visibility":"public"}),
    )
    .unwrap();
    assert_eq!(plan["historical_paths"], json!(["plant/logic/archived.st"]));
    assert_eq!(plan["outgoing"].as_array().unwrap().len(), 2);
    assert!(hub.calls.borrow().is_empty());
    assert!(local::check_text("https://user:example@local.invalid").is_err());
}

#[test]
fn pull_request_leaves_main_intact_and_unlink_preserves_versions() {
    let f = Fixture::new();
    let hub = TestHub::new();
    let base = f.commit("First");
    let mut create = json!({"action":"publish","repository":"team/plant","branch":"main"});
    create["confirm"] = send(&f, &hub, create.clone()).unwrap()["revision"].clone();
    send(&f, &hub, create).unwrap();
    f.write("plant/logic/update.st", "(* review *)");
    let next = f.commit("Second");
    let mut request = json!({"action":"request","branch":"review/update","title":"Add update"});
    request["confirm"] = send(&f, &hub, request.clone()).unwrap()["revision"].clone();
    let answer = send(&f, &hub, request).unwrap();
    assert_eq!(answer["pull_request"], 8);
    assert_eq!(hub.calls.borrow()[1].1["base"], "main");
    assert_eq!(hub.calls.borrow()[1].1["head"], "review/update");
    assert_eq!(
        send(&f, &hub, json!({"action":"fetch"})).unwrap()["binding"]["remote_head"],
        base
    );
    let plan = f.call(json!({"action":"unlink"})).unwrap();
    f.call(json!({"action":"unlink","confirm":plan["revision"]}))
        .unwrap();
    let status = f.call(json!({"action":"status"})).unwrap();
    assert!(status["binding"].is_null());
    assert_eq!(status["head"], next);
}

#[test]
fn file_history_blame_and_diff_cover_saved_lines_and_device_data_types() {
    let f = Fixture::new();
    let path = "plant--mix/data/types/Batch.st";
    fs::create_dir_all(f.storage.root_dir().join("plant--mix/data/types")).unwrap();
    f.write(
        path,
        "TYPE Batch : STRUCT\r\n  level : INT;\r\nEND_STRUCT END_TYPE\r\n",
    );
    let query = || f.call(json!({"action":"blame","path":path})).unwrap();
    assert_eq!(f.call(json!({"action":"init"})).unwrap()["enabled"], true);
    assert_eq!(query()["lines"], json!([null, null, null]));
    let first = f.commit("Data declarations");
    let initial = query();
    assert_eq!(initial["lines"], json!([first, first, first]));
    assert_eq!(
        initial["commits"][first.as_str().unwrap()]["author"],
        "MythOS tester"
    );
    f.write("plant--mix/logic/main.xml", "<other/>");
    f.commit("Unrelated logic change");
    f.write(
        path,
        "TYPE Batch : STRUCT\r\n  level : REAL;\r\nEND_STRUCT END_TYPE\r\n",
    );
    assert_eq!(query()["lines"], json!([first, null, first]));
    let second = f.commit("Change level type");
    assert_eq!(query()["lines"], json!([first, second, first]));
    let historical = f
        .call(json!({"action":"blame","path":path,"reference":first}))
        .unwrap();
    assert_eq!(historical, initial);
    let log = f.call(json!({"action":"log","path":path})).unwrap();
    assert_eq!(log["commits"].as_array().unwrap().len(), 2);
    assert_eq!(log["commits"][0]["id"], second);
    let diff = f
        .call(json!({"action":"diff","reference":second,"base":first,"path":path}))
        .unwrap();
    assert_eq!(diff["changes"].as_array().unwrap().len(), 1);
    assert!(diff["diff"].as_str().unwrap().contains("level : REAL"));
    assert_eq!(diff["xml_sources"], json!({}));
    for wrong in [
        "../plant/logic/demo.st",
        "plant/.git/config",
        "other/logic/main.xml",
        "plant/logic/../secret.st",
    ] {
        for op in ["diff", "log", "blame"] {
            assert!(f.call(json!({"action":op,"path":wrong})).is_err());
        }
    }
}
