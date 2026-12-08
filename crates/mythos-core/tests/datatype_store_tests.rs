//! How the data-type registry of a project is written: through a temporary file of the write's
//! own, and never into a project directory that is not there.

use mythos_core::datatype::{DataTypeStore, UdtDefinition, UdtKind};

fn a_mode() -> UdtDefinition {
    UdtDefinition {
        name: "Mode".into(),
        kind: UdtKind::Enum,
        members: Vec::new(),
        enum_constants: vec!["OFF".into(), "ON".into()],
        base_type: None,
    }
}

#[test]
fn a_registry_is_not_written_into_a_project_that_is_not_there() {
    let dir = tempfile::tempdir().unwrap();
    let gone = dir.path().join("plant_a");
    let err = DataTypeStore::new(&gone).create_type(a_mode()).unwrap_err();
    assert!(err.to_string().contains("is not there"), "{err}");
    assert!(!gone.exists(), "the project directory was not made again");
}

/// Something of the fixed name the writer used before (`types.json.tmp`) is in no write's way
/// and is left as it was; no temporary file stays behind.
#[test]
fn a_write_has_a_temporary_file_of_its_own_and_leaves_none() {
    let dir = tempfile::tempdir().unwrap();
    let project = dir.path().join("plant_a");
    let stage = project.join("datatypes/draft");
    std::fs::create_dir_all(stage.join("types.json.tmp")).unwrap();

    let store = DataTypeStore::new(&project);
    let made = store.create_type(a_mode()).unwrap();
    assert_eq!(store.draft_types().unwrap().len(), 1);
    store.release(&made.id).unwrap();

    for stage in ["draft", "active"] {
        let mut names: Vec<_> = std::fs::read_dir(project.join("datatypes").join(stage))
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        let expected: Vec<&str> = if stage == "draft" {
            vec!["types.json", "types.json.tmp"]
        } else {
            vec!["types.json"]
        };
        assert_eq!(names, expected, "{stage}");
    }
}
