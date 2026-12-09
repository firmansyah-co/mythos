//! Service modules (ADR-011): running them, and forwarding requests to their routes.
//!
//! A service module is found like a driver (ADR-010), by its manifest's `kind`. The host keeps
//! one process per service, started on first use, started again when it has died (no more often
//! than every two seconds), and replaced when a new build of it is installed: the new process is
//! started and greeted first, and only then takes the requests; the old one finishes the
//! requests it has and is stopped.
//!
//! What a module may be asked is decided here, before it sees anything: the route must be one
//! its manifest declares, the caller must have the role it declares (none declared is
//! administrators only), and a path parameter can never name another directory.

use crate::api::state::HmiEvent;
use crate::auth::Role;
use mythos_module::protocol::{HttpCall, HttpReply, RouteDecl, RouteScope, WireEvent};
use mythos_module::{ModuleBinary, ServiceSession};
use serde::Serialize;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};
use tokio::sync::{broadcast, mpsc, Mutex};
use tracing::{info, warn};

/// The least time between two starts of a service that keeps dying.
pub const RESTART_BACKOFF: Duration = Duration::from_secs(2);

/// What tells a service which node it runs on (ADR-012): read each time it is told.
pub type NodeSource = Arc<dyn Fn() -> Option<mythos_module::protocol::WireNode> + Send + Sync>;
type SharedNode = Arc<RwLock<Option<NodeSource>>>;

/// One service module and its process.
pub struct RunningService {
    pub module: Arc<ModuleBinary>,
    session: Mutex<Slot>,
    events: mpsc::UnboundedSender<WireEvent>,
    node: SharedNode,
    /// Set when it is replaced or removed: an always-on service is not started again then.
    stopped: std::sync::atomic::AtomicBool,
    /// The host's: set by [`ServiceHost::shutdown`] and never cleared. No process is started
    /// after it, whoever asks.
    shut_down: Arc<std::sync::atomic::AtomicBool>,
}

/// What a request for a service is told once the host was shut down.
const SHUT_DOWN: &str = "the server is shutting down, so the module is not started again";

#[derive(Default)]
struct Slot {
    session: Option<Arc<ServiceSession>>,
    last_start: Option<Instant>,
    starts: u32,
    last_error: Option<String>,
}

/// What `GET /api/v1/modules` says about a service.
#[derive(Debug, Clone, Serialize)]
pub struct ServiceStatus {
    pub provides: String,
    pub id: String,
    pub version: String,
    pub path: String,
    pub pid: Option<u32>,
    /// Processes started so far, the first included.
    pub starts: u32,
    pub last_error: Option<String>,
    pub routes: Vec<RouteDecl>,
}

impl RunningService {
    fn new(
        module: Arc<ModuleBinary>,
        hmi: broadcast::Sender<HmiEvent>,
        node: SharedNode,
        shut_down: Arc<std::sync::atomic::AtomicBool>,
    ) -> Arc<Self> {
        let (events, mut rx) = mpsc::unbounded_channel::<WireEvent>();
        tokio::spawn(async move {
            while let Some(event) = rx.recv().await {
                let _ = hmi.send(HmiEvent::new(event.name, event.data));
            }
        });
        Arc::new(Self {
            module,
            session: Mutex::new(Slot::default()),
            events,
            node,
            stopped: std::sync::atomic::AtomicBool::new(false),
            shut_down,
        })
    }

    fn current_node(&self) -> Option<mythos_module::protocol::WireNode> {
        let source = self.node.read().unwrap_or_else(|e| e.into_inner()).clone();
        source.and_then(|source| source())
    }

    /// Tell the running process which node it runs on, if it is running.
    async fn tell_node(&self) {
        let session = self.session.lock().await.session.clone();
        if let (Some(session), Some(node)) = (session.filter(|s| s.alive()), self.current_node()) {
            if let Err(e) = session.node(node).await {
                warn!(
                    "service module '{}' was not told the node: {e}",
                    self.module.manifest.provides
                );
            }
        }
    }

