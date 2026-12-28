//! Pre-WebView single-instance gate, installer handoff, and loopback wake listener.

use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::AppHandle;

#[cfg(windows)]
pub const HANDOFF_ENV: &str = "ASTAND_UPDATE_HANDOFF";
#[cfg(any(windows, test))]
const HANDOFF_TTL_SECS: u64 = 900;
const MUTEX_NAME: &str = "Local\\A.stand.Desktop.SingleInstance";
const WAKE_TIMEOUT: Duration = Duration::from_millis(1200);
const WAKE_READ_TIMEOUT: Duration = Duration::from_secs(2);
const WAKE_MAX_BYTES: usize = 1024;
const REOPEN_WAIT: Duration = Duration::from_secs(28);
const UNKNOWN_OWNER_WAIT: Duration = Duration::from_secs(4);
static QUITTING: AtomicBool = AtomicBool::new(false);

pub fn mark_quitting() {
    QUITTING.store(true, Ordering::SeqCst);
}

pub fn is_quitting() -> bool {
    QUITTING.load(Ordering::SeqCst)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Decision {
    Primary,
    WakeExisting,
    /// The installer relaunched us: allow a bounded wait for the lock.
    TakeOver,
    Defer,
}

fn decide(has_owner: bool, relaunched_by_updater: bool, handoff_pending: bool) -> Decision {
    match (has_owner, relaunched_by_updater, handoff_pending) {
        (_, true, _) => Decision::TakeOver,
        (_, _, true) => Decision::Defer,
        (true, _, _) => Decision::WakeExisting,
        _ => Decision::Primary,
    }
}

#[derive(Serialize, Deserialize)]
struct Handoff {
    token: String,
    #[serde(rename = "expiresAt")]
    expires_at: u64,
}

fn now_secs() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs()
}

fn endpoint_path() -> PathBuf {
    #[cfg(windows)]
    let name = "a-stand-single-instance.json".to_owned();
    #[cfg(unix)]
    let name = format!("a-stand-single-instance-{}.json", imp::user_id());
    std::env::temp_dir().join(name)
}

#[cfg(windows)]
pub fn handoff_path() -> PathBuf {
    std::env::temp_dir().join("a-stand-update-handoff.json")
}

fn read_json<T: for<'de> Deserialize<'de>>(target: &Path) -> Option<T> {
    serde_json::from_str(&std::fs::read_to_string(target).ok()?).ok()
}

#[cfg(any(windows, test))]
pub fn mark_update_handoff_at(target: &Path, token: &str) -> std::io::Result<()> {
    let payload = serde_json::to_vec(&Handoff {
        token: token.to_owned(),
        expires_at: now_secs() + HANDOFF_TTL_SECS,
    })?;
    std::fs::write(target, payload)
}

fn live_handoff_at(target: &Path, now: u64) -> Option<Handoff> {
    read_json::<Handoff>(target).filter(|marker| {
        marker.expires_at > now
            && marker.token.len() == 32
            && marker.token.bytes().all(|byte| byte.is_ascii_hexdigit())
    })
}

pub fn clear_update_handoff_at(target: &Path) {
    if let Err(err) = std::fs::remove_file(target) {
        if err.kind() != std::io::ErrorKind::NotFound {
            eprintln!("[a-stand] failed to remove update handoff marker: {err}");
        }
    }
}

fn write_endpoint_at(target: &Path, port: u16) -> bool {
    let endpoint = serde_json::json!({ "pid": std::process::id(), "wakePort": port });
    std::fs::write(target, endpoint.to_string()).is_ok()
}

fn read_endpoint_at(target: &Path) -> Option<u16> {
    let endpoint = read_json::<serde_json::Value>(target)?;
    u16::try_from(endpoint["wakePort"].as_u64()?).ok()
}

fn launch_decision(path: Option<&Path>, token: Option<&str>, now: u64) -> Decision {
    let marker = path.and_then(|path| live_handoff_at(path, now));
    let matches = marker.as_ref().is_some_and(|marker| token == Some(marker.token.as_str()));
    decide(false, matches, marker.is_some())
}

