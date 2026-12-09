//! This installation as a node (ADR-012 §2.1): who it is, and what role it plays.
//!
//! Written once to `<system dir>/node.json` on first start. The id never changes: pairing and
//! plant projects refer to a node by it, so re-addressing or renaming a device breaks nothing.
//! The role is a preset of defaults (where the server listens, and from ADR-012 step 2 what it
//! enables), never a different product.

use serde::{Deserialize, Serialize};
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::RwLock;

/// Where this node is meant to run.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NodeRole {
    /// An engineer's computer: the desktop app. Reachable from this computer only.
    Workstation,
    /// A device in the plant (IPC, gateway, panel PC): reads the field, reachable on its networks.
    Edge,
    /// On premises or in the cloud: holds plant projects and the fleet.
    Server,
}

impl NodeRole {
    pub const ALL: [NodeRole; 3] = [NodeRole::Workstation, NodeRole::Edge, NodeRole::Server];

    pub fn as_str(self) -> &'static str {
        match self {
            NodeRole::Workstation => "workstation",
            NodeRole::Edge => "edge",
            NodeRole::Server => "server",
        }
    }

    pub fn parse(text: &str) -> Option<NodeRole> {
        NodeRole::ALL
            .into_iter()
            .find(|r| r.as_str() == text.trim())
    }

    /// Whether the role reads field devices: a server does not (it holds projects and the fleet);
    /// a workstation does, for simulation; an edge does.
    pub fn field_io(self) -> bool {
        !matches!(self, NodeRole::Server)
    }

    /// Whether the role announces itself on the network (ADR-012 §2.2): only an edge, which an
    /// engineer looks for on the plant network.
    pub fn announce(self) -> bool {
        matches!(self, NodeRole::Edge)
    }

    /// The address the role listens on: a workstation on its own loopback only, every other
    /// role on every interface.
    pub fn listen_ip(self) -> IpAddr {
        match self {
            NodeRole::Workstation => IpAddr::V4(Ipv4Addr::LOCALHOST),
            NodeRole::Edge | NodeRole::Server => IpAddr::V4(Ipv4Addr::UNSPECIFIED),
        }
    }
}

/// `node.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NodeIdentity {
    pub id: String,
    pub name: String,
    pub role: NodeRole,
    #[serde(default)]
    pub site: String,
    /// Field I/O on or off whatever the role says; absent follows the role.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub field_io: Option<bool>,
    /// Announcing on or off whatever the role says; absent follows the role.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub announce: Option<bool>,
    /// Answer plain HTTP on the network too, not only on this computer (ADR-012 §2.3: HTTPS is
    /// what the network uses). Off unless someone turns it on.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub http_on_network: bool,
}

impl NodeIdentity {
    /// Whether this node reads field devices: its own setting, else its role's.
    pub fn field_io(&self) -> bool {
        self.field_io.unwrap_or(self.role.field_io())
    }

    /// Whether this node announces itself: its own setting, else its role's.
    pub fn announce(&self) -> bool {
        self.announce.unwrap_or(self.role.announce())
    }

    /// Why field I/O is off, when it is: what the I/O status says instead of connections.
    pub fn field_io_off_reason(&self) -> Option<String> {
        if self.field_io() {
            return None;
        }
        Some(match self.field_io {
            Some(false) => "field I/O is switched off on this node (Settings → Node)".to_string(),
            _ => format!(
                "field I/O is off on this node: its role is {}, which reads no field devices; \
                 switch it on in Settings → Node",
                self.role.as_str()
            ),
        })
    }
}

/// Chooses the role of a node on its first start, when `node.json` does not exist yet.
pub const ROLE_ENV: &str = "MYTHOS_ROLE";
/// Overrides the address the server listens on (`127.0.0.1`, `0.0.0.0`, an interface's address),
/// whatever the role says.
pub const BIND_ENV: &str = "MYTHOS_BIND";

