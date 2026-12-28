//! Daemon supervisor for the A.stand desktop shell.
//!
//! Resolve the daemon and Node runtime, read the readiness handshake, and own
//! the child through shutdown while the tray and webview use its connection info.
//! Process/path primitives live in `daemon_proc.rs`, the Job Object in `daemon_proc/job.rs`.

use std::collections::VecDeque;
use std::io::{BufRead, BufReader};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde::Deserialize;
use tauri::{AppHandle, Manager};

use crate::daemon_proc::{
    candidate_scripts, drain_stderr, exe_dir, install_kind, spawn_node, stderr_snapshot,
    OwnedDaemon, Ownership, ReadyOwner,
};
use crate::tray;
use crate::window;

#[cfg(windows)]
pub use crate::daemon_proc::CREATE_NO_WINDOW;

/// Maximum time the daemon may take to print its readiness handshake.
pub const READY_TIMEOUT: Duration = Duration::from_secs(15);
const READY_PREFIX: &str = "ASTAND_DAEMON_READY ";
const WATCH_INTERVAL: Duration = Duration::from_millis(500);

/// Payload printed by `daemon.mjs --print-ready` on stdout.
#[derive(Clone, Debug, Deserialize)]
pub struct DaemonInfo {
    pub host: String,
    pub port: u16,
    #[serde(rename = "uiToken")]
    pub ui_token: String,
    #[serde(rename = "mcpUrl")]
    pub mcp_url: String,
}

impl DaemonInfo {
    pub fn console_url(&self) -> String {
        format!(
            "http://{}:{}/?uiToken={}",
            self.host,
            self.port,
            percent_encode_token(&self.ui_token)
        )
    }

    pub fn gateway_label(&self) -> String {
        format!("{}:{}", self.host, self.port)
    }

    /// Compact tray flyout entry point. The frontend reads `view` + `uiToken` from the query.
    pub fn popover_url(&self) -> String {
        format!(
            "http://{}:{}/?view=tray-popover&uiToken={}",
            self.host,
            self.port,
            percent_encode_token(&self.ui_token)
        )
    }
}

/// Percent-encode the token for query embedding. Real daemon tokens are hex (untouched
/// by this pass), but a handshake token carrying `+`, `/` or `=` must not corrupt the
/// query or be misread by `URLSearchParams`; decoding on the far side restores it.
/// The token itself is never logged — only URLs handed to our own webview.
fn percent_encode_token(token: &str) -> String {
    let mut encoded = String::with_capacity(token.len());
    for byte in token.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                encoded.push(byte as char)
            }
            _ => encoded.push_str(&format!("%{byte:02X}")),
        }
    }
    encoded
}

/// Managed state shared by the supervisor thread, the tray menu and the exit hook.
#[derive(Default)]
pub struct DaemonState {
    pub info: Mutex<Option<DaemonInfo>>,
    pub(crate) child: Mutex<Option<OwnedDaemon>>,
    /// Whether the serving daemon is our Job-managed child or a reused external one.
    pub ownership: Mutex<Ownership>,
    shutdown_requested: AtomicBool,
}

/// Terminate the daemon child we spawned, but never a pre-existing daemon:
/// if the child already exited (single-instance reuse) `try_wait` returns `Some`,
/// and only our own (now empty) Job is drained.
pub fn kill_owned(state: &DaemonState) {
    state.shutdown_requested.store(true, Ordering::SeqCst);
    let mut slot = state.child.lock().unwrap_or_else(|err| err.into_inner());
    if let Some(mut daemon) = slot.take() {
        if let Err(err) = daemon.stop() {
            eprintln!("[a-stand] daemon shutdown failed: {err}");
        }
        // Dropping this handle also closes the kill-on-close Job. RunEvent::Exit
        // must not repeat the drain or try to kill any reused external daemon.
    }
}

pub fn begin_shutdown(state: &DaemonState) -> bool {
    !state.shutdown_requested.swap(true, Ordering::SeqCst)
}

#[cfg(windows)]
pub fn abort_shutdown(state: &DaemonState) {
    state.shutdown_requested.store(false, Ordering::SeqCst);
}

#[cfg(windows)]
pub fn drain_for_update(state: &DaemonState) -> Result<(), String> {
    let mut slot = state.child.lock().unwrap_or_else(|err| err.into_inner());
    let daemon = slot.as_mut().ok_or("No owned daemon to drain")?;
    let (status, forced) = daemon.stop().map_err(|err| err.to_string())?;
    *slot = None;
    if status.success() && !forced {
        Ok(())
    } else {
        Err(format!("Daemon did not shut down cleanly ({status})"))
    }
}

pub fn current_info(app: &AppHandle) -> Option<DaemonInfo> {
    let state = app.try_state::<DaemonState>()?;
    let snapshot = state.info.lock().ok()?.clone();
    snapshot
}

