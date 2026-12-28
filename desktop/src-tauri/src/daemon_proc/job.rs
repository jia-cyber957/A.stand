//! Win32 Job Object that owns the daemon process tree spawned by this shell.
//!
//! The Job is anonymous, its handle is not inheritable and it never allows breakaway, so
//! every descendant of the daemon stays inside it and dies when the shell closes the handle
//! (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`). Only the `node` daemon child is assigned: the
//! shell itself and the update helper launched by `updater.rs` never enter it. Enrollment
//! is race-free because the daemon blocks on stdin for `JOB_READY` before it may spawn
//! anything (`ASTAND_WAIT_JOB_ACK`, see `src/daemon/index.mjs`).

use std::process::Child;
use std::time::Duration;

use serde::Deserialize;

pub use imp::DaemonJob;

/// Env flag that makes the daemon wait for the Job handshake on stdin before starting.
pub const JOB_ACK_ENV: &str = "ASTAND_WAIT_JOB_ACK";
#[cfg(windows)]
const JOB_READY_LINE: &[u8] = b"JOB_READY\n";
#[cfg(windows)]
const JOB_UNMANAGED_LINE: &[u8] = b"JOB_UNMANAGED\n";
/// Upper bound for `TerminateJobObject` to bring `ActiveProcesses` down to zero.
pub const JOB_DRAIN_TIMEOUT: Duration = Duration::from_secs(3);

/// Who actually serves the console, as far as this shell can prove it.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum Ownership {
    #[default]
    Pending,
    /// We spawned the serving daemon and its whole tree sits in our Job.
    Owned,
    /// We spawned the serving daemon, but it could not be put in a Job.
    Unmanaged(String),
    /// Our child handed off to a pre-existing daemon that our Job does not cover.
    Reused { pid: Option<u32> },
}

/// Ownership fields of the `ASTAND_DAEMON_READY` payload (absent on older daemons).
#[derive(Clone, Debug, Default, Deserialize)]
pub struct ReadyOwner {
    #[serde(default)]
    pub pid: Option<u32>,
    #[serde(default)]
    pub reused: bool,
}

impl Ownership {
    /// Never report a reused daemon as managed: only our own child can be in our Job.
    pub fn classify(child_pid: u32, ready: &ReadyOwner, job_note: Option<&str>) -> Self {
        if ready.reused || ready.pid.is_some_and(|pid| pid != child_pid) {
            return Ownership::Reused { pid: ready.pid };
        }
        if ready.pid.is_none() {
            // A legacy payload cannot prove the server is our child, so never claim the Job.
            return Ownership::Unmanaged("daemon 未上报 pid，无法确认其受本次 Job 托管".into());
        }
        match job_note {
            None => Ownership::Owned,
            Some(note) => Ownership::Unmanaged(note.to_string()),
        }
    }

    pub fn label(&self) -> String {
        match self {
            Ownership::Pending => "pending".into(),
            Ownership::Owned => "owned（daemon 进程树受本次 Job 托管）".into(),
            Ownership::Unmanaged(reason) => format!("unmanaged（{reason}）"),
            Ownership::Reused { pid } => format!(
                "reused（复用既有 daemon{}，不受本次 Job 托管）",
                pid.map(|pid| format!(" pid={pid}")).unwrap_or_default()
            ),
        }
    }
}

/// Result of putting a freshly spawned daemon in its Job; `note` explains a missing Job.
pub struct Enrollment {
    pub job: Option<DaemonJob>,
    pub note: Option<String>,
}

/// Assign the child to a new Job, then release it with `JOB_READY` on stdin. On failure the
/// daemon is released with `JOB_UNMANAGED` so it still starts, and the reason is returned.
#[cfg(windows)]
pub fn enroll(child: &mut Child) -> Enrollment {
    use std::io::Write;
    let joined = DaemonJob::create().and_then(|job| job.assign(child).map(|()| job));
    let (job, note, line) = match joined {
        Ok(job) => (Some(job), None, JOB_READY_LINE),
        Err(err) => (None, Some(err), JOB_UNMANAGED_LINE),
    };
    let ack = match child.stdin.as_mut() {
        Some(stdin) => stdin
            .write_all(line)
            .and_then(|()| stdin.flush())
            .map_err(|err| err.to_string()),
        None => Err("stdin 管道不可用".to_string()),
    };
    let note = match (note, ack) {
        (note, Ok(())) => note,
        (Some(note), Err(err)) => Some(format!("{note}；且无法发送 Job 应答：{err}")),
        (None, Err(err)) => Some(format!("已入 Job，但无法发送 JOB_READY：{err}")),
    };
    Enrollment { job, note }
}

