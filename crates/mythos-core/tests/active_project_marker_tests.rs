//! The marker that names the active project: a plain file, so it works where symlinks need
//! privileges (Windows), and still read from the symlink earlier versions left behind.

use mythos_core::storage::{ControllerStorage, ProjectConfig};

fn storage_with(projects: &[&str]) -> (tempfile::TempDir, ControllerStorage) {
    let dir = tempfile::tempdir().unwrap();
    let storage = ControllerStorage::new(dir.path()).unwrap();
    for id in projects {
        storage
            .create_project(&ProjectConfig::new(*id, *id))
            .unwrap();
    }
    (dir, storage)
}

#[test]
fn activating_a_project_writes_a_file_naming_it() {
    let (_dir, storage) = storage_with(&["plant_a", "plant_b"]);
    assert_eq!(storage.get_active_project().unwrap(), None);

    storage.activate_project("plant_a").unwrap();
    let marker = storage.active_marker_path();
    assert!(std::fs::symlink_metadata(&marker).unwrap().is_file());
    assert_eq!(std::fs::read_to_string(&marker).unwrap(), "plant_a");
    assert_eq!(
        storage.get_active_project().unwrap().as_deref(),
        Some("plant_a")
    );

    storage.activate_project("plant_b").unwrap();
    assert_eq!(
        storage.get_active_project().unwrap().as_deref(),
        Some("plant_b")
    );
    // The marker is not a project, and no temporary file is left beside it.
    assert_eq!(storage.list_projects().unwrap(), vec!["plant_a", "plant_b"]);
    let leftovers: Vec<_> = std::fs::read_dir(storage.root_dir())
        .unwrap()
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|n| n.ends_with(".tmp"))
        .collect();
    assert!(leftovers.is_empty(), "{leftovers:?}");
}

#[test]
fn a_damaged_marker_is_an_error_not_no_active_project() {
    let (_dir, storage) = storage_with(&["plant_a"]);
    std::fs::write(storage.active_marker_path(), "../elsewhere").unwrap();
    let err = storage.get_active_project().unwrap_err();
    assert!(
        err.to_string().contains("does not name a valid project"),
        "{err}"
    );

    std::fs::write(storage.active_marker_path(), "").unwrap();
    assert!(storage.get_active_project().is_err());
}

#[cfg(unix)]
#[test]
fn a_symlink_left_by_an_earlier_version_is_read_and_then_replaced() {
    let (_dir, storage) = storage_with(&["plant_a", "plant_b"]);
    let marker = storage.active_marker_path();
    std::os::unix::fs::symlink(storage.project_dir("plant_a").unwrap(), &marker).unwrap();
    assert_eq!(
        storage.get_active_project().unwrap().as_deref(),
        Some("plant_a")
    );

    storage.activate_project("plant_b").unwrap();
    assert!(std::fs::symlink_metadata(&marker).unwrap().is_file());
    assert_eq!(
        storage.get_active_project().unwrap().as_deref(),
        Some("plant_b")
    );
    assert!(
        storage.project_dir("plant_a").unwrap().is_dir(),
        "the old target is untouched"
    );
}

#[test]
fn activating_plant_a_of_plant_a_writes_the_directory_name_plant_a() {
    let (_dir, storage) = storage_with(&["plant_a", "plant_b"]);

    assert_eq!(storage.activate_project("Plant_A").unwrap(), "plant_a");
    assert_eq!(
        std::fs::read_to_string(storage.active_marker_path()).unwrap(),
        "plant_a",
        "the marker holds the directory name, not the spelling asked"
    );
    assert_eq!(
        storage.get_active_project().unwrap().as_deref(),
        Some("plant_a")
    );
    assert!(storage.is_active_project("PLANT_A").unwrap());
    assert!(storage.is_active_project("plant_a").unwrap());
    assert!(!storage.is_active_project("plant_b").unwrap());
    assert!(
        storage.activate_project("plant_c").is_err(),
        "no project, no activation"
    );
    assert_eq!(
        std::fs::read_to_string(storage.active_marker_path()).unwrap(),
        "plant_a"
    );
}

#[test]
fn a_marker_an_earlier_version_wrote_in_another_case_is_read_as_the_directory_name() {
    // A filesystem that folds case let an earlier version write the activation as spelled.
    let (_dir, storage) = storage_with(&["plant_a"]);
    std::fs::write(storage.active_marker_path(), "PLANT_A").unwrap();
    assert_eq!(
        storage.get_active_project().unwrap().as_deref(),
        Some("plant_a")
    );
    assert!(storage.is_active_project("plant_a").unwrap());
    // Read only: the marker is not rewritten by reading it.
    assert_eq!(
        std::fs::read_to_string(storage.active_marker_path()).unwrap(),
        "PLANT_A"
    );
}

