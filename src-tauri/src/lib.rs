//! # MythOS Industrial Workbench - Desktop Core Library
//!
//! Entry point for the Tauri v2 desktop application.
//!
//! The IDE is runtime-free by default. It can connect to a controller URL supplied through
//! `MYTHOS_IDE_CONTROLLER_URL`, or an engineer can explicitly opt into the legacy local
//! controller with `MYTHOS_IDE_LOCAL_CONTROLLER=1` for simulation and offline development.

use mythos_core::api::create_router;
use mythos_core::server::{bootstrap_as, shm_name_from_env};
use mythos_core::storage::default_projects_dir;
use mythos_pal::DefaultShm;
use std::net::SocketAddr;
use tauri::{AppHandle, Manager, RunEvent, Url};
use tokio::sync::oneshot;
use tracing::{error, info};

const CONTROLLER_URL_ENV: &str = "MYTHOS_IDE_CONTROLLER_URL";
const LOCAL_CONTROLLER_ENV: &str = "MYTHOS_IDE_LOCAL_CONTROLLER";
const DEFAULT_LOCAL_CONTROLLER_PORT: u16 = 9090;

#[derive(Debug, Clone, PartialEq, Eq)]
enum ControllerMode {
    /// Use the controller's own workbench over HTTPS or HTTP.
    External { url: String },
    /// Start a controller in this process for local simulation only.
    Local,
    /// Render the bundled shell while waiting for a controller to be configured.
    Unconfigured,
}

fn controller_mode_from_values(
    controller_url: Option<&str>,
    local_controller: Option<&str>,
) -> Result<ControllerMode, String> {
    let local = local_controller
        .map(|value| {
            matches!(
                value.trim().to_ascii_lowercase().as_str(),
                "1" | "true" | "yes" | "on"
            )
        })
        .unwrap_or(false);
    let external = controller_url
        .map(str::trim)
        .filter(|value| !value.is_empty());

    if local && external.is_some() {
        return Err(format!(
            "{CONTROLLER_URL_ENV} and {LOCAL_CONTROLLER_ENV} cannot be used together"
        ));
    }
    if local {
        return Ok(ControllerMode::Local);
    }
    let Some(value) = external else {
        return Ok(ControllerMode::Unconfigured);
    };
    let url =
        Url::parse(value).map_err(|error| format!("invalid {CONTROLLER_URL_ENV}: {error}"))?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return Err(format!(
            "{CONTROLLER_URL_ENV} must be an HTTP(S) URL with a host"
        ));
    }
    Ok(ControllerMode::External {
        url: url.to_string(),
    })
}

fn controller_mode_from_env() -> Result<ControllerMode, String> {
    controller_mode_from_values(
        std::env::var(CONTROLLER_URL_ENV).ok().as_deref(),
        std::env::var(LOCAL_CONTROLLER_ENV).ok().as_deref(),
    )
}

fn local_controller_port() -> u16 {
    std::env::var("MYTHOS_HTTP_PORT")
        .ok()
        .and_then(|port| port.parse().ok())
        .unwrap_or(DEFAULT_LOCAL_CONTROLLER_PORT)
}

async fn navigate_to_local_controller(app: AppHandle, port: u16) {
    let address = SocketAddr::from(([127, 0, 0, 1], port));
    for _ in 0..50 {
        if tokio::net::TcpStream::connect(address).await.is_ok() {
            let url = format!("http://{address}/");
            match Url::parse(&url) {
                Ok(url) => {
                    if let Some(window) = app.get_webview_window("main") {
                        if let Err(error) = window.navigate(url) {
                            error!(%error, "Failed to navigate IDE to the local controller");
                        }
                    }
                }
                Err(error) => error!(%error, "Failed to build local controller URL"),
            }
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    error!(%address, "Local controller did not become reachable before the IDE timeout");
}

/// Spawn the embedded MythOS server in a background tokio task.
pub fn spawn_microkernel(shutdown_rx: oneshot::Receiver<()>) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let storage_root = std::env::var_os("MYTHOS_STORAGE_ROOT")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(default_projects_dir);

        // The desktop app is an engineer's workstation (ADR-012 §2.1) on its first start.
        let server = match bootstrap_as::<DefaultShm>(
            &storage_root,
            &shm_name_from_env(),
            mythos_core::node::NodeRole::Workstation,
        )
        .await
        {
            Ok(server) => server,
            Err(e) => {
                error!(
                    "Embedded server failed to initialize storage at {}: {}",
                    storage_root.display(),
                    e
                );
                return;
            }
        };
        mythos_core::server::announce_setup_code(&server);
        let io = server.io;
        let services = server.services;
        let node = server.node;
        let app = create_router(server.state);

        let port: u16 = std::env::var("MYTHOS_HTTP_PORT")
            .ok()
            .and_then(|p| p.parse().ok())
            .unwrap_or(9090);

        // A workstation listens on this computer only; another role, chosen in Settings → Node,
        // on what that role says (MYTHOS_BIND overrides both).
        // The desktop app answers plain HTTP to its own window; HTTPS for other nodes is
        // mythos-server's (ADR-012 §2.3).
        let ip = match node.http_ip() {
            Ok(ip) => ip,
            Err(e) => {
                error!("{e}");
                return;
            }
        };
        let addr = SocketAddr::new(ip, port);
        info!("Embedded MythOS server listening on http://{}", addr);

        let listener = match tokio::net::TcpListener::bind(&addr).await {
            Ok(l) => l,
            Err(e) => {
                error!("Failed to bind embedded server listener to {}: {}", addr, e);
                return;
            }
        };
        if let Ok(bound) = listener.local_addr() {
            node.set_listening(bound);
            services.node_changed().await;
        }

        // Telemetry streams never end on their own, so stop serving on the signal rather than
        // waiting for every stream to close.
        tokio::select! {
            result = axum::serve(listener, app) => {
                if let Err(e) = result {
                    error!("Embedded server terminated with error: {}", e);
                }
            }
            _ = shutdown_rx => info!("Received shutdown signal for embedded server."),
        }

        io.shutdown().await;
        services.shutdown().await;
        info!("Embedded server terminated cleanly.");
    })
}

