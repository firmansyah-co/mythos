//! Shared state for Axum API Gateway.

use crate::io::{IoManager, IoStatusHandle};
use crate::storage::ControllerStorage;
use crate::tag::TagCatalog;
use mythos_pal::PlatformShm;
use mythos_shm::ShmReaderHandle;
use std::path::PathBuf;
use std::sync::Arc;
use tokio::sync::{broadcast::Sender as BroadcastSender, RwLock};

/// A named HMI notification delivered on `/api/v1/telemetry/stream`.
///
/// This is how the UI learns that a definition changed without polling: a release on one
/// screen reaches every open operator station through the stream that is already open.
#[derive(Debug, Clone, PartialEq)]
pub struct HmiEvent {
    /// The SSE event name. A service module chooses its own (ADR-011 §2.2).
    pub event: String,
    pub data: serde_json::Value,
}

impl HmiEvent {
    pub fn new(event: impl Into<String>, data: serde_json::Value) -> Self {
        Self {
            event: event.into(),
            data,
        }
    }
}

/// Application state shared across all Axum route handlers.
pub struct ApiState<S: PlatformShm + 'static = mythos_pal::DefaultShm> {
    pub storage: Arc<ControllerStorage>,
    pub managed: Arc<tokio::sync::Mutex<crate::managed::Manager>>,
    pub tag_catalog: Arc<RwLock<TagCatalog>>,
    pub shm_reader: Option<Arc<RwLock<ShmReaderHandle<S>>>>,
    pub static_dir: Option<PathBuf>,
    /// Definition-change notifications relayed to every open operator station.
    pub hmi_events: BroadcastSender<HmiEvent>,
    /// Released screens and force requests must not change during an HMI command.
    pub(super) hmi_commands: Arc<RwLock<()>>,
    /// What the field I/O runtime is doing, or why none is running.
    pub io_status: IoStatusHandle,
    /// The manager of the field I/O runtime, when this server has one. Without it an I/O
    /// configuration can be read and saved but not applied.
    pub io_manager: Option<Arc<IoManager<S>>>,
    /// The controller's accounts. With them every route requires what `crate::auth::policy`
    /// says; without them (a state built for a test, or for embedding) nothing is checked. The
    /// server always has them: `crate::server` attaches them.
    pub auth: Option<Arc<crate::auth::Auth>>,
    /// The server's own version and installation, and the published releases.
    pub updates: Option<Arc<crate::updates::Updates>>,
    /// The service modules (ADR-011) whose routes this server forwards.
    pub services: Option<Arc<crate::services::ServiceHost>>,
    /// Which modules are switched off, and where packages are installed.
    pub modules: Option<Arc<crate::modules::ModuleSettings>>,
    /// This installation as a node: its id, name and role (ADR-012).
    pub node: Option<Arc<crate::node::Node>>,
    /// The nodes this one is paired with (ADR-012 §2.3).
    pub pairings: Option<Arc<crate::pairing::Pairings>>,
    /// The links to the plant's other devices, whose tags are read over the pairing (ADR-012
    /// §2.6). Made with the pairings.
    pub remote: Option<Arc<crate::remote::RemoteTags>>,
    /// The paired nodes calling this one home, and the requests waiting for them (ADR-012
    /// §2.6). Made with the pairings.
    pub call_home: Option<Arc<crate::callhome::CallHome>>,
    /// Alarm definitions and state bound to canonical tag URIs.
    pub alarms: Arc<crate::alarms::AlarmRegistry>,
    /// Durable integrity ledger for operator and lifecycle actions.
    pub audit: Arc<crate::audit::AuditLedger>,
    pub historian: Arc<crate::historian::HistorianStore>,
    pub historian_status: Arc<crate::historian::HistorianRuntimeStatus>,
    pub alarm_runtime_status: Arc<crate::alarms::AlarmRuntimeStatus>,
}

impl<S: PlatformShm + 'static> Clone for ApiState<S> {
    fn clone(&self) -> Self {
        Self {
            storage: Arc::clone(&self.storage),
            managed: self.managed.clone(),
            tag_catalog: Arc::clone(&self.tag_catalog),
            shm_reader: self.shm_reader.clone(),
            static_dir: self.static_dir.clone(),
            hmi_events: self.hmi_events.clone(),
            hmi_commands: self.hmi_commands.clone(),
            io_status: self.io_status.clone(),
            io_manager: self.io_manager.clone(),
            auth: self.auth.clone(),
            updates: self.updates.clone(),
            services: self.services.clone(),
            modules: self.modules.clone(),
            node: self.node.clone(),
            pairings: self.pairings.clone(),
            remote: self.remote.clone(),
            call_home: self.call_home.clone(),
            alarms: self.alarms.clone(),
            audit: self.audit.clone(),
            historian: self.historian.clone(),
            historian_status: self.historian_status.clone(),
            alarm_runtime_status: self.alarm_runtime_status.clone(),
        }
    }
}

