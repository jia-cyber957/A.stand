// Pool A #55: extracted verbatim from `main.rs` — behaviour, DPI layout and unit tests unchanged.

/// Native 8-direction resize for the borderless main window (#42b).
///
/// The window is created with `decorations: false`, so Windows draws no sizing
/// frame and the web view owns every edge pixel. Eight invisible child windows
/// hug the client-area edges/corners instead: a press on one replays exactly the
/// sequence tao itself uses for `ResizeDragWindow` — `ReleaseCapture()` plus a
/// posted `WM_NCLBUTTONDOWN` carrying the `HT*` hit code and the screen cursor
/// point to the top-level window — and the OS move/size loop then does the drag,
/// honoring tao's min/max constraints. Bands hide while maximized or
/// fullscreen; the 38px drag titlebar and its buttons are untouched because the
/// bands only occupy the outermost logical 6px (corners 12px).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ResizeDir {
    West,
    East,
    North,
    South,
    NorthWest,
    NorthEast,
    SouthWest,
    SouthEast,
}

impl ResizeDir {
    /// Creation order = z-order: edges first, corners last (topmost).
    pub const ALL: [ResizeDir; 8] = [
        ResizeDir::West,
        ResizeDir::East,
        ResizeDir::North,
        ResizeDir::South,
        ResizeDir::NorthWest,
        ResizeDir::NorthEast,
        ResizeDir::SouthWest,
        ResizeDir::SouthEast,
    ];

    /// Standard `HT*` codes, identical to the values tao posts on Windows.
    pub fn ht_code(self) -> u32 {
        match self {
            ResizeDir::West => 10,       // HTLEFT
            ResizeDir::East => 11,       // HTRIGHT
            ResizeDir::North => 12,      // HTTOP
            ResizeDir::NorthWest => 13,  // HTTOPLEFT
            ResizeDir::NorthEast => 14,  // HTTOPRIGHT
            ResizeDir::South => 15,      // HTBOTTOM
            ResizeDir::SouthWest => 16,  // HTBOTTOMLEFT
            ResizeDir::SouthEast => 17,  // HTBOTTOMRIGHT
        }
    }

    /// `IDC_*` size-cursor resource ids (MAKEINTRESOURCE values).
    pub fn cursor_id(self) -> u16 {
        match self {
            ResizeDir::NorthWest | ResizeDir::SouthEast => 32642, // IDC_SIZENWSE
            ResizeDir::NorthEast | ResizeDir::SouthWest => 32643, // IDC_SIZENESW
            ResizeDir::West | ResizeDir::East => 32644,           // IDC_SIZEWE
            ResizeDir::North | ResizeDir::South => 32645,         // IDC_SIZENS
        }
    }
}

/// Logical thickness of an edge band / corner hot zone (scaled by DPI at layout).
const EDGE_LOGICAL: f64 = 6.0;
const CORNER_LOGICAL: f64 = 12.0;

/// Resize bands exist only in the normal window state: dragging the frame of a
/// maximized or fullscreen window is meaningless and must never fight the OS.
fn resize_enabled(maximized: bool, fullscreen: bool) -> bool {
    !maximized && !fullscreen
}

fn band_thickness(scale: f64) -> (i32, i32) {
    let scale = if scale > 0.0 { scale } else { 1.0 };
    (
        ((EDGE_LOGICAL * scale).round() as i32).max(3),
        ((CORNER_LOGICAL * scale).round() as i32).max(6),
    )
}

/// Which band owns a client-area point. Corners win over edges (they are the
/// topmost windows and the larger hot zone); the interior is client area.
/// Pure spec of the on-screen bands: production lays out via `band_rects`,
/// tests pin the two to agree (see `band_rects_cover_all_edges_inside_the_client`).
#[allow(dead_code)]
fn band_at(x: i32, y: i32, width: i32, height: i32, edge: i32, corner: i32) -> Option<ResizeDir> {
    if width <= 0 || height <= 0 {
        return None;
    }
    let in_left_corner = x < corner;
    let in_right_corner = x >= width - corner;
    let in_top_corner = y < corner;
    let in_bottom_corner = y >= height - corner;
    if in_left_corner && in_top_corner {
        Some(ResizeDir::NorthWest)
    } else if in_right_corner && in_top_corner {
        Some(ResizeDir::NorthEast)
    } else if in_left_corner && in_bottom_corner {
        Some(ResizeDir::SouthWest)
    } else if in_right_corner && in_bottom_corner {
        Some(ResizeDir::SouthEast)
    } else if x < edge {
        Some(ResizeDir::West)
    } else if x >= width - edge {
        Some(ResizeDir::East)
    } else if y < edge {
        Some(ResizeDir::North)
    } else if y >= height - edge {
        Some(ResizeDir::South)
    } else {
        None
    }
}

