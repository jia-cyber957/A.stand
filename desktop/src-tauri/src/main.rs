//! A.stand v2 native desktop shell.
//!
//! A thin Tauri 2 wrapper: the window loads the bundled loading page, a background
//! supervisor boots `daemon.mjs --print-ready`, and once `ASTAND_DAEMON_READY` arrives
//! the webview navigates to the local console. Closing the window hides it to the tray;
//! both tray quit entries hide the shell first, then drain the daemon we spawned.

#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

mod daemon;
mod daemon_proc;
mod resize_bands;
mod single_instance;
mod tray;
#[cfg(windows)]
mod updater;

use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{AppHandle, Manager, RunEvent, Theme, WindowEvent};

static SUPPRESS_AUTO_REVEAL: AtomicBool = AtomicBool::new(false);

fn should_start_in_tray(args: &[String], env_val: Option<&str>) -> bool {
    if args.iter().any(|arg| {
        matches!(
            arg.trim().to_ascii_lowercase().as_str(),
            "--tray" | "--minimized" | "--background"
        )
    }) {
        return true;
    }
    matches!(
        env_val.map(|v| v.trim().to_ascii_lowercase()).as_deref(),
        Some("1" | "true" | "yes" | "on")
    )
}

fn start_in_tray_requested() -> bool {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let env_val = std::env::var("ASTAND_START_IN_TRAY").ok();
    should_start_in_tray(&args, env_val.as_deref())
}

fn ui_theme_file() -> Option<PathBuf> {
    if let Ok(explicit) = std::env::var("ASTAND_DATA_DIR").or_else(|_| std::env::var("PLUGIN_DATA")) {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed).join("ui-theme.txt"));
        }
    }
    let home = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .ok()?;
    Some(PathBuf::from(home).join(".astand").join("ui-theme.txt"))
}

/// Read the saved theme once at startup (anti-white-flash window colour only).
/// #48: there is no "system" theme anymore — anything other than "dark"
/// (including a legacy "system" value) falls back to Light. No polling thread:
/// the webview owns theme switching after boot via `set_theme` from the UI.
fn read_saved_theme() -> Option<Theme> {
    let path = ui_theme_file()?;
    let raw = fs::read_to_string(path).ok()?;
    match raw.trim().to_ascii_lowercase().as_str() {
        "dark" => Some(Theme::Dark),
        _ => Some(Theme::Light),
    }
}

fn apply_native_theme(app: &AppHandle, target: Option<Theme>) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(window) = handle.get_webview_window("main") {
            let _ = window.set_theme(target);
        }
    });
}

fn apply_saved_theme_once(app: &AppHandle) {
    apply_native_theme(app, read_saved_theme());
}

fn main() {
    // Single-instance gate: must run before the Tauri builder creates the WebView2
    // environment, otherwise a second double-click fights the running shell for the
    // WebView2 user-data lock and crashes with 0x800700AA.
    let _instance_lock = match single_instance::acquire() {
        Ok(lock) => lock,
        Err(single_instance::Decision::WakeExisting) => return,
        Err(_) => {
            eprintln!("[a-stand] update hand-off in progress; not starting a second shell");
            return;
        }
    };
    single_instance::start_wake_listener();

    tauri::Builder::default()
        .manage(daemon::DaemonState::default())
        .setup(|app| {
            let tray_only = start_in_tray_requested();
            SUPPRESS_AUTO_REVEAL.store(tray_only, Ordering::SeqCst);
            tray::build(app.handle())?;
            single_instance::bind_app(app.handle());
            apply_saved_theme_once(app.handle());
            if tray_only {
                if let Some(win) = app.get_webview_window("main") {
                    let _ = win.hide();
                }
            } else {
                // A parent launched with STARTUPINFO.wShowWindow = SW_HIDE would otherwise
                // leave both the window and the tray invisible; force them forward.
                window::reveal_main(app.handle());
            }
            // #42b — native resize bands for the borderless main window. Runs on
            // the UI thread once the event loop is up (where the HWND lives).
            let band_handle = app.handle().clone();
            let _ = app.run_on_main_thread(move || resize_bands::install(&band_handle));
            let handle = app.handle().clone();
            daemon::start_supervisor(handle);
            Ok(())
        })
        .on_window_event(|window, event| {
            match event {
                WindowEvent::CloseRequested { api, .. } if window.label() == "main" => {
                    // Hide to the tray instead of exiting: the daemon keeps serving.
                    api.prevent_close();
                    let _ = window.hide();
                }
                WindowEvent::CloseRequested { api, .. } if window.label() == tray::POPOVER_LABEL => {
                    api.prevent_close();
                    let _ = window.hide();
                }
                // The tray popover is a transient flyout: clicking anywhere else dismisses it.
                WindowEvent::Focused(false) if window.label() == tray::POPOVER_LABEL => {
                    let _ = window.hide();
                }
                // #31 — the popover resizes itself to its real content height; re-clamp it so the
                // bottom edge stays anchored above the tray icon instead of growing into the taskbar.
                WindowEvent::Resized(_) if window.label() == tray::POPOVER_LABEL => {
                    tray::reposition_popover(window.app_handle());
                }
                // #42b — keep the borderless resize bands glued to the main window
                // edges across moves, resizes (incl. the native drag loop) and DPI hops.
                WindowEvent::Resized(_) | WindowEvent::Moved(_) | WindowEvent::ScaleFactorChanged { .. }
                    if window.label() == "main" =>
                {
                    resize_bands::refresh(window.app_handle());
                }
                _ => {}
            }
        })
        .build(tauri::generate_context!())
        .expect("failed to build the A.stand desktop shell")
        .run(|app, event| {
            if let RunEvent::Exit = event {
                if let Some(state) = app.try_state::<daemon::DaemonState>() {
                    daemon::kill_owned(&state);
                }
            }
        });
}

