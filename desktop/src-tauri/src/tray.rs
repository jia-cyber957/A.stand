//! System tray integration for the A.stand desktop shell.
//!
//! The tray is the primary control surface: closing the window only hides it, and
//! either tray quit entry exits the shell and stops only the daemon we own.

use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use tauri::menu::{MenuBuilder, MenuItem, MenuItemBuilder, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{
    AppHandle, Manager, PhysicalPosition, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
    WindowEvent, Wry,
};

use crate::daemon::{self, DaemonInfo};
use crate::{single_instance, window};

pub const TRAY_ID: &str = "main";
pub const POPOVER_LABEL: &str = "tray-popover";
const POPOVER_WIDTH: f64 = 360.0;
/// Only the pre-measurement/idle default: the popover webview reports its real content height
/// (`plugin:window|set_size`) and this window is re-anchored above the tray after every resize.
const POPOVER_HEIGHT: f64 = 300.0;
const POPOVER_MARGIN: i64 = 8;
/// How long the popover WebView2 stays resident after its last hide (#54).
/// After this delay the hidden window is destroyed to release its memory;
/// the next tray click lazily rebuilds it via `ensure_popover`.
const POPOVER_DESTROY_DELAY_SECS: u64 = 60;
const POPOVER_DESTROY_DELAY: Duration = Duration::from_secs(POPOVER_DESTROY_DELAY_SECS);
const MENU_SHOW: &str = "show";
/// Windows may emit `Click` events around `DoubleClick`; ignore the trailing single clicks.
static LAST_DOUBLE_CLICK_MS: AtomicU64 = AtomicU64::new(0);

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}
const MENU_STATUS: &str = "status";
const MENU_BROWSER: &str = "browser";
const MENU_QUIT: &str = "quit";

/// Generation guard for the delayed popover destroy (#54): each newly
/// armed hide claims a fresh generation; show/create bumps it and clears
/// the pending one, so stale timers can never destroy a reopened popover.
/// A duplicate hide while armed returns the pending generation (no re-arm).
#[derive(Debug, Default)]
struct PopoverLifecycle {
    generation: AtomicU64,
    visible: AtomicBool,
    pending_destroy_generation: AtomicU64,
}

impl PopoverLifecycle {
    fn new() -> Self {
        Self::default()
    }

    /// Record a hide: returns the generation the destroy is armed for and
    /// whether a new timer must be spawned.
    fn on_hide(&self) -> (u64, bool) {
        self.visible.store(false, Ordering::SeqCst);
        let pending = self.pending_destroy_generation.load(Ordering::SeqCst);
        let generation = self.generation.load(Ordering::SeqCst);
        if pending != 0 && pending == generation {
            return (generation, false);
        }
        let generation = self.generation.fetch_add(1, Ordering::SeqCst).wrapping_add(1);
        self.pending_destroy_generation.store(generation, Ordering::SeqCst);
        (generation, true)
    }

    /// Record a show: invalidates every destroy timer armed by earlier hides.
    fn on_show(&self) -> u64 {
        self.visible.store(true, Ordering::SeqCst);
        self.pending_destroy_generation.store(0, Ordering::SeqCst);
        self.generation.fetch_add(1, Ordering::SeqCst).wrapping_add(1)
    }

    /// Invalidate pending destroys without marking the popover visible
    /// (used when a fresh popover window is created).
    fn invalidate_pending_destroy(&self) -> u64 {
        self.pending_destroy_generation.store(0, Ordering::SeqCst);
        self.generation.fetch_add(1, Ordering::SeqCst).wrapping_add(1)
    }

    fn clear_pending_destroy(&self, generation: u64) {
        let _ = self
            .pending_destroy_generation
            .compare_exchange(generation, 0, Ordering::SeqCst, Ordering::SeqCst);
    }