    /// Keep an always-on service running: start it now, and again whenever it has stopped,
    /// until it is replaced or removed.
    fn keep_running(self: &Arc<Self>) {
        let service = Arc::downgrade(self);
        tokio::spawn(async move {
            loop {
                let Some(service) = service.upgrade() else {
                    break;
                };
                if service.stopped.load(std::sync::atomic::Ordering::SeqCst) {
                    break;
                }
                if let Err(e) = service.session().await {
                    warn!(
                        "always-on service module '{}' cannot start: {e}",
                        service.module.manifest.provides
                    );
                }
                drop(service);
                tokio::time::sleep(RESTART_BACKOFF).await;
            }
        });
    }

    /// The running process, started now if there is none or it has died.
    async fn session(&self) -> Result<Arc<ServiceSession>, String> {
        let mut slot = self.session.lock().await;
        if let Some(session) = &slot.session {
            if session.alive() {
                return Ok(Arc::clone(session));
            }
        }
        // Checked under the slot's lock, which the shutdown's stop of this service takes after
        // the flag is set: a process this service started before the flag is the one that stop
        // takes, and none is started after it (a request still in flight, one brought by
        // call-home, the always-on loop). A service the shutdown did not see (put in the map
        // by a `sync` running beside it) is stopped by that `sync`, which looks at the flag
        // again once it has put it there.
        if self.shut_down.load(std::sync::atomic::Ordering::SeqCst) {
            return Err(SHUT_DOWN.to_string());
        }
        if let Some(last) = slot.last_start {
            let since = last.elapsed();
            if since < RESTART_BACKOFF {
                tokio::time::sleep(RESTART_BACKOFF - since).await;
            }
        }
        slot.last_start = Some(Instant::now());
        slot.starts += 1;
        match ServiceSession::start(&self.module, self.events.clone()).await {
            Ok(session) => {
                info!(
                    "service module '{}' {} started (pid {:?})",
                    self.module.manifest.provides,
                    self.module.manifest.version,
                    session.pid()
                );
                let session = Arc::new(session);
                // Every new process is told the node before it is asked anything.
                if let Some(node) = self.current_node() {
                    if let Err(e) = session.node(node).await {
                        warn!(
                            "service module '{}' was not told the node: {e}",
                            self.module.manifest.provides
                        );
                    }
                }
                slot.session = Some(Arc::clone(&session));
                slot.last_error = None;
                Ok(session)
            }
            Err(e) => {
                slot.last_error = Some(e.clone());
                Err(e)
            }
        }
    }

    async fn status(&self) -> ServiceStatus {
        let slot = self.session.lock().await;
        let m = &self.module.manifest;
        ServiceStatus {
            provides: m.provides.clone(),
            id: m.id.clone(),
            version: m.version.clone(),
            path: self.module.path.display().to_string(),
            pid: slot
                .session
                .as_ref()
                .filter(|s| s.alive())
                .and_then(|s| s.pid()),
            starts: slot.starts,
            last_error: slot.last_error.clone(),
            routes: m.routes.clone(),
        }
    }

    /// Stop the process, letting it finish what it has.
    async fn stop(&self) {
        self.stopped
            .store(true, std::sync::atomic::Ordering::SeqCst);
        let session = self.session.lock().await.session.take();
        if let Some(session) = session {
            // Requests still in flight hold it; the process is killed (kill_on_drop) when the
            // last of them is done with it.
            if let Ok(session) = Arc::try_unwrap(session) {
                session.close().await;
            }
        }
    }
}

/// Every service module of this server.
pub struct ServiceHost {
    services: RwLock<BTreeMap<String, Arc<RunningService>>>,
    hmi: broadcast::Sender<HmiEvent>,
    node: SharedNode,
    shut_down: Arc<std::sync::atomic::AtomicBool>,
}

impl ServiceHost {
    pub fn new(hmi: broadcast::Sender<HmiEvent>) -> Arc<Self> {
        Arc::new(Self {
            services: RwLock::new(BTreeMap::new()),
            hmi,
            node: Arc::new(RwLock::new(None)),
            shut_down: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        })
    }

    /// Where the services learn which node they run on (ADR-012). Set before the first sync.
    pub fn set_node(&self, source: NodeSource) {
        *self.node.write().unwrap_or_else(|e| e.into_inner()) = Some(source);
    }

