//! Process + path primitives for the A.stand desktop supervisor.
//!
//! Everything here is about locating and controlling the `node daemon.mjs` child:
//! candidate resolution, spawning, readiness pipes and the ordered shutdown that
//! the update handoff depends on. `daemon.rs` keeps the state and orchestration;
//! `daemon_proc/job.rs` owns the Win32 Job Object that holds the daemon's tree.

pub mod job;

use std::collections::VecDeque;
use std::ffi::OsString;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use job::{enroll, JOB_DRAIN_TIMEOUT};
pub use job::{DaemonJob, Ownership, ReadyOwner};

pub const STDERR_TAIL_LINES: usize = 24;
#[cfg(windows)]
pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;
#[cfg(windows)]
const NODE_NAME: &str = "node.exe";
#[cfg(not(windows))]
const NODE_NAME: &str = "node";
#[cfg(windows)]
const PROGRAM_FILES_NODE: &str = r"C:\Program Files\nodejs\node.exe";

/// The `node` daemon child this shell spawned, plus the Job that holds its process tree.
pub struct OwnedDaemon {
    pub child: Child,
    pub job: Option<DaemonJob>,
    /// Why the child is not in a Job (`None` = enrolled).
    pub job_note: Option<String>,
}

impl OwnedDaemon {
    /// Put a freshly spawned daemon in its Job, then release its `ASTAND_WAIT_JOB_ACK` gate.
    pub fn adopt(mut child: Child) -> Self {
        let enrollment = enroll(&mut child);
        #[cfg(windows)]
        if let Some(note) = &enrollment.note {
            eprintln!("[a-stand] daemon 未能纳入 Job Object：{note}");
        }
        Self {
            child,
            job: enrollment.job,
            job_note: enrollment.note,
        }
    }

    /// A child that never entered a Job (tests of the plain stdin/taskkill paths).
    #[cfg(test)]
    pub fn unmanaged(child: Child) -> Self {
        Self {
            child,
            job: None,
            job_note: Some("test: no job".into()),
        }
    }

    pub fn ownership(&self, ready: &ReadyOwner) -> Ownership {
        Ownership::classify(self.child.id(), ready, self.job_note.as_deref())
    }

    pub fn stop(&mut self) -> std::io::Result<(ExitStatus, bool)> {
        stop_and_wait_owned(&mut self.child, self.job.as_ref())
    }

    pub fn force(&mut self) -> std::io::Result<ExitStatus> {
        force_stop(&mut self.child, self.job.as_ref())
    }

    /// Kill whatever is left in the Job and prove it is empty; `Ok(n)` = leftovers reaped.
    pub fn drain(&self) -> Result<u32, String> {
        self.job
            .as_ref()
            .map_or(Ok(0), |job| job.terminate_and_drain(JOB_DRAIN_TIMEOUT))
    }

    pub fn exit_status_text(&mut self) -> String {
        let status = match wait_until_exit(&mut self.child, Duration::from_millis(1200)) {
            Ok(Some(status)) => drain_job(self.job.as_ref()).map(|()| status),
            Ok(None) => self.force(),
            Err(err) => Err(err),
        };
        match status {
            Ok(status) => format!("退出码 {status}").replace("exit code: ", ""),
            Err(err) => format!("无法确认进程退出：{err}"),
        }
    }
}

pub fn wait_until_exit(child: &mut Child, timeout: Duration) -> std::io::Result<Option<ExitStatus>> {
    let deadline = Instant::now() + timeout;
    loop {
        if let Some(status) = child.try_wait()? {
            return Ok(Some(status));
        }
        if Instant::now() >= deadline {
            return Ok(None);
        }
        thread::sleep(Duration::from_millis(40));
    }
}