/// `(dir, x, y, w, h)` for every band, in `ResizeDir::ALL` creation order.
fn band_rects(
    width: i32,
    height: i32,
    edge: i32,
    corner: i32,
) -> Vec<(ResizeDir, i32, i32, i32, i32)> {
    if width <= 0 || height <= 0 {
        return Vec::new();
    }
    let rect = |dir: ResizeDir| -> (ResizeDir, i32, i32, i32, i32) {
        match dir {
            ResizeDir::West => (dir, 0, 0, edge, height),
            ResizeDir::East => (dir, width - edge, 0, edge, height),
            ResizeDir::North => (dir, 0, 0, width, edge),
            ResizeDir::South => (dir, 0, height - edge, width, edge),
            ResizeDir::NorthWest => (dir, 0, 0, corner, corner),
            ResizeDir::NorthEast => (dir, width - corner, 0, corner, corner),
            ResizeDir::SouthWest => (dir, 0, height - corner, corner, corner),
            ResizeDir::SouthEast => (dir, width - corner, height - corner, corner, corner),
        }
    };
    ResizeDir::ALL.iter().map(|&dir| rect(dir)).collect()
}

#[cfg(windows)]
pub fn install(app: &tauri::AppHandle) {
    imp::install(app);
}

#[cfg(windows)]
pub fn refresh(app: &tauri::AppHandle) {
    imp::refresh(app);
}

#[cfg(not(windows))]
pub fn install(_app: &tauri::AppHandle) {}

#[cfg(not(windows))]
pub fn refresh(_app: &tauri::AppHandle) {}