    /// The node changed (renamed, another role, now listening): tell every running service.
    pub async fn node_changed(&self) {
        for service in self.all() {
            service.tell_node().await;
        }
    }

    pub fn get(&self, provides: &str) -> Option<Arc<RunningService>> {
        self.services
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .get(provides)
            .cloned()
    }

    pub fn all(&self) -> Vec<Arc<RunningService>> {
        self.services
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .values()
            .cloned()
            .collect()
    }

    pub async fn statuses(&self) -> Vec<ServiceStatus> {
        let mut out = Vec::new();
        for service in self.all() {
            out.push(service.status().await);
        }
        out
    }

    /// Make the running services the ones in `modules`. A service whose build changed is
    /// replaced: the new process is started and greeted before it takes requests, and only then
    /// is the old one stopped. One that is gone is stopped.
    ///
    /// After [`Self::shutdown`] it does nothing: a module change found then (the watcher still
    /// runs while the process exits) starts no service.
    pub async fn sync(&self, modules: Vec<Arc<ModuleBinary>>) {
        if self.shut_down.load(std::sync::atomic::Ordering::SeqCst) {
            return;
        }
        let wanted: BTreeMap<String, Arc<ModuleBinary>> = modules
            .into_iter()
            .map(|m| (m.manifest.provides.clone(), m))
            .collect();
        let current: BTreeMap<String, Arc<RunningService>> = self
            .services
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone();

        for (name, module) in &wanted {
            let same = current.get(name).is_some_and(|running| {
                running.module.path == module.path
                    && running.module.fingerprint == module.fingerprint
                    && running.module.manifest == module.manifest
            });
            if same {
                continue;
            }
            let next = RunningService::new(
                Arc::clone(module),
                self.hmi.clone(),
                Arc::clone(&self.node),
                Arc::clone(&self.shut_down),
            );
            if let Some(old) = current.get(name) {
                // Start the new build first. If it cannot start, the old one keeps serving.
                if let Err(e) = next.session().await {
                    warn!(
                        "a new build of service module '{name}' cannot start; the running one is kept: {e}"
                    );
                    continue;
                }
                self.services
                    .write()
                    .unwrap_or_else(|e| e.into_inner())
                    .insert(name.clone(), Arc::clone(&next));
                info!(
                    "service module '{name}' swapped to {}",
                    module.manifest.version
                );
                old.stop().await;
                if self.stopped_by_a_shutdown_beside(&next).await {
                    continue;
                }
                if module.manifest.always_on {
                    next.keep_running();
                }
            } else {
                self.services
                    .write()
                    .unwrap_or_else(|e| e.into_inner())
                    .insert(name.clone(), Arc::clone(&next));
                info!("service module '{name}' {} found", module.manifest.version);
                if self.stopped_by_a_shutdown_beside(&next).await {
                    continue;
                }
                if module.manifest.always_on {
                    next.keep_running();
                }
            }
        }

        for (name, old) in current {
            if !wanted.contains_key(&name) {
                self.services
                    .write()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove(&name);
                info!("service module '{name}' is gone; stopping it");
                old.stop().await;
            }
        }
    }

    /// Whether the host was shut down while `sync` was putting `service` in the map; if so it
    /// is stopped here. The shutdown sets its flag before it reads the map, so either it saw
    /// `service` there and stopped it, or this sees the flag: none is left running.
    async fn stopped_by_a_shutdown_beside(&self, service: &RunningService) -> bool {
        if !self.shut_down.load(std::sync::atomic::Ordering::SeqCst) {
            return false;
        }
        service.stop().await;
        true
    }

    /// Stop every service, for process shutdown. None is started again in this process.
    pub async fn shutdown(&self) {
        self.shut_down
            .store(true, std::sync::atomic::Ordering::SeqCst);
        for service in self.all() {
            service.stop().await;
        }
    }
}

/// The parameters of `path` when it matches the declared `pattern` (`/a/:b`), segment by
/// segment.
pub fn match_route(pattern: &str, path: &str) -> Option<BTreeMap<String, String>> {
    let pattern: Vec<&str> = pattern.trim_matches('/').split('/').collect();
    let path: Vec<&str> = path.trim_matches('/').split('/').collect();
    if pattern.len() != path.len() {
        return None;
    }
    let mut params = BTreeMap::new();
    for (p, v) in pattern.iter().zip(path.iter()) {
        if let Some(name) = p.strip_prefix(':') {
            if v.is_empty() {
                return None;
            }
            params.insert(name.to_string(), (*v).to_string());
        } else if p != v {
            return None;
        }
    }
    Some(params)
}

