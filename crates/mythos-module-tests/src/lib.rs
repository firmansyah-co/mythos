//! This package exists for its tests and its module executables. What it exports is for
//! those tests.

/// Stop the process `pid` without ending it, so it reads and answers nothing, as a module that
/// hangs does; returns once the system says it is stopped (state `T`), since `kill` returns
/// when the signal is sent and a process not stopped yet takes one more request.
#[cfg(unix)]
pub fn stop_without_ending(pid: u32) {
    let done = std::process::Command::new("kill")
        .args(["-STOP", &pid.to_string()])
        .status()
        .unwrap();
    assert!(done.success(), "kill -STOP {pid}");
    let state = || {
        let out = std::process::Command::new("ps")
            .args(["-o", "state=", "-p", &pid.to_string()])
            .output()
            .unwrap();
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    };
    let asked = std::time::Instant::now();
    while !state().starts_with('T') {
        assert!(
            asked.elapsed() < std::time::Duration::from_secs(10),
            "process {pid} is not stopped 10 s after SIGSTOP: state '{}'",
            state()
        );
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
}