    /// True only when the timer's generation is still current and pending,
    /// and neither the lifecycle nor the real window is visible.
    fn should_destroy(&self, scheduled_generation: u64, window_visible: bool) -> bool {
        scheduled_generation != 0
            && self.generation.load(Ordering::SeqCst) == scheduled_generation
            && self.pending_destroy_generation.load(Ordering::SeqCst) == scheduled_generation
            && !self.visible.load(Ordering::SeqCst)
            && !window_visible
    }
}

/// Tray menu handles that need live updates once the daemon is ready.
pub struct TrayState {
    pub status: MenuItem<Wry>,
    pub browser: MenuItem<Wry>,
    /// Tray click point (physical px) that anchored the current popover. Kept so a content-driven
    /// resize can re-clamp the window above the same icon instead of growing into the taskbar.
    pub anchor: Mutex<Option<(f64, f64)>>,
    /// Hide/show generation guarding the delayed popover destroy (#54).
    popover_lifecycle: Arc<PopoverLifecycle>,
}

/// Build the tray icon and its menu. Called from `setup` before the daemon boots.
pub fn build(app: &AppHandle) -> tauri::Result<()> {
    let show = MenuItemBuilder::with_id(MENU_SHOW, "打开 A.stand").build(app)?;
    let status = MenuItemBuilder::with_id(MENU_STATUS, "网关 · 正在启动…")
        .enabled(false)
        .build(app)?;
    let browser = MenuItemBuilder::with_id(MENU_BROWSER, "在浏览器中打开")
        .enabled(false)
        .build(app)?;
    let separator = PredefinedMenuItem::separator(app)?;
    let quit = MenuItemBuilder::with_id(MENU_QUIT, "退出 A.stand").build(app)?;

    let menu = MenuBuilder::new(app)
        .items(&[&show, &status, &browser])
        .item(&separator)
        .item(&quit)
        .build()?;

    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .menu(&menu)
        .tooltip("A.stand · 正在启动…")
        .show_menu_on_left_click(cfg!(target_os = "linux"))
        .on_menu_event(|app, event| match event.id().as_ref() {
            MENU_SHOW => show_main(app),
            MENU_BROWSER => open_in_browser(app),
            MENU_QUIT => window::quit_app(app),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| match event {
            // Left click toggles the compact popover; the right-click menu is untouched.
            TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                position,
                ..
            } => {
                if now_ms().saturating_sub(LAST_DOUBLE_CLICK_MS.load(Ordering::Relaxed)) >= 500 {
                    toggle_popover(tray.app_handle(), (position.x, position.y));
                }
            }
            // Windows reports a real double-click event: promote directly to the main console.
            TrayIconEvent::DoubleClick {
                button: MouseButton::Left,
                ..
            } => {
                LAST_DOUBLE_CLICK_MS.store(now_ms(), Ordering::Relaxed);
                hide_popover(tray.app_handle());
                show_main(tray.app_handle());
            }
            _ => {}
        });

    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    } else if let Ok(icon) = tauri::image::Image::from_bytes(include_bytes!("../icons/icon.png")) {
        builder = builder.icon(icon);
    }

    builder.build(app)?;
    app.manage(TrayState {
        status,
        browser,
        anchor: Mutex::new(None),
        popover_lifecycle: Arc::new(PopoverLifecycle::new()),
    });
    Ok(())
}

/// Re-anchor the popover after the webview changed its size to the real content height.
pub fn reposition_popover(app: &AppHandle) {
    let Some(window) = app.get_webview_window(POPOVER_LABEL) else {
        return;
    };
    let Some(anchor) = app
        .try_state::<TrayState>()
        .and_then(|state| state.anchor.lock().ok().and_then(|slot| *slot))
    else {
        return;
    };
    position_popover(&window, anchor);
}

/// Daemon is ready: reflect the real gateway in the tooltip and the info row.
pub fn apply_ready(app: &AppHandle, info: &DaemonInfo) {
    let gateway = info.gateway_label();
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let _ = tray.set_tooltip(Some(format!("A.stand · {gateway}")));
    }
    set_status(app, &format!("网关 {gateway} · 运行中"));
    set_browser_enabled(app, true);
}