/// The least role a declared route needs. Absent or not a role is administrators only.
pub fn declared_role(decl: &RouteDecl) -> Role {
    match decl.role.as_deref() {
        Some("viewer") => Role::Viewer,
        Some("operator") => Role::Operator,
        Some("engineer") => Role::Engineer,
        _ => Role::Admin,
    }
}

/// A path parameter that could name a place outside where it is meant to: a separator, or a
/// `.`/`..` segment. The router has already decoded it, so `%2F` arrives as `/`.
pub fn unsafe_param(value: &str) -> bool {
    value.contains('/')
        || value.contains('\\')
        || value == "."
        || value == ".."
        || value.contains('\0')
}

/// A request to forward, before the module is asked.
pub struct Forward {
    pub scope: RouteScope,
    pub method: String,
    pub rest: String,
    pub query: BTreeMap<String, String>,
    pub body: Option<serde_json::Value>,
    pub identity: Option<crate::auth::Identity>,
    /// `(project id, its directory)` for a project route.
    pub project: Option<(String, PathBuf)>,
    /// The tag catalog, read for a route that declares `needs: ["tags"]`.
    pub catalog: Option<Arc<tokio::sync::RwLock<crate::tag::TagCatalog>>>,
}

/// The directory a module keeps its data of a project in, made when it is not there: the one
/// directory, never the project's above it. A project's directory is away for a moment while a
/// slice is installed over it (`crate::plant::install`); made again here, holding only this
/// directory, it would refuse the slice its place and leave the project aside.
fn module_data_dir(project: &Path, module: &str) -> std::io::Result<PathBuf> {
    let data = project.join(module);
    match std::fs::create_dir(&data) {
        Ok(()) => Ok(data),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists && data.is_dir() => Ok(data),
        Err(e) => Err(e),
    }
}