/// Post-mortem of the daemon tree: `TerminateJobObject` + `ActiveProcesses == 0`.
fn drain_job(job: Option<&DaemonJob>) -> std::io::Result<()> {
    let Some(job) = job else { return Ok(()) };
    match job.terminate_and_drain(JOB_DRAIN_TIMEOUT) {
        Ok(0) => Ok(()),
        Ok(left) => {
            eprintln!("[a-stand] daemon Job 内残留 {left} 个后代进程，已终止并确认清零");
            Ok(())
        }
        Err(err) => Err(std::io::Error::other(err)),
    }
}

/// Kill the daemon and every descendant. With a Job this is `TerminateJobObject`, which also
/// reaches descendants orphaned by an early root exit; `taskkill /T` is the Job-less fallback.
pub fn force_stop(child: &mut Child, job: Option<&DaemonJob>) -> std::io::Result<ExitStatus> {
    let drained = drain_job(job);
    if job.is_some() && drained.is_ok() {
        if let Some(status) = wait_until_exit(child, Duration::from_secs(3))? {
            return Ok(status);
        }
    }
    let status = kill_tree_fallback(child)?;
    drained.map(|()| status)
}

fn kill_tree_fallback(child: &mut Child) -> std::io::Result<ExitStatus> {
    if let Some(status) = child.try_wait()? {
        return Ok(status);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        if let Ok(mut killer) = Command::new("taskkill.exe")
            .args(["/PID", &child.id().to_string(), "/T", "/F"])
            .creation_flags(CREATE_NO_WINDOW)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
        {
            if !matches!(
                wait_until_exit(&mut killer, Duration::from_secs(3)),
                Ok(Some(_))
            ) {
                let _ = killer.kill();
                let _ = wait_until_exit(&mut killer, Duration::from_secs(1));
            }
        }
    }
    let _ = child.kill();
    wait_until_exit(child, Duration::from_secs(3))?
        .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::TimedOut, "daemon still running"))
}

/// Graceful stop (stdin EOF), forced after 12 s. Either way the Job is drained afterwards so
/// no descendant outlives the daemon; `bool` reports whether force was needed.
pub fn stop_and_wait_owned(
    child: &mut Child,
    job: Option<&DaemonJob>,
) -> std::io::Result<(ExitStatus, bool)> {
    if let Some(status) = child.try_wait()? {
        drain_job(job)?;
        return Ok((status, false));
    }
    // EOF on the supervisor's private pipe invokes the daemon's normal SIGTERM handler.
    drop(child.stdin.take());
    if let Some(status) = wait_until_exit(child, Duration::from_secs(12))? {
        drain_job(job)?;
        return Ok((status, false));
    }
    force_stop(child, job).map(|status| (status, true))
}

pub fn drain_stderr(
    stderr: impl std::io::Read + Send + 'static,
    tail: Arc<Mutex<VecDeque<String>>>,
) {
    for line in BufReader::new(stderr).lines() {
        let Ok(line) = line else { break };
        let trimmed = line.trim_end().to_string();
        if trimmed.is_empty() {
            continue;
        }
        if let Ok(mut buffer) = tail.lock() {
            if buffer.len() >= STDERR_TAIL_LINES {
                buffer.pop_front();
            }
            buffer.push_back(trimmed);
        }
    }
}

pub fn stderr_snapshot(tail: &Arc<Mutex<VecDeque<String>>>) -> String {
    let Ok(buffer) = tail.lock() else {
        return String::new();
    };
    if buffer.is_empty() {
        return String::new();
    }
    let joined = buffer.iter().cloned().collect::<Vec<_>>().join("\n");
    format!("\n--- daemon stderr ---\n{joined}")
}