/// Daemon failed to start: surface it in the tray without killing the shell.
pub fn apply_failed(app: &AppHandle) {
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let _ = tray.set_tooltip(Some("A.stand · 守护进程未运行".to_string()));
    }
    set_status(app, "网关未启动 · 请查看窗口内的修复提示");
    set_browser_enabled(app, false);
}

fn set_status(app: &AppHandle, text: &str) {
    if let Some(state) = app.try_state::<TrayState>() {
        let _ = state.status.set_text(text);
    }
}

fn set_browser_enabled(app: &AppHandle, enabled: bool) {
    if let Some(state) = app.try_state::<TrayState>() {
        let _ = state.browser.set_enabled(enabled);
    }
}

fn show_main(app: &AppHandle) {
    if single_instance::is_quitting() {
        return;
    }
    hide_popover(app);
    window::reveal_main(app);
}

fn single_query_value<'a>(url: &'a Url, name: &str) -> Option<std::borrow::Cow<'a, str>> {
    let mut values = url.query_pairs().filter(|(key, _)| key == name);
    let (_, value) = values.next()?;
    values.next().is_none().then_some(value)
}

fn targets_current_popover(url: &Url, info: &DaemonInfo) -> bool {
    let Ok(expected) = Url::parse(&info.popover_url()) else {
        return false;
    };
    url.origin() == expected.origin()
        && url.path() == expected.path()
        && single_query_value(url, "view").as_deref() == Some(POPOVER_LABEL)
        && !info.ui_token.is_empty()
        && single_query_value(url, "uiToken").as_deref() == Some(info.ui_token.as_str())
}

fn popover_action(url: &Url, info: &DaemonInfo) -> Option<fn(&AppHandle)> {
    if !targets_current_popover(url, info) {
        return None;
    }
    match single_query_value(url, "trayAction").as_deref() {
        Some("open-console") => Some(show_main),
        Some("quit") => Some(window::quit_app),
        _ => None,
    }
}

/// A daemon snapshot may drive the popover only once it carries the actual token:
/// an empty token would navigate to a URL whose first authenticated request can
/// only 401, so the popover stays closed until the handshake really lands.
fn popover_info_ready(info: &DaemonInfo) -> bool {
    !info.ui_token.is_empty()
}

/// Whether `url` already carries exactly this snapshot's token.
fn url_token_matches(url: &Url, info: &DaemonInfo) -> bool {
    popover_info_ready(info)
        && single_query_value(url, "uiToken").as_deref() == Some(info.ui_token.as_str())
}

/// First-open navigation discipline (#42b).
///
/// The builder already starts loading `info.popover_url()` when the window is
/// created, so a just-created popover whose URL token matches needs no second
/// `navigate()`: issuing one in the same tick cancels the in-flight first load,
/// and that torn-down first frame is what fired a token-less `/api/state` (401)
/// on cold start. Every other case — a pre-existing window being reopened, or a
/// token that rotated while the popover sat hidden — navigates once to the
/// current token URL before it is shown.
fn popover_needs_navigation(created_now: bool, url_token_matches: bool) -> bool {
    !(created_now && url_token_matches)
}

fn window_url_token_matches(window: &WebviewWindow, info: &DaemonInfo) -> bool {
    window
        .url()
        .map(|url| url_token_matches(&url, info))
        .unwrap_or(false)
}

