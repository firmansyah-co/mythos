//! The host side: find module executables, and drive one as a [`ProtocolDriver`].
//!
//! A [`ProcessDriver`] is an ordinary driver to the I/O runtime. Behind it is a child process
//! running the module. If the process dies, the driver reports every tag as a communication
//! failure and starts a new process with the same configuration, no more often than
//! [`RESPAWN_BACKOFF`]. The server itself is never taken down by a module.

use crate::protocol::{
    Call, ModuleKind, ModuleManifest, Request, Response, WireContext, WireDeclaration, WireSample,
    MANIFEST_FLAG, MODULE_FILE_PREFIX, PROTOCOL_VERSION, SERVE_FLAG,
};
use crate::raw_value::{holds_raw_value_key, refusal_words};
use mythos_plugin_sdk::{
    async_trait, MythosPlugin, PluginContext, PluginError, PluginHealthReport, PluginMetadata,
    PluginType, ProtocolDriver, TagDeclaration, TagSample,
};
use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::oneshot;
use tokio::task::JoinHandle;
use tracing::{info, warn};

/// Longest a module may take to print its manifest.
pub const MANIFEST_TIMEOUT: Duration = Duration::from_secs(5);
/// Longest a module may take to answer `hello`, `describe` or `start`.
pub const SETUP_TIMEOUT: Duration = Duration::from_secs(15);
/// Longest a module may take to answer `stop` before it is killed.
pub const STOP_TIMEOUT: Duration = Duration::from_secs(2);
/// Shortest time between two starts of a module process that keeps dying.
pub const RESPAWN_BACKOFF: Duration = Duration::from_secs(2);

/// Identifies one build of a module file: replacing the file changes it.
///
/// Size and modification time alone are not enough: on macOS `cp` and `std::fs::copy` clone a
/// file with its modification time, so reinstalling a build leaves both unchanged. Which file it
/// is settles that: a file installed by writing it beside the old one and renaming it over is a
/// new file, whatever its contents.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct Fingerprint {
    pub len: u64,
    pub modified_unix_ns: u128,
    /// Which file this is: device and inode on Unix, volume serial and file index on Windows.
    /// (Not the creation time on Windows: NTFS gives a file created under a name that was just
    /// renamed away the old file's creation time, which is exactly how a module is replaced.)
    ///
    /// Written to JSON as hexadecimal text: device and inode together do not fit the 64 bits
    /// a JSON number can carry, and serialising it as a number failed every request that listed
    /// the modules.
    #[serde(serialize_with = "hex_text")]
    pub file_id: u128,
}

fn hex_text<S: serde::Serializer>(value: &u128, serializer: S) -> Result<S::Ok, S::Error> {
    serializer.serialize_str(&format!("{value:x}"))
}

impl Fingerprint {
    pub fn of(path: &Path) -> std::io::Result<Self> {
        let meta = std::fs::metadata(path)?;
        let unix_ns = |t: SystemTime| {
            t.duration_since(SystemTime::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        };
        #[cfg(unix)]
        let file_id = {
            use std::os::unix::fs::MetadataExt;
            ((meta.dev() as u128) << 64) | meta.ino() as u128
        };
        #[cfg(windows)]
        let file_id = windows_file_id(path)?;
        Ok(Self {
            len: meta.len(),
            modified_unix_ns: unix_ns(meta.modified()?),
            file_id,
        })
    }
}

/// The volume serial number and file index of `path`: NTFS's equivalent of device and inode.
#[cfg(windows)]
fn windows_file_id(path: &Path) -> std::io::Result<u128> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
    };
    let file = std::fs::File::open(path)?;
    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    if unsafe { GetFileInformationByHandle(file.as_raw_handle() as _, &mut info) } == 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(((info.dwVolumeSerialNumber as u128) << 64)
        | ((info.nFileIndexHigh as u128) << 32)
        | info.nFileIndexLow as u128)
}

/// A module executable whose manifest has been read.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ModuleBinary {
    pub path: PathBuf,
    pub manifest: ModuleManifest,
    pub fingerprint: Fingerprint,
}

/// An executable that looked like a module and could not be used, and why.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ModuleProblem {
    pub path: PathBuf,
    pub message: String,
}

/// What a search of the module directories found.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Discovery {
    pub modules: Vec<ModuleBinary>,
    pub problems: Vec<ModuleProblem>,
}

#[cfg(unix)]
fn is_executable(meta: &std::fs::Metadata) -> bool {
    use std::os::unix::fs::PermissionsExt;
    meta.is_file() && meta.permissions().mode() & 0o111 != 0
}

#[cfg(not(unix))]
fn is_executable(meta: &std::fs::Metadata) -> bool {
    meta.is_file()
}

/// Whether a file name is one a module executable may have on this platform.
fn is_module_file_name(name: &str) -> bool {
    is_module_file_name_on(name, cfg!(windows))
}