fn acquire_at(
    name: &str, path: Option<&Path>, token: Option<&str>, update_wait: Duration,
    on_busy: impl FnOnce() -> Duration,
) -> Result<imp::Lock, Decision> {
    let intent = launch_decision(path, token, now_secs());
    if intent == Decision::Defer {
        return Err(Decision::Defer);
    }
    let lock = if let Some(lock) = imp::try_acquire(name) {
        lock
    } else {
        let takeover = intent == Decision::TakeOver;
        let wait = if takeover { update_wait } else { on_busy() };
        let deadline = Instant::now() + wait;
        loop {
            if let Some(lock) = imp::try_acquire(name) {
                break lock;
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(if takeover { Decision::Defer } else { Decision::WakeExisting });
            }
            thread::sleep(remaining.min(Duration::from_millis(75)));
        }
    };
    // The previous owner may have published a marker just before releasing the lock.
    match launch_decision(path, token, now_secs()) {
        Decision::Defer => Err(Decision::Defer),
        Decision::TakeOver => {
            if let Some(path) = path { clear_update_handoff_at(path); }
            Ok(lock)
        }
        _ => Ok(lock),
    }
}

pub fn acquire() -> Result<imp::Lock, Decision> {
    #[cfg(windows)]
    {
        let token = std::env::var(HANDOFF_ENV).ok();
        std::env::remove_var(HANDOFF_ENV);
        acquire_at(MUTEX_NAME, Some(&handoff_path()), token.as_deref(), Duration::from_secs(3), reopen_wait)
    }
    #[cfg(unix)]
    acquire_at(MUTEX_NAME, None, None, Duration::ZERO, reopen_wait)
}

static APP: OnceLock<AppHandle> = OnceLock::new();
static WAKE_PENDING: Mutex<bool> = Mutex::new(false);

pub fn bind_app(app: &AppHandle) {
    let _ = APP.set(app.clone());
    if std::mem::take(&mut *WAKE_PENDING.lock().unwrap()) {
        crate::window::reveal_main(app);
    }
}

fn request_wake() -> bool {
    if is_quitting() {
        return false;
    }
    let mut pending = WAKE_PENDING.lock().unwrap();
    if let Some(app) = APP.get() {
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || crate::window::reveal_main(&handle));
    } else {
        *pending = true;
    }
    true
}

#[derive(Debug, PartialEq, Eq)]
enum WakeReply { Awake, Closing, Unknown }

fn wait_for_owner(reply: WakeReply) -> Duration {
    match reply {
        WakeReply::Awake => Duration::ZERO,
        WakeReply::Closing => REOPEN_WAIT,
        WakeReply::Unknown => UNKNOWN_OWNER_WAIT,
    }
}

fn reopen_wait() -> Duration {
    let reply = read_endpoint_at(&endpoint_path())
        .map(wake_running_instance_with)
        .unwrap_or(WakeReply::Unknown);
    wait_for_owner(reply)
}

fn wake_running_instance_with(port: u16) -> WakeReply {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, WAKE_TIMEOUT) else {
        return WakeReply::Unknown;
    };
    let _ = stream.set_write_timeout(Some(WAKE_TIMEOUT));
    let _ = stream.set_read_timeout(Some(WAKE_READ_TIMEOUT));
    if stream.write_all(b"wake\n").is_err() {
        return WakeReply::Unknown;
    }
    let mut reply = [0; 7]; // exact fixed-width response; old owners may return EOF
    if stream.read_exact(&mut reply).is_err() {
        return WakeReply::Unknown;
    }
    match &reply {
        b"awake!\n" => WakeReply::Awake,
        b"closing" => WakeReply::Closing,
        _ => WakeReply::Unknown,
    }
}

fn respond_wake(mut stream: TcpStream, wake: impl FnOnce() -> bool) {
    if read_wake(&mut stream, WAKE_READ_TIMEOUT) {
        let _ = stream.set_write_timeout(Some(WAKE_TIMEOUT));
        let _ = stream.write_all(if wake() { b"awake!\n" } else { b"closing" });
    }
}