impl<S: PlatformShm + 'static> ApiState<S> {
    pub fn new(
        storage: Arc<ControllerStorage>,
        tag_catalog: Arc<RwLock<TagCatalog>>,
        shm_reader: Option<ShmReaderHandle<S>>,
    ) -> Self {
        let static_dir = std::env::var("MYTHOS_STATIC_DIR")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .map(PathBuf::from);

        let alarms = Arc::new(crate::alarms::AlarmRegistry::new(storage.system_dir()));
        let audit = Arc::new(crate::audit::AuditLedger::new(storage.system_dir()));
        let historian = Arc::new(crate::historian::HistorianStore::new(
            storage.system_dir().join("history.bin"),
        ));
        let historian_status = Arc::new(crate::historian::HistorianRuntimeStatus::default());
        Self {
            storage,
            managed: Default::default(),
            tag_catalog,
            shm_reader: shm_reader.map(|r| Arc::new(RwLock::new(r))),
            static_dir,
            hmi_events: BroadcastSender::new(256),
            hmi_commands: Arc::new(RwLock::new(())),
            io_status: IoStatusHandle::not_running(
                "no field I/O runtime is attached to this server",
            ),
            io_manager: None,
            auth: None,
            updates: None,
            services: None,
            modules: None,
            node: None,
            pairings: None,
            remote: None,
            call_home: None,
            alarms,
            audit,
            historian,
            historian_status,
            alarm_runtime_status: Arc::new(crate::alarms::AlarmRuntimeStatus::default()),
        }
    }

    /// Publish a definition-change notification to every open operator station.
    ///
    /// A send with no subscribers is not an error: a release must succeed whether or not
    /// anyone is watching.
    pub fn notify_hmi(&self, event: HmiEvent) {
        let _ = self.hmi_events.send(event);
    }

    /// Attach the field I/O manager. Its status becomes the one reported at
    /// `GET /api/v1/io/status`.
    pub fn with_io_manager(mut self, manager: Arc<IoManager<S>>) -> Self {
        self.io_status = manager.status();
        self.historian_status = manager.historian_status();
        self.alarm_runtime_status = manager.alarm_status();
        self.io_manager = Some(manager);
        self.connect_peer_inputs();
        self
    }

    /// Attach the status of a field I/O runtime, reported at `GET /api/v1/io/status`.
    pub fn with_io_status(mut self, io_status: IoStatusHandle) -> Self {
        self.io_status = io_status;
        self
    }

    /// Configure custom static asset directory for Web HMI serving.
    /// Require accounts: every route is checked against `crate::auth::policy`.
    pub fn with_auth(mut self, auth: Arc<crate::auth::Auth>) -> Self {
        self.auth = Some(auth);
        self
    }

    pub fn with_modules(mut self, modules: Arc<crate::modules::ModuleSettings>) -> Self {
        self.modules = Some(modules);
        self
    }

    pub fn with_services(mut self, services: Arc<crate::services::ServiceHost>) -> Self {
        self.services = Some(services);
        self
    }

    fn connect_peer_inputs(&self) {
        if let (Some(manager), Some(node), Some(remote)) =
            (&self.io_manager, &self.node, &self.remote)
        {
            manager
                .bus_tags
                .attach_peers(remote, self.storage.clone(), node.identity().id);
        }
    }

    pub fn with_pairings(mut self, pairings: Arc<crate::pairing::Pairings>) -> Self {
        self.remote = Some(Arc::new(crate::remote::RemoteTags::new(Arc::clone(
            &pairings,
        ))));
        self.call_home = Some(Arc::new(crate::callhome::CallHome::new()));
        self.pairings = Some(pairings);
        self.connect_peer_inputs();
        self
    }

    pub fn with_node(mut self, node: Arc<crate::node::Node>) -> Self {
        self.node = Some(node);
        self.connect_peer_inputs();
        self
    }

    pub fn with_updates(mut self, updates: Arc<crate::updates::Updates>) -> Self {
        self.updates = Some(updates);
        self
    }

    pub fn with_static_dir(mut self, path: impl Into<PathBuf>) -> Self {
        self.static_dir = Some(path.into());
        self
    }
}