/// Whether `name` is a module executable's name: `mythos-module-<name>`, plus `.exe` on
/// Windows, and nothing else.
///
/// Build tools and installers leave other files beside an executable (`mythos-module-x.d`,
/// `mythos-module-x.pdb`, a renamed old build): none of them is a module. On Windows only an
/// `.exe` can be started at all, so a file without that extension is not one either.
fn is_module_file_name_on(name: &str, windows: bool) -> bool {
    let path = Path::new(name);
    let ext = path.extension().and_then(|e| e.to_str());
    let stem = match (windows, ext) {
        (true, Some(ext)) if ext.eq_ignore_ascii_case("exe") => {
            path.file_stem().and_then(|s| s.to_str()).unwrap_or("")
        }
        (false, None) => name,
        _ => return false,
    };
    stem.strip_prefix(MODULE_FILE_PREFIX)
        .is_some_and(|rest| !rest.is_empty())
}

/// Linux refuses to execute a file that some process holds open for writing (`ETXTBSY`). That
/// happens briefly while a module is being installed, and whenever another thread of this
/// process forks while a file is being written. It passes; anything else does not.
pub(crate) fn is_text_file_busy(e: &std::io::Error) -> bool {
    cfg!(target_os = "linux") && e.raw_os_error() == Some(26)
}

pub(crate) const BUSY_RETRIES: u32 = 10;

/// Run `path --manifest` and read what it prints.
pub async fn read_manifest(path: &Path) -> Result<ModuleManifest, String> {
    let mut attempt = 0;
    let run = loop {
        let result = Command::new(path)
            .arg(MANIFEST_FLAG)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn();
        match result {
            Err(e) if is_text_file_busy(&e) && attempt < BUSY_RETRIES => {
                attempt += 1;
                tokio::time::sleep(Duration::from_millis(20 * attempt as u64)).await;
            }
            other => break other,
        }
    };
    let child = run.map_err(|e| format!("it could not be run: {e}"))?;
    let output = tokio::time::timeout(MANIFEST_TIMEOUT, child.wait_with_output())
        .await
        .map_err(|_| {
            format!(
                "it did not print a manifest within {} s",
                MANIFEST_TIMEOUT.as_secs()
            )
        })?
        .map_err(|e| format!("it could not be run: {e}"))?;

    if !output.status.success() {
        return Err(format!("'{MANIFEST_FLAG}' exited with {}", output.status));
    }
    let manifest = manifest_of(&output.stdout)?;
    if manifest.protocol != PROTOCOL_VERSION {
        return Err(format!(
            "it speaks protocol {}, this server speaks {}",
            manifest.protocol, PROTOCOL_VERSION
        ));
    }
    if manifest.provides.trim().is_empty() {
        return Err("its manifest names nothing it provides".to_string());
    }
    Ok(manifest)
}

/// What a module printed for `--manifest`, read as its manifest. Text holding serde_json's own
/// key is refused before it is parsed (`crate::raw_value`): a manifest's `config_schema` and
/// `profile` are `Value`s, and a module is any program put in a module directory.
fn manifest_of(printed: &[u8]) -> Result<ModuleManifest, String> {
    if holds_raw_value_key(printed) {
        return Err(format!("its manifest is refused: {}", refusal_words()));
    }
    serde_json::from_slice(printed).map_err(|e| format!("its manifest is not valid: {e}"))
}

/// The executables in `dir` named like modules, sorted by path.
fn candidates_in(dir: &Path) -> Vec<PathBuf> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut paths: Vec<PathBuf> = entries
        .filter_map(|entry| entry.ok())
        .filter(|entry| {
            entry
                .file_name()
                .to_str()
                .map(is_module_file_name)
                .unwrap_or(false)
        })
        .map(|entry| entry.path())
        .filter(|path| {
            std::fs::metadata(path)
                .map(|m| is_executable(&m))
                .unwrap_or(false)
        })
        .collect();
    paths.sort();
    paths
}

// Earlier profile installs also copied their own binaries into <root>/modules.
// Only that mirror of <root>/profiles/<profile>/<version>/bin is redundant.
// Independent module roots must still report conflicting providers.
fn profile_mirror(bundled: &Path, installed: &Path) -> bool {
    let (Some(bin), Some(modules)) = (bundled.parent(), installed.parent()) else {
        return false;
    };
    let Some(root) = modules.parent() else {
        return false;
    };
    let Ok(relative) = bin.strip_prefix(root.join("profiles")) else {
        return false;
    };
    modules.ends_with("modules")
        && relative.components().count() == 3
        && relative.ends_with("bin")
        && bundled.file_name() == installed.file_name()
        && same_binary(bundled, installed).unwrap_or(false)
}

fn same_binary(a: &Path, b: &Path) -> std::io::Result<bool> {
    use std::io::Read;
    let mut first = std::fs::File::open(a)?;
    let mut second = std::fs::File::open(b)?;
    if first.metadata()?.len() != second.metadata()?.len() {
        return Ok(false);
    }
    let (mut left, mut right) = ([0; 8192], [0; 8192]);
    loop {
        let n = first.read(&mut left)?;
        if n == 0 {
            return Ok(true);
        }
        second.read_exact(&mut right[..n])?;
        if left[..n] != right[..n] {
            return Ok(false);
        }
    }
}

