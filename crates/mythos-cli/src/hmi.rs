//! Use the connected controller's HMI module, then check the exact file with the target reader.
use super::{call, Cli};
use base64::{engine::general_purpose::STANDARD, Engine};
use clap::Subcommand;
use mythos_hmi_runtime_core::screen::{Screen, VERSION};
use serde_json::{json, Value};
use std::{fs::File, io::Write, path::PathBuf};

#[derive(Debug, Subcommand)]
pub(super) enum Action {
    /// Find screen IDs in a saved draft or in the released set.
    List {
        #[arg(long, value_parser = ["draft", "active"], default_value = "draft")]
        view: String,
    },
    /// Compile one screen. Use --out to write a new .mhmi file.
    Compile {
        screen: String,
        /// Use active for the released screen or draft for the saved engineering copy.
        #[arg(long, value_parser = ["draft", "active"])]
        view: String,
        #[arg(long)]
        out: Option<PathBuf>,
    },
}

impl Action {
    pub(super) fn execute(&self, cli: &Cli, project: &str, path: &str) -> Result<Value, String> {
        match self {
            Self::List { view } => {
                let mut data = call(cli, "GET", &format!("{path}?view={view}"), None)?;
                let screens = data.as_array_mut().ok_or("expected an HMI screen list")?;
                for item in screens.iter_mut() {
                    item.as_object_mut()
                        .ok_or("expected an HMI screen")?
                        .remove("canvasData");
                }
                Ok(json!({"project":project, "view":view, "screens":screens}))
            }
            Self::Compile { screen, view, out } => {
                if screen.is_empty()
                    || !screen
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
                {
                    return Err("invalid HMI screen id".into());
                }
                let mut data = call(
                    cli,
                    "POST",
                    &format!("{path}/{screen}/compile"),
                    Some(json!({"view":view})),
                )?;
                let encoded = data["artifact_b64"].take();
                let bytes = STANDARD
                    .decode(encoded.as_str().ok_or("missing HMI file")?)
                    .map_err(|_| "invalid HMI file encoding")?;
                let image = Screen::decode(&bytes).map_err(|e| format!("invalid HMI file: {e}"))?;
                if !image.project.eq_ignore_ascii_case(project)
                    || image.id != screen
                    || image.released != (view == "active")
                    || data["format"] != "MHMI"
                    || data["version"] != VERSION
                    || data["id"] != image.id
                    || data["project"] != image.project
                    || data["view"] != *view
                    || data["bytes"] != bytes.len()
                    || data["crc32"] != format!("{:08x}", image.checksum)
                {
                    return Err(
                        "compiled screen does not match the requested project, screen or source"
                            .into(),
                    );
                }
                data.as_object_mut()
                    .ok_or("invalid compiler response")?
                    .remove("artifact_b64");
                if let Some(path) = out {
                    let mut file = File::create_new(path)
                        .map_err(|e| format!("cannot create {}: {e}", path.display()))?;
                    if let Err(e) = file.write_all(&bytes).and_then(|_| file.sync_all()) {
                        drop(file);
                        let _ = std::fs::remove_file(path);
                        return Err(format!("cannot save {}: {e}", path.display()));
                    }
                    data["file"] = json!(path);
                }
                Ok(data)
            }
        }
    }
}
