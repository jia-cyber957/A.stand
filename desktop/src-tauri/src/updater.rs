//! Windows installer handoff from the owned daemon's private stdout pipe.

use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc::Receiver;

use serde::Deserialize;
use tauri::{AppHandle, Manager};
use windows_sys::Win32::Foundation::HANDLE;

use crate::{daemon, single_instance, tray, window};

#[derive(Deserialize)]
struct Update {
    installer: PathBuf,
    sha256: String,
}

// Values travel through the environment so paths are never interpolated into
// PowerShell source. NSIS requires /D to be the last, unquoted argument.
const INSTALL_HELPER: &str = r#"
$ErrorActionPreference = 'Stop'
function Owns-Marker {
  try {
    $marker = Get-Content -LiteralPath $env:ASTAND_UPDATE_MARKER -Raw | ConvertFrom-Json
  } catch [System.Management.Automation.ItemNotFoundException] {
    return $false
  }
  return $marker.token -ceq $env:ASTAND_UPDATE_HANDOFF
}
$failure = $null
try {
  $shell = Get-Process -Id ([int]$env:ASTAND_UPDATE_SHELL_PID) -ErrorAction SilentlyContinue
  if ($shell -and -not $shell.WaitForExit(30000)) { throw 'A.stand did not exit in time.' }
  if ((Get-FileHash -LiteralPath $env:ASTAND_UPDATE_INSTALLER -Algorithm SHA256).Hash -ne $env:ASTAND_UPDATE_HASH) {
    throw 'The staged installer failed SHA-256 verification.'
  }
  $options = [System.Diagnostics.ProcessStartInfo]::new()
  $options.FileName = $env:ASTAND_UPDATE_INSTALLER
  $options.Arguments = '/S /UPDATE /D=' + [System.IO.Path]::GetDirectoryName($env:ASTAND_UPDATE_SHELL)
  $options.UseShellExecute = $true
  # Only the replacement shell needs the token.
  $token = $env:ASTAND_UPDATE_HANDOFF
  Remove-Item Env:ASTAND_UPDATE_HANDOFF
  try {
    $installer = [System.Diagnostics.Process]::Start($options)
  } finally {
    $env:ASTAND_UPDATE_HANDOFF = $token
  }
  if (-not $installer.WaitForExit(240000)) { throw 'The installer has not exited. Check the installer before restarting A.stand.' }
  if ($installer.ExitCode -ne 0) { throw ('Installer exit code ' + $installer.ExitCode) }
  $restart = Start-Process -FilePath $env:ASTAND_UPDATE_SHELL -PassThru
  $deadline = [System.Diagnostics.Stopwatch]::StartNew()
  while ((Owns-Marker) -and $deadline.ElapsedMilliseconds -lt 10000) {
    if ($restart.WaitForExit(100)) { break }
  }
  if (Owns-Marker) { throw 'A.stand did not complete the update handoff.' }
} catch {
  $failure = $_.Exception.Message
} finally {
  try {
    if (Owns-Marker) { Remove-Item -LiteralPath $env:ASTAND_UPDATE_MARKER -Force }
  } catch {
    if (-not $failure) { $failure = $_.Exception.Message }
  }
  Remove-Item -LiteralPath $env:ASTAND_UPDATE_INSTALLER -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath ([System.IO.Path]::GetDirectoryName($env:ASTAND_UPDATE_INSTALLER)) -ErrorAction SilentlyContinue
}
if ($failure) {
  Add-Type -AssemblyName System.Windows.Forms
  [void][System.Windows.Forms.MessageBox]::Show($failure, 'A.stand update')
}
"#;