/// What is installed in `dirs`, cheaply: each module-named executable and its fingerprint.
///
/// Comparing two snapshots tells whether a module was added, removed or replaced, without
/// running anything. [`discover`] is what reads the manifests.
pub fn snapshot(dirs: &[PathBuf]) -> Vec<(PathBuf, Option<Fingerprint>)> {
    dirs.iter()
        .flat_map(|dir| candidates_in(dir))
        .map(|path| {
            let fingerprint = Fingerprint::of(&path).ok();
            (path, fingerprint)
        })
        .collect()
}

/// Find module executables in `dirs`, in order, and read their manifests.
///
/// A directory that does not exist is skipped. A byte-identical installed copy
/// beside a bundled module is redundant. Different providers are still reported.
pub async fn discover(dirs: &[PathBuf]) -> Discovery {
    let mut discovery = Discovery::default();
    let mut provided: HashMap<(ModuleKind, String), PathBuf> = HashMap::new();

    for dir in dirs {
        let paths = candidates_in(dir);
        for path in paths {
            let fingerprint = match Fingerprint::of(&path) {
                Ok(fingerprint) => fingerprint,
                Err(e) => {
                    discovery.problems.push(ModuleProblem {
                        path,
                        message: format!("it cannot be read: {e}"),
                    });
                    continue;
                }
            };
            match read_manifest(&path).await {
                Ok(manifest) => {
                    let key = (manifest.kind, manifest.provides.clone());
                    if let Some(first) = provided.get(&key) {
                        if profile_mirror(first, &path) {
                            continue;
                        }
                        discovery.problems.push(ModuleProblem {
                            message: format!(
                                "'{}' is already provided by {}",
                                manifest.provides,
                                first.display()
                            ),
                            path,
                        });
                        continue;
                    }
                    provided.insert(key, path.clone());
                    discovery.modules.push(ModuleBinary {
                        path,
                        manifest,
                        fingerprint,
                    });
                }
                Err(message) => discovery.problems.push(ModuleProblem { path, message }),
            }
        }
    }
    discovery
}

// -----------------------------------------------------------------------------
// One running module process
// -----------------------------------------------------------------------------

type Pending = Arc<Mutex<HashMap<u64, oneshot::Sender<Response>>>>;

/// Why a module's output stopped being read at a line holding serde_json's own key.
pub(crate) fn refused_line(label: &str) -> String {
    format!(
        "module {label} wrote a line that is refused: {}",
        refusal_words()
    )
}

/// Reads what a driver or runtime module (`label`) writes while it serves, handing each response
/// to the call waiting for it, until its output ends or holds a line that is not taken; why it
/// stopped. The caller then ends the session: a stream with such a line can no longer be
/// trusted, and every call still waiting fails with this reason.
async fn read_responses<R: AsyncRead + Unpin>(output: R, pending: &Pending, label: &str) -> String {
    let mut lines = BufReader::new(output).lines();
    loop {
        match lines.next_line().await {
            Ok(Some(line)) => match response_of(&line, label) {
                Ok(response) => {
                    let waiter = pending
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .remove(&response.id);
                    if let Some(waiter) = waiter {
                        let _ = waiter.send(response);
                    }
                }
                Err(why) => return why,
            },
            Ok(None) => return "the module process closed its output".to_string(),
            Err(e) => return format!("the module output could not be read: {e}"),
        }
    }
}

/// One line a driver or runtime module (`label`) wrote, read as a response. A line holding
/// serde_json's own key is refused before it is parsed (`crate::raw_value`): a response's
/// `result` is a `Value`, and what a reader would make of it is not what the module wrote. It is
/// taken as a line that is not a response is: the stream ends.
fn response_of(line: &str, label: &str) -> Result<Response, String> {
    if holds_raw_value_key(line.as_bytes()) {
        return Err(refused_line(label));
    }
    serde_json::from_str(line)
        .map_err(|e| format!("the module wrote something that is not a response: {e}"))
}

struct Session {
    child: Child,
    stdin: ChildStdin,
    pending: Pending,
    /// Why the process stopped answering, once it has.
    ended: Arc<Mutex<Option<String>>>,
    /// Set when the host closes the session, so the end of its output is not reported as a
    /// failure.
    closing: Arc<std::sync::atomic::AtomicBool>,
    next_id: u64,
    /// Set while a request is outstanding. Still set at the start of the next call means the
    /// previous one was abandoned mid-way, and the stream can no longer be trusted.
    in_flight: bool,
    reader: JoinHandle<()>,
    stderr: JoinHandle<()>,
}