/// Spawn the supervisor on a background thread so the window paints immediately.
pub fn start_supervisor(app: AppHandle) {
    let desktop_version = app.package_info().version.to_string();
    let resources = app.path().resource_dir().ok();
    thread::spawn(move || {
        let state = app.state::<DaemonState>();
        let mut slot = state.child.lock().unwrap_or_else(|err| err.into_inner());
        if state.shutdown_requested.load(Ordering::SeqCst) {
            return;
        }
        let result = boot(&desktop_version, resources.as_deref(), &state.shutdown_requested);
        match result {
            Ok(((info, mut daemon, ownership, stdout), install_kind)) => {
                if state.shutdown_requested.load(Ordering::SeqCst) {
                    if daemon.stop().is_err() {
                        *slot = Some(daemon);
                    }
                    return;
                }
                *slot = Some(daemon);
                *state.info.lock().unwrap_or_else(|err| err.into_inner()) = Some(info.clone());
                *state.ownership.lock().unwrap_or_else(|err| err.into_inner()) = ownership.clone();
                drop(slot);
                if state.shutdown_requested.load(Ordering::SeqCst) {
                    return;
                }
                tray::apply_ready(&app, &info);
                eprintln!(
                    "[a-stand] daemon ready: gateway={} mcp={} ownership={}",
                    info.gateway_label(),
                    info.mcp_url,
                    ownership.label()
                );
                if !matches!(ownership, Ownership::Reused { .. }) {
                    let watched = app.clone();
                    thread::spawn(move || watch_owned(&watched.state::<DaemonState>()));
                }
                window::navigate(
                    &app,
                    &format!("{}&shellInstallKind={install_kind}", info.console_url()),
                );
                #[cfg(windows)]
                crate::updater::listen(&app, stdout);
                #[cfg(not(windows))]
                drop(stdout);
            }
            Err(reason) => {
                drop(slot);
                if state.shutdown_requested.load(Ordering::SeqCst) {
                    return;
                }
                let message = window::boot_failure_message(&reason);
                eprintln!("[a-stand] {message}");
                tray::apply_failed(&app);
                window::show_error(&app, &message);
            }
        }
    });
}

/// Watch our own daemon after READY. If it dies unexpectedly, terminate whatever its tree
/// left in the Job and confirm `ActiveProcesses == 0` before the handle is released.
fn watch_owned(state: &DaemonState) {
    loop {
        thread::sleep(WATCH_INTERVAL);
        if state.shutdown_requested.load(Ordering::SeqCst) {
            return;
        }
        // Never queue behind a shutdown or update drain that is holding the slot.
        let Ok(mut slot) = state.child.try_lock() else {
            continue;
        };
        let Some(daemon) = slot.as_mut() else { return };
        let status = match daemon.child.try_wait() {
            Ok(Some(status)) => status,
            Ok(None) => continue,
            Err(err) => {
                eprintln!("[a-stand] 无法查询 daemon 状态：{err}");
                return;
            }
        };
        if state.shutdown_requested.load(Ordering::SeqCst) {
            return;
        }
        match daemon.drain() {
            Ok(left) => {
                eprintln!("[a-stand] daemon 异常退出（{status}），Job 已清零（回收 {left} 个残留进程）");
                *slot = None;
            }
            Err(err) => eprintln!("[a-stand] daemon 异常退出（{status}），Job 清理未确认：{err}"),
        }
        return;
    }
}

/// Full boot sequence. `Err` carries a short technical reason for the error page.
type Boot = (DaemonInfo, OwnedDaemon, Ownership, mpsc::Receiver<String>);

fn boot(
    desktop_version: &str, resources: Option<&Path>, shutdown: &AtomicBool,
) -> Result<(Boot, &'static str), String> {
    let script = candidate_scripts(resources)
        .into_iter()
        .find(|path| path.is_file())
        .ok_or_else(|| "找不到 daemon.mjs（可设置 ASTAND_DAEMON_SCRIPT 指向它）".to_string())?;
    let desktop_html = script
        .parent()
        .map(|dir| dir.join("desktop.html"))
        .filter(|path| path.is_file());
    let install_kind = install_kind(exe_dir().as_deref(), &script);
    let resources = resources.filter(|dir| script.starts_with(dir.join("resources")));
    let child = spawn_node(
        &script,
        desktop_html.as_deref(),
        desktop_version,
        resources,
        install_kind,
    )?;
    // Enroll in the Job before the daemon is allowed to spawn anything.
    Ok((wait_for_ready(OwnedDaemon::adopt(child), shutdown)?, install_kind))
}

fn parse_ready(payload: &str) -> Result<(DaemonInfo, ReadyOwner), serde_json::Error> {
    let info = serde_json::from_str::<DaemonInfo>(payload)?;
    let owner = serde_json::from_str::<ReadyOwner>(payload)?;
    Ok((info, owner))
}