/// What forwarding answered, as an HTTP status and body.
pub async fn forward(service: &RunningService, request: Forward) -> HttpReply {
    let module = &service.module.manifest;
    // The router has decoded the path already, so an encoded separator is a separator here: a
    // `.`/`..` segment is refused whatever route it would have matched.
    if request
        .rest
        .split('/')
        .any(|segment| segment == "." || segment == ".." || segment.contains('\\'))
    {
        return HttpReply::error(400, "a path may not contain '.', '..' or '\\' segments");
    }
    let found = module.routes.iter().find_map(|decl| {
        (decl.scope == request.scope && decl.method.eq_ignore_ascii_case(&request.method))
            .then(|| match_route(&decl.path, &request.rest).map(|p| (decl, p)))
            .flatten()
    });
    let Some((decl, params)) = found else {
        return HttpReply::error(
            404,
            format!(
                "module '{}' serves no {} {}",
                module.provides, request.method, request.rest
            ),
        );
    };
    if let Some((name, _)) = params.iter().find(|(_, v)| unsafe_param(v)) {
        return HttpReply::error(
            400,
            format!("'{name}' may not contain a path separator or '..'"),
        );
    }
    if let Some(who) = &request.identity {
        let needed = declared_role(decl);
        if who.role < needed {
            return HttpReply::error(
                403,
                format!(
                    "this needs the {needed} role; {} is {}",
                    who.username, who.role
                ),
            );
        }
    }
    let (project, data_dir) = match &request.project {
        Some((id, dir)) => {
            let data = match module_data_dir(dir, &module.provides) {
                Ok(data) => data,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    return HttpReply::error(
                        404,
                        format!(
                            "there is no project '{id}' just now (it is gone, or a slice is \
                             being installed over it): nothing was asked of the module"
                        ),
                    )
                }
                Err(e) => {
                    return HttpReply::error(
                        500,
                        format!("the module's data directory cannot be made: {e}"),
                    )
                }
            };
            (Some(id.clone()), Some(data.display().to_string()))
        }
        None => (None, None),
    };
    if let Some(unknown) = decl
        .needs
        .iter()
        .find(|need| !mythos_module::protocol::ROUTE_NEEDS.contains(&need.as_str()))
    {
        return HttpReply::error(
            500,
            format!(
                "module '{}' needs '{unknown}' for {} {}, which this server cannot give",
                module.provides, decl.method, decl.path
            ),
        );
    }
    let tags = if decl.needs.iter().any(|need| need == "tags") {
        match &request.catalog {
            Some(catalog) => Some(
                catalog
                    .read()
                    .await
                    .iter()
                    .map(|meta| meta.uri.clone())
                    .collect(),
            ),
            // The module asked for the tags and this server cannot give them: an empty list
            // would read as "no tag exists" and refuse every binding for the wrong reason.
            None => {
                return HttpReply::error(503, "this server has no tag catalog to give the module")
            }
        }
    } else {
        None
    };
    let call = HttpCall {
        method: decl.method.to_ascii_uppercase(),
        route: decl.path.clone(),
        params,
        query: request.query,
        body: request.body,
        identity: request
            .identity
            .as_ref()
            .map(|i| mythos_module::protocol::WireIdentity {
                username: i.username.clone(),
                role: i.role.to_string(),
            }),
        project,
        data_dir,
        tags,
    };
    let session = match service.session().await {
        Ok(session) => session,
        Err(e) => {
            return HttpReply::error(
                502,
                format!("module '{}' is not running: {e}", module.provides),
            )
        }
    };
    match session.http(call).await {
        Ok(reply) => reply,
        Err(e) => HttpReply::error(
            502,
            format!("module '{}' did not answer: {e}", module.provides),
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A module's data directory is made in a project that is there, and nothing is made of a
    /// project that is not: its directory away while a slice is installed over it stays away.
    #[test]
    fn a_modules_data_directory_never_makes_the_project_above_it() {
        let root = tempfile::tempdir().unwrap();
        let project = root.path().join("plant");
        let refused = module_data_dir(&project, "hmi").unwrap_err();
        assert_eq!(refused.kind(), std::io::ErrorKind::NotFound, "{refused}");
        assert!(!project.exists(), "the project's directory was not made");

        std::fs::create_dir(&project).unwrap();
        let data = module_data_dir(&project, "hmi").unwrap();
        assert_eq!(data, project.join("hmi"));
        assert!(data.is_dir());
        // There already: taken as it is.
        std::fs::write(data.join("kept"), b"1").unwrap();
        assert_eq!(module_data_dir(&project, "hmi").unwrap(), data);
        assert!(data.join("kept").is_file());
        // A file of that name is not a directory to keep data in.
        std::fs::write(project.join("logic"), b"x").unwrap();
        assert!(module_data_dir(&project, "logic").is_err());
    }

    #[test]
    fn a_route_matches_segment_by_segment_and_names_its_parameters() {
        let p = match_route("/notes/:note", "/notes/boiler").unwrap();
        assert_eq!(p.get("note").map(String::as_str), Some("boiler"));
        assert!(match_route("/notes/:note", "/notes").is_none());
        assert!(match_route("/notes/:note", "/notes/a/b").is_none());
        assert!(match_route("/notes", "/other").is_none());
        assert!(match_route("/notes/:note", "/notes/").is_none());
    }

    #[test]
    fn a_parameter_can_never_name_another_directory() {
        for bad in ["../x", "..", ".", "a/b", "a\\b"] {
            assert!(unsafe_param(bad), "{bad}");
        }
        assert!(!unsafe_param("boiler-1.v2"));
    }

    #[test]
    fn a_route_without_a_role_is_for_administrators_only() {
        let decl = |role: Option<&str>| RouteDecl {
            method: "GET".into(),
            path: "/x".into(),
            scope: RouteScope::Global,
            role: role.map(str::to_string),
            tool: "x".into(),
            summary: String::new(),
            body: None,
            query: vec![],
            needs: vec![],
            answer: None,
        };
        assert_eq!(declared_role(&decl(None)), Role::Admin);
        assert_eq!(declared_role(&decl(Some("superuser"))), Role::Admin);
        assert_eq!(declared_role(&decl(Some("viewer"))), Role::Viewer);
    }
}