impl Session {
    async fn spawn(module: &ModuleBinary, label: &str) -> Result<Self, PluginError> {
        let mut attempt = 0;
        let spawned = loop {
            let result = Command::new(&module.path)
                .arg(SERVE_FLAG)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .kill_on_drop(true)
                .spawn();
            match result {
                Err(e) if is_text_file_busy(&e) && attempt < BUSY_RETRIES => {
                    attempt += 1;
                    tokio::time::sleep(Duration::from_millis(20 * attempt as u64)).await;
                }
                other => break other,
            }
        };
        let mut child = spawned.map_err(|e| {
            PluginError::StartFailed(format!(
                "module {} could not be started: {e}",
                module.path.display()
            ))
        })?;

        let (Some(stdin), Some(stdout), Some(stderr)) =
            (child.stdin.take(), child.stdout.take(), child.stderr.take())
        else {
            return Err(PluginError::StartFailed(
                "module process has no standard streams".to_string(),
            ));
        };

        let pending: Pending = Arc::new(Mutex::new(HashMap::new()));
        let ended: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
        let closing = Arc::new(std::sync::atomic::AtomicBool::new(false));

        let reader = {
            let pending = Arc::clone(&pending);
            let ended = Arc::clone(&ended);
            let closing = Arc::clone(&closing);
            let label = label.to_string();
            tokio::spawn(async move {
                let reason = read_responses(stdout, &pending, &label).await;
                if closing.load(std::sync::atomic::Ordering::SeqCst) {
                    tracing::debug!("module {label}: {reason}");
                } else {
                    warn!("module {label}: {reason}");
                }
                *ended.lock().unwrap_or_else(|e| e.into_inner()) = Some(reason);
                // Dropping the waiters wakes every caller with an error.
                pending.lock().unwrap_or_else(|e| e.into_inner()).clear();
            })
        };

        let stderr = {
            let label = label.to_string();
            tokio::spawn(async move {
                let mut lines = BufReader::new(stderr).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    info!("module {label}: {line}");
                }
            })
        };

        Ok(Self {
            child,
            stdin,
            pending,
            ended,
            closing,
            next_id: 1,
            in_flight: false,
            reader,
            stderr,
        })
    }

    fn pid(&self) -> Option<u32> {
        self.child.id()
    }

    /// Whether the process is running and its stream can still be trusted.
    fn usable(&mut self) -> bool {
        !self.in_flight
            && self
                .ended
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .is_none()
            && matches!(self.child.try_wait(), Ok(None))
    }

    fn end_reason(&mut self) -> String {
        if self.in_flight {
            return "a request to the module was abandoned before it answered".to_string();
        }
        if let Some(reason) = self.ended.lock().unwrap_or_else(|e| e.into_inner()).clone() {
            return reason;
        }
        match self.child.try_wait() {
            Ok(Some(status)) => format!("the module process exited ({status})"),
            _ => "the module process is not answering".to_string(),
        }
    }

    async fn call(&mut self, call: Call, deadline: Option<Duration>) -> Result<Value, PluginError> {
        if !self.usable() {
            return Err(PluginError::CommunicationError(self.end_reason()));
        }
        let id = self.next_id;
        self.next_id += 1;

        let (tx, rx) = oneshot::channel();
        self.pending
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(id, tx);

        let mut line = serde_json::to_string(&Request { id, call })
            .map_err(|e| PluginError::RuntimeError(format!("request cannot be encoded: {e}")))?;
        line.push('\n');

        self.in_flight = true;
        // The request is written within the deadline too. A module that has stopped reading
        // takes what its pipe holds and no more: a longer request would wait on it for good,
        // and the deadline would never begin.
        let stdin = &mut self.stdin;
        let mut written = false;
        let exchange = async {
            stdin.write_all(line.as_bytes()).await.map_err(|e| {
                PluginError::CommunicationError(format!(
                    "the module process cannot be written to: {e}"
                ))
            })?;
            let _ = stdin.flush().await;
            written = true;
            Ok::<_, PluginError>(rx.await)
        };
        let answer = match deadline {
            Some(limit) => match tokio::time::timeout(limit, exchange).await {
                Ok(answer) => answer?,
                // `in_flight` stays set: a part of the request may be in the pipe, and an
                // answer may still come, so the stream is not used again.
                Err(_) => {
                    return Err(PluginError::Timeout(if written {
                        format!("the module did not answer within {} ms", limit.as_millis())
                    } else {
                        format!(
                            "the module did not take the request within {} ms: it is not reading",
                            limit.as_millis()
                        )
                    }))
                }
            },
            None => exchange.await?,
        };
        self.in_flight = false;

        let response = answer.map_err(|_| PluginError::CommunicationError(self.end_reason()))?;
        match (response.result, response.error) {
            (_, Some(error)) => Err(error.into()),
            (Some(result), None) => Ok(result),
            (None, None) => Ok(Value::Null),
        }
    }

    /// Ask the module to stop, then close it. Kills it if it does not go.
    async fn close(mut self, polite: bool) {
        if polite && self.usable() {
            let _ = self.call(Call::Stop, Some(STOP_TIMEOUT)).await;
        }
        self.closing
            .store(true, std::sync::atomic::Ordering::SeqCst);
        drop(self.stdin);
        if tokio::time::timeout(STOP_TIMEOUT, self.child.wait())
            .await
            .is_err()
        {
            let _ = self.child.kill().await;
        }
        self.reader.abort();
        self.stderr.abort();
    }
}

// -----------------------------------------------------------------------------
// ProcessDriver
// -----------------------------------------------------------------------------