#[cfg(not(windows))]
pub fn enroll(_child: &mut Child) -> Enrollment {
    Enrollment {
        job: None,
        note: Some("非 Windows 平台不使用 Job Object".into()),
    }
}

#[cfg(windows)]
mod imp {
    use std::ffi::c_void;
    use std::mem::{size_of, zeroed};
    use std::os::windows::io::AsRawHandle;
    use std::process::Child;
    use std::ptr::{null, null_mut};
    use std::thread;
    use std::time::{Duration, Instant};

    use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ACCESS_DENIED, HANDLE};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectBasicAccountingInformation,
        JobObjectExtendedLimitInformation, QueryInformationJobObject, SetInformationJobObject,
        TerminateJobObject, JOBOBJECT_BASIC_ACCOUNTING_INFORMATION,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    /// Owned handle to an anonymous kill-on-close Job; dropping it kills what is left inside.
    pub struct DaemonJob {
        handle: HANDLE,
    }

    // SAFETY: a Job handle is a kernel object reference that is valid from any thread.
    unsafe impl Send for DaemonJob {}
    unsafe impl Sync for DaemonJob {}

    fn win32_error(api: &str) -> String {
        let code = unsafe { GetLastError() };
        let hint = if code == ERROR_ACCESS_DENIED {
            "；外层 Job 可能禁止嵌套或分配，daemon 将以未托管模式运行"
        } else {
            ""
        };
        format!("{api} 失败（Win32 错误 {code}{hint}）")
    }

    impl DaemonJob {
        pub fn create() -> Result<Self, String> {
            // Null security attributes: the handle is not inheritable by any child.
            let handle = unsafe { CreateJobObjectW(null(), null()) };
            if handle.is_null() {
                return Err(win32_error("CreateJobObjectW"));
            }
            let job = Self { handle };
            let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { zeroed() };
            // Deliberately no BREAKAWAY_OK / SILENT_BREAKAWAY_OK: nothing may leave the Job.
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let ok = unsafe {
                SetInformationJobObject(
                    handle,
                    JobObjectExtendedLimitInformation,
                    &limits as *const _ as *const c_void,
                    size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                )
            };
            if ok == 0 {
                return Err(win32_error("SetInformationJobObject"));
            }
            Ok(job)
        }

        pub fn assign(&self, child: &Child) -> Result<(), String> {
            let process = child.as_raw_handle() as HANDLE;
            if unsafe { AssignProcessToJobObject(self.handle, process) } == 0 {
                return Err(win32_error("AssignProcessToJobObject"));
            }
            Ok(())
        }

        pub fn active_processes(&self) -> Result<u32, String> {
            let mut info: JOBOBJECT_BASIC_ACCOUNTING_INFORMATION = unsafe { zeroed() };
            let ok = unsafe {
                QueryInformationJobObject(
                    self.handle,
                    JobObjectBasicAccountingInformation,
                    &mut info as *mut _ as *mut c_void,
                    size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
                    null_mut(),
                )
            };
            if ok == 0 {
                return Err(win32_error("QueryInformationJobObject"));
            }
            Ok(info.ActiveProcesses)
        }

        #[cfg(test)]
        pub fn limit_flags(&self) -> u32 {
            let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { zeroed() };
            let ok = unsafe {
                QueryInformationJobObject(
                    self.handle,
                    JobObjectExtendedLimitInformation,
                    &mut limits as *mut _ as *mut c_void,
                    size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                    null_mut(),
                )
            };
            assert_ne!(ok, 0, "QueryInformationJobObject(extended) failed");
            limits.BasicLimitInformation.LimitFlags
        }

        /// Terminate everything in the Job and prove it with `ActiveProcesses == 0`.
        /// Returns how many processes were still inside before the termination.
        pub fn terminate_and_drain(&self, timeout: Duration) -> Result<u32, String> {
            let before = self.active_processes()?;
            if before == 0 {
                return Ok(0);
            }
            let terminated = unsafe { TerminateJobObject(self.handle, 1) } != 0;
            let terminate_error = (!terminated).then(|| win32_error("TerminateJobObject"));
            let deadline = Instant::now() + timeout;
            loop {
                let active = self.active_processes()?;
                if active == 0 {
                    return Ok(before);
                }
                if Instant::now() >= deadline {
                    let reason = terminate_error.map(|err| format!("；{err}")).unwrap_or_default();
                    return Err(format!(
                        "Job 内仍有 {active} 个进程在 {} ms 后未退出{reason}",
                        timeout.as_millis()
                    ));
                }
                thread::sleep(Duration::from_millis(20));
            }
        }
    }

    impl Drop for DaemonJob {
        fn drop(&mut self) {
            unsafe { CloseHandle(self.handle) };
        }
    }
}