pub fn spawn_node(
    script: &Path,
    desktop_html: Option<&Path>,
    desktop_version: &str,
    resources: Option<&Path>,
    install_kind: &str,
) -> Result<Child, String> {
    let mut errors: Vec<String> = Vec::new();
    let dir = exe_dir();
    for node in node_candidates(env_non_empty("ASTAND_NODE_BIN"), dir.as_deref(), resources) {
        let mut command = Command::new(&node);
        command
            .arg(script)
            .arg("--print-ready")
            .env("ASTAND_DESKTOP_VERSION", desktop_version)
            .env("ASTAND_DESKTOP_SUPERVISED", "1")
            .env("ASTAND_INSTALL_KIND", install_kind)
            .env_remove("ASTAND_UPDATE_PUBLIC_KEY")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if let Some(html) = desktop_html {
            command.arg("--desktop-html").arg(html);
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            // The daemon spawns nothing until `OwnedDaemon::adopt` has put it in the Job.
            command
                .env(job::JOB_ACK_ENV, "1")
                .creation_flags(CREATE_NO_WINDOW);
            if let Some(key) = option_env!("ASTAND_UPDATE_PUBLIC_KEY") {
                command
                    .env("ASTAND_UPDATE_PUBLIC_KEY", key)
                    .env("ASTAND_UPDATE_STAGING_ROOT", std::env::temp_dir());
            }
        }
        match command.spawn() {
            Ok(child) => return Ok(child),
            Err(err) => errors.push(format!("{}：{err}", node.to_string_lossy())),
        }
    }
    Err(format!("无法启动 node（{}）", errors.join("；")))
}

pub fn node_candidates(
    explicit: Option<String>,
    exe_dir: Option<&Path>,
    resources: Option<&Path>,
) -> Vec<OsString> {
    let mut candidates: Vec<OsString> = Vec::new();
    if let Some(explicit) = explicit {
        candidates.push(OsString::from(explicit));
    }
    for dir in exe_dir
        .into_iter()
        .chain(resources.filter(|path| Some(*path) != exe_dir))
    {
        for node in [dir.join(NODE_NAME), dir.join("runtime").join(NODE_NAME)] {
            if node.is_file() {
                candidates.push(node.into_os_string());
            }
        }
    }
    candidates.push(OsString::from("node"));
    #[cfg(windows)]
    candidates.push(OsString::from(PROGRAM_FILES_NODE));
    candidates
}

pub fn install_kind(dir: Option<&Path>, script: &Path) -> &'static str {
    let Some(dir) = dir else { return "dev" };
    #[cfg(windows)]
    if dir.join("uninstall.exe").is_file() && script == dir.join("resources/daemon.mjs") {
        return "nsis";
    }
    if script != dir.join("daemon.mjs") {
        return "dev";
    }
    if dir.join(NODE_NAME).is_file() {
        "standalone-zip"
    } else {
        "portable-zip"
    }
}

pub fn candidate_scripts(resources: Option<&Path>) -> Vec<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(explicit) = env_non_empty("ASTAND_DAEMON_SCRIPT") {
        candidates.push(PathBuf::from(explicit));
    }
    let bin_dir = exe_dir();
    if let Some(exe_dir) = &bin_dir {
        candidates.push(exe_dir.join("daemon.mjs"));
        candidates.push(exe_dir.join("resources").join("daemon.mjs"));
    }
    if let Some(resources) = resources {
        candidates.push(resources.join("resources").join("daemon.mjs"));
    }
    if let Some(exe_dir) = &bin_dir {
        // Running straight out of `desktop/src-tauri/target/release/a-stand.exe`.
        for up in ["../../..", "../../../.."] {
            candidates.push(exe_dir.join(up).join("dist").join("daemon.mjs"));
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("dist").join("daemon.mjs"));
    }
    candidates
}

pub fn exe_dir() -> Option<PathBuf> {
    std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(Path::to_path_buf))
}