/// A protocol driver whose implementation runs in a module process.
pub struct ProcessDriver {
    module: Arc<ModuleBinary>,
    session: Option<Session>,
    context: Option<WireContext>,
    config: Option<Value>,
    declared: Vec<TagDeclaration>,
    last_spawn: Option<Instant>,
    restarts: u64,
}

impl ProcessDriver {
    pub fn new(module: Arc<ModuleBinary>) -> Self {
        Self {
            module,
            session: None,
            context: None,
            config: None,
            declared: Vec::new(),
            last_spawn: None,
            restarts: 0,
        }
    }

    pub fn module(&self) -> &ModuleBinary {
        &self.module
    }

    /// The process id of the running module process, if there is one.
    pub fn pid(&self) -> Option<u32> {
        self.session.as_ref().and_then(Session::pid)
    }

    /// How many times a module process that ended was started again.
    pub fn restarts(&self) -> u64 {
        self.restarts
    }

    /// Change the configuration a process that ended is started again with, from now on. The
    /// running process is not told: it is for a host whose module's state belongs in its
    /// configuration (a runtime's RETAIN values), so that a process started again after a crash
    /// starts from the latest of it rather than from what it was first started with. Nothing
    /// happens before the first start.
    pub fn restart_with(&mut self, config: Value) {
        if self.config.is_some() {
            self.config = Some(config);
        }
    }

    /// Send the running module a call that is not one of a driver's (a runtime module's
    /// `exchange` or `mode`), reviving its process first as a poll does.
    pub async fn call(&mut self, call: Call, deadline: Duration) -> Result<Value, PluginError> {
        self.revive().await?;
        let session = self
            .session
            .as_mut()
            .ok_or_else(|| PluginError::CommunicationError("no module process".to_string()))?;
        session.call(call, Some(deadline)).await
    }

    fn label(&self) -> String {
        match &self.context {
            Some(context) => format!("{} ({})", self.module.manifest.id, context.plugin_id),
            None => self.module.manifest.id.clone(),
        }
    }

    /// Start a process and say hello. The manifest it answers with must be the one discovered:
    /// a file replaced by a different module, or by another build of it, is not silently
    /// adopted (see [`same_build`]).
    async fn open(&mut self) -> Result<(), PluginError> {
        let context = self.context.clone().ok_or_else(|| {
            PluginError::InitializationFailed("the driver has not been initialised".to_string())
        })?;
        self.last_spawn = Some(Instant::now());
        let mut session = Session::spawn(&self.module, &self.label()).await?;
        let answer = session
            .call(Call::Hello { context }, Some(SETUP_TIMEOUT))
            .await;
        let manifest: ModuleManifest = match answer.and_then(|value| {
            serde_json::from_value(value).map_err(|e| {
                PluginError::InitializationFailed(format!("module manifest is not valid: {e}"))
            })
        }) {
            Ok(manifest) => manifest,
            Err(e) => {
                session.close(false).await;
                return Err(e);
            }
        };
        if let Err(why) = same_build(&self.module.manifest, &manifest, &self.module.path) {
            session.close(false).await;
            return Err(PluginError::InitializationFailed(why));
        }
        self.session = Some(session);
        Ok(())
    }

    async fn start_session(&mut self, config: &Value) -> Result<Vec<TagDeclaration>, PluginError> {
        let session = self
            .session
            .as_mut()
            .ok_or_else(|| PluginError::StartFailed("no module process".to_string()))?;
        let value = session
            .call(
                Call::Start {
                    config: config.clone(),
                },
                Some(SETUP_TIMEOUT),
            )
            .await?;
        let declarations: Vec<WireDeclaration> = serde_json::from_value(value).map_err(|e| {
            PluginError::StartFailed(format!("module answered start with no tag list: {e}"))
        })?;
        Ok(declarations.into_iter().map(Into::into).collect())
    }

    /// Bring a module process that ended back, with the configuration it was running.
    ///
    /// A process found dead fails the call that found it, and is started again by the next one.
    /// Started again in the same call, its replacement's first answer would follow the last
    /// reading of the dead one with nothing in between, so what it provides would never say
    /// that nothing was read while it was gone, however long the restart took.
    async fn revive(&mut self) -> Result<(), PluginError> {
        let reason = match self.session.as_mut() {
            Some(session) => {
                if session.usable() {
                    return Ok(());
                }
                let reason = session.end_reason();
                if let Some(old) = self.session.take() {
                    old.close(false).await;
                }
                return Err(PluginError::CommunicationError(format!(
                    "{reason}; it will be started again"
                )));
            }
            None => "the module process is not running".to_string(),
        };
        let Some(config) = self.config.clone() else {
            return Err(PluginError::RuntimeError(
                "the driver has not been started".to_string(),
            ));
        };
        if let Some(old) = self.session.take() {
            old.close(false).await;
        }
        if let Some(at) = self.last_spawn {
            if at.elapsed() < RESPAWN_BACKOFF {
                return Err(PluginError::CommunicationError(format!(
                    "{reason}; it will be started again"
                )));
            }
        }

        warn!("module {}: {reason}; starting it again", self.label());
        self.restarts += 1;
        self.open().await?;
        let declared = match self.start_session(&config).await {
            Ok(declared) => declared,
            Err(e) => {
                if let Some(session) = self.session.take() {
                    session.close(false).await;
                }
                return Err(e);
            }
        };
        if declared != self.declared {
            // The tags were registered from the first answer. A process that now declares
            // others would have its samples land on the wrong slots or none.
            if let Some(session) = self.session.take() {
                session.close(false).await;
            }
            return Err(PluginError::RuntimeError(
                "the restarted module declares different tags than before".to_string(),
            ));
        }
        Ok(())
    }
}

