//! A controller owns only the runtime servers it started. Each has its own data,
//! listeners, node certificate and tag bus. The child's stdin is a lifetime lease:
//! closing it asks for normal server shutdown, even if the manager disappears.

use mythos_update::profile::{self, ProfileInstallResult};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::BTreeMap, fs, path::Path, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::{Child, Command},
    time::timeout,
};

pub const READY: &str = "MYTHOS_RUNTIME_READY ";
pub const MANAGED_ENV: &str = "MYTHOS_MANAGED_RUNTIME";

#[derive(Serialize, Deserialize)]
pub struct Endpoint {
    pub id: String,
    pub bind: std::net::IpAddr,
    pub http_port: u16,
    pub https_port: u16,
    pub fingerprint: String,
}

struct Running {
    child: Child,
    endpoint: Endpoint,
    _lease: fs::File,
}

#[derive(Default)]
pub struct Manager {
    running: BTreeMap<String, Running>,
    failures: BTreeMap<String, String>,
}

impl Endpoint {
    pub(crate) fn address(&self) -> std::net::SocketAddr {
        use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
        let ip = match self.bind {
            IpAddr::V4(a) if a.is_unspecified() => IpAddr::V4(Ipv4Addr::LOCALHOST),
            IpAddr::V6(a) if a.is_unspecified() => IpAddr::V6(Ipv6Addr::LOCALHOST),
            ip => ip,
        };
        SocketAddr::new(ip, self.https_port)
    }
}

async fn healthy(endpoint: &Endpoint) -> bool {
    let address = endpoint.address();
    let pin = endpoint.fingerprint.clone();
    let check = tokio::task::spawn_blocking(move || {
        crate::tls::request_pinned(address, &pin, "GET", "/api/v1/health", None, None).is_ok_and(
            |a| {
                a.status == 200
                    && a.body["status"] == "HEALTHY"
                    && a.body["service"] == "mythos-microkernel"
            },
        )
    });
    matches!(timeout(Duration::from_secs(2), check).await, Ok(Ok(true)))
}

impl Manager {
    pub(crate) fn endpoint(&self, profile: &str) -> Option<&Endpoint> {
        self.running.get(profile).map(|r| &r.endpoint)
    }

    fn reap(&mut self, profile: &str) -> Result<(), String> {
        if let Some(r) = self.running.get_mut(profile) {
            if let Some(exit) = r.child.try_wait().map_err(|e| e.to_string())? {
                self.running.remove(profile);
                self.failures
                    .insert(profile.into(), format!("Runtime exited with {exit}"));
            }
        }
        Ok(())
    }

    pub async fn inventory(&mut self, root: &Path, profile: &str) -> Result<Option<Value>, String> {
        self.reap(profile)?;
        let Some(selected) = profile::selected(root, profile).map_err(|e| e.to_string())? else {
            return Ok(None);
        };
        let running = self.running.get(profile);
        let problem = self.failures.get(profile);
        let state = match running {
            Some(r) if healthy(&r.endpoint).await => "running",
            Some(_) => "unhealthy",
            None if problem.is_some() => "failed",
            None => "stopped",
        };
        Ok(Some(json!({
            "profile": profile, "version": selected.version,
            "previous": selected.previous.map(|r| r.version),
            "state": state, "problem": problem,
            "endpoint": running.map(|r| &r.endpoint),
            "pid": running.and_then(|r| r.child.id()),
        })))
    }

    async fn stop(&mut self, profile: &str) -> Result<(), String> {
        let running = self
            .running
            .get_mut(profile)
            .ok_or("runtime is not running")?;
        drop(running.child.stdin.take());
        let status = timeout(Duration::from_secs(10), running.child.wait())
            .await
            .map_err(|_| "shutdown timed out, check health before retrying")?
            .map_err(|e| e.to_string())?;
        self.running.remove(profile);
        if !status.success() {
            let error = format!("shutdown failed with {status}");
            self.failures.insert(profile.into(), error.clone());
            return Err(error);
        }
        Ok(())
    }

    pub async fn shutdown(&mut self) {
        for profile in self.running.keys().cloned().collect::<Vec<_>>() {
            if let Err(e) = self.stop(&profile).await {
                tracing::warn!("Stopping {profile}: {e}");
            }
        }
    }

