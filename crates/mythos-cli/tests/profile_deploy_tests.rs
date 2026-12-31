use mythos_cli::install::exe;
use mythos_cli::release::TARGET;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::io::Write;
use std::process::Command;

const MYTHOSCTL: &str = env!("CARGO_BIN_EXE_mythosctl");

fn archive() -> Vec<u8> {
    let mut out = std::io::Cursor::new(Vec::new());
    let mut zip = zip::ZipWriter::new(&mut out);
    let options = zip::write::FileOptions::default().unix_permissions(0o755);
    let manifest = serde_json::json!({
        "schema_version": 1,
        "profile": "connector-modbus",
        "version": "0.1.0",
        "target": TARGET,
        "components": ["mythos-module-modbus"],
        "module_uis": []
    });
    zip.start_file("profile.json", options).unwrap();
    zip.write_all(manifest.to_string().as_bytes()).unwrap();
    zip.start_file(format!("bin/{}", exe("mythos-module-modbus")), options)
        .unwrap();
    zip.write_all(b"module executable").unwrap();
    zip.finish().unwrap();
    drop(zip);
    out.into_inner()
}

fn checksum(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

#[test]
fn mythosctl_deploys_a_verified_local_profile_and_returns_json() {
    let target = tempfile::tempdir().unwrap();
    let bundle = archive();
    let source = target.path().join("connector.zip");
    std::fs::write(&source, &bundle).unwrap();
    let output = Command::new(MYTHOSCTL)
        .args([
            "--json",
            "--target-dir",
            target.path().to_str().unwrap(),
            "deploy",
            "--profile",
            "connector-modbus",
            "--source",
            source.to_str().unwrap(),
            "--sha256",
            &checksum(&bundle),
        ])
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let body: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(body["status"], "installed");
    assert_eq!(body["profile"], "connector-modbus");
    assert_eq!(body["version"], "0.1.0");
    assert_eq!(body["current"], true);
    assert!(target
        .path()
        .join("profiles/connector-modbus/0.1.0/profile.json")
        .is_file());
    assert!(target
        .path()
        .join("modules")
        .join(exe("mythos-module-modbus"))
        .is_file());
    assert_eq!(body["module_activation"]["status"], "activated");
}

#[test]
fn mythosctl_refuses_a_bad_checksum_in_json_mode() {
    let target = tempfile::tempdir().unwrap();
    let bundle = archive();
    let source = target.path().join("connector.zip");
    std::fs::write(&source, &bundle).unwrap();
    let output = Command::new(MYTHOSCTL)
        .args([
            "--json",
            "--target-dir",
            target.path().to_str().unwrap(),
            "deploy",
            "--profile",
            "connector-modbus",
            "--source",
            source.to_str().unwrap(),
            "--sha256",
            &"0".repeat(64),
        ])
        .output()
        .unwrap();
    assert!(!output.status.success());
    let body: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(body["status"], "error");
    assert!(body["error"].as_str().unwrap().contains("checksum"));
    assert!(!target.path().join("profiles").exists());
}

#[test]
fn online_management_never_falls_back_to_offline_or_implicit_uninstall() {
    for (args, message) in [
        (
            vec![
                "--node",
                "other",
                "deploy",
                "--profile",
                "logic-runtime",
                "--source",
                "ignored",
                "--sha256",
                "ignored",
            ],
            "deploy is offline",
        ),
        (vec!["uninstall", "logic-runtime"], "--yes"),
        (
            vec!["--target-dir", "ignored", "start", "logic-runtime"],
            "only valid for offline",
        ),
        (vec!["--fingerprint", "bad", "status"], "fingerprint"),
        (vec!["--node", "other", "pair-code"], "directly"),
    ] {
        let output = Command::new(MYTHOSCTL)
            .arg("--json")
            .args(args)
            .output()
            .unwrap();
        assert!(!output.status.success());
        let body: Value = serde_json::from_slice(&output.stdout).unwrap();
        assert!(body["error"].as_str().unwrap().contains(message), "{body}");
    }
}