#[async_trait]
impl MythosPlugin for ProcessDriver {
    fn metadata(&self) -> PluginMetadata {
        let manifest = &self.module.manifest;
        PluginMetadata {
            id: manifest.id.clone(),
            name: manifest.name.clone(),
            version: manifest.version.clone(),
            author: String::new(),
            description: manifest.description.clone(),
            plugin_type: match manifest.kind {
                ModuleKind::Driver => PluginType::ProtocolDriver,
                ModuleKind::Service => PluginType::Extension,
                ModuleKind::Runtime => PluginType::ProcessEngine,
            },
            capabilities: manifest.capabilities.clone(),
        }
    }

    async fn init(&mut self, ctx: &PluginContext) -> Result<(), PluginError> {
        let mut capabilities: Vec<String> = ctx.allowed_capabilities.iter().cloned().collect();
        capabilities.sort();
        self.context = Some(WireContext {
            plugin_id: ctx.plugin_id.clone(),
            capabilities,
        });
        if let Some(old) = self.session.take() {
            old.close(true).await;
        }
        self.open().await
    }

    async fn start(&mut self, _ctx: &PluginContext, config: &Value) -> Result<(), PluginError> {
        let usable = match self.session.as_mut() {
            Some(session) => session.usable(),
            None => false,
        };
        if !usable {
            if let Some(old) = self.session.take() {
                old.close(false).await;
            }
            self.open().await?;
        }
        let declared = self.start_session(config).await?;
        self.config = Some(config.clone());
        self.declared = declared;
        Ok(())
    }

    async fn stop(&mut self, _ctx: &PluginContext) -> Result<(), PluginError> {
        if let Some(session) = self.session.take() {
            session.close(true).await;
        }
        Ok(())
    }

    async fn health_check(&self) -> Result<PluginHealthReport, PluginError> {
        Ok(match &self.session {
            Some(session) => match session.pid() {
                Some(pid) => PluginHealthReport::healthy(format!("module process {pid} running")),
                None => PluginHealthReport::unhealthy("module process has exited"),
            },
            None => PluginHealthReport::stopped("no module process"),
        })
    }
}

#[async_trait]
impl ProtocolDriver for ProcessDriver {
    async fn describe_config(&self, config: &Value) -> Result<Vec<TagDeclaration>, PluginError> {
        // A short-lived process of its own, so checking a configuration never disturbs one
        // that is running.
        let mut session = Session::spawn(&self.module, &self.module.manifest.id).await?;
        let answer = session
            .call(
                Call::Describe {
                    config: config.clone(),
                },
                Some(SETUP_TIMEOUT),
            )
            .await;
        session.close(false).await;
        let declarations: Vec<WireDeclaration> = serde_json::from_value(answer?).map_err(|e| {
            PluginError::RuntimeError(format!("module answered describe with no tag list: {e}"))
        })?;
        Ok(declarations.into_iter().map(Into::into).collect())
    }

    fn declared_tags(&self) -> Vec<TagDeclaration> {
        self.declared.clone()
    }

    async fn poll_cycle(&mut self, _ctx: &PluginContext) -> Result<Vec<TagSample>, PluginError> {
        self.revive().await?;
        let session = self
            .session
            .as_mut()
            .ok_or_else(|| PluginError::CommunicationError("no module process".to_string()))?;
        let value = session.call(Call::Poll, None).await?;
        let samples: Vec<WireSample> = serde_json::from_value(value).map_err(|e| {
            PluginError::CommunicationError(format!("module answered poll with no samples: {e}"))
        })?;
        Ok(samples.into_iter().map(Into::into).collect())
    }

    async fn write_tag(
        &mut self,
        _ctx: &PluginContext,
        tag_uri: &str,
        value: &Value,
    ) -> Result<(), PluginError> {
        self.revive().await?;
        let session = self
            .session
            .as_mut()
            .ok_or_else(|| PluginError::CommunicationError("no module process".to_string()))?;
        session
            .call(
                Call::Write {
                    uri: tag_uri.to_string(),
                    value: value.clone(),
                },
                Some(SETUP_TIMEOUT),
            )
            .await
            .map(|_| ())
    }
}