#[test]
fn a_marker_naming_a_project_no_longer_stored_answers_what_it_says() {
    let (_dir, storage) = storage_with(&["plant_a"]);
    std::fs::write(storage.active_marker_path(), "gone").unwrap();
    assert_eq!(
        storage.get_active_project().unwrap().as_deref(),
        Some("gone")
    );
    assert!(!storage.is_active_project("plant_a").unwrap());
    assert!(
        !storage.is_active_project("GONE").unwrap(),
        "no project to fold to"
    );
}

#[test]
fn a_marker_matching_two_case_twins_only_by_folding_is_an_error_not_a_guess() {
    let (dir, storage) = storage_with(&[]);
    let probe = tempfile::tempdir().unwrap();
    std::fs::create_dir(probe.path().join("case_probe")).unwrap();
    if probe.path().join("CASE_PROBE").exists() {
        println!(
            "SKIPPED: this filesystem folds letter case, so two directories differing only in \
             case cannot exist here"
        );
        return;
    }
    for name in ["Plant", "plant"] {
        let pdir = dir.path().join(name);
        std::fs::create_dir(&pdir).unwrap();
        std::fs::write(
            pdir.join("project.active.json"),
            serde_json::to_vec(&ProjectConfig::new(name, name)).unwrap(),
        )
        .unwrap();
    }
    std::fs::write(storage.active_marker_path(), "PLANT").unwrap();
    let err = storage.get_active_project().unwrap_err();
    assert!(err.to_string().contains("'Plant', 'plant'"), "{err}");

    std::fs::write(storage.active_marker_path(), "plant").unwrap();
    assert_eq!(
        storage.get_active_project().unwrap().as_deref(),
        Some("plant"),
        "the exact one wins"
    );
    assert!(!storage.is_active_project("Plant").unwrap());
}

/// A temporary file of the name a write would take, left by an earlier process of the same
/// id, is neither written into nor removed, and refuses no write: the write takes the next
/// name. Here every second name is taken, so whatever count this write is at, it meets one
/// taken or passes beside one.
#[test]
fn a_temporary_file_left_by_an_earlier_run_refuses_no_write() {
    let dir = tempfile::tempdir().unwrap();
    let storage = ControllerStorage::new(dir.path()).unwrap();
    let held = dir.path().join("held");
    std::fs::create_dir(&held).unwrap();
    let names: Vec<_> = (0..4096)
        .step_by(2)
        .map(|count| held.join(format!(".value.json_{}_{count}.tmp", std::process::id())))
        .collect();
    for name in &names {
        std::fs::write(name, b"left by another").unwrap();
    }
    let target = held.join("value.json");
    for round in 0..8 {
        let content = format!("new {round}");
        storage
            .atomic_write_file(&target, content.as_bytes())
            .unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), content.as_bytes());
    }
    for name in &names {
        assert_eq!(std::fs::read(name).unwrap(), b"left by another");
    }
    assert_eq!(std::fs::read_dir(&held).unwrap().count(), names.len() + 1);
}

/// When every name it tries is taken, the write fails, says which file is in its way, and
/// the files are as they were.
#[test]
fn a_write_removes_no_temporary_file_it_did_not_make() {
    let dir = tempfile::tempdir().unwrap();
    let storage = ControllerStorage::new(dir.path()).unwrap();
    let held = dir.path().join("held");
    std::fs::create_dir(&held).unwrap();
    // The count in the name is this process's own; this test binary makes far fewer writes.
    let names: Vec<_> = (0..4096)
        .map(|count| held.join(format!(".value.json_{}_{count}.tmp", std::process::id())))
        .collect();
    for name in &names {
        std::fs::write(name, b"left by another").unwrap();
    }

    let target = held.join("value.json");
    let err = storage.atomic_write_file(&target, b"new").unwrap_err();
    let said = err.to_string();
    assert!(
        said.contains(".value.json_") && said.contains("exists already"),
        "{said}"
    );
    assert!(!target.exists());
    for name in &names {
        assert_eq!(
            std::fs::read(name).unwrap(),
            b"left by another",
            "{}",
            name.display()
        );
    }
}