    pub async fn change(
        &mut self,
        root: &Path,
        profile: &str,
        action: &str,
        node: &str,
    ) -> Result<Value, String> {
        if !profile::is_runtime(profile) || std::env::var_os(MANAGED_ENV).is_some() {
            return Err("this host cannot manage that runtime".into());
        }
        self.reap(profile)?;
        let mut setup_code = None;
        match action {
            "stop" => self.stop(profile).await?,
            "start" | "restart" => {
                if action == "restart" {
                    self.stop(profile).await?;
                } else if self.running.contains_key(profile) {
                    return Err("runtime is already running".into());
                }
                let lease = profile::lock_profile(root, profile).map_err(|e| e.to_string())?;
                let record = profile::selected(root, profile)
                    .map_err(|e| e.to_string())?
                    .ok_or("runtime is not installed")?;
                match launch(root, &record, lease, node).await {
                    Ok((running, code)) => {
                        self.running.insert(profile.into(), running);
                        setup_code = code;
                    }
                    Err(error) => {
                        self.failures.insert(profile.into(), error.clone());
                        return Err(error);
                    }
                }
            }
            "rollback" => {
                profile::rollback_runtime(root, profile).map_err(|e| e.to_string())?;
            }
            "uninstall" => profile::uninstall_runtime(root, profile).map_err(|e| e.to_string())?,
            _ => return Err("unsupported runtime operation".into()),
        }
        self.failures.remove(profile);
        Ok(
            json!({"action":action, "target":node, "profile":profile, "runtime": self.inventory(root, profile).await?, "setup_code":setup_code}),
        )
    }

    pub fn installed(&mut self, profile: &str) {
        self.failures.remove(profile);
    }
}

async fn launch(
    root: &Path,
    record: &ProfileInstallResult,
    lease: fs::File,
    node: &str,
) -> Result<(Running, Option<String>), String> {
    let exe = profile::runtime_executable(record).map_err(|e| e.to_string())?;
    let data = root.join("runtime-data").join(&record.profile);
    fs::create_dir_all(&data).map_err(|e| e.to_string())?;
    let ports = data.join("ports.json");
    let (http, https): (u16, u16) = match fs::read(&ports) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|e| e.to_string())?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => (0, 0),
        Err(e) => return Err(e.to_string()),
    };
    let mut cmd = Command::new(exe);
    // Never inherit the manager's setup code, credential, static assets or module path.
    for (name, _) in std::env::vars_os() {
        if name
            .to_string_lossy()
            .to_ascii_uppercase()
            .starts_with("MYTHOS_")
        {
            cmd.env_remove(name);
        }
    }
    // Respect a controller explicitly restricted to loopback. Keep the shared
    // memory name below macOS's 31-byte POSIX limit.
    if let Ok(bind) = std::env::var("MYTHOS_BIND") {
        cmd.env("MYTHOS_BIND", bind);
    }
    let segment = crate::auth::sha256_hex(&format!("{}-{}", node, record.profile));
    let mut child = cmd
        .env(MANAGED_ENV, "1")
        .env("MYTHOS_SHM_NAME", format!("mythos_{}", &segment[..22]))
        .env("MYTHOS_STORAGE_ROOT", data.join("projects"))
        .env("MYTHOS_HOME", &data)
        .env("MYTHOS_HTTP_PORT", http.to_string())
        .env("MYTHOS_HTTPS_PORT", https.to_string())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .arg("--managed")
        .spawn()
        .map_err(|e| format!("cannot launch runtime: {e}"))?;
    let stdout = child.stdout.take().ok_or("no runtime startup channel")?;
    let (tx, rx) = tokio::sync::oneshot::channel();
    tokio::spawn(async move {
        let mut lines = BufReader::new(stdout).lines();
        let mut ready = Some(tx);
        while let Ok(Some(line)) = lines.next_line().await {
            if let Some(value) = line.strip_prefix(READY) {
                if let Some(tx) = ready.take() {
                    let _ = tx.send(value.to_owned());
                }
            }
        }
    });
    let message = timeout(Duration::from_secs(12), rx)
        .await
        .map_err(|_| "runtime did not report readiness in time")?
        .map_err(|_| "runtime exited before readiness, check its ports and package version")?;
    let (endpoint, code): (Endpoint, Option<String>) =
        serde_json::from_str(&message).map_err(|e| e.to_string())?;
    if !healthy(&endpoint).await {
        return Err("runtime failed its pinned HTTPS health check".into());
    }
    crate::storage::atomic_write_private(
        &ports,
        &serde_json::to_vec(&(endpoint.http_port, endpoint.https_port))
            .map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())?;

    Ok((
        Running {
            child,
            endpoint,
            _lease: lease,
        },
        code,
    ))
}