pub fn env_non_empty(key: &str) -> Option<String> {
    std::env::var(key)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn shutdown_closes_stdin_and_reaps_the_owned_child() {
        #[cfg(windows)]
        let mut command = {
            use std::os::windows::process::CommandExt;
            let mut command = Command::new("powershell.exe");
            command
                .args([
                    "-NoProfile",
                    "-NonInteractive",
                    "-Command",
                    "[void][Console]::In.ReadToEnd(); exit 0",
                ])
                .creation_flags(CREATE_NO_WINDOW);
            command
        };
        #[cfg(not(windows))]
        let mut command = {
            let mut command = Command::new("sh");
            command.args(["-c", "while IFS= read -r line; do :; done; exit 0"]);
            command
        };
        let mut child = command.stdin(Stdio::piped()).spawn().unwrap();
        assert!(child.try_wait().unwrap().is_none());
        let (status, forced) = stop_and_wait_owned(&mut child, None).unwrap();
        assert!(status.success());
        assert!(!forced);
        assert_eq!(child.try_wait().unwrap(), Some(status));
    }

    #[cfg(windows)]
    #[test]
    fn graceful_stop_still_reaps_descendants_left_in_the_job() {
        use job::test_support::{read_pid, spawn_tree, wait_gone};
        let child = spawn_tree("[void][Console]::In.ReadToEnd(); exit 0");
        let mut daemon = OwnedDaemon::adopt(child);
        assert!(daemon.job_note.is_none(), "{:?}", daemon.job_note);
        let grandchild = read_pid(&mut daemon.child);
        let (status, forced) = daemon.stop().unwrap();
        assert!(status.success() && !forced);
        assert_eq!(daemon.job.as_ref().unwrap().active_processes().unwrap(), 0);
        assert!(wait_gone(grandchild, Duration::from_secs(5)), "grandchild survived");
    }

    #[test]
    fn node_candidates_prefer_bundled_files_after_override() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("astand-node-{}-{unique}", std::process::id()));
        let sibling = dir.join(NODE_NAME);
        let runtime = dir.join("runtime").join(NODE_NAME);
        fs::create_dir_all(&sibling).unwrap();
        fs::create_dir_all(runtime.parent().unwrap()).unwrap();
        fs::write(&runtime, []).unwrap();
        let without_sibling = node_candidates(None, Some(&dir), None);
        fs::remove_dir(&sibling).unwrap();
        fs::write(&sibling, []).unwrap();
        let bundled = node_candidates(None, Some(&dir), None);
        let overridden = node_candidates(Some("custom-node.exe".into()), Some(&dir), None);
        fs::remove_dir_all(&dir).unwrap();

        let expected = [
            sibling.into_os_string(),
            runtime.into_os_string(),
            "node".into(),
            #[cfg(windows)]
            PROGRAM_FILES_NODE.into(),
        ];
        assert_eq!(without_sibling, expected[1..]);
        assert_eq!(bundled, expected);
        assert_eq!(overridden[0], "custom-node.exe");
        assert_eq!(overridden[1..], expected);
    }

    #[test]
    fn install_kind_detects_bundled_zip_layouts() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("astand-kind-{}-{unique}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let script = dir.join("daemon.mjs");
        fs::write(&script, []).unwrap();
        assert_eq!(install_kind(Some(&dir), &script), "portable-zip");
        fs::write(dir.join(NODE_NAME), []).unwrap();
        assert_eq!(install_kind(Some(&dir), &script), "standalone-zip");
        assert_eq!(install_kind(Some(&dir), &dir.join("elsewhere/daemon.mjs")), "dev");
        assert_eq!(install_kind(None, &script), "dev");
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn stderr_snapshot_keeps_a_bounded_tail() {
        let tail = Arc::new(Mutex::new(VecDeque::<String>::new()));
        for index in 0..(STDERR_TAIL_LINES + 4) {
            let mut buffer = tail.lock().unwrap();
            if buffer.len() >= STDERR_TAIL_LINES {
                buffer.pop_front();
            }
            buffer.push_back(format!("line {index}"));
        }
        let snapshot = stderr_snapshot(&tail);
        assert!(snapshot.starts_with("\n--- daemon stderr ---\n"));
        assert!(!snapshot.contains("line 3\n"), "evicted lines must not survive");
        assert!(snapshot.contains("line 4\n"));
        assert!(snapshot.ends_with(&format!("line {}", STDERR_TAIL_LINES + 3)));
    }
}