pub fn start_wake_listener() -> Option<u16> {
    let listener = TcpListener::bind(("127.0.0.1", 0)).ok()?;
    let port = listener.local_addr().ok()?.port();
    if !write_endpoint_at(&endpoint_path(), port) {
        eprintln!("[a-stand] failed to publish the single-instance wake endpoint");
    }
    thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            respond_wake(stream, request_wake);
        }
    });
    Some(port)
}

fn read_wake(stream: &mut TcpStream, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    let mut line = [0; WAKE_MAX_BYTES];
    let mut len = 0;
    while len < line.len() {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() || stream.set_read_timeout(Some(remaining)).is_err() {
            break;
        }
        let Ok(count) = stream.read(&mut line[len..]) else { break };
        if count == 0 {
            break;
        }
        if let Some(end) = line[len..len + count].iter().position(|byte| *byte == b'\n') {
            return std::str::from_utf8(&line[..len + end])
                .is_ok_and(|value| value.trim().eq_ignore_ascii_case("wake"));
        }
        len += count;
    }
    false
}

#[cfg(windows)]
mod imp {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, SetLastError, ERROR_ALREADY_EXISTS, HANDLE};
    use windows_sys::Win32::System::Threading::{CreateMutexW, ReleaseMutex};

    pub struct Lock(HANDLE);

    impl Drop for Lock {
        fn drop(&mut self) {
            unsafe {
                ReleaseMutex(self.0);
                CloseHandle(self.0);
            }
        }
    }

    pub fn try_acquire(name: &str) -> Option<Lock> {
        let wide: Vec<u16> = OsStr::new(name).encode_wide().chain([0]).collect();
        let (handle, error) = unsafe {
            SetLastError(0);
            let handle = CreateMutexW(std::ptr::null(), 1, wide.as_ptr());
            (handle, GetLastError())
        };
        if handle.is_null() {
            return None;
        }
        // Older shells keep an unowned handle, so wait for the named object to disappear.
        if error == ERROR_ALREADY_EXISTS {
            unsafe { CloseHandle(handle) };
            return None;
        }
        Some(Lock(handle))
    }

}

#[cfg(unix)]
mod imp {
    use std::fs::{File, OpenOptions};
    use std::os::fd::AsRawFd;
    use std::os::unix::fs::OpenOptionsExt;
    use std::path::PathBuf;

    pub struct Lock { _file: File }
    extern "C" {
        fn flock(fd: std::os::raw::c_int, operation: std::os::raw::c_int) -> std::os::raw::c_int;
        fn geteuid() -> u32;
    }

    pub fn user_id() -> u32 {
        unsafe { geteuid() }
    }

    pub fn lock_path(name: &str) -> PathBuf {
        let safe = name.replace(['\\', '/'], "-");
        std::env::temp_dir().join(format!("{safe}-{}.lock", user_id()))
    }