#[cfg(not(windows))]
mod imp {
    use std::time::Duration;

    /// Placeholder: POSIX shells reap the daemon through its stdin EOF contract.
    #[allow(dead_code)]
    pub struct DaemonJob;

    #[allow(dead_code)]
    impl DaemonJob {
        pub fn active_processes(&self) -> Result<u32, String> {
            Ok(0)
        }

        pub fn terminate_and_drain(&self, _timeout: Duration) -> Result<u32, String> {
            Ok(0)
        }
    }
}

#[cfg(all(test, windows))]
pub(crate) mod test_support {
    use std::io::{BufRead, BufReader};
    use std::os::windows::process::CommandExt;
    use std::process::{Child, Command, Stdio};
    use std::sync::mpsc;
    use std::thread;
    use std::time::{Duration, Instant};

    use windows_sys::Win32::Foundation::{CloseHandle, WAIT_TIMEOUT};
    use windows_sys::Win32::System::Threading::{
        OpenProcess, WaitForSingleObject, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
    };

    use crate::daemon_proc::CREATE_NO_WINDOW;

    /// A stand-in daemon: waits for the Job ACK, starts a `ping` grandchild, prints its PID,
    /// then runs `tail` (PowerShell) while the grandchild keeps running.
    pub fn spawn_tree(tail: &str) -> Child {
        let script = format!(
            "if ([Console]::In.ReadLine() -ne 'JOB_READY') {{ exit 3 }}; \
             $s = New-Object System.Diagnostics.ProcessStartInfo; $s.FileName = 'ping.exe'; \
             $s.Arguments = '-n 90 127.0.0.1'; $s.UseShellExecute = $false; $s.CreateNoWindow = $true; \
             $s.RedirectStandardOutput = $true; $p = [System.Diagnostics.Process]::Start($s); \
             [Console]::Out.WriteLine($p.Id); [Console]::Out.Flush(); {tail}"
        );
        Command::new("powershell.exe")
            .args(["-NoProfile", "-NonInteractive", "-Command", &script])
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap()
    }

    pub fn read_pid(child: &mut Child) -> u32 {
        let stdout = child.stdout.take().unwrap();
        let (tx, rx) = mpsc::channel();
        thread::spawn(move || {
            let mut line = String::new();
            let _ = BufReader::new(stdout).read_line(&mut line);
            let _ = tx.send(line);
        });
        let line = rx.recv_timeout(Duration::from_secs(30)).expect("grandchild pid");
        line.trim().parse().expect("numeric grandchild pid")
    }

