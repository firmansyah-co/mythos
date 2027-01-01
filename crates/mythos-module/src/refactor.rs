//! The Logic module resolves names. Only the host may commit a change spanning
//! project directories. The internal edit list never leaves the controller.
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Deserialize, Serialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct Rename {
    pub name: String,
    pub new_name: String,
    #[serde(default)]
    pub preview: bool,
    #[serde(default)]
    pub revision: Option<String>,
}

#[derive(Serialize, Deserialize)]
pub struct Plan {
    pub name: String,
    pub new_name: String,
    pub kind: String,
    /// Existing Logic source or configuration path to replacement text.
    pub edits: BTreeMap<String, String>,
    pub source: String,
    pub destination: String,
    /// Wire key to new engineering spelling. Access policy and wire identity are kept.
    pub aliases: BTreeMap<String, String>,
}