    pub fn try_acquire(name: &str) -> Option<Lock> {
        const LOCK_EX: i32 = 2;
        const LOCK_NB: i32 = 4;
        // Keep the inode in place; unlinking it would let contenders lock different files.
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .open(lock_path(name))
            .ok()?;
        (unsafe { flock(file.as_raw_fd(), LOCK_EX | LOCK_NB) } == 0).then_some(Lock { _file: file })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const TOKEN: &str = "0123456789abcdef0123456789abcdef";

    struct TempFile(PathBuf);
    impl Drop for TempFile {
        fn drop(&mut self) {
            let _ = std::fs::remove_file(&self.0);
        }
    }
    fn temp_file(tag: &str) -> TempFile {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        TempFile(std::env::temp_dir().join(format!("astand-si-{tag}-{}-{unique}.json", std::process::id())))
    }

    #[test]
    fn decision_table_matches_the_documented_matrix() {
        assert_eq!(decide(false, false, false), Decision::Primary);
        assert_eq!(decide(true, false, false), Decision::WakeExisting);
        assert_eq!(decide(false, false, true), Decision::Defer);
        assert_eq!(decide(true, false, true), Decision::Defer);
        assert_eq!(decide(true, true, true), Decision::TakeOver);
        assert_eq!(decide(false, true, false), Decision::TakeOver);
    }

    #[test]
    fn handoff_marker_is_live_only_before_its_deadline() {
        let temp = temp_file("handoff");
        let path = &temp.0;
        assert!(live_handoff_at(path, now_secs()).is_none(), "missing marker must not block");
        assert!(mark_update_handoff_at(path, TOKEN).is_ok());
        assert!(live_handoff_at(path, now_secs()).is_some());
        let expired = now_secs() + HANDOFF_TTL_SECS + 1;
        assert!(live_handoff_at(path, expired).is_none());
        assert_eq!(launch_decision(Some(path), Some(TOKEN), expired), Decision::Primary);
        clear_update_handoff_at(path);
        assert!(live_handoff_at(path, now_secs()).is_none());
    }

    #[test]
    fn handoff_token_cannot_bypass_a_held_os_lock() {
        let temp = temp_file("mutex");
        let path = &temp.0;
        let name = path.file_name().unwrap().to_str().unwrap();
        #[cfg(unix)]
        let _lock_file = TempFile(imp::lock_path(name));
        let owner = imp::try_acquire(name).unwrap();
        let enter = |token| acquire_at(name, Some(path), token, Duration::from_millis(10), || Duration::ZERO);
        assert_eq!(enter(Some("1")).err(), Some(Decision::WakeExisting));
        mark_update_handoff_at(path, TOKEN).unwrap();
        assert_eq!(enter(Some("1")).err(), Some(Decision::Defer));
        assert_eq!(enter(Some("11111111111111111111111111111111")).err(), Some(Decision::Defer));
        assert_eq!(enter(Some(TOKEN)).err(), Some(Decision::Defer));
        assert!(live_handoff_at(path, now_secs()).is_some());
        drop(owner);
        let replacement = enter(Some(TOKEN)).unwrap();
        assert!(live_handoff_at(path, now_secs()).is_none());
        assert!(imp::try_acquire(name).is_none());
        drop(replacement);
    }

    #[test]
    fn corrupt_marker_never_blocks_a_launch() {
        let temp = temp_file("corrupt");
        std::fs::write(&temp.0, "{not json").unwrap();
        assert!(live_handoff_at(&temp.0, now_secs()).is_none());
    }

    #[test]
    fn wake_endpoint_round_trips_and_rejects_garbage() {
        let temp = temp_file("endpoint");
        let path = &temp.0;
        assert_eq!(read_endpoint_at(path), None);
        assert!(write_endpoint_at(path, 4321));
        assert_eq!(read_endpoint_at(path), Some(4321));
        std::fs::write(path, "[]").unwrap();
        assert_eq!(read_endpoint_at(path), None);
    }

    #[test]
    fn a_second_wake_ping_reaches_the_listener_after_a_half_open_ping() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let addr = listener.local_addr().unwrap();
        let mut idle = TcpStream::connect_timeout(&addr, WAKE_TIMEOUT).unwrap();
        idle.write_all(b"wa").unwrap();
        assert!(!read_wake(&mut listener.accept().unwrap().0, Duration::from_millis(50)));
        let mut oversized = TcpStream::connect_timeout(&addr, WAKE_TIMEOUT).unwrap();
        oversized.write_all(&[b' '; WAKE_MAX_BYTES]).unwrap();
        oversized.write_all(b"wake\n").unwrap();
        assert!(!read_wake(&mut listener.accept().unwrap().0, WAKE_READ_TIMEOUT));
        let temp = temp_file("live");
        assert!(write_endpoint_at(&temp.0, addr.port()));
        let handle = thread::spawn(move || {
            respond_wake(listener.accept().unwrap().0, || true);
        });
        assert_eq!(wake_running_instance_with(addr.port()), WakeReply::Awake);
        handle.join().unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn fast_reopen_waits_for_owned_listener_and_process_tree() {
        use crate::daemon_proc::{OwnedDaemon, CREATE_NO_WINDOW};
        use std::io::{BufRead, BufReader};
        use std::os::windows::process::CommandExt;
        use std::process::{Command, Stdio};
        use std::sync::mpsc;

        let temp = temp_file("reopen");
        let name = temp.0.file_name().unwrap().to_string_lossy().into_owned();
        let wake = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        wake.set_nonblocking(true).unwrap();
        let wake_port = wake.local_addr().unwrap().port();
        let unrelated = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let unrelated_port = unrelated.local_addr().unwrap().port();
        let previous_name = name.clone();
        let (tx, rx) = mpsc::channel();
        let owner = thread::spawn(move || {
            let _lock = acquire_at(&previous_name, None, None, Duration::ZERO, || Duration::ZERO).unwrap();
            let script = r#"
                const net = require('node:net');
                const lines = require('node:readline').createInterface({input: process.stdin});
                lines.once('line', (line) => {
                  if (line !== 'JOB_READY') process.exit(3);
                  lines.close();
                  const child = require('node:child_process').spawn(process.execPath,
                    ['-e','setTimeout(()=>{},20000)'], {stdio:'ignore',windowsHide:true});
                  const server = net.createServer();
                  server.listen(0, '127.0.0.1', () => console.log(server.address().port));
                  process.stdin.once('end', () => setTimeout(() => server.close(() => process.exit(0)), 300));
                  process.stdin.resume();
                });
            "#;
            let proc = Command::new("node.exe").args(["-e", script])
                .env_remove("NODE_OPTIONS").env_remove("NODE_PATH")
                .creation_flags(CREATE_NO_WINDOW).stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().unwrap();
            let mut daemon = OwnedDaemon::adopt(proc);
            assert!(daemon.job_note.is_none(), "{:?}", daemon.job_note);
            let output = daemon.child.stdout.take().unwrap();
            let (stdout_tx, stdout_rx) = mpsc::channel();
            thread::spawn(move || {
                let mut line = String::new();
                let _ = BufReader::new(output).read_line(&mut line);
                let _ = stdout_tx.send(line);
            });
            let line = stdout_rx.recv_timeout(Duration::from_secs(5)).unwrap();
            tx.send(line.trim().parse::<u16>().unwrap()).unwrap();
            let deadline = Instant::now() + Duration::from_secs(5);
            let stream = loop {
                match wake.accept() {
                    Ok((stream, _)) => break stream,
                    Err(err) if err.kind() == std::io::ErrorKind::WouldBlock && Instant::now() < deadline =>
                        thread::sleep(Duration::from_millis(20)),
                    Err(err) => panic!("reopen wake: {err}"),
                }
            };
            respond_wake(stream, || false);
            let (status, forced) = daemon.stop().unwrap();
            assert!(status.success() && !forced);
            assert_eq!(daemon.job.as_ref().unwrap().active_processes().unwrap(), 0);
        });
        let old_port = rx.recv_timeout(Duration::from_secs(6)).unwrap();
        assert!(TcpListener::bind(("127.0.0.1", old_port)).is_err(), "owner still holds its listening port");
        let mut informed = false;
        let replacement = acquire_at(&name, None, None, Duration::ZERO, || {
            let reply = wake_running_instance_with(wake_port);
            assert_eq!(reply, WakeReply::Closing);
            informed = true;
            wait_for_owner(reply)
        }).unwrap();
        assert!(informed, "fast reopen must observe the original owner before taking the lock");
        let replacement_listener = TcpListener::bind(("127.0.0.1", old_port)).unwrap();
        assert_ne!(replacement_listener.local_addr().unwrap().port(), unrelated_port);
        assert!(TcpListener::bind(("127.0.0.1", unrelated_port)).is_err(), "unrelated listener must survive");
        assert!(imp::try_acquire(&name).is_none(), "the replacement still owns the one OS lock");
        owner.join().unwrap();
        drop(replacement);
    }

    #[test]
    fn waking_a_dead_endpoint_fails_softly() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);
        // The primary may have exited just before connect. Retry only the OS lock.
        assert_eq!(wake_running_instance_with(port), WakeReply::Unknown);
        assert_eq!(wait_for_owner(WakeReply::Unknown), UNKNOWN_OWNER_WAIT);
    }
}