pub fn listen(app: &AppHandle, stdout: Receiver<String>) {
    if option_env!("ASTAND_UPDATE_PUBLIC_KEY").is_none() {
        return;
    }
    for line in stdout {
        let Some(payload) = line.strip_prefix("ASTAND_UPDATE_READY ") else {
            continue;
        };
        let Ok(update) = serde_json::from_str::<Update>(payload) else {
            continue;
        };
        if !is_staged_installer(&update) {
            continue;
        }
        let state = app.state::<daemon::DaemonState>();
        if !daemon::begin_shutdown(&state) {
            remove_staged_installer(&update);
            return;
        }
        // From here on the installer owns the restart: block plain double-clicks from
        // stealing the single-instance lock and let the relaunched shell win.
        let marker = single_instance::handoff_path();
        let result = prepare_handoff(&marker).and_then(|token| {
            let result =
                daemon::drain_for_update(&state).and_then(|()| launch_helper(&update, &marker, &token));
            if result.is_err() {
                single_instance::clear_update_handoff_at(&marker);
            }
            result
        });
        match result {
            Ok(()) => app.exit(0),
            Err(err) => {
                remove_staged_installer(&update);
                daemon::abort_shutdown(&state);
                tray::apply_failed(app);
                window::show_error(app, &format!("A.stand update failed / 更新失败\n{err}"));
            }
        }
        return;
    }
}

fn is_staged_installer(update: &Update) -> bool {
    let name = match std::env::consts::ARCH {
        "x86_64" => "A.stand-win-x64-setup.exe",
        "aarch64" => "A.stand-win-arm64-setup.exe",
        _ => return false,
    };
    let Ok(installer) = update.installer.canonicalize() else {
        return false;
    };
    let (Some(stage), Ok(temp)) = (installer.parent(), std::env::temp_dir().canonicalize()) else {
        return false;
    };
    installer.file_name().is_some_and(|file| file == name)
        && stage.parent() == Some(temp.as_path())
        && stage
            .file_name()
            .is_some_and(|dir| dir.to_string_lossy().starts_with("astand-update-"))
        && update.sha256.len() == 64
        && update.sha256.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn remove_staged_installer(update: &Update) {
    let _ = std::fs::remove_file(&update.installer);
    if let Some(dir) = update.installer.parent() {
        let _ = std::fs::remove_dir(dir);
    }
}

#[link(name = "bcrypt")]
extern "system" {
    fn BCryptGenRandom(algorithm: HANDLE, buffer: *mut u8, length: u32, flags: u32) -> i32;
}

fn prepare_handoff(marker: &Path) -> Result<String, String> {
    const USE_SYSTEM_PREFERRED_RNG: u32 = 2;
    let mut bytes = [0u8; 16];
    let status = unsafe {
        BCryptGenRandom(
            std::ptr::null_mut(),
            bytes.as_mut_ptr(),
            bytes.len() as u32,
            USE_SYSTEM_PREFERRED_RNG,
        )
    };
    if status < 0 {
        return Err(format!("Could not generate an update handoff token ({status:#x})"));
    }
    let token: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    if let Err(err) = single_instance::mark_update_handoff_at(marker, &token) {
        single_instance::clear_update_handoff_at(marker);
        return Err(format!("Could not write the update handoff marker: {err}"));
    }
    Ok(token)
}

fn launch_helper(update: &Update, marker: &Path, token: &str) -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|err| err.to_string())?;
    let install_dir = exe.parent().ok_or("Missing installation directory")?;
    if !install_dir.join("uninstall.exe").is_file() {
        return Err("The desktop shell is not an NSIS installation".into());
    }
    if !update.installer.is_absolute() || !update.installer.is_file() {
        return Err("The staged installer is unavailable".into());
    }
    let system_root = std::env::var_os("SystemRoot").ok_or("Missing Windows system directory")?;
    Command::new(PathBuf::from(system_root).join("System32/WindowsPowerShell/v1.0/powershell.exe"))
        .args(["-NoProfile", "-NonInteractive", "-Command", INSTALL_HELPER])
        .env("ASTAND_UPDATE_SHELL_PID", std::process::id().to_string())
        .env("ASTAND_UPDATE_SHELL", &exe)
        .env("ASTAND_UPDATE_INSTALLER", &update.installer)
        .env("ASTAND_UPDATE_HASH", &update.sha256)
        .env("ASTAND_UPDATE_MARKER", marker)
        .env(single_instance::HANDOFF_ENV, token)
        .current_dir(std::env::temp_dir())
        .creation_flags(daemon::CREATE_NO_WINDOW)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map(|_| ())
        .map_err(|err| err.to_string())
}