/// Build the popover lazily so the navigation callback is installed from its first load.
/// Returns the window plus whether this call created it (its first navigation is
/// already in flight to `info`'s token URL).
fn ensure_popover(app: &AppHandle, info: &DaemonInfo) -> Option<(WebviewWindow, bool)> {
    if let Some(window) = app.get_webview_window(POPOVER_LABEL) {
        return Some((window, false));
    }
    let url = info.popover_url().parse().ok()?;
    let app_handle = app.clone();
    let window = WebviewWindowBuilder::new(app, POPOVER_LABEL, WebviewUrl::External(url))
        .on_navigation(move |url| {
            let Some(info) = daemon::current_info(&app_handle) else {
                return false;
            };
            if url.query_pairs().any(|(key, _)| key == "trayAction") {
                if let Some(action) = popover_action(url, &info) {
                    let handle = app_handle.clone();
                    let _ = app_handle.run_on_main_thread(move || action(&handle));
                }
                return false;
            }
            targets_current_popover(url, &info)
        })
        .title("A.stand")
        .inner_size(POPOVER_WIDTH, POPOVER_HEIGHT)
        .resizable(false)
        .decorations(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .shadow(true)
        .visible(false)
        .focused(false)
        .build()
        .ok()?;
    // Blur/close hides from the app-wide handler in main.rs converge into
    // `hide_popover` here; duplicates are deduped by `on_hide`.
    let event_app = app.clone();
    window.on_window_event(move |event| match event {
        WindowEvent::Focused(false) | WindowEvent::CloseRequested { .. } => {
            hide_popover(&event_app)
        }
        _ => {}
    });
    // A freshly created popover invalidates timers armed for any previous one.
    if let Some(state) = app.try_state::<TrayState>() {
        state.popover_lifecycle.invalidate_pending_destroy();
    }
    Some((window, true))
}

/// Arm the delayed destroy (#54): records the hide, sleeps `delay` on a
/// background thread, then calls `on_due(generation)`. Duplicate hides do not re-arm.
fn spawn_popover_destroy_timer<F>(
    lifecycle: Arc<PopoverLifecycle>,
    delay: Duration,
    on_due: F,
) -> (u64, bool)
where
    F: FnOnce(u64) + Send + 'static,
{
    let (generation, scheduled) = lifecycle.on_hide();
    if !scheduled {
        return (generation, false);
    }
    std::thread::spawn(move || {
        std::thread::sleep(delay);
        on_due(generation);
    });
    (generation, true)
}

/// Destroy the popover iff `scheduled_generation` is still current+pending
/// and the window is still hidden. Runs on the main thread, serialized with show/hide.
fn destroy_popover_if_due(app: &AppHandle, scheduled_generation: u64) {
    let Some(state) = app.try_state::<TrayState>() else {
        return;
    };
    let Some(window) = app.get_webview_window(POPOVER_LABEL) else {
        state.popover_lifecycle.clear_pending_destroy(scheduled_generation);
        return;
    };
    if state
        .popover_lifecycle
        .should_destroy(scheduled_generation, window.is_visible().unwrap_or(false))
    {
        state.popover_lifecycle.clear_pending_destroy(scheduled_generation);
        let _ = window.destroy();
    }
}

/// Single entry point for hiding the popover (#54): every hide path funnels here.
fn hide_popover(app: &AppHandle) {
    let window = app.get_webview_window(POPOVER_LABEL);
    if let Some(window) = &window {
        let _ = window.hide();
    }
    let Some(state) = app.try_state::<TrayState>() else {
        return;
    };
    if window.is_none() {
        // No WebView2 to release; still invalidate any stale pending destroy.
        state.popover_lifecycle.on_hide();
        return;
    }
    let lifecycle = state.popover_lifecycle.clone();
    let app_handle = app.clone();
    spawn_popover_destroy_timer(lifecycle, POPOVER_DESTROY_DELAY, move |generation| {
        let main_app = app_handle.clone();
        let _ = app_handle.run_on_main_thread(move || destroy_popover_if_due(&main_app, generation));
    });
}

fn toggle_popover(app: &AppHandle, point: (f64, f64)) {
    if single_instance::is_quitting() {
        return;
    }
    // Readiness gate (#42b): before the daemon handshake lands — or if its token is
    // somehow empty — there is no authenticated popover to show. Fall back to the
    // main window (still on its loading page) instead of rendering a first frame
    // that can only fail its first request with 401.
    let Some(info) = daemon::current_info(app).filter(|info| popover_info_ready(info)) else {
        hide_popover(app);
        show_main(app);
        return;
    };
    let Some((window, created_now)) = ensure_popover(app, &info) else {
        show_main(app);
        return;
    };
    if window.is_visible().unwrap_or(false) {
        hide_popover(app);
        return;
    }
    if let Some(state) = app.try_state::<TrayState>() {
        if let Ok(mut slot) = state.anchor.lock() {
            *slot = Some(point);
        }
    }
    // Reopen (or a rotated token) navigates once to the current token URL before
    // showing, so a restarted daemon never leaves a stale console; a just-created
    // popover already loading that exact URL is left alone (see
    // `popover_needs_navigation`).
    if popover_needs_navigation(created_now, window_url_token_matches(&window, &info)) {
        if let Ok(url) = info.popover_url().parse() {
            let _ = window.navigate(url);
        }
    }
    position_popover(&window, point);
    // Showing invalidates every pending destroy timer from earlier hides,
    // so a stale 60s timer can never destroy the reopened popover (#54).
    if let Some(state) = app.try_state::<TrayState>() {
        state.popover_lifecycle.on_show();
    }
    let _ = window.show();
    let _ = window.set_focus();
}

/// Anchor above the tray icon, then clamp into that monitor's work area. All math is in physical
/// pixels, so a Windows 150% DPI monitor uses its real 360×520 * 1.5 surface instead of drifting.
fn position_popover(window: &WebviewWindow, point: (f64, f64)) {
    let scale = window.scale_factor().unwrap_or(1.0);
    let (width, height) = window
        .outer_size()
        .ok()
        .filter(|size| size.width > 0 && size.height > 0)
        .map(|size| (size.width, size.height))
        .unwrap_or_else(|| {
            (
                (POPOVER_WIDTH * scale).round() as u32,
                (POPOVER_HEIGHT * scale).round() as u32,
            )
        });
    let monitor = monitor_at(window, point).or_else(|| window.current_monitor().ok().flatten());
    let Some(monitor) = monitor else {
        return;
    };
    let work = monitor.work_area();
    let (x, y) = clamp_popover(
        point.0.round() as i64,
        point.1.round() as i64,
        work.position.x as i64,
        work.position.y as i64,
        work.size.width as i64,
        work.size.height as i64,
        width as i64,
        height as i64,
        POPOVER_MARGIN,
    );
    let _ = window.set_position(PhysicalPosition::new(x as i32, y as i32));
}

fn monitor_at(window: &WebviewWindow, point: (f64, f64)) -> Option<tauri::Monitor> {
    window.available_monitors().ok()?.into_iter().find(|monitor| {
        let position = monitor.position();
        let size = monitor.size();
        point.0 >= position.x as f64
            && point.0 < (position.x as f64 + size.width as f64)
            && point.1 >= position.y as f64
            && point.1 < (position.y as f64 + size.height as f64)
    })
}

/// Pure placement helper so multi-monitor / DPI edge cases are unit-testable without a window.
#[allow(clippy::too_many_arguments)]
fn clamp_popover(
    click_x: i64,
    click_y: i64,
    work_x: i64,
    work_y: i64,
    work_w: i64,
    work_h: i64,
    width: i64,
    height: i64,
    margin: i64,
) -> (i64, i64) {
    let min_x = work_x;
    let min_y = work_y;
    let max_x = (work_x + work_w - width).max(min_x);
    let max_y = (work_y + work_h - height).max(min_y);
    let desired_x = click_x - width / 2;
    let mut desired_y = click_y - height - margin;
    if desired_y < min_y {
        // Taskbar on top (or a screen edge): fall back to placing it under the tray icon.
        desired_y = click_y + margin;
    }
    (desired_x.clamp(min_x, max_x), desired_y.clamp(min_y, max_y))
}

fn open_in_browser(app: &AppHandle) {
    if single_instance::is_quitting() {
        return;
    }
    let Some(info) = daemon::current_info(app) else {
        return;
    };
    let url = info.console_url();
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let _ = Command::new("cmd")
            .args(["/C", "start", "", &url])
            .creation_flags(daemon::CREATE_NO_WINDOW)
            .spawn();
    }
    #[cfg(target_os = "linux")]
    {
        let _ = Command::new("xdg-open").arg(&url).spawn();
    }
    #[cfg(target_os = "macos")]
    {
        let _ = Command::new("open").arg(&url).spawn();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn configured_popover_is_lazy_and_matches_its_logical_size() {
        let config: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let popover = config["app"]["windows"].as_array().unwrap().iter()
            .find(|window| window["label"].as_str() == Some(POPOVER_LABEL)).unwrap();
        assert_eq!(popover["create"].as_bool(), Some(false));
        assert_eq!(popover["width"].as_f64(), Some(POPOVER_WIDTH));
        // #31 — 520px was a fixed floor that left ~220px of dead space under the footer; the window
        // now starts at its idle height and is resized to the measured content height at runtime.
        assert_eq!(popover["height"].as_f64(), Some(POPOVER_HEIGHT));
        assert_eq!((POPOVER_WIDTH, POPOVER_HEIGHT), (360.0, 300.0));
    }

    #[test]
    fn content_height_payload_deserializes_as_a_logical_size() {
        // The tray page sends exactly this JSON through Tauri's `plugin:window|set_size` command.
        let size: tauri::Size = serde_json::from_value(serde_json::json!({
            "Logical": { "width": POPOVER_WIDTH, "height": 382.0 }
        }))
        .unwrap();
        let logical = size.to_logical::<f64>(1.0);
        assert_eq!((logical.width, logical.height), (360.0, 382.0));
    }

    #[test]
    fn popover_actions_require_an_exact_query_pair() {
        let info = test_daemon_info();
        let base = info.popover_url();
        for action in ["open-console", "quit"] {
            let url = Url::parse(&format!("{base}&trayAction={action}")).unwrap();
            assert!(popover_action(&url, &info).is_some());
        }
        for query in ["view=trayAction%3Dquit", "trayAction=quit-now", "other=quit", "trayAction="] {
            let url = Url::parse(&format!("{base}&{query}")).unwrap();
            assert!(popover_action(&url, &info).is_none());
        }
    }

    fn test_daemon_info() -> DaemonInfo {
        DaemonInfo {
            host: "127.0.0.1".into(),
            port: 3426,
            ui_token: "current-token".into(),
            mcp_url: "http://127.0.0.1:3426/mcp".into(),
        }
    }

    #[test]
    fn popover_actions_reject_unauthenticated_navigation() {
        let info = test_daemon_info();
        for url in [
            "http://127.0.0.1:3426/?view=tray-popover&trayAction=quit",
            "http://127.0.0.1:3426/?view=tray-popover&uiToken=old-token&trayAction=open-console",
            "http://127.0.0.1:3426/?uiToken=current-token&trayAction=quit",
            "http://127.0.0.1:3426/?view=console&uiToken=current-token&trayAction=quit",
            "http://127.0.0.1:3426/api/?view=tray-popover&uiToken=current-token&trayAction=quit",
            "http://127.0.0.1:3427/?view=tray-popover&uiToken=current-token&trayAction=quit",
            "http://127.0.0.1:3426/?view=tray-popover&uiToken=current-token&uiToken=old-token&trayAction=quit",
        ] {
            let url = Url::parse(url).unwrap();
            assert!(!targets_current_popover(&url, &info), "{url}");
            assert!(popover_action(&url, &info).is_none(), "{url}");
        }
        assert!(targets_current_popover(&Url::parse(&info.popover_url()).unwrap(), &info));
    }

    #[test]
    fn popover_sits_above_a_bottom_taskbar_tray_icon() {
        // 1920×1080 at 150% DPI: the tray icon is at the bottom-right of the 1080p work area.
        let (x, y) = clamp_popover(1900, 1040, 0, 0, 1920, 1040, 480, 660, 8);
        assert_eq!(y, 1040 - 660 - 8);
        assert!(x <= 1920 - 480, "x must stay inside the work area: {x}");
        assert!(x >= 0, "x must not leak to a negative coordinate: {x}");
    }

    #[test]
    fn popover_clamps_to_a_secondary_monitor_with_negative_origin() {
        let (x, y) = clamp_popover(-1930, 1000, -1920, 0, 1920, 1040, 480, 660, 8);
        assert!(x >= -1920, "left edge clamped: {x}");
        assert!(x + 480 <= 0, "right edge stays on the secondary monitor: {x}");
        assert!(y >= 0 && y + 660 <= 1040, "vertical clamp: {y}");
    }

    #[test]
    fn popover_flips_below_a_top_taskbar_and_never_overflows() {
        // Work area starts at y=80 because the taskbar is docked at the top.
        let (x, y) = clamp_popover(400, 40, 0, 80, 1280, 720, 480, 660, 8);
        assert_eq!(y, 80);
        assert_eq!(x, 160);
    }

    #[test]
    fn oversized_popover_pins_to_the_work_area_origin() {
        assert_eq!(clamp_popover(500, 500, 0, 0, 300, 300, 480, 600, 8), (0, 0));
    }

    #[test]
    fn first_open_skips_the_redundant_second_navigation() {
        // #42b cold start: the builder already navigates to the token URL at
        // creation, so a matching just-created popover must not be navigated
        // again in the same tick (that double navigation tore down the first
        // load and its first frame 401'd). Reopens always navigate once.
        assert!(!popover_needs_navigation(true, true));
        assert!(popover_needs_navigation(true, false));
        assert!(popover_needs_navigation(false, true));
        assert!(popover_needs_navigation(false, false));
    }

    #[test]
    fn popover_readiness_requires_the_actual_token() {
        let mut info = test_daemon_info();
        assert!(popover_info_ready(&info));
        info.ui_token = String::new();
        assert!(!popover_info_ready(&info), "empty token must gate the popover shut");
        // ...and an empty token can never count as a URL match or a nav target.
        let url = Url::parse("http://127.0.0.1:3426/?view=tray-popover&uiToken=").unwrap();
        assert!(!url_token_matches(&url, &info));
    }

    #[test]
    fn rotated_token_makes_the_open_popover_url_stale() {
        // Repeat-open after a daemon restart: the hidden popover still carries the
        // old token, so the match fails and toggle re-navigates with the new one.
        let mut rotated = test_daemon_info();
        rotated.ui_token = "rotated-token".into();
        let stale_url = Url::parse(&test_daemon_info().popover_url()).unwrap();
        assert!(!url_token_matches(&stale_url, &rotated));
        assert!(popover_needs_navigation(false, url_token_matches(&stale_url, &rotated)));
        let fresh_url = Url::parse(&rotated.popover_url()).unwrap();
        assert!(url_token_matches(&fresh_url, &rotated));
    }

    #[test]
    fn hide_schedules_generation_that_may_destroy_when_still_hidden() {
        assert_eq!(POPOVER_DESTROY_DELAY_SECS, 60);
        assert_eq!(POPOVER_DESTROY_DELAY, Duration::from_secs(60));
        let lifecycle = PopoverLifecycle::new();
        let (generation, scheduled) = lifecycle.on_hide();
        assert!(scheduled);
        assert_ne!(generation, 0);
        assert!(lifecycle.should_destroy(generation, false));
        // A popover the OS still reports visible must never be destroyed.
        assert!(!lifecycle.should_destroy(generation, true));
        // Generation 0 is never a valid scheduled destroy.
        assert!(!lifecycle.should_destroy(0, false));
    }

    #[test]
    fn duplicate_hide_dedupes_the_pending_destroy() {
        // Blur events commonly follow our own hide(); the second hide must
        // return the same pending generation without arming another timer.
        let lifecycle = PopoverLifecycle::new();
        let (first_generation, first_scheduled) = lifecycle.on_hide();
        let (second_generation, second_scheduled) = lifecycle.on_hide();
        assert!(first_scheduled);
        assert_eq!(second_generation, first_generation);
        assert!(!second_scheduled);
        assert!(lifecycle.should_destroy(first_generation, false));
    }

    #[test]
    fn show_before_deadline_invalidates_the_pending_destroy() {
        let lifecycle = PopoverLifecycle::new();
        let (hide_generation, _) = lifecycle.on_hide();
        let show_generation = lifecycle.on_show();
        assert_ne!(show_generation, hide_generation);
        assert!(!lifecycle.should_destroy(hide_generation, false), "show must revoke the destroy");
    }

    #[test]
    fn hide_show_hide_only_the_latest_generation_may_destroy() {
        let lifecycle = PopoverLifecycle::new();
        let (first_generation, _) = lifecycle.on_hide();
        lifecycle.on_show();
        let (second_generation, scheduled) = lifecycle.on_hide();
        assert!(scheduled);
        assert!(second_generation > first_generation);
        assert!(!lifecycle.should_destroy(first_generation, false));
        assert!(lifecycle.should_destroy(second_generation, false));
    }

    fn spawn_timed(
        lifecycle: &Arc<PopoverLifecycle>,
        sender: std::sync::mpsc::Sender<(u64, bool)>,
    ) -> (u64, bool) {
        let due_lifecycle = lifecycle.clone();
        spawn_popover_destroy_timer(lifecycle.clone(), Duration::from_millis(30), move |gen| {
            let _ = sender.send((gen, due_lifecycle.should_destroy(gen, false)));
        })
    }

    #[test]
    fn timed_schedule_destroys_when_still_hidden_after_short_delay() {
        let lifecycle = Arc::new(PopoverLifecycle::new());
        let (sender, receiver) = std::sync::mpsc::channel();
        let (generation, scheduled) = spawn_timed(&lifecycle, sender);
        assert!(scheduled);
        assert_eq!(receiver.recv_timeout(Duration::from_secs(2)).unwrap(), (generation, true));
        assert!(lifecycle.should_destroy(generation, false));
    }

    #[test]
    fn timed_schedule_show_before_deadline_prevents_destroy() {
        let lifecycle = Arc::new(PopoverLifecycle::new());
        let (sender, receiver) = std::sync::mpsc::channel();
        let (generation, scheduled) = spawn_timed(&lifecycle, sender);
        assert!(scheduled);
        lifecycle.on_show(); // reopen inside the window: the armed timer must go stale
        assert_eq!(receiver.recv_timeout(Duration::from_secs(2)).unwrap(), (generation, false));
        assert!(!lifecycle.should_destroy(generation, false));
    }

    #[test]
    fn timed_hide_show_hide_only_the_latest_timer_fires() {
        let lifecycle = Arc::new(PopoverLifecycle::new());
        let (sender, receiver) = std::sync::mpsc::channel();
        let (first_generation, first_scheduled) = spawn_timed(&lifecycle, sender.clone());
        assert!(first_scheduled);
        lifecycle.on_show();
        let (second_generation, second_scheduled) = spawn_timed(&lifecycle, sender);
        assert!(second_scheduled && second_generation > first_generation);
        let mut outcomes = vec![
            receiver.recv_timeout(Duration::from_secs(2)).unwrap(),
            receiver.recv_timeout(Duration::from_secs(2)).unwrap(),
        ];
        outcomes.sort_by_key(|(generation, _)| *generation);
        assert_eq!(outcomes, vec![(first_generation, false), (second_generation, true)]);
    }
}
