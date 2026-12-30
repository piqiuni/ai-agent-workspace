use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::thread::{self, ThreadId};
use std::time::Duration;
use tauri::{
    AppHandle, Emitter, Manager, Monitor, PhysicalPosition, PhysicalSize, Position, Runtime, Size,
    State, WebviewWindow, Window, window::Color,
};
use tauri_plugin_window_state::StateFlags;

pub const MAIN_WINDOW_LABEL: &str = "main";
pub const QUICK_COMPOSE_WINDOW_LABEL: &str = "quick-compose";
pub const MAXIMIZED_EVENT_NAME: &str = "window-maximized-changed";
pub const MAIN_WINDOW_STATE_FILE_NAME: &str = "main-window-state.json";
pub const DEFAULT_MAIN_LOGICAL_WIDTH: f64 = 1440.0;
pub const DEFAULT_MAIN_LOGICAL_HEIGHT: f64 = 900.0;
pub const MIN_MAIN_LOGICAL_WIDTH: f64 = 1024.0;
pub const MIN_MAIN_LOGICAL_HEIGHT: f64 = 680.0;
const MAIN_WINDOW_PERSIST_DEBOUNCE: Duration = Duration::from_millis(250);
const MIN_VALID_CAPTURED_LOGICAL_DIM: f64 = 100.0;
const SAME_MONITOR_EDGE_TOLERANCE_PX: i32 = 16;

/// Explicit dark shell background matching `web/index.html` boot color so
/// WebView2 never flashes an unpainted black frame before first paint.
pub const SHELL_BACKGROUND_RGBA: (u8, u8, u8, u8) = (0x14, 0x14, 0x16, 0xff);

/// Window style bits required on Windows for frameless Snap Layout and edge resize.
pub const WINDOWS_FRAMELESS_SNAP_STYLE_MASK: isize = 0x0004_0000 | 0x0002_0000 | 0x0001_0000;

static MAIN_UI_THREAD_ID: OnceLock<ThreadId> = OnceLock::new();

fn default_main_logical_width() -> f64 { DEFAULT_MAIN_LOGICAL_WIDTH }
fn default_main_logical_height() -> f64 { DEFAULT_MAIN_LOGICAL_HEIGHT }

fn sanitize_scale_factor(scale_factor: f64) -> f64 {
    if scale_factor.is_finite() && scale_factor > 0.0 { scale_factor } else { 1.0 }
}

fn sanitize_logical_dim(value: f64, fallback: f64, min_dim: f64) -> f64 {
    if value.is_finite() && value >= MIN_VALID_CAPTURED_LOGICAL_DIM { value.max(min_dim) } else { fallback }
}

/// DPI-aware, monitor-aware persisted state for the `"main"` window.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MainWindowPersistedState {
    #[serde(default = "default_main_logical_width")]
    pub logical_width: f64,
    #[serde(default = "default_main_logical_height")]
    pub logical_height: f64,
    #[serde(default)] pub normal_x: Option<i32>,
    #[serde(default)] pub normal_y: Option<i32>,
    #[serde(default)] pub monitor_x: Option<i32>,
    #[serde(default)] pub monitor_y: Option<i32>,
    #[serde(default)] pub monitor_name: Option<String>,
    #[serde(default)] pub maximized: bool,
    #[serde(default)] pub fullscreen: bool,
}