/// Window presentation helpers: navigate the webview, and render the failure page.
/// Kept here (not in `daemon.rs`) so the supervisor stays purely about process control.
pub mod window {
    use tauri::{AppHandle, Manager, Url};
    use crate::{daemon, single_instance, tray};

    const MAIN: &str = "main";

    pub(super) fn quit_app(app: &AppHandle) {
        if !daemon::begin_shutdown(&app.state::<daemon::DaemonState>()) {
            return;
        }
        single_instance::mark_quitting();
        // Both tray entry points arrive on the UI thread. Hide before draining,
        // but don't destroy the last window, which could exit the shell early.
        if let Some(icon) = app.remove_tray_by_id(tray::TRAY_ID) {
            let _ = icon.set_visible(false);
        }
        for (_, window) in app.webview_windows() {
            let _ = window.hide();
        }
        // Keep the OS single-instance lock while this shell owns the daemon tree.
        let app = app.clone();
        std::thread::spawn(move || {
            daemon::kill_owned(&app.state::<daemon::DaemonState>());
            app.exit(0);
        });
    }

    /// Un-hide, un-minimize and focus the main window.
    ///
    /// `unminimize()` maps to `ShowWindow(SW_RESTORE)` on Windows, which is what
    /// defeats an inherited `STARTUPINFO.wShowWindow = SW_HIDE` launch state.
    pub fn reveal_main(app: &AppHandle) {
        if single_instance::is_quitting() {
            return;
        }
        crate::SUPPRESS_AUTO_REVEAL.store(false, std::sync::atomic::Ordering::SeqCst);
        let Some(window) = app.get_webview_window(MAIN) else {
            return;
        };
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }

    /// Navigate the main webview to the daemon console and bring it forward (unless started silently in tray).
    pub fn navigate(app: &AppHandle, url: &str) {
        let Some(window) = app.get_webview_window(MAIN) else {
            return;
        };
        match Url::parse(url) {
            Ok(target) => {
                if let Err(err) = window.navigate(target) {
                    eprintln!("[a-stand] navigation failed: {err}");
                }
            }
            Err(err) => eprintln!("[a-stand] invalid console url {url}: {err}"),
        }
        if !crate::SUPPRESS_AUTO_REVEAL.load(std::sync::atomic::Ordering::SeqCst) {
            reveal_main_later(app);
        }
    }

    fn reveal_main_later(app: &AppHandle) {
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || reveal_main(&handle));
    }

    /// Re-render the bundled loading page in error mode via a URL-encoded `?reason=`.
    /// The page itself stays inside `frontendDist`, so no extra asset is needed.
    pub fn show_error(app: &AppHandle, message: &str) {
        let Some(window) = app.get_webview_window(MAIN) else {
            return;
        };
        let loading_url = if cfg!(windows) { "http://tauri.localhost/" } else { "tauri://localhost/" };
        let mut target = Url::parse(loading_url).expect("static url");
        target.set_query(Some(&format!(
            "reason={}",
            percent_encode(&truncate(message, 1600))
        )));
        if let Err(err) = window.navigate(target) {
            eprintln!("[a-stand] failed to open error page: {err}");
        }
        if !crate::SUPPRESS_AUTO_REVEAL.load(std::sync::atomic::Ordering::SeqCst) {
            reveal_main_later(app);
        }
    }

    /// Human-readable remediation text embedded in the failure page.
    pub fn boot_failure_message(reason: &str) -> String {
        format!(
            "无法启动 A.stand 本地守护进程。\n\n原因：{reason}\n\n\
             修复步骤：\n\
             1. 确认已安装 Node.js 20 或更高版本（命令行执行 node --version）。\n\
             2. 确认 daemon.mjs 与 a-stand.exe 位于同一目录（便携版目录结构）。\n\
             3. 如使用自定义安装位置，可设置 ASTAND_DAEMON_SCRIPT 与 ASTAND_NODE_BIN 环境变量。\n\
             4. 修复后重新启动 A.stand。"
        )
    }

    fn truncate(value: &str, max_chars: usize) -> String {
        if value.chars().count() <= max_chars {
            return value.to_string();
        }
        value.chars().take(max_chars).collect::<String>() + "…"
    }

    fn percent_encode(value: &str) -> String {
        let mut out = String::with_capacity(value.len() * 3);
        for byte in value.as_bytes() {
            match byte {
                b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                    out.push(*byte as char)
                }
                _ => out.push_str(&format!("%{byte:02X}")),
            }
        }
        out
    }

    #[cfg(test)]
    mod tests {
        use super::super::should_start_in_tray;

        #[test]
        fn tray_startup_detection_accepts_flags_and_env() {
            assert!(!should_start_in_tray(&[], None));
            assert!(!should_start_in_tray(&["--other".into()], Some("0")));
            assert!(should_start_in_tray(&["--tray".into()], None));
            assert!(should_start_in_tray(&["--MINIMIZED".into()], None));
            assert!(should_start_in_tray(&["--background".into()], None));
            assert!(should_start_in_tray(&[], Some("1")));
            assert!(should_start_in_tray(&[], Some("true")));
        }
    }
}

