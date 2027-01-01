//! Run plumbing in a private bare repository. Never use the source worktree as
//! cwd, load its config as Git configuration, or give Git a working index.
use anyhow::{bail, ensure, Context, Result};
use command_group::CommandGroup;
use std::{
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};

pub(super) struct Git {
    pub dir: tempfile::TempDir,
    pub objects: PathBuf,
    pub deadline: Instant,
}

impl Git {
    pub fn new(parent: Option<&Path>) -> Result<Self> {
        let dir = if let Some(parent) = parent {
            fs::create_dir_all(parent)?;
            tempfile::tempdir_in(parent)?
        } else {
            tempfile::tempdir()?
        };
        let objects = dir.path().join("objects");
        fs::create_dir(&objects)?;
        fs::create_dir(dir.path().join("refs"))?;
        fs::write(dir.path().join("HEAD"), b"ref: refs/heads/main\n")?;
        fs::write(dir.path().join("config"), b"[core]\n bare = true\n")?;
        Ok(Self {
            dir,
            objects,
            deadline: Instant::now() + Duration::from_secs(45),
        })
    }

    fn command(&self) -> Command {
        let mut cmd = Command::new("git");
        cmd.current_dir(self.dir.path()).env_clear();
        // Keep the installation, native TLS/keychain and SSH agent discoverable.
        for name in [
            "PATH",
            "HOME",
            "USERPROFILE",
            "SystemRoot",
            "WINDIR",
            "TEMP",
            "TMP",
            "APPDATA",
            "LOCALAPPDATA",
            "ProgramFiles",
            "ProgramFiles(x86)",
            "SSH_AUTH_SOCK",
            "DBUS_SESSION_BUS_ADDRESS",
            "XDG_RUNTIME_DIR",
        ] {
            if let Some(value) = std::env::var_os(name) {
                cmd.env(name, value);
            }
        }
        cmd.env("GIT_DIR", dunce::simplified(self.dir.path()))
            .env("GIT_OBJECT_DIRECTORY", dunce::simplified(&self.objects))
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env(
                "GIT_CONFIG_GLOBAL",
                self.dir.path().join("no-global-config"),
            )
            .env("GIT_NO_REPLACE_OBJECTS", "1")
            .env("GIT_NO_LAZY_FETCH", "1")
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GCM_INTERACTIVE", "never")
            .env("GIT_ALLOW_PROTOCOL", "https:ssh")
            .env(
                "GIT_SSH_COMMAND",
                "ssh -F none -oBatchMode=yes -oStrictHostKeyChecking=yes",
            )
            .args([
                "--no-pager",
                "--literal-pathspecs",
                "-c",
                "core.fsmonitor=false",
                "-c",
                "core.hooksPath=disabled-hooks",
                "-c",
                "credential.interactive=false",
                "-c",
                "http.followRedirects=false",
                "-c",
                "fetch.recurseSubmodules=false",
                "-c",
                "gc.auto=0",
            ]);
        cmd
    }

    // Never place the bearer credential in Git configuration, arguments, URLs,
    // requests to the workbench or error text. Only the transport inherits it.
    pub(super) fn network(&self, args: &[&str], auth: &str) -> Result<Vec<u8>> {
        let mut cmd = self.command();
        cmd.env("MYTHOS_VCS_AUTH", auth)
            .env("GIT_ALLOW_PROTOCOL", "https")
            .args([
                "--config-env=http.extraHeader=MYTHOS_VCS_AUTH",
                "-c",
                "fetch.fsckObjects=true",
            ])
            .args(args);
        bounded(&mut cmd, Vec::new(), 16384, self.deadline)
    }

    pub fn read(&self, args: &[&str], input: Vec<u8>, limit: usize) -> Result<Vec<u8>> {
        let mut cmd = self.command();
        cmd.args(args);
        bounded(&mut cmd, input, limit, self.deadline)
    }
}

// Drain stdout concurrently with batch input. On a timeout or oversized
// response terminate the process group, including any transport children.
// Never return stderr (it may contain URLs or credential diagnostics).
fn bounded(cmd: &mut Command, input: Vec<u8>, limit: usize, deadline: Instant) -> Result<Vec<u8>> {
    ensure!(Instant::now() < deadline, "Git recovery timed out");
    let mut child = cmd
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .group_spawn()
        .context("Cannot start Git")?;
    let mut stdin = child.inner().stdin.take().context("No input pipe")?;
    let stdout = child.inner().stdout.take().context("No output pipe")?;
    let (tx, rx) = mpsc::channel();
    if !input.is_empty() {
        thread::spawn(move || {
            let _ = stdin.write_all(&input);
        });
    } else {
        drop(stdin);
    }
    thread::spawn(move || {
        let mut data = Vec::new();
        let _ = tx.send(
            stdout
                .take(limit as u64 + 1)
                .read_to_end(&mut data)
                .map(|_| data),
        );
    });
    let result = (|| {
        let data = rx
            .recv_timeout(deadline.saturating_duration_since(Instant::now()))
            .context("Git recovery timed out")??;
        ensure!(data.len() <= limit, "Git output limit exceeded");
        loop {
            if let Some(status) = child.try_wait()? {
                ensure!(
                    status.success(),
                    "Git operation failed. Check the commit, access and repository"
                );
                return Ok(data);
            }
            if Instant::now() >= deadline {
                bail!("Git recovery timed out");
            }
            thread::sleep(Duration::from_millis(3));
        }
    })();
    if result.is_err() {
        let _ = child.kill();
        let _ = child.wait();
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn network_command_uses_process_scoped_configuration() {
        let git = Git::new(None).unwrap();
        let output = git
            .network(&["config", "--get", "http.extraHeader"], "test-header")
            .unwrap();
        assert_eq!(String::from_utf8(output).unwrap().trim(), "test-header");
        assert!(git
            .read(&["config", "--get", "http.extraHeader"], vec![], 128)
            .is_err());
    }

    #[test]
    fn git_output_and_deadline_are_enforced() {
        let git = Git::new(None).unwrap();
        assert!(git
            .read(&["--version"], vec![], 1)
            .unwrap_err()
            .to_string()
            .contains("limit"));
        #[cfg(unix)]
        {
            let mut slow = Command::new("sleep");
            slow.arg("10");
            let start = Instant::now();
            assert!(
                bounded(&mut slow, vec![], 128, start + Duration::from_millis(100))
                    .unwrap_err()
                    .to_string()
                    .contains("timed out")
            );
            assert!(start.elapsed() < Duration::from_secs(5));
        }
    }
}
