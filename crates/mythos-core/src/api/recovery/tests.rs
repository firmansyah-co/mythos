use super::*;
use crate::storage::ProjectConfig;
use std::sync::Arc;

fn storage(dir: &tempfile::TempDir) -> Arc<ControllerStorage> {
    let storage = Arc::new(ControllerStorage::new(dir.path()).unwrap());
    storage
        .create_project(&ProjectConfig::new("line", "Line"))
        .unwrap();
    storage.activate_project("line").unwrap();
    storage
}

#[test]
fn recovery_never_follows_links_or_includes_host_secrets() {
    let dir = tempfile::tempdir().unwrap();
    let storage = storage(&dir);
    fs::create_dir_all(storage.system_dir()).unwrap();
    fs::write(storage.system_dir().join("tokens"), "private").unwrap();
    let project = dir.path().join("line");
    fs::write(project.join(plant::PLANT_DEVICES_FILE), "obsolete").unwrap();
    let saved = snapshot::capture(&storage, "line", None).unwrap();
    let encoded = serde_json::to_string(&saved).unwrap();
    assert!(!encoded.contains("tokens") && !encoded.contains(plant::PLANT_DEVICES_FILE));
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(storage.system_dir(), project.join("leak")).unwrap();
        assert!(snapshot::capture(&storage, "line", None).is_err());
    }
}

#[test]
fn recovery_rejects_unportable_paths_and_incomplete_plants() {
    let dir = tempfile::tempdir().unwrap();
    let storage = storage(&dir);
    let saved = snapshot::capture(&storage, "line", None).unwrap();
    for path in [
        "../file",
        "/tmp/f",
        "C:disk",
        "x\\y",
        "AUX.json",
        "file.",
        "project.ACTIVE.json",
        "plant-devices.json",
        "unlisted/file",
    ] {
        let mut body = serde_json::to_value(&saved).unwrap();
        body["projects"]["line"][path] = json!("AA==");
        let forged: snapshot::Snapshot = serde_json::from_value(body).unwrap();
        assert!(forged.plan("copy", None).is_err(), "{path}");
    }
    let d = plant::set_device(&storage, "line", None, "mix", "Mixer", None).unwrap();
    fs::remove_dir_all(dir.path().join(d.project)).unwrap();
    assert!(snapshot::capture(&storage, "line", None).is_err());
}

#[test]
fn recovery_detects_corrupt_archives_and_untrusted_signers() {
    let dir = tempfile::tempdir().unwrap();
    let storage = storage(&dir);
    let saved = snapshot::capture(&storage, "line", None).unwrap();
    let key = vault::generate(&storage).unwrap();
    let packet = Packet::seal(&storage, &saved, &key.public, None).unwrap();
    assert!(packet.open(&vault::generate(&storage).unwrap()).is_err());
    let mut kit = serde_json::to_value(&key).unwrap();
    kit["public"]["signer"] = json!("other");
    assert!(packet.open(&serde_json::from_value(kit).unwrap()).is_err());
    for field in ["payload", "signature", "id"] {
        let mut changed = serde_json::to_value(&packet).unwrap();
        changed[field] = json!("invalid");
        let tampered: Packet = serde_json::from_value(changed).unwrap();
        assert!(vault::store(&storage, &tampered).is_err());
    }
    vault::store(&storage, &packet).unwrap();
    fs::write(
        vault::dir(&storage)
            .join("archives")
            .join(format!("{}.json", packet.id)),
        b"bad",
    )
    .unwrap();
    assert!(vault::list(&storage).unwrap()["archives"][0]["error"].is_string());
    assert!(vault::read(&storage, &packet.id).is_err());
    assert!(vault::remove(&storage, "../signer.pk8").is_err());
}

#[test]
fn recovery_stages_all_projects_and_preserves_drafts_without_starting_outputs() {
    let dir = tempfile::tempdir().unwrap();
    let storage = storage(&dir);
    let child = plant::set_device(
        &storage,
        "line",
        Some("a"),
        "mix",
        "Mixer",
        Some("b".into()),
    )
    .unwrap();
    let root = dir.path().join(child.project);
    fs::write(root.join("logic/draft/motor.st"), "draft").unwrap();
    fs::write(
        root.join("runtimes.json"),
        r#"{"instances":[{"id":"plc","module":"vm","run":true}]}"#,
    )
    .unwrap();
    let saved = snapshot::capture(&storage, "line", Some("a")).unwrap();
    let plan = saved.plan("new", None).unwrap();
    plan.restore(&storage, false).unwrap();
    assert!(!dir.path().join("new").exists());
    fs::create_dir(dir.path().join("NEW--MIX")).unwrap();
    assert!(plan.restore(&storage, true).is_err());
    assert!(!dir.path().join("new").exists());
    fs::remove_dir(dir.path().join("NEW--MIX")).unwrap();
    plan.restore(&storage, true).unwrap();
    assert!(plant::read(&storage, "new", Some("a"))
        .unwrap()
        .0
        .devices
        .iter()
        .all(|d| d.node.is_none()));
    assert_eq!(storage.get_project("new--mix").unwrap().id, "new--mix");
    assert_eq!(
        fs::read_to_string(dir.path().join("new--mix/logic/draft/motor.st")).unwrap(),
        "draft"
    );
    let config: Value =
        serde_json::from_slice(&fs::read(dir.path().join("new--mix/runtimes.json")).unwrap())
            .unwrap();
    assert_eq!(config["instances"][0]["run"], false);
    assert!(plan.restore(&storage, true).is_err());
    saved
        .plan("standalone", Some("mix"))
        .unwrap()
        .restore(&storage, true)
        .unwrap();
    assert_eq!(storage.get_project("standalone").unwrap().id, "standalone");
    assert_eq!(
        storage.get_active_project().unwrap().as_deref(),
        Some("line")
    );
}

#[test]
fn recovery_will_not_reuse_orphaned_retained_values() {
    let dir = tempfile::tempdir().unwrap();
    let storage = storage(&dir);
    fs::create_dir_all(storage.system_dir().join("retain/Previous")).unwrap();
    let saved = snapshot::capture(&storage, "line", None).unwrap();
    assert!(saved
        .plan("previous", None)
        .unwrap()
        .restore(&storage, false)
        .is_err());
}

#[tokio::test]
async fn recovery_default_is_opt_in_and_requires_a_remote_copy_when_configured() {
    let dir = tempfile::tempdir().unwrap();
    let storage = storage(&dir);
    let state = ApiState::<mythos_pal::MemoryShm>::new(
        storage.clone(),
        Arc::new(tokio::sync::RwLock::new(crate::tag::TagCatalog::new())),
        None,
    );
    assert!(before_deploy(&state, "line").await.unwrap().is_none());
    let kit = vault::generate(&storage).unwrap();
    for mode in [Mode::Local, Mode::Replicated, Mode::Mirror] {
        let policy = Policy {
            mode,
            public: kit.public.clone(),
            peers: BTreeSet::new(),
            before_deploy: true,
        };
        run(
            state.clone(),
            Action::Configure {
                project: "line".into(),
                policy,
            },
        )
        .await
        .unwrap();
        let result = before_deploy(&state, "line").await;
        if mode == Mode::Local {
            assert_eq!(
                result.unwrap().unwrap()["this"],
                plant::pack(&storage, "line").unwrap().hash
            );
        } else {
            assert!(result.is_err());
        }
    }
    assert_eq!(
        vault::list(&storage).unwrap()["archives"]
            .as_array()
            .unwrap()
            .len(),
        3
    );
}