impl Default for MainWindowPersistedState {
    fn default() -> Self {
        Self {
            logical_width: DEFAULT_MAIN_LOGICAL_WIDTH, logical_height: DEFAULT_MAIN_LOGICAL_HEIGHT,
            normal_x: None, normal_y: None, monitor_x: None, monitor_y: None,
            monitor_name: None, maximized: false, fullscreen: false,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct MonitorGeometry {
    pub name: Option<String>,
    pub origin_x: i32, pub origin_y: i32, pub full_width: u32, pub full_height: u32,
    pub work_x: i32, pub work_y: i32, pub work_width: u32, pub work_height: u32,
    pub scale_factor: f64, pub is_primary: bool,
}

impl MonitorGeometry {
    fn from_tauri(monitor: &Monitor, primary: Option<&Monitor>) -> Self {
        let (pos, size, wa) = (monitor.position(), monitor.size(), monitor.work_area());
        let is_primary = primary.is_some_and(|p| p.position() == pos && p.size() == size && p.name() == monitor.name());
        Self {
            name: monitor.name().cloned(),
            origin_x: pos.x, origin_y: pos.y, full_width: size.width, full_height: size.height,
            work_x: wa.position.x, work_y: wa.position.y, work_width: wa.size.width, work_height: wa.size.height,
            scale_factor: sanitize_scale_factor(monitor.scale_factor()), is_primary,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ResolvedWindowPlacement {
    pub monitor_index: usize, pub physical_x: i32, pub physical_y: i32,
    pub physical_width: u32, pub physical_height: u32, pub maximized: bool, pub fullscreen: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct WindowGeometrySnapshot {
    pub visible: bool, pub minimized: bool, pub maximized: bool, pub fullscreen: bool,
    pub monitor: Option<(i32, i32, Option<String>)>,
    pub normal_size: Option<(f64, f64)>, pub normal_pos: Option<(i32, i32)>,
}

#[derive(Default)]
struct MainWindowStateInner {
    state: MainWindowPersistedState,
    loaded: bool,
    dirty: bool,
}

pub struct MainWindowStateManager {
    inner: Mutex<MainWindowStateInner>,
    write_lock: Mutex<()>,
    is_restoring: AtomicBool,
    persist_seq: AtomicU64,
}

impl Default for MainWindowStateManager {
    fn default() -> Self {
        Self {
            inner: Mutex::new(MainWindowStateInner::default()),
            write_lock: Mutex::new(()),
            is_restoring: AtomicBool::new(false),
            persist_seq: AtomicU64::new(0),
        }
    }
}

struct RestoreGuard<'a>(&'a AtomicBool);
impl Drop for RestoreGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

impl MainWindowStateManager {
    fn load_if_needed(app: &AppHandle, guard: &mut MainWindowStateInner) {
        if !guard.loaded {
            if let Some(path) = main_window_state_path(app) {
                guard.state = load_main_window_state_from_path(&path).unwrap_or_default();
            }
            guard.loaded = true;
            guard.dirty = false;
        }
    }

    pub fn ensure_loaded(&self, app: &AppHandle) -> MainWindowPersistedState {
        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        Self::load_if_needed(app, &mut guard);
        guard.state.clone()
    }

    pub fn is_restoring(&self) -> bool { self.is_restoring.load(Ordering::SeqCst) }

    fn apply_snapshot(&self, app: &AppHandle, snapshot: &WindowGeometrySnapshot) -> bool {
        if self.is_restoring() { return false; }
        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        Self::load_if_needed(app, &mut guard);
        let changed = apply_geometry_snapshot(&mut guard.state, snapshot, false);
        if changed { guard.dirty = true; }
        changed
    }

    fn schedule_persist(&self, app: &AppHandle) {
        let seq = self.persist_seq.fetch_add(1, Ordering::SeqCst) + 1;
        let app = app.clone();
        thread::spawn(move || {
            thread::sleep(MAIN_WINDOW_PERSIST_DEBOUNCE);
            app.state::<MainWindowStateManager>().flush_if_latest(&app, seq);
        });
    }

    fn flush_if_latest(&self, app: &AppHandle, expected_seq: u64) {
        let _io_guard = self.write_lock.lock().unwrap_or_else(|p| p.into_inner());
        if self.persist_seq.load(Ordering::SeqCst) == expected_seq { self.write_snapshot_locked(app); }
    }

    fn flush_now(&self, app: &AppHandle) {
        // Advance sequence first so any in-flight debounced write becomes a no-op.
        self.persist_seq.fetch_add(1, Ordering::SeqCst);
        let _io_guard = self.write_lock.lock().unwrap_or_else(|p| p.into_inner());
        self.write_snapshot_locked(app);
    }

    fn write_snapshot_locked(&self, app: &AppHandle) {
        let snapshot = {
            let guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
            if !guard.loaded || !guard.dirty { return; }
            guard.state.clone()
        };
        let Some(path) = main_window_state_path(app) else { return; };
        match persist_main_window_state_to_path(&path, &snapshot) {
            Ok(()) => {
                let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
                if guard.state == snapshot { guard.dirty = false; }
            }
            Err(error) => log::warn!("Could not persist main window state: {error}"),
        }
    }
}

pub fn main_window_state_path(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_local_data_dir().ok().map(|dir| dir.join(MAIN_WINDOW_STATE_FILE_NAME))
}

pub fn load_main_window_state_from_path(path: &Path) -> Result<MainWindowPersistedState, String> {
    let raw = fs::read_to_string(path).map_err(|error| error.to_string())?;
    let mut state = serde_json::from_str::<MainWindowPersistedState>(&raw)
        .map_err(|error| format!("Main window state is invalid: {error}"))?;
    state.logical_width = sanitize_logical_dim(state.logical_width, DEFAULT_MAIN_LOGICAL_WIDTH, MIN_MAIN_LOGICAL_WIDTH);
    state.logical_height = sanitize_logical_dim(state.logical_height, DEFAULT_MAIN_LOGICAL_HEIGHT, MIN_MAIN_LOGICAL_HEIGHT);
    Ok(state)
}

pub fn persist_main_window_state_to_path(path: &Path, state: &MainWindowPersistedState) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let json = serde_json::to_string_pretty(state).map_err(|error| error.to_string())?;
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, json).map_err(|error| error.to_string())?;
    fs::rename(&tmp, path).map_err(|error| error.to_string())?;
    Ok(())
}

pub fn apply_geometry_snapshot(
    state: &mut MainWindowPersistedState,
    snapshot: &WindowGeometrySnapshot,
    is_restoring: bool,
) -> bool {
    if is_restoring || !snapshot.visible || snapshot.minimized {
        return false;
    }
    let before = state.clone();
    state.maximized = snapshot.maximized;
    state.fullscreen = snapshot.fullscreen;
    if let Some((mx, my, mname)) = &snapshot.monitor {
        state.monitor_x = Some(*mx);
        state.monitor_y = Some(*my);
        state.monitor_name = mname.clone();
    }
    if !snapshot.maximized && !snapshot.fullscreen {
        if let Some((w, h)) = snapshot.normal_size {
            if w.is_finite() && h.is_finite() && w >= MIN_VALID_CAPTURED_LOGICAL_DIM && h >= MIN_VALID_CAPTURED_LOGICAL_DIM {
                state.logical_width = w.max(MIN_MAIN_LOGICAL_WIDTH);
                state.logical_height = h.max(MIN_MAIN_LOGICAL_HEIGHT);
            }
        }
        if let Some((x, y)) = snapshot.normal_pos {
            state.normal_x = Some(x);
            state.normal_y = Some(y);
        }
    }
    *state != before
}

fn point_in_monitor(x: i32, y: i32, m: &MonitorGeometry, tol: i32) -> bool {
    let min_x = m.origin_x.saturating_sub(tol);
    let min_y = m.origin_y.saturating_sub(tol);
    let max_x = m.origin_x.saturating_add(i32::try_from(m.full_width).unwrap_or(i32::MAX)).saturating_add(tol);
    let max_y = m.origin_y.saturating_add(i32::try_from(m.full_height).unwrap_or(i32::MAX)).saturating_add(tol);
    x >= min_x && x < max_x && y >= min_y && y < max_y
}

pub fn resolve_target_monitor_index(state: &MainWindowPersistedState, monitors: &[MonitorGeometry]) -> Option<usize> {
    if monitors.is_empty() { return None; }
    let name = state.monitor_name.as_deref().filter(|n| !n.is_empty());
    let xy = state.monitor_x.zip(state.monitor_y);
    let normal_xy = state.normal_x.zip(state.normal_y);
    xy.zip(name).and_then(|((mx, my), n)| monitors.iter().position(|m| m.origin_x == mx && m.origin_y == my && m.name.as_deref() == Some(n)))
        .or_else(|| xy.and_then(|(mx, my)| monitors.iter().position(|m| m.origin_x == mx && m.origin_y == my)))
        .or_else(|| name.and_then(|n| monitors.iter().position(|m| m.name.as_deref() == Some(n))))
        .or_else(|| normal_xy.and_then(|(nx, ny)| monitors.iter().position(|m| point_in_monitor(nx, ny, m, 0))))
        .or_else(|| Some(monitors.iter().position(|m| m.is_primary).unwrap_or(0)))
}

pub fn resolve_main_window_placement(state: &MainWindowPersistedState, monitors: &[MonitorGeometry]) -> Option<ResolvedWindowPlacement> {
    let monitor_index = resolve_target_monitor_index(state, monitors)?;
    let target = &monitors[monitor_index];
    let scale = sanitize_scale_factor(target.scale_factor);
    let logical_w = sanitize_logical_dim(state.logical_width, DEFAULT_MAIN_LOGICAL_WIDTH, MIN_MAIN_LOGICAL_WIDTH);
    let logical_h = sanitize_logical_dim(state.logical_height, DEFAULT_MAIN_LOGICAL_HEIGHT, MIN_MAIN_LOGICAL_HEIGHT);
    let (work_w, work_h) = (target.work_width.max(1), target.work_height.max(1));
    let min_phys_w = ((MIN_MAIN_LOGICAL_WIDTH * scale).round().max(1.0) as u32).min(work_w);
    let min_phys_h = ((MIN_MAIN_LOGICAL_HEIGHT * scale).round().max(1.0) as u32).min(work_h);
    let physical_width = ((logical_w * scale).round().max(1.0) as u32).clamp(min_phys_w, work_w);
    let physical_height = ((logical_h * scale).round().max(1.0) as u32).clamp(min_phys_h, work_h);
    let (spare_w, spare_h) = (work_w.saturating_sub(physical_width), work_h.saturating_sub(physical_height));
    let max_x = target.work_x.saturating_add(i32::try_from(spare_w).unwrap_or(0));
    let max_y = target.work_y.saturating_add(i32::try_from(spare_h).unwrap_or(0));
    let centered = (
        target.work_x.saturating_add(i32::try_from(spare_w / 2).unwrap_or(0)),
        target.work_y.saturating_add(i32::try_from(spare_h / 2).unwrap_or(0)),
    );
    let (physical_x, physical_y) = match state.normal_x.zip(state.normal_y) {
        Some((nx, ny)) => {
            let in_other = monitors.iter().enumerate().any(|(i, m)| i != monitor_index && point_in_monitor(nx, ny, m, 0));
            if point_in_monitor(nx, ny, target, 0) || (!in_other && point_in_monitor(nx, ny, target, SAME_MONITOR_EDGE_TOLERANCE_PX)) {
                (nx.clamp(target.work_x, max_x), ny.clamp(target.work_y, max_y))
            } else {
                centered
            }
        }
        None => centered,
    };
    Some(ResolvedWindowPlacement { monitor_index, physical_x, physical_y, physical_width, physical_height, maximized: state.maximized, fullscreen: state.fullscreen })
}

pub fn shell_background_color() -> Color {
    let (r, g, b, a) = SHELL_BACKGROUND_RGBA;
    Color(r, g, b, a)
}

pub fn record_main_ui_thread() {
    let _ = MAIN_UI_THREAD_ID.set(std::thread::current().id());
}

fn is_on_main_ui_thread() -> bool {
    MAIN_UI_THREAD_ID.get().map_or(true, |id| *id == std::thread::current().id())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowChromeState {
    pub maximized: bool,
    pub decorated: bool,
    pub resizable: bool,
}

/// Tracks the last emitted maximized state per window label so resize storms
/// only emit `window-maximized-changed` on real transitions.
#[derive(Default)]
pub struct WindowChromeTracker {
    last_maximized: Mutex<HashMap<String, bool>>,
}

impl WindowChromeTracker {
    pub fn record_maximized_for(&self, label: &str, maximized: bool) -> bool {
        let mut guard = self.last_maximized.lock().unwrap_or_else(|p| p.into_inner());
        if guard.get(label).copied() == Some(maximized) {
            return false;
        }
        guard.insert(label.to_string(), maximized);
        true
    }

    pub fn record_maximized(&self, maximized: bool) -> bool {
        self.record_maximized_for(MAIN_WINDOW_LABEL, maximized)
    }

    #[cfg(test)]
    pub fn last_maximized(&self) -> Option<bool> {
        self.last_maximized.lock().unwrap_or_else(|p| p.into_inner()).get(MAIN_WINDOW_LABEL).copied()
    }
}

/// Persists geometry and maximized state (ADR 0004) without letting legacy
/// `.window-state.json` files restore native `decorations: true`.
pub fn window_state_flags() -> StateFlags {
    StateFlags::all().difference(StateFlags::DECORATIONS)
}

pub fn is_frameless_chrome_target(label: &str) -> bool {
    label == MAIN_WINDOW_LABEL || label == QUICK_COMPOSE_WINDOW_LABEL
}

/// Ensures an undecorated Win32 window retains thick-frame resize borders and
/// minimize/maximize box styles needed for Windows 11 Snap Layout compatibility.
pub fn ensure_frameless_snap_style(style: isize) -> isize {
    style | WINDOWS_FRAMELESS_SNAP_STYLE_MASK
}

#[cfg(target_os = "windows")]
#[link(name = "dwmapi")]
unsafe extern "system" {
    fn DwmSetWindowAttribute(
        hwnd: windows_sys::Win32::Foundation::HWND,
        dwattribute: u32,
        pvattribute: *const std::ffi::c_void,
        cbattribute: u32,
    ) -> i32;
}

#[cfg(target_os = "windows")]
fn apply_windows_chrome_compat(window: &WebviewWindow) {
    use windows_sys::Win32::Foundation::HWND;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GWL_STYLE, GetWindowLongPtrW, SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE,
        SWP_NOZORDER, SetWindowLongPtrW, SetWindowPos,
    };

    let Ok(raw_hwnd) = window.hwnd() else { return; };
    let hwnd: HWND = raw_hwnd.0 as HWND;
    // SAFETY: `hwnd` is the live Win32 handle owned by this Tauri window.
    // Adding missing snap/resize style bits and applying DWM rounded corners
    // is non-destructive and preserves existing geometry.
    unsafe {
        let current_style = GetWindowLongPtrW(hwnd, GWL_STYLE);
        let next_style = ensure_frameless_snap_style(current_style);
        if next_style != current_style {
            SetWindowLongPtrW(hwnd, GWL_STYLE, next_style);
            SetWindowPos(
                hwnd, std::ptr::null_mut(), 0, 0, 0, 0,
                SWP_FRAMECHANGED | SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE,
            );
        }
        let round: u32 = 2; // DWMWCP_ROUND
        let _ = DwmSetWindowAttribute(hwnd, 33, (&round as *const u32).cast(), 4);
        if window.label() == QUICK_COMPOSE_WINDOW_LABEL {
            let no_border: u32 = 0xFFFF_FFFE; // DWMWA_COLOR_NONE
            let _ = DwmSetWindowAttribute(hwnd, 34, (&no_border as *const u32).cast(), 4);
        }
    }
}

#[cfg(not(target_os = "windows"))]
fn apply_windows_chrome_compat(_window: &WebviewWindow) {}

#[cfg(target_os = "windows")]
fn sync_webview_bounds_inner<R: Runtime>(window: &WebviewWindow<R>) {
    use windows_sys::Win32::Foundation::{HWND, POINT, RECT};
    use windows_sys::Win32::Graphics::Gdi::ClientToScreen;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetClientRect, IsIconic, IsZoomed, SIZE_MAXIMIZED, SIZE_RESTORED, SWP_FRAMECHANGED,
        SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, SendMessageW, SetWindowPos, WM_MOVE,
        WM_SIZE,
    };

    let Ok(raw_hwnd) = window.hwnd() else { return; };
    let hwnd: HWND = raw_hwnd.0 as HWND;
    // SAFETY: `hwnd` is the live Win32 handle owned by this Tauri window on the UI thread.
    // Re-asserting frame layout and sending WM_MOVE/WM_SIZE with live client coordinates
    // forces WebView2 / wry to resync ICoreWebView2Controller bounds and DPI immediately.
    unsafe {
        if IsIconic(hwnd) != 0 {
            return;
        }
        SetWindowPos(
            hwnd, std::ptr::null_mut(), 0, 0, 0, 0,
            SWP_FRAMECHANGED | SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE,
        );
        let mut origin = POINT { x: 0, y: 0 };
        if ClientToScreen(hwnd, &mut origin) != 0 {
            let move_lparam = ((origin.x as u16 as usize) | ((origin.y as u16 as usize) << 16)) as isize;
            SendMessageW(hwnd, WM_MOVE, 0, move_lparam);
        }
        let mut rect = RECT { left: 0, top: 0, right: 0, bottom: 0 };
        if GetClientRect(hwnd, &mut rect) != 0 {
            let width = (rect.right - rect.left).max(0) as u32;
            let height = (rect.bottom - rect.top).max(0) as u32;
            if width > 0 && height > 0 {
                let size_type = if IsZoomed(hwnd) != 0 { SIZE_MAXIMIZED as usize } else { SIZE_RESTORED as usize };
                let size_lparam = ((width as u16 as usize) | ((height as u16 as usize) << 16)) as isize;
                SendMessageW(hwnd, WM_SIZE, size_type, size_lparam);
            }
        }
    }
}

#[cfg(not(target_os = "windows"))]
fn sync_webview_bounds_inner<R: Runtime>(_window: &WebviewWindow<R>) {}

pub fn sync_webview_bounds<R: Runtime>(window: &WebviewWindow<R>) {
    if is_on_main_ui_thread() {
        sync_webview_bounds_inner(window);
        return;
    }
    let handle = window.clone();
    if let Err(error) = window.run_on_main_thread(move || sync_webview_bounds_inner(&handle)) {
        log::warn!("Could not dispatch WebView bounds sync to main thread: {error}");
    }
}

fn apply_frameless_chrome_inner(window: &WebviewWindow) {
    if !matches!(window.is_decorated(), Ok(false)) {
        if let Err(e) = window.set_decorations(false) { log::warn!("Could not disable native decorations on {}: {e}", window.label()); }
        if let Err(e) = window.set_shadow(true) { log::warn!("Could not enable window shadow on {}: {e}", window.label()); }
    }
    apply_windows_chrome_compat(window);
}

pub fn apply_frameless_chrome(window: &WebviewWindow) {
    if !is_frameless_chrome_target(window.label()) { return; }
    if is_on_main_ui_thread() { apply_frameless_chrome_inner(window); return; }
    let handle = window.clone();
    if let Err(e) = window.run_on_main_thread(move || apply_frameless_chrome_inner(&handle)) {
        log::warn!("Could not dispatch frameless chrome update to main thread: {e}");
    }
}

fn collect_monitor_geometries(window: &WebviewWindow) -> Vec<MonitorGeometry> {
    let primary = window.primary_monitor().ok().flatten();
    let mut monitors: Vec<MonitorGeometry> = window.available_monitors().unwrap_or_default().iter()
        .map(|m| MonitorGeometry::from_tauri(m, primary.as_ref())).collect();
    if monitors.is_empty() {
        if let Some(fb) = primary.clone().or_else(|| window.current_monitor().ok().flatten()) {
            monitors.push(MonitorGeometry::from_tauri(&fb, primary.as_ref()));
        }
    }
    monitors
}

macro_rules! capture_window_snapshot {
    ($window:expr) => {{
        let w = $window;
        if !w.is_visible().unwrap_or(false) || w.is_minimized().unwrap_or(false) { None } else {
            let (maximized, fullscreen) = (w.is_maximized().unwrap_or(false), w.is_fullscreen().unwrap_or(false));
            let monitor = w.current_monitor().ok().flatten().map(|m| (m.position().x, m.position().y, m.name().cloned()));
            let (normal_size, normal_pos) = if !maximized && !fullscreen {
                let scale = sanitize_scale_factor(w.scale_factor().unwrap_or(1.0));
                let size = w.inner_size().ok().map(|s| { let l = s.to_logical::<f64>(scale); (l.width, l.height) });
                (size, w.outer_position().ok().map(|p| (p.x, p.y)))
            } else { (None, None) };
            Some(WindowGeometrySnapshot { visible: true, minimized: false, maximized, fullscreen, monitor, normal_size, normal_pos })
        }
    }};
}

pub fn handle_main_window_geometry_event(window: &Window) {
    if window.label() != MAIN_WINDOW_LABEL { return; }
    let Some(mgr) = window.app_handle().try_state::<MainWindowStateManager>() else { return; };
    if mgr.is_restoring() { return; }
    let Some(snapshot) = capture_window_snapshot!(window) else { return; };
    if mgr.apply_snapshot(window.app_handle(), &snapshot) { mgr.schedule_persist(window.app_handle()); }
}

pub fn persist_main_window_state_now(window: &Window) {
    if window.label() != MAIN_WINDOW_LABEL { return; }
    let Some(mgr) = window.app_handle().try_state::<MainWindowStateManager>() else { return; };
    if !mgr.is_restoring() {
        if let Some(snapshot) = capture_window_snapshot!(window) { mgr.apply_snapshot(window.app_handle(), &snapshot); }
    }
    mgr.flush_now(window.app_handle());
}

pub fn flush_main_window_state_on_exit(app: &AppHandle) {
    let Some(mgr) = app.try_state::<MainWindowStateManager>() else { return; };
    if !mgr.is_restoring() {
        if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
            if let Some(snapshot) = capture_window_snapshot!(&window) { mgr.apply_snapshot(app, &snapshot); }
        }
    }
    mgr.flush_now(app);
}

pub fn configure_main_window(app: &tauri::App) {
    record_main_ui_thread();
    let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) else { return; };
    let mgr = app.state::<MainWindowStateManager>();
    let state = mgr.ensure_loaded(app.handle());
    mgr.is_restoring.store(true, Ordering::SeqCst);
    let restore_guard = RestoreGuard(&mgr.is_restoring);
    apply_frameless_chrome_inner(&window);
    crate::webview_memory::configure_webview2_defaults(&window, SHELL_BACKGROUND_RGBA);
    let monitors = collect_monitor_geometries(&window);
    if let Some(p) = resolve_main_window_placement(&state, &monitors) {
        let _ = window.set_position(Position::Physical(PhysicalPosition::new(p.physical_x, p.physical_y)));
        let _ = window.set_size(Size::Physical(PhysicalSize::new(p.physical_width, p.physical_height)));
        let _ = window.show();
        if p.fullscreen { let _ = window.set_fullscreen(true); } else if p.maximized { let _ = window.maximize(); }
        let _ = window.set_focus();
    } else {
        let _ = window.show();
        let _ = window.set_focus();
    }
    drop(restore_guard);
    sync_webview_bounds(&window);
    if let Ok(maximized) = window.is_maximized() {
        app.state::<WindowChromeTracker>().record_maximized_for(MAIN_WINDOW_LABEL, maximized);
    }
}

pub fn handle_window_resized(window: &Window) {
    let label = window.label();
    if !is_frameless_chrome_target(label) { return; }
    let Ok(maximized) = window.is_maximized() else { return; };
    if let Some(tracker) = window.app_handle().try_state::<WindowChromeTracker>() {
        if !tracker.record_maximized_for(label, maximized) { return; }
    }
    let _ = window.app_handle().emit_to(label, MAXIMIZED_EVENT_NAME, maximized);
}

#[tauri::command]
pub fn window_chrome_state(window: WebviewWindow, tracker: State<'_, WindowChromeTracker>) -> Result<WindowChromeState, String> {
    let maximized = window.is_maximized().map_err(|error| error.to_string())?;
    let decorated = window.is_decorated().map_err(|error| error.to_string())?;
    let resizable = window.is_resizable().map_err(|error| error.to_string())?;
    if is_frameless_chrome_target(window.label()) { tracker.record_maximized_for(window.label(), maximized); }
    Ok(WindowChromeState { maximized, decorated, resizable })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn monitor_4k() -> MonitorGeometry {
        MonitorGeometry {
            name: Some(r"\\.\DISPLAY2".to_string()),
            origin_x: 0, origin_y: 0, full_width: 3840, full_height: 2160,
            work_x: 0, work_y: 0, work_width: 3840, work_height: 2080,
            scale_factor: 1.75, is_primary: true,
        }
    }

    fn monitor_laptop() -> MonitorGeometry {
        MonitorGeometry {
            name: Some(r"\\.\DISPLAY1".to_string()),
            origin_x: 0, origin_y: 2160, full_width: 1920, full_height: 1200,
            work_x: 0, work_y: 2160, work_width: 1920, work_height: 1140,
            scale_factor: 1.25, is_primary: false,
        }
    }

    #[test]
    fn window_state_flags_preserve_geometry_and_exclude_decorations() {
        let flags = window_state_flags();
        assert!(flags.contains(StateFlags::SIZE));
        assert!(flags.contains(StateFlags::POSITION));
        assert!(flags.contains(StateFlags::MAXIMIZED));
        assert!(flags.contains(StateFlags::VISIBLE));
        assert!(flags.contains(StateFlags::FULLSCREEN));
        assert!(!flags.contains(StateFlags::DECORATIONS), "legacy persisted decorated=true must never override frameless config");
    }

    #[test]
    fn frameless_chrome_targets_main_and_quick_window() {
        assert!(is_frameless_chrome_target("main"));
        assert!(is_frameless_chrome_target("quick-compose"));
        assert!(!is_frameless_chrome_target("session-123"));
        assert!(!is_frameless_chrome_target(""));
    }

    #[test]
    fn snap_style_helper_adds_resize_and_maximize_bits_idempotently() {
        let base: isize = 0x1000_0000;
        let updated = ensure_frameless_snap_style(base);
        assert_eq!(updated & WINDOWS_FRAMELESS_SNAP_STYLE_MASK, WINDOWS_FRAMELESS_SNAP_STYLE_MASK);
        assert_eq!(updated & base, base);
        assert_eq!(ensure_frameless_snap_style(updated), updated);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn windows_snap_style_mask_matches_win32_constants() {
        use windows_sys::Win32::UI::WindowsAndMessaging::{WS_MAXIMIZEBOX, WS_MINIMIZEBOX, WS_THICKFRAME};
        assert_eq!(WINDOWS_FRAMELESS_SNAP_STYLE_MASK, (WS_THICKFRAME | WS_MINIMIZEBOX | WS_MAXIMIZEBOX) as isize);
    }

    #[test]
    fn tracker_deduplicates_repeated_maximized_notifications() {
        let tracker = WindowChromeTracker::default();
        assert_eq!(tracker.last_maximized(), None);
        assert!(tracker.record_maximized(false));
        assert!(!tracker.record_maximized(false));
        assert_eq!(tracker.last_maximized(), Some(false));
        assert!(tracker.record_maximized(true));
        assert!(!tracker.record_maximized(true));
        assert_eq!(tracker.last_maximized(), Some(true));
        assert!(tracker.record_maximized(false));
        assert_eq!(tracker.last_maximized(), Some(false));
    }

    #[test]
    fn shell_background_color_matches_dark_boot_surface() {
        let color = shell_background_color();
        assert_eq!((color.0, color.1, color.2, color.3), (0x14, 0x14, 0x16, 0xff));
    }

    #[test]
    fn window_chrome_state_serializes_in_camel_case() {
        let value = serde_json::to_value(WindowChromeState { maximized: true, decorated: false, resizable: true }).expect("serialize chrome state");
        assert_eq!(value, serde_json::json!({ "maximized": true, "decorated": false, "resizable": true }));
    }

    #[test]
    fn cross_dpi_restore_clamps_4k_175_size_into_laptop_125_work_area() {
        let monitors = [monitor_4k(), monitor_laptop()];
        let state = MainWindowPersistedState {
            logical_width: 1900.0, logical_height: 1100.0,
            normal_x: Some(240), normal_y: Some(120),
            monitor_x: Some(0), monitor_y: Some(2160), monitor_name: Some(r"\\.\DISPLAY1".to_string()),
            maximized: false, fullscreen: false,
        };
        let p = resolve_main_window_placement(&state, &monitors).expect("placement");
        assert_eq!((p.monitor_index, p.physical_width, p.physical_height, p.physical_x, p.physical_y, p.maximized), (1, 1920, 1140, 0, 2160, false));
    }

    #[test]
    fn cross_dpi_restore_uses_target_scale_and_enforces_min_dip_size() {
        let monitors = [monitor_4k(), monitor_laptop()];
        let small = MainWindowPersistedState {
            logical_width: 800.0, logical_height: 500.0,
            normal_x: Some(1800), normal_y: Some(3200),
            monitor_x: Some(0), monitor_y: Some(2160), monitor_name: None,
            maximized: false, fullscreen: false,
        };
        let p = resolve_main_window_placement(&small, &monitors).expect("placement");
        assert_eq!((p.monitor_index, p.physical_width, p.physical_height, p.physical_x, p.physical_y), (1, 1280, 850, 640, 2450));

        let on_4k = resolve_main_window_placement(&MainWindowPersistedState::default(), &monitors).expect("4k");
        assert_eq!((on_4k.monitor_index, on_4k.physical_width, on_4k.physical_height, on_4k.physical_x, on_4k.physical_y), (0, 2520, 1575, 660, 252));
    }

    #[test]
    fn maximized_restore_preserves_target_monitor_and_centers_cross_monitor_normal_bounds() {
        let monitors = [monitor_4k(), monitor_laptop()];
        let state = MainWindowPersistedState {
            logical_width: 1440.0, logical_height: 900.0,
            normal_x: Some(300), normal_y: Some(200),
            monitor_x: Some(0), monitor_y: Some(2160), monitor_name: Some(r"\\.\DISPLAY1".to_string()),
            maximized: true, fullscreen: false,
        };
        let p = resolve_main_window_placement(&state, &monitors).expect("placement");
        assert_eq!((p.monitor_index, p.maximized, p.physical_width, p.physical_height, p.physical_x, p.physical_y), (1, true, 1800, 1125, 60, 2167));

        let no_monitor = MainWindowPersistedState {
            normal_x: Some(120), normal_y: Some(2300), ..MainWindowPersistedState::default()
        };
        let fb = resolve_main_window_placement(&no_monitor, &monitors).expect("fallback");
        assert_eq!((fb.monitor_index, fb.physical_x, fb.physical_y), (1, 120, 2175));
    }

    #[test]
    fn geometry_snapshot_ignores_hidden_minimized_and_restoring_and_keeps_normal_when_maximized() {
        let initial = MainWindowPersistedState {
            logical_width: 1440.0, logical_height: 900.0,
            normal_x: Some(120), normal_y: Some(2220),
            monitor_x: Some(0), monitor_y: Some(2160), monitor_name: Some(r"\\.\DISPLAY1".to_string()),
            maximized: false, fullscreen: false,
        };
        let valid = WindowGeometrySnapshot {
            visible: true, minimized: false, maximized: false, fullscreen: false,
            monitor: Some((0, 0, Some(r"\\.\DISPLAY2".to_string()))),
            normal_size: Some((1600.0, 960.0)), normal_pos: Some((400, 200)),
        };

        let mut hidden = initial.clone();
        assert!(!apply_geometry_snapshot(&mut hidden, &WindowGeometrySnapshot { visible: false, ..valid.clone() }, false));
        assert_eq!(hidden, initial);

        let mut minimized = initial.clone();
        assert!(!apply_geometry_snapshot(&mut minimized, &WindowGeometrySnapshot { minimized: true, ..valid.clone() }, false));
        assert_eq!(minimized, initial);

        let mut restoring = initial.clone();
        assert!(!apply_geometry_snapshot(&mut restoring, &valid, true));
        assert_eq!(restoring, initial);

        let mut maximized = initial.clone();
        assert!(apply_geometry_snapshot(
            &mut maximized,
            &WindowGeometrySnapshot { maximized: true, normal_size: Some((2200.0, 1400.0)), normal_pos: Some((-8, -8)), ..valid },
            false
        ));
        assert!(maximized.maximized);
        assert_eq!((maximized.monitor_x, maximized.monitor_y, maximized.monitor_name.as_deref()), (Some(0), Some(0), Some(r"\\.\DISPLAY2")));
        assert_eq!((maximized.logical_width, maximized.logical_height, maximized.normal_x, maximized.normal_y), (1440.0, 900.0, Some(120), Some(2220)));
    }

    #[test]
    fn main_window_state_round_trips_and_sanitizes_invalid_dimensions() {
        let dir = std::env::temp_dir().join(format!("sovrel-main-window-state-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let path = dir.join(MAIN_WINDOW_STATE_FILE_NAME);
        let state = MainWindowPersistedState {
            logical_width: 1520.0, logical_height: 940.0,
            normal_x: Some(100), normal_y: Some(2240),
            monitor_x: Some(0), monitor_y: Some(2160), monitor_name: Some(r"\\.\DISPLAY1".to_string()),
            maximized: true, fullscreen: false,
        };
        persist_main_window_state_to_path(&path, &state).expect("persist");
        assert_eq!(load_main_window_state_from_path(&path).expect("load"), state);
        assert!(!path.with_extension("json.tmp").exists());

        fs::write(&path, r#"{"logicalWidth":0,"logicalHeight":-5}"#).expect("write bad dims");
        let sanitized = load_main_window_state_from_path(&path).expect("load sanitized");
        assert_eq!((sanitized.logical_width, sanitized.logical_height), (DEFAULT_MAIN_LOGICAL_WIDTH, DEFAULT_MAIN_LOGICAL_HEIGHT));

        fs::write(&path, "{bad-json").expect("write invalid json");
        assert!(load_main_window_state_from_path(&path).is_err());
        let _ = fs::remove_dir_all(&dir);
    }
}