#[cfg(windows)]
mod imp {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Mutex, OnceLock};
    use tauri::Manager;
    use windows_sys::core::PCWSTR;
    use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
    use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::ReleaseCapture;
    use windows_sys::Win32::UI::WindowsAndMessaging::*;

    /// (direction, band HWND address) in creation order.
    static BANDS: Mutex<Vec<(ResizeDir, usize)>> = Mutex::new(Vec::new());
    static TOP_HWND: AtomicUsize = AtomicUsize::new(0);
    /// Last applied `(client_w, client_h, edge, corner, enabled)`; skips churn.
    static LAST_LAYOUT: Mutex<Option<(i32, i32, i32, i32, bool)>> = Mutex::new(None);
    static CLASS_NAME: OnceLock<usize> = OnceLock::new();
    const CLASS_TEXT: &str = "AStandResizeBand42b";

    fn class_name() -> PCWSTR {
        let addr = *CLASS_NAME.get_or_init(|| {
            let mut wide: Vec<u16> = CLASS_TEXT.encode_utf16().collect();
            wide.push(0);
            Box::leak(wide.into_boxed_slice()).as_ptr() as usize
        });
        addr as PCWSTR
    }

    fn dir_of(hwnd: HWND) -> Option<ResizeDir> {
        let stored = unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) };
        if stored <= 0 {
            return None;
        }
        ResizeDir::ALL.get((stored - 1) as usize).copied()
    }

    /// Mirror of tao's `handle_os_dragging` for the resize variant: free the
    /// mouse capture from this band, then post the non-client press (with the
    /// screen-space cursor point) to the top-level window so DefWindowProc
    /// enters its modal sizing loop for our edge/corner.
    fn begin_native_resize(dir: ResizeDir) {
        let top = TOP_HWND.load(Ordering::SeqCst);
        if top == 0 {
            return;
        }
        let mut point = POINT { x: 0, y: 0 };
        unsafe {
            let _ = ReleaseCapture();
            if GetCursorPos(&mut point) == 0 {
                return;
            }
            let lparam = (((point.y as i32 & 0xFFFF) << 16) | (point.x as i32 & 0xFFFF)) as LPARAM;
            let _ = PostMessageW(
                top as HWND,
                WM_NCLBUTTONDOWN,
                dir.ht_code() as WPARAM,
                lparam,
            );
        }
    }

    unsafe extern "system" fn band_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        match msg {
            WM_SETCURSOR => {
                if let Some(dir) = dir_of(hwnd) {
                    let cursor = LoadCursorW(
                        std::ptr::null_mut(),
                        (dir.cursor_id() as usize) as PCWSTR,
                    );
                    if !cursor.is_null() {
                        let _ = SetCursor(cursor);
                    }
                    return 1;
                }
                DefWindowProcW(hwnd, msg, wparam, lparam)
            }
            WM_LBUTTONDOWN => {
                if let Some(dir) = dir_of(hwnd) {
                    begin_native_resize(dir);
                }
                0
            }
            WM_ERASEBKGND => 1,
            WM_PAINT => 0,
            _ => DefWindowProcW(hwnd, msg, wparam, lparam),
        }
    }

    pub fn install(app: &tauri::AppHandle) {
        let Some(window) = app.get_webview_window("main") else {
            return;
        };
        let Ok(top) = window.hwnd() else {
            return;
        };
        TOP_HWND.store(top.0 as usize, Ordering::SeqCst);
        {
            let bands = BANDS.lock().unwrap_or_else(|err| err.into_inner());
            if !bands.is_empty() {
                drop(bands);
                refresh(app);
                return;
            }
        }
        unsafe {
            let instance = GetModuleHandleW(std::ptr::null());
            let class = WNDCLASSW {
                style: 0,
                lpfnWndProc: Some(band_proc),
                cbClsExtra: 0,
                cbWndExtra: 0,
                hInstance: instance,
                hIcon: std::ptr::null_mut(),
                hCursor: std::ptr::null_mut(),
                hbrBackground: std::ptr::null_mut(),
                lpszMenuName: std::ptr::null(),
                lpszClassName: class_name(),
            };
            let _ = RegisterClassW(&class);
            let band_style = WS_CHILD | WS_VISIBLE;
            let mut created: Vec<(ResizeDir, usize)> = Vec::with_capacity(8);
            for (index, dir) in ResizeDir::ALL.iter().enumerate() {
                let hwnd = CreateWindowExW(
                    WS_EX_NOACTIVATE,
                    class_name(),
                    std::ptr::null(),
                    band_style,
                    0,
                    0,
                    0,
                    0,
                    top.0,
                    std::ptr::null_mut(),
                    instance,
                    std::ptr::null(),
                );
                if hwnd.is_null() {
                    continue;
                }
                let _ = SetWindowLongPtrW(hwnd, GWLP_USERDATA, (index + 1) as isize);
                created.push((*dir, hwnd as usize));
            }
            *BANDS.lock().unwrap_or_else(|err| err.into_inner()) = created;
        }
        refresh(app);
    }

    pub fn refresh(app: &tauri::AppHandle) {
        let bands = BANDS
            .lock()
            .unwrap_or_else(|err| err.into_inner())
            .clone();
        if bands.is_empty() {
            return;
        }
        let Some(window) = app.get_webview_window("main") else {
            return;
        };
        let enabled = resize_enabled(
            window.is_maximized().unwrap_or(false),
            window.is_fullscreen().unwrap_or(false),
        );
        let top_addr = TOP_HWND.load(Ordering::SeqCst);
        if top_addr == 0 {
            return;
        }
        let scale = window.scale_factor().unwrap_or(1.0);
        let (edge, corner) = band_thickness(scale);
        let (client_w, client_h) = unsafe {
            let top = top_addr as HWND;
            let mut rect = RECT { left: 0, top: 0, right: 0, bottom: 0 };
            if GetClientRect(top, &mut rect) == 0 {
                return;
            }
            (rect.right - rect.left, rect.bottom - rect.top)
        };
        {
            let mut last = LAST_LAYOUT.lock().unwrap_or_else(|err| err.into_inner());
            let key = (client_w, client_h, edge, corner, enabled);
            if *last == Some(key) {
                return;
            }
            *last = Some(key);
        }
        let rects = band_rects(client_w, client_h, edge, corner);
        for (dir, hwnd_addr) in &bands {
            let hwnd = *hwnd_addr as HWND;
            unsafe {
                if enabled {
                    if let Some(rect) = rects.iter().find(|(candidate, ..)| candidate == dir) {
                        let _ = SetWindowPos(
                            hwnd,
                            std::ptr::null_mut(),
                            rect.1,
                            rect.2,
                            rect.3,
                            rect.4,
                            SWP_NOACTIVATE | SWP_NOZORDER,
                        );
                    }
                    let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
                } else {
                    let _ = ShowWindow(hwnd, SW_HIDE);
                }
            }
        }
        let _ = scale;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn all_eight_directions_have_distinct_hit_codes_in_ht_range() {
        let mut codes: Vec<u32> = ResizeDir::ALL.iter().map(|d| d.ht_code()).collect();
        codes.sort_unstable();
        codes.dedup();
        assert_eq!(codes.len(), 8);
        assert!(codes.iter().all(|&c| (10..=17).contains(&c)), "{codes:?}");
    }

    #[test]
    fn band_at_resolves_edges_corners_and_interior() {
        // 800x600 client, 6px edges, 12px corners.
        let at = |x, y| band_at(x, y, 800, 600, 6, 12);
        assert_eq!(at(0, 300), Some(ResizeDir::West));
        assert_eq!(at(799, 300), Some(ResizeDir::East));
        assert_eq!(at(400, 0), Some(ResizeDir::North));
        assert_eq!(at(400, 599), Some(ResizeDir::South));
        assert_eq!(at(0, 0), Some(ResizeDir::NorthWest));
        assert_eq!(at(799, 0), Some(ResizeDir::NorthEast));
        assert_eq!(at(0, 599), Some(ResizeDir::SouthWest));
        assert_eq!(at(799, 599), Some(ResizeDir::SouthEast));
        // Just inside the hot zones is ordinary client area (no dead strip
        // wider than the band swallows titlebar buttons or page controls).
        assert_eq!(at(6, 300), None);
        assert_eq!(at(400, 6), None);
        assert_eq!(at(12, 12), None);
        assert_eq!(at(400, 300), None);
        // Corner hot zones beat the thinner edge strips where they overlap.
        assert_eq!(at(3, 3), Some(ResizeDir::NorthWest));
        assert_eq!(at(797, 3), Some(ResizeDir::NorthEast));
    }

    #[test]
    fn band_at_degenerates_safely_on_tiny_or_empty_clients() {
        assert_eq!(band_at(0, 0, 0, 0, 6, 12), None);
        assert_eq!(band_at(2, 2, 10, 10, 6, 12), Some(ResizeDir::NorthWest));
        assert!(band_rects(0, 0, 6, 12).is_empty());
    }

    #[test]
    fn band_rects_cover_all_edges_inside_the_client() {
        let rects = band_rects(800, 600, 6, 12);
        assert_eq!(rects.len(), 8);
        for (dir, x, y, w, h) in &rects {
            assert!(*x >= 0 && *y >= 0 && *x + *w <= 800 && *y + *h <= 600, "{dir:?} escapes");
            assert!(*w > 0 && *h > 0, "{dir:?} is degenerate");
        }
        // Every rect's center resolves back to its own direction (edge centers
        // sit mid-run, clear of the corner hot zones that overlap their ends).
        for (dir, x, y, w, h) in &rects {
            let (cx, cy) = (x + w / 2, y + h / 2);
            assert_eq!(band_at(cx, cy, 800, 600, 6, 12), Some(*dir), "{dir:?}");
        }
    }

    #[test]
    fn bands_disable_in_maximized_and_fullscreen_states() {
        assert!(resize_enabled(false, false));
        assert!(!resize_enabled(true, false));
        assert!(!resize_enabled(false, true));
        assert!(!resize_enabled(true, true));
    }

    #[test]
    fn band_thickness_scales_with_dpi_and_never_vanishes() {
        assert_eq!(band_thickness(1.0), (6, 12));
        assert_eq!(band_thickness(1.5), (9, 18));
        assert_eq!(band_thickness(2.0), (12, 24));
        assert_eq!(band_thickness(0.0), (6, 12), "bogus scale falls back to 100%");
    }

    #[test]
    fn opposite_corners_share_a_cursor_edges_share_theirs() {
        assert_eq!(ResizeDir::NorthWest.cursor_id(), ResizeDir::SouthEast.cursor_id());
        assert_eq!(ResizeDir::NorthEast.cursor_id(), ResizeDir::SouthWest.cursor_id());
        assert_eq!(ResizeDir::West.cursor_id(), ResizeDir::East.cursor_id());
        assert_eq!(ResizeDir::North.cursor_id(), ResizeDir::South.cursor_id());
        let mut ids: Vec<u16> = ResizeDir::ALL.iter().map(|d| d.cursor_id()).collect();
        ids.sort_unstable();
        ids.dedup();
        assert_eq!(ids.len(), 4);
    }
}