fn wait_for_ready(mut daemon: OwnedDaemon, shutdown: &AtomicBool) -> Result<Boot, String> {
    let Some(stdout) = daemon.child.stdout.take() else {
        let _ = daemon.force();
        return Err("无法接管 daemon 的 stdout 管道".to_string());
    };
    let stderr_tail = Arc::new(Mutex::new(VecDeque::<String>::new()));
    if let Some(stderr) = daemon.child.stderr.take() {
        let tail = Arc::clone(&stderr_tail);
        thread::spawn(move || drain_stderr(stderr, tail));
    }

    let (tx, rx) = mpsc::channel::<String>();
    thread::spawn(move || {
        for line in BufReader::new(stdout).lines() {
            let Ok(line) = line else { break };
            // Once the supervisor stops listening we keep draining, never block the daemon.
            let _ = tx.send(line);
        }
    });

    let deadline = Instant::now() + READY_TIMEOUT;
    loop {
        if shutdown.load(Ordering::SeqCst) {
            if let Err(err) = daemon.stop() {
                eprintln!("[a-stand] cancelled daemon startup drain failed: {err}");
            }
            return Err("daemon startup cancelled during quit".into());
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            break;
        }
        match rx.recv_timeout(remaining.min(Duration::from_millis(80))) {
            Ok(line) => {
                let Some(payload) = line.strip_prefix(READY_PREFIX) else {
                    continue;
                };
                return match parse_ready(payload.trim()) {
                    Ok((info, owner)) => {
                        let ownership = daemon.ownership(&owner);
                        Ok((info, daemon, ownership, rx))
                    }
                    Err(err) => {
                        let _ = daemon.force();
                        Err(format!("ASTAND_DAEMON_READY 负载解析失败：{err}"))
                    }
                };
            }
            Err(RecvTimeoutError::Timeout) => continue,
            Err(RecvTimeoutError::Disconnected) => {
                // The stdout pipe closed: the child is exiting, but Windows may not have
                // published the exit status yet, so give `try_wait` a short grace window.
                // The status text also drains the Job of anything the daemon left behind.
                let detail = stderr_snapshot(&stderr_tail);
                return Err(format!(
                    "daemon 在就绪前退出（{}）{detail}",
                    daemon.exit_status_text()
                ));
            }
        }
    }

    let _ = daemon.force();
    let detail = stderr_snapshot(&stderr_tail);
    Err(format!(
        "daemon 在 {} 秒内未输出 ASTAND_DAEMON_READY{detail}",
        READY_TIMEOUT.as_secs()
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn update_drain_rejects_a_daemon_that_exits_nonzero_after_eof() {
        use std::os::windows::process::CommandExt;
        use std::process::{Command, Stdio};

        let child = Command::new("powershell.exe")
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "[void][Console]::In.ReadToEnd(); exit 1",
            ])
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(Stdio::piped())
            .spawn()
            .unwrap();
        let state = DaemonState {
            child: Mutex::new(Some(OwnedDaemon::unmanaged(child))),
            ..Default::default()
        };
        let error = drain_for_update(&state).unwrap_err();
        assert!(error.contains("Daemon did not shut down cleanly"));
        assert!(state.child.lock().unwrap().is_none());
    }

    #[test]
    fn kill_owned_on_an_empty_state_only_latches_shutdown() {
        let state = DaemonState::default();
        assert!(begin_shutdown(&state));
        assert!(!begin_shutdown(&state), "shutdown latch must be single-shot");
        kill_owned(&state);
        assert!(state.child.lock().unwrap().is_none());
        assert_eq!(*state.ownership.lock().unwrap(), Ownership::Pending);
    }

    #[test]
    fn ready_payload_carries_ownership_alongside_connection_info() {
        let (info, owner) = parse_ready(
            r#"{"host":"127.0.0.1","port":3426,"uiToken":"t","mcpUrl":"u","pid":99,"reused":true}"#,
        )
        .unwrap();
        assert_eq!(info.port, 3426);
        assert_eq!(owner.pid, Some(99));
        assert!(owner.reused);
        assert_eq!(
            Ownership::classify(5, &owner, None),
            Ownership::Reused { pid: Some(99) }
        );
    }

    #[test]
    fn console_url_and_gateway_label_derive_from_the_handshake() {
        let info = DaemonInfo {
            host: "127.0.0.1".into(),
            port: 3426,
            ui_token: "abc".into(),
            mcp_url: "http://127.0.0.1:3426/mcp".into(),
        };
        assert_eq!(info.console_url(), "http://127.0.0.1:3426/?uiToken=abc");
        assert_eq!(info.gateway_label(), "127.0.0.1:3426");
        assert_eq!(
            info.popover_url(),
            "http://127.0.0.1:3426/?view=tray-popover&uiToken=abc"
        );
    }

    #[test]
    fn token_is_percent_encoded_in_urls_without_touching_hex_tokens() {
        // #42b — a token carrying query-significant bytes must survive the round trip
        // through URLSearchParams / query_pairs decoding exactly, never split the query.
        let info = DaemonInfo {
            host: "127.0.0.1".into(),
            port: 3426,
            ui_token: "a+b/c=d e".into(),
            mcp_url: "http://127.0.0.1:3426/mcp".into(),
        };
        assert_eq!(
            info.console_url(),
            "http://127.0.0.1:3426/?uiToken=a%2Bb%2Fc%3Dd%20e"
        );
        let parsed = tauri::Url::parse(&info.popover_url()).unwrap();
        let decoded = parsed
            .query_pairs()
            .find(|(key, _)| key == "uiToken")
            .map(|(_, value)| value.into_owned())
            .unwrap();
        assert_eq!(decoded, "a+b/c=d e");
    }
}