#[derive(Debug, thiserror::Error)]
pub enum NodeError {
    #[error("{0}")]
    Invalid(String),
    #[error("node.json: {0}")]
    Io(#[from] std::io::Error),
    #[error("node.json is not readable: {0}")]
    Json(#[from] serde_json::Error),
}

/// The node, its file, and the address this run of the server listens on.
pub struct Node {
    path: PathBuf,
    identity: RwLock<NodeIdentity>,
    listening: RwLock<Option<SocketAddr>>,
    listening_tls: RwLock<Option<SocketAddr>>,
    fingerprint: RwLock<Option<String>>,
}

/// A random version-4 UUID, without a dependency for it.
fn new_id() -> String {
    let mut bytes = rand::random::<[u8; 16]>();
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex = hex::encode(bytes);
    format!(
        "{}-{}-{}-{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..32]
    )
}

/// The computer's name, as the `hostname` command (on Linux, macOS and Windows alike) or the
/// environment says; `None` when neither does.
fn host_name() -> Option<String> {
    let from_command = std::process::Command::new("hostname")
        .output()
        .ok()
        .filter(|out| out.status.success())
        .map(|out| String::from_utf8_lossy(&out.stdout).trim().to_string());
    from_command
        .or_else(|| std::env::var("COMPUTERNAME").ok())
        .or_else(|| std::env::var("HOSTNAME").ok())
        .map(|name| name.trim().to_string())
        .filter(|name| valid_name(name).is_ok())
}

fn valid_name(name: &str) -> Result<(), NodeError> {
    let name = name.trim();
    if name.is_empty() {
        return Err(NodeError::Invalid("a node needs a name".into()));
    }
    if name.chars().count() > 64 || name.chars().any(char::is_control) {
        return Err(NodeError::Invalid(
            "a node's name is at most 64 characters, without control characters".into(),
        ));
    }
    Ok(())
}

fn valid_site(site: &str) -> Result<(), NodeError> {
    if site.chars().count() > 128 || site.chars().any(char::is_control) {
        return Err(NodeError::Invalid(
            "a site is at most 128 characters, without control characters".into(),
        ));
    }
    Ok(())
}

/// What may be changed: each field that is present. `field_io` and `announce` are three-way:
/// absent leaves them, `null` makes them follow the role, a boolean sets them.
#[derive(Debug, Default, Deserialize)]
pub struct NodeChange {
    pub name: Option<String>,
    pub site: Option<String>,
    pub role: Option<String>,
    #[serde(default, deserialize_with = "present")]
    pub field_io: Option<Option<bool>>,
    #[serde(default, deserialize_with = "present")]
    pub announce: Option<Option<bool>>,
    pub http_on_network: Option<bool>,
}

/// A field that is present, even as `null`, is `Some`.
fn present<'de, D, T>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

impl Node {
    /// Read `node.json` from `system_dir`, or write it: a new id, the computer's name, and
    /// `first_role` (or `MYTHOS_ROLE`, when it names a role).
    pub fn open(system_dir: &Path, first_role: NodeRole) -> Result<Node, NodeError> {
        let path = system_dir.join("node.json");
        let identity = match std::fs::read(&path) {
            Ok(bytes) => serde_json::from_slice::<NodeIdentity>(&bytes)?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                let role = match std::env::var(ROLE_ENV) {
                    Ok(text) => NodeRole::parse(&text).ok_or_else(|| {
                        NodeError::Invalid(format!(
                            "{ROLE_ENV}={text} names no role; use workstation, edge or server"
                        ))
                    })?,
                    Err(_) => first_role,
                };
                let id = new_id();
                let identity = NodeIdentity {
                    name: host_name().unwrap_or_else(|| format!("mythos-{}", &id[..8])),
                    id,
                    role,
                    site: String::new(),
                    field_io: None,
                    announce: None,
                    http_on_network: false,
                };
                write(&path, &identity)?;
                identity
            }
            Err(e) => return Err(e.into()),
        };
        Ok(Node {
            path,
            identity: RwLock::new(identity),
            listening: RwLock::new(None),
            listening_tls: RwLock::new(None),
            fingerprint: RwLock::new(None),
        })
    }

    pub fn identity(&self) -> NodeIdentity {
        self.identity.read().unwrap().clone()
    }

    /// Change what `change` names; nothing is written unless all of it is valid.
    pub fn update(&self, change: NodeChange) -> Result<NodeIdentity, NodeError> {
        // Held from the read to the write: two changes made at once are made one after the
        // other, the second on what the first wrote, so neither undoes the other's fields.
        let mut current = self.identity.write().unwrap();
        let mut next = current.clone();
        if let Some(name) = change.name {
            valid_name(&name)?;
            next.name = name.trim().to_string();
        }
        if let Some(site) = change.site {
            valid_site(&site)?;
            next.site = site.trim().to_string();
        }
        if let Some(role) = change.role {
            next.role = NodeRole::parse(&role).ok_or_else(|| {
                NodeError::Invalid(format!(
                    "'{role}' is not a role; use workstation, edge or server"
                ))
            })?;
        }
        if let Some(field_io) = change.field_io {
            next.field_io = field_io;
        }
        if let Some(announce) = change.announce {
            next.announce = announce;
        }
        if let Some(http_on_network) = change.http_on_network {
            next.http_on_network = http_on_network;
        }
        write(&self.path, &next)?;
        *current = next.clone();
        Ok(next)
    }

    /// Where the server should listen: `MYTHOS_BIND` when set, otherwise the role's address.
    pub fn listen_ip(&self) -> Result<IpAddr, NodeError> {
        match std::env::var(BIND_ENV) {
            Ok(text) if !text.trim().is_empty() => text
                .trim()
                .parse()
                .map_err(|_| NodeError::Invalid(format!("{BIND_ENV}={text} is not an IP address"))),
            _ => Ok(self.identity().role.listen_ip()),
        }
    }

    /// Where plain HTTP is answered: on this computer only, unless the node says
    /// `http_on_network` (then where HTTPS is). The network uses HTTPS (ADR-012 §2.3).
    pub fn http_ip(&self) -> Result<IpAddr, NodeError> {
        let network = self.listen_ip()?;
        Ok(
            if self.identity().http_on_network || network.is_loopback() {
                network
            } else {
                IpAddr::V4(Ipv4Addr::LOCALHOST)
            },
        )
    }

    /// Record where this run of the server answers plain HTTP, for `GET /api/v1/node`.
    pub fn set_listening(&self, address: SocketAddr) {
        *self.listening.write().unwrap() = Some(address);
    }

    pub fn listening(&self) -> Option<SocketAddr> {
        *self.listening.read().unwrap()
    }

    /// Record where this run answers HTTPS, and the certificate it presents.
    pub fn set_listening_tls(&self, address: SocketAddr, fingerprint: String) {
        *self.listening_tls.write().unwrap() = Some(address);
        *self.fingerprint.write().unwrap() = Some(fingerprint);
    }

    pub fn listening_tls(&self) -> Option<SocketAddr> {
        *self.listening_tls.read().unwrap()
    }

    pub fn fingerprint(&self) -> Option<String> {
        self.fingerprint.read().unwrap().clone()
    }

    /// Whether this run listens elsewhere than the node now says to: true after the role or
    /// `http_on_network` changed, until the server is started again.
    pub fn restart_required(&self) -> bool {
        let http = match (self.listening(), self.http_ip()) {
            (Some(now), Ok(wanted)) => now.ip() != wanted,
            _ => false,
        };
        let https = match (self.listening_tls(), self.listen_ip()) {
            (Some(now), Ok(wanted)) => now.ip() != wanted,
            _ => false,
        };
        http || https
    }

    /// The node as service modules are told it (`Call::Node`).
    pub fn wire(&self) -> mythos_module::protocol::WireNode {
        let identity = self.identity();
        mythos_module::protocol::WireNode {
            announce: identity.announce(),
            id: identity.id,
            name: identity.name,
            role: identity.role.as_str().to_string(),
            site: identity.site,
            port: self.listening().map(|a| a.port()),
            https_port: self.listening_tls().map(|a| a.port()),
            fingerprint: self.fingerprint(),
            version: env!("CARGO_PKG_VERSION").to_string(),
            protocol: mythos_module::PROTOCOL_VERSION,
        }
    }
}

fn write(path: &Path, identity: &NodeIdentity) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    // Through a temporary file of this write's own: `mythos service install` writes the
    // file from a second process, and a name the two shared would let one move the other's
    // half-written file into place.
    crate::storage::atomic_write(path, &serde_json::to_vec_pretty(identity)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Two writers of one `node.json` (the server and `mythos service install` are two
    /// processes, so two `Node`s with no lock between them): every change of either is
    /// written, and a reader at any moment finds a whole identity, never half of one.
    #[test]
    fn two_writers_of_one_node_file_never_leave_half_of_one() {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::Arc;
        let dir = tempfile::tempdir().unwrap();
        let first = Arc::new(Node::open(dir.path(), NodeRole::Edge).unwrap());
        let second = Arc::new(Node::open(dir.path(), NodeRole::Edge).unwrap());
        let done = Arc::new(AtomicBool::new(false));
        let file = dir.path().join("node.json");
        let reader = {
            let done = done.clone();
            std::thread::spawn(move || {
                let (mut torn, mut whole, mut refused) = (0usize, 0usize, Vec::new());
                while !done.load(Ordering::Relaxed) {
                    match std::fs::read(&file) {
                        Ok(bytes) if serde_json::from_slice::<NodeIdentity>(&bytes).is_ok() => {
                            whole += 1
                        }
                        Ok(_) => torn += 1,
                        // Windows refuses to open a file in the moment another is renamed
                        // over it ("Access is denied"): the reader is told, and reads nothing
                        // wrong. Elsewhere a rename is never in a reader's way.
                        Err(e)
                            if cfg!(windows)
                                && e.kind() == std::io::ErrorKind::PermissionDenied => {}
                        Err(e) => refused.push(e.to_string()),
                    }
                }
                (torn, whole, refused)
            })
        };
        let writers: Vec<_> = [first, second]
            .into_iter()
            .enumerate()
            .map(|(w, node)| {
                std::thread::spawn(move || {
                    let mut failed = Vec::new();
                    for i in 0..300 {
                        let change = NodeChange {
                            name: Some(format!("writer {w} change {i}")),
                            ..Default::default()
                        };
                        if let Err(e) = node.update(change) {
                            failed.push(e.to_string());
                        }
                    }
                    failed
                })
            })
            .collect();
        let failed: Vec<String> = writers
            .into_iter()
            .flat_map(|t| t.join().unwrap())
            .collect();
        done.store(true, Ordering::Relaxed);
        let (torn, whole, refused) = reader.join().unwrap();
        assert!(refused.is_empty(), "a read failed: {:?}", refused.first());
        assert!(whole > 0, "the reader read the file whole at least once");
        assert!(
            failed.is_empty(),
            "{} changes failed, first: {:?}",
            failed.len(),
            failed.first()
        );
        assert_eq!(torn, 0, "a reader found half an identity {torn} times");
        let left: Vec<String> = std::fs::read_dir(dir.path())
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|n| n != "node.json")
            .collect();
        assert!(left.is_empty(), "left behind: {left:?}");
    }

    /// The name the file was written through before (`node.json.tmp`) is no longer one a
    /// write depends on: something of that name, as another process in the middle of its
    /// own write would leave, is in no change's way and is left as it is.
    #[test]
    fn a_change_is_written_whatever_holds_the_name_the_writer_used_before() {
        let dir = tempfile::tempdir().unwrap();
        let node = Node::open(dir.path(), NodeRole::Edge).unwrap();
        std::fs::create_dir(dir.path().join("node.json.tmp")).unwrap();
        let named = node
            .update(NodeChange {
                name: Some("press line 2".into()),
                site: None,
                role: None,
                field_io: None,
                announce: None,
                http_on_network: None,
            })
            .unwrap();
        assert_eq!(named.name, "press line 2");
        let reopened = Node::open(dir.path(), NodeRole::Edge).unwrap();
        assert_eq!(reopened.identity().name, "press line 2");
        let mut names: Vec<String> = std::fs::read_dir(dir.path())
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        assert_eq!(names, ["node.json", "node.json.tmp"]);
    }

    /// Two changes of different fields made at once: neither undoes the other.
    #[test]
    fn two_changes_at_once_are_both_made() {
        let dir = tempfile::tempdir().unwrap();
        let node = std::sync::Arc::new(Node::open(dir.path(), NodeRole::Edge).unwrap());
        let change = || NodeChange {
            name: None,
            site: None,
            role: None,
            field_io: None,
            announce: None,
            http_on_network: None,
        };
        for round in 0..400 {
            let start = std::sync::Arc::new(std::sync::Barrier::new(2));
            let name = format!("node-{round}");
            let site = format!("site-{round}");
            let a = {
                let (node, start, name) = (node.clone(), start.clone(), name.clone());
                std::thread::spawn(move || {
                    start.wait();
                    node.update(NodeChange {
                        name: Some(name),
                        ..change()
                    })
                    .unwrap();
                })
            };
            let b = {
                let (node, start, site) = (node.clone(), start.clone(), site.clone());
                std::thread::spawn(move || {
                    start.wait();
                    node.update(NodeChange {
                        site: Some(site),
                        ..change()
                    })
                    .unwrap();
                })
            };
            a.join().unwrap();
            b.join().unwrap();
            let now = node.identity();
            assert_eq!((now.name, now.site), (name, site), "round {round}");
        }
    }

    #[test]
    fn the_identity_is_made_once_and_kept() {
        let dir = tempfile::tempdir().unwrap();
        let first = Node::open(dir.path(), NodeRole::Edge).unwrap().identity();
        assert_eq!(first.role, NodeRole::Edge);
        assert_eq!(first.id.len(), 36);
        assert_eq!(&first.id[14..15], "4", "a version-4 UUID: {}", first.id);
        assert!(!first.name.is_empty());

        // Opened again, with another first role: the file wins.
        let again = Node::open(dir.path(), NodeRole::Workstation).unwrap();
        assert_eq!(again.identity(), first);

        let changed = again
            .update(NodeChange {
                name: Some(" Boiler edge 1 ".into()),
                site: Some("Boiler house".into()),
                role: Some("server".into()),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(
            (changed.name.as_str(), changed.site.as_str(), changed.role),
            ("Boiler edge 1", "Boiler house", NodeRole::Server)
        );
        assert_eq!(changed.id, first.id, "the id never changes");
        assert_eq!(
            Node::open(dir.path(), NodeRole::Edge).unwrap().identity(),
            changed
        );
    }

    #[test]
    fn an_invalid_change_changes_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let node = Node::open(dir.path(), NodeRole::Edge).unwrap();
        let before = node.identity();
        for change in [
            NodeChange {
                name: Some("  ".into()),
                ..Default::default()
            },
            NodeChange {
                name: Some("a\u{7}b".into()),
                ..Default::default()
            },
            NodeChange {
                name: Some("ok".into()),
                role: Some("plc".into()),
                ..Default::default()
            },
            NodeChange {
                site: Some("x".repeat(129)),
                ..Default::default()
            },
        ] {
            assert!(matches!(node.update(change), Err(NodeError::Invalid(_))));
        }
        assert_eq!(node.identity(), before);
        assert_eq!(
            Node::open(dir.path(), NodeRole::Edge).unwrap().identity(),
            before
        );
    }

    #[test]
    fn a_workstation_listens_on_its_own_computer_only() {
        assert_eq!(NodeRole::Workstation.listen_ip().to_string(), "127.0.0.1");
        assert_eq!(NodeRole::Edge.listen_ip().to_string(), "0.0.0.0");
        assert_eq!(NodeRole::Server.listen_ip().to_string(), "0.0.0.0");
    }

    #[test]
    fn a_role_sets_the_defaults_and_a_setting_of_its_own_wins() {
        let dir = tempfile::tempdir().unwrap();
        let node = Node::open(dir.path(), NodeRole::Edge).unwrap();
        let edge = node.identity();
        assert!(edge.field_io() && edge.announce());
        assert_eq!(edge.field_io_off_reason(), None);

        let server = node
            .update(NodeChange {
                role: Some("server".into()),
                ..Default::default()
            })
            .unwrap();
        assert!(!server.field_io() && !server.announce());
        assert!(server
            .field_io_off_reason()
            .unwrap()
            .contains("its role is server"));

        // Its own setting wins over the role, and `null` gives the choice back to the role.
        let reading: NodeChange = serde_json::from_str(r#"{"field_io": true}"#).unwrap();
        assert!(node.update(reading).unwrap().field_io());
        let quiet: NodeChange =
            serde_json::from_str(r#"{"role": "edge", "field_io": false}"#).unwrap();
        let quiet = node.update(quiet).unwrap();
        assert!(!quiet.field_io());
        assert_eq!(
            quiet.field_io_off_reason().as_deref(),
            Some("field I/O is switched off on this node (Settings → Node)")
        );
        let follow: NodeChange = serde_json::from_str(r#"{"field_io": null}"#).unwrap();
        let follow = node.update(follow).unwrap();
        assert_eq!(follow.field_io, None);
        assert!(follow.field_io(), "an edge reads the field");
        // Absent leaves it as it is.
        let rename: NodeChange = serde_json::from_str(r#"{"name": "x"}"#).unwrap();
        assert_eq!(node.update(rename).unwrap().field_io, None);

        let workstation = NodeRole::Workstation;
        assert!(workstation.field_io() && !workstation.announce());
    }
}