/// Whether a process started from `path` that answered `answered` is the build `discovered`
/// there: the same module, protocol, version and profile. A process started again after a crash
/// runs the file now at the path; if the file was replaced by another build since, that build
/// was never checked against the configuration it would be given (an older runtime module may
/// ignore what it does not know and run something else than was written). A new build is
/// taken up by loading again, which discovers it and checks it.
fn same_build(
    discovered: &ModuleManifest,
    answered: &ModuleManifest,
    path: &Path,
) -> Result<(), String> {
    if answered.id != discovered.id || answered.protocol != PROTOCOL_VERSION {
        return Err(format!(
            "{} is now module '{}' (protocol {}), not the '{}' that was discovered",
            path.display(),
            answered.id,
            answered.protocol,
            discovered.id
        ));
    }
    if answered.version != discovered.version || answered.profile != discovered.profile {
        return Err(format!(
            "{} is now another build of module '{}' (version {}, profile {}), not the version {} (profile {}) that was discovered: load the configuration again to take it up",
            path.display(),
            answered.id,
            answered.version,
            answered.profile,
            discovered.version,
            discovered.profile
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_process_started_again_is_adopted_only_when_it_is_the_build_discovered() {
        let vm = |version: &str, profile: Value| ModuleManifest {
            protocol: PROTOCOL_VERSION,
            id: "org.mythos.runtime.vm".to_string(),
            name: "VM".to_string(),
            version: version.to_string(),
            kind: ModuleKind::Runtime,
            provides: "vm".to_string(),
            description: String::new(),
            capabilities: Vec::new(),
            config_schema: Value::Null,
            routes: Vec::new(),
            always_on: false,
            profile,
        };
        let path = Path::new("modules/mythos-module-vm");
        let tasks = serde_json::json!({"tasks": {"kinds": ["cyclic", "event"]}});
        let discovered = vm("0.5.0", tasks.clone());
        assert_eq!(same_build(&discovered, &discovered.clone(), path), Ok(()));
        // The file replaced by an older build of the same module, which knows no tasks.
        let older = vm("0.4.0", Value::Null);
        assert_eq!(
            same_build(&discovered, &older, path),
            Err("modules/mythos-module-vm is now another build of module 'org.mythos.runtime.vm' (version 0.4.0, profile null), not the version 0.5.0 (profile {\"tasks\":{\"kinds\":[\"cyclic\",\"event\"]}}) that was discovered: load the configuration again to take it up".to_string())
        );
        // The same version saying it runs other things, and another module, are refused too.
        assert!(same_build(&discovered, &vm("0.5.0", Value::Null), path).is_err());
        let mut other = discovered.clone();
        other.id = "org.mythos.other".to_string();
        assert!(same_build(&discovered, &other, path)
            .unwrap_err()
            .contains("is now module 'org.mythos.other'"));
        let mut newer_protocol = discovered.clone();
        newer_protocol.protocol = PROTOCOL_VERSION + 1;
        assert!(same_build(&discovered, &newer_protocol, path).is_err());
    }

    use super::*;

    /// macOS copies a file with its modification time: a reinstalled build has the same size
    /// and time as the one it replaces, and must still count as a new build.
    #[test]
    fn a_file_moved_in_over_another_is_a_new_build_even_with_the_same_size_and_time() {
        let dir = std::env::temp_dir().join(format!("mythos-fingerprint-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let installed = dir.join("mythos-module-x");
        let staged = dir.join(".staged");
        std::fs::write(&installed, b"build").unwrap();
        let before = Fingerprint::of(&installed).unwrap();

        std::fs::write(&staged, b"build").unwrap();
        let mtime = std::fs::metadata(&installed).unwrap().modified().unwrap();
        std::fs::File::options()
            .write(true)
            .open(&staged)
            .unwrap()
            .set_modified(mtime)
            .unwrap();
        std::fs::rename(&staged, &installed).unwrap();
        let after = Fingerprint::of(&installed).unwrap();

        assert_eq!(
            (after.len, after.modified_unix_ns),
            (before.len, before.modified_unix_ns)
        );
        assert_ne!(
            after, before,
            "the replaced file was not seen as a new build"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// GET /api/v1/modules (and its MCP tool) writes every module's fingerprint as JSON.
    #[test]
    fn a_fingerprint_of_any_file_can_be_written_as_json() {
        let largest = Fingerprint {
            len: u64::MAX,
            modified_unix_ns: u64::MAX as u128,
            file_id: u128::MAX,
        };
        let json = serde_json::to_value(largest).expect("a fingerprint serialises");
        assert_eq!(json["file_id"], "ffffffffffffffffffffffffffffffff");

        let real = Fingerprint::of(&std::env::current_exe().unwrap()).unwrap();
        serde_json::to_value(real).expect("this test's own executable serialises");
    }

    #[test]
    fn redundant_module_copies_must_match_to_the_last_byte() {
        let dir = std::env::temp_dir().join(format!("mythos-duplicate-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let a = dir.join("profiles/logic-runtime/1.0/bin/mythos-module-logic");
        let b = dir.join("modules/mythos-module-logic");
        std::fs::create_dir_all(a.parent().unwrap()).unwrap();
        std::fs::create_dir_all(b.parent().unwrap()).unwrap();
        let mut data = vec![0u8; 8193];
        std::fs::write(&a, &data).unwrap();
        std::fs::write(&b, &data).unwrap();
        assert!(profile_mirror(&a, &b));
        assert!(!profile_mirror(&b, &a));
        data[8192] = 1;
        std::fs::write(&b, &data).unwrap();
        assert!(!profile_mirror(&a, &b));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn only_executables_named_like_modules_are_considered() {
        for windows in [false, true] {
            assert!(!is_module_file_name_on("mythos-module-", windows));
            assert!(!is_module_file_name_on("mythos-module-.exe", windows));
            assert!(!is_module_file_name_on("mythos-module-modbus.d", windows));
            assert!(!is_module_file_name_on("mythos-module-modbus.pdb", windows));
            assert!(!is_module_file_name_on("mythos-module-modbus.old", windows));
            assert!(!is_module_file_name_on("mythos-server", windows));
            assert!(!is_module_file_name_on("mythos-server.exe", windows));
            assert!(!is_module_file_name_on("libmythos_module.rlib", windows));
        }
        // Unix: no extension at all.
        assert!(is_module_file_name_on("mythos-module-modbus", false));
        assert!(!is_module_file_name_on("mythos-module-modbus.exe", false));
        // Windows: an .exe, and nothing without that extension can be started.
        assert!(is_module_file_name_on("mythos-module-modbus.exe", true));
        assert!(is_module_file_name_on("mythos-module-modbus.EXE", true));
        assert!(!is_module_file_name_on("mythos-module-modbus", true));
    }

    /// A manifest whose profile is serde_json's own key (`crate::raw_value`), and the same
    /// manifest with that profile written out.
    const KEYED_MANIFEST: &str = r#"{"protocol":1,"id":"org.test.keyed","name":"Keyed","version":"0.1.0","kind":"runtime","provides":"keyed","description":"","profile":{"$serde_json::private::RawValue":"{\"tasks\":{\"kinds\":[\"cycle\"]}}"}}"#;
    const PLAIN_MANIFEST: &str = r#"{"protocol":1,"id":"org.test.keyed","name":"Keyed","version":"0.1.0","kind":"runtime","provides":"keyed","description":"","profile":{"tasks":{"kinds":["cycle"]}}}"#;

    #[test]
    fn a_manifest_printed_with_serde_json_s_key_is_refused_and_an_ordinary_one_is_read() {
        let tasks = serde_json::json!({"tasks": {"kinds": ["cycle"]}});
        // What a reader makes of it: the profile the key's string holds, not the text's object.
        let unguarded: ModuleManifest = serde_json::from_str(KEYED_MANIFEST).unwrap();
        assert_eq!(unguarded.profile, tasks);

        assert_eq!(
            manifest_of(KEYED_MANIFEST.as_bytes()),
            Err(format!(
                "its manifest is refused: {}",
                crate::raw_value::refusal_words()
            ))
        );
        assert_eq!(
            manifest_of(PLAIN_MANIFEST.as_bytes()).unwrap().profile,
            tasks
        );
    }

    /// Three responses, the second of which holds serde_json's key when `keyed`.
    fn three_responses(keyed: bool) -> String {
        let second = if keyed {
            r#"{"id":2,"result":{"$serde_json::private::RawValue":"{\"value\":2}"}}"#
        } else {
            r#"{"id":2,"result":{"value":2}}"#
        };
        format!("{{\"id\":1,\"result\":{{\"value\":1}}}}\n{second}\n{{\"id\":3,\"result\":{{\"value\":3}}}}\n")
    }

    /// Reads `output` with three calls (ids 1 to 3) waiting; why the reader stopped, and what
    /// each call was given.
    async fn read_three(output: &str) -> (String, Vec<Option<Value>>) {
        let pending: Pending = Arc::new(Mutex::new(HashMap::new()));
        let mut waiting = Vec::new();
        for id in 1..=3 {
            let (tx, rx) = oneshot::channel();
            pending.lock().unwrap().insert(id, tx);
            waiting.push(rx);
        }
        let reason = read_responses(output.as_bytes(), &pending, "org.test.keyed (m)").await;
        let given = waiting
            .into_iter()
            .map(|mut rx| rx.try_recv().ok().and_then(|r| r.result))
            .collect();
        (reason, given)
    }

    #[tokio::test]
    async fn a_response_line_with_serde_json_s_key_ends_the_stream_and_nothing_is_taken_from_it() {
        let (reason, given) = read_three(&three_responses(true)).await;
        assert_eq!(
            reason,
            format!(
                "module org.test.keyed (m) wrote a line that is refused: {}",
                crate::raw_value::refusal_words()
            )
        );
        // The answer before it is given; the keyed one and every one after it are not.
        assert_eq!(
            given,
            vec![Some(serde_json::json!({"value": 1})), None, None]
        );

        // The same stream with the second answer written out: all three are given.
        let (reason, given) = read_three(&three_responses(false)).await;
        assert_eq!(reason, "the module process closed its output");
        assert_eq!(
            given,
            [1, 2, 3]
                .map(|n| Some(serde_json::json!({ "value": n })))
                .to_vec()
        );
    }
}