/// Run the Tauri desktop application.
pub fn run() -> Result<(), Box<dyn std::error::Error>> {
    let mode = controller_mode_from_env().map_err(std::io::Error::other)?;
    match &mode {
        ControllerMode::External { url } => info!(%url, "Starting runtime-free IDE connected to external controller"),
        ControllerMode::Local => info!("Starting IDE with explicitly enabled local controller"),
        ControllerMode::Unconfigured => info!(
            "Starting runtime-free IDE without a controller; configure {CONTROLLER_URL_ENV} to connect"
        ),
    }

    let external_url = match &mode {
        ControllerMode::External { url } => Some(url.clone()),
        ControllerMode::Local | ControllerMode::Unconfigured => None,
    };
    let local_controller = matches!(&mode, ControllerMode::Local);
    let local_port = local_controller.then(local_controller_port);

    let (mut shutdown_sender, kernel_handle) = match mode {
        ControllerMode::Local => {
            let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
            (Some(shutdown_tx), Some(spawn_microkernel(shutdown_rx)))
        }
        ControllerMode::External { .. } | ControllerMode::Unconfigured => (None, None),
    };

    let external_url_for_setup = external_url.clone();

    let github = tauri::plugin::Builder::<tauri::Wry>::new("github-login")
        .on_navigation(|_, url| {
            if url.as_str() != mythos_core::auth::GITHUB_INSTALL_URL
                && !mythos_core::auth::github_login_url(url.as_str())
            {
                return true;
            }
            if open::that_detached(url.as_str()).is_err() {
                error!("Could not open GitHub in the system browser");
            }
            false
        })
        .build();
    let app = tauri::Builder::default()
        .plugin(github)
        .setup(move |app| {
            if let Some(url) = external_url_for_setup.as_deref() {
                let main_window = app
                    .get_webview_window("main")
                    .ok_or_else(|| "main Tauri window is not available".to_string())?;
                main_window.navigate(Url::parse(url)?)?;
                info!(%url, "Tauri desktop window navigated to external controller");
            } else if let Some(port) = local_port {
                let app_handle = app.handle().clone();
                tauri::async_runtime::spawn(navigate_to_local_controller(app_handle, port));
                info!(port, "Waiting for explicitly enabled local controller");
            } else {
                info!("Tauri desktop application setup complete. Window initialized.");
            }
            #[cfg(debug_assertions)]
            {
                if let Some(main_window) = app.get_webview_window("main") {
                    let _ = main_window;
                }
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("Failed to build Tauri desktop application context");

    app.run(
        move |_app_handle: &AppHandle, event: RunEvent| match event {
            RunEvent::ExitRequested { .. } | RunEvent::Exit => {
                info!("Desktop window exit requested. Performing clean shutdown...");
                if let Some(tx) = shutdown_sender.take() {
                    let _ = tx.send(());
                }
            }
            _ => {}
        },
    );

    drop(kernel_handle);
    info!("MythOS Desktop App exiting cleanly.");

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn desktop_defaults_to_runtime_free_unconfigured_mode() {
        assert_eq!(
            controller_mode_from_values(None, None).unwrap(),
            ControllerMode::Unconfigured
        );
    }

    #[test]
    fn local_controller_requires_an_explicit_opt_in() {
        assert_eq!(
            controller_mode_from_values(None, Some("true")).unwrap(),
            ControllerMode::Local
        );
        assert_eq!(
            controller_mode_from_values(None, Some("off")).unwrap(),
            ControllerMode::Unconfigured
        );
    }

    #[test]
    fn external_controller_requires_http_or_https_with_a_host() {
        assert_eq!(
            controller_mode_from_values(Some("https://edge.example.test:8443/"), None).unwrap(),
            ControllerMode::External {
                url: "https://edge.example.test:8443/".to_string()
            }
        );
        assert!(controller_mode_from_values(Some("file:///tmp/controller"), None).is_err());
        assert!(controller_mode_from_values(Some("ftp://edge.example.test"), None).is_err());
    }

    #[test]
    fn local_and_external_controller_modes_cannot_be_ambiguous() {
        let error =
            controller_mode_from_values(Some("https://edge.example.test"), Some("1")).unwrap_err();
        assert!(error.contains(CONTROLLER_URL_ENV));
        assert!(error.contains(LOCAL_CONTROLLER_ENV));
    }
}