    pub fn process_alive(pid: u32) -> bool {
        let handle =
            unsafe { OpenProcess(PROCESS_SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if handle.is_null() {
            return false;
        }
        let alive = unsafe { WaitForSingleObject(handle, 0) } == WAIT_TIMEOUT;
        unsafe { CloseHandle(handle) };
        alive
    }

    pub fn wait_gone(pid: u32, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        while process_alive(pid) {
            if Instant::now() >= deadline {
                return false;
            }
            thread::sleep(Duration::from_millis(25));
        }
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reused_handoff_is_never_reported_as_owned() {
        let reused = ReadyOwner { pid: Some(4242), reused: true };
        assert_eq!(
            Ownership::classify(7, &reused, None),
            Ownership::Reused { pid: Some(4242) }
        );
        let foreign_pid = ReadyOwner { pid: Some(4242), reused: false };
        assert!(matches!(Ownership::classify(7, &foreign_pid, None), Ownership::Reused { .. }));
        let own = ReadyOwner { pid: Some(7), reused: false };
        assert_eq!(Ownership::classify(7, &own, None), Ownership::Owned);
        assert_eq!(
            Ownership::classify(7, &own, Some("denied")),
            Ownership::Unmanaged("denied".into())
        );
        let legacy: ReadyOwner = serde_json::from_str(r#"{"host":"127.0.0.1","port":1}"#).unwrap();
        assert!(matches!(Ownership::classify(7, &legacy, None), Ownership::Unmanaged(_)));
        assert!(Ownership::Reused { pid: Some(9) }.label().contains("不受本次 Job 托管"));
    }

    #[cfg(windows)]
    mod windows {
        use super::super::test_support::*;
        use super::super::*;
        use crate::daemon_proc::{force_stop, wait_until_exit};
        use windows_sys::Win32::System::JobObjects::JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;

        #[test]
        fn job_is_kill_on_close_without_breakaway() {
            let job = DaemonJob::create().unwrap();
            assert_eq!(job.limit_flags(), JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE);
            assert_eq!(job.active_processes().unwrap(), 0);
            job.terminate_and_drain(JOB_DRAIN_TIMEOUT).unwrap();
        }

        #[test]
        fn force_stop_terminates_the_job_and_accounts_grandchildren_to_zero() {
            let mut child = spawn_tree("Start-Sleep -Seconds 90");
            let enrollment = enroll(&mut child);
            assert!(enrollment.note.is_none(), "{:?}", enrollment.note);
            let job = enrollment.job.unwrap();
            let grandchild = read_pid(&mut child);
            assert!(process_alive(grandchild));
            assert!(job.active_processes().unwrap() >= 2, "grandchild must be inside the Job");

            force_stop(&mut child, Some(&job)).unwrap();
            assert_eq!(job.active_processes().unwrap(), 0);
            assert!(wait_gone(grandchild, Duration::from_secs(5)), "grandchild survived");
        }

        #[test]
        fn dropping_the_job_handle_kills_the_whole_tree() {
            let mut child = spawn_tree("Start-Sleep -Seconds 90");
            let job = enroll(&mut child).job.unwrap();
            let grandchild = read_pid(&mut child);
            drop(job);
            assert!(wait_until_exit(&mut child, Duration::from_secs(5)).unwrap().is_some());
            assert!(wait_gone(grandchild, Duration::from_secs(5)), "grandchild survived");
        }

        #[test]
        fn a_child_that_exits_after_the_ack_leaves_an_empty_job() {
            use std::os::windows::process::CommandExt;
            use std::process::{Command, Stdio};
            // Mirrors the reuse path: the child only relays READY of another daemon and exits.
            let mut child = Command::new("powershell.exe")
                .args([
                    "-NoProfile",
                    "-NonInteractive",
                    "-Command",
                    "if ([Console]::In.ReadLine() -ne 'JOB_READY') { exit 3 }; exit 0",
                ])
                .creation_flags(crate::daemon_proc::CREATE_NO_WINDOW)
                .stdin(Stdio::piped())
                .spawn()
                .unwrap();
            let job = enroll(&mut child).job.unwrap();
            let status = wait_until_exit(&mut child, Duration::from_secs(30)).unwrap().unwrap();
            assert!(status.success(), "the ACK must be JOB_READY");
            job.terminate_and_drain(JOB_DRAIN_TIMEOUT).unwrap();
            assert_eq!(job.active_processes().unwrap(), 0);
            let ready = ReadyOwner { pid: Some(child.id() + 4), reused: true };
            assert!(matches!(
                Ownership::classify(child.id(), &ready, None),
                Ownership::Reused { .. }
            ));
        }
    }
}
