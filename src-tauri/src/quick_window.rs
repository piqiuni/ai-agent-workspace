use crate::desktop_diagnostics::{QUICK_COMPOSE_SHORTCUT_SPEC, QuickComposeShortcutStatus};
use crate::gateway::{GatewayManager, GatewayState, GatewayStatus};
use crate::quick_window_config::{
    MIN_HEIGHT, MIN_WIDTH, QuickWindowBounds, QuickWindowOpenSessionPayload,
    QuickWindowRuntimeConfig, QuickWindowState, annotate_shortcut_registration_error,
    clamp_bounds_to_work_area, compute_aspect_ratio, compute_resized_position,
    load_persisted_config, normalize_and_validate_hotkey, persist_config, should_hide_on_blur,
};
use crate::webview_memory::{
    HiddenSuspendState, QUICK_SHOW_COLD_FALLBACK_DELAY, QUICK_SHOW_FALLBACK_DELAY,
    QUICK_SUSPEND_DELAY, QuickShowGate, configure_webview2_defaults, on_quick_window_hidden,
    on_quick_window_showing, present_quick_window_if_claimed, resolved_webview2_browser_args,
    schedule_quick_window_show, set_webview_memory_target,
};
use crate::window_chrome::{self, MAIN_WINDOW_LABEL, QUICK_COMPOSE_WINDOW_LABEL};
use std::{
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    thread,
    time::{Duration, Instant},
};
use tauri::{
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Position, Runtime, Size, State,
    WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};
use url::Url;

pub const QUICK_WINDOW_OPEN_SESSION_EVENT: &str = "quick-window-open-session";

#[derive(Default)]
struct QuickWindowInner {
    config: QuickWindowRuntimeConfig,
    loaded: bool,
    registered_spec: Option<String>,
    expanded: bool,
    suppress_blur_until: Option<Instant>,
    suppress_geometry_until: Option<Instant>,
    last_hotkey_error: Option<String>,
    last_hotkey_at: Option<i64>,
}

pub struct QuickWindowManager {
    inner: Mutex<QuickWindowInner>,
    window_op_lock: Mutex<()>,
    persist_seq: AtomicU64,
    suspend_state: Arc<HiddenSuspendState>,
    show_gate: Arc<QuickShowGate>,
}

impl Default for QuickWindowManager {
    fn default() -> Self {
        Self {
            inner: Mutex::new(QuickWindowInner::default()),
            window_op_lock: Mutex::new(()),
            persist_seq: AtomicU64::new(0),
            suspend_state: Arc::new(HiddenSuspendState::default()),
            show_gate: Arc::new(QuickShowGate::default()),
        }
    }
}

impl QuickWindowManager {
    pub fn ensure_loaded(&self, app: &AppHandle) -> QuickWindowRuntimeConfig {
        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        if !guard.loaded {
            guard.config = load_persisted_config(app);
            guard.loaded = true;
        }
        guard.config.clone()
    }

    pub(crate) fn suppress_blur(&self, ms: u64) {
        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        guard.suppress_blur_until = Some(Instant::now() + Duration::from_millis(ms));
    }

    pub(crate) fn suppress_geometry(&self, ms: u64) {
        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        guard.suppress_geometry_until = Some(Instant::now() + Duration::from_millis(ms));
    }

    fn is_geometry_suppressed(&self) -> bool {
        let guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        guard
            .suppress_geometry_until
            .map(|until| Instant::now() < until)
            .unwrap_or(false)
    }

    fn schedule_persist(&self, app: &AppHandle) {
        let seq = self.persist_seq.fetch_add(1, Ordering::SeqCst) + 1;
        let app = app.clone();
        thread::spawn(move || {
            thread::sleep(Duration::from_millis(250));
            let mgr = app.state::<QuickWindowManager>();
            if mgr.persist_seq.load(Ordering::SeqCst) != seq {
                return;
            }
            let snapshot = mgr.config_snapshot();
            persist_config(&app, &snapshot);
        });
    }

    fn is_blur_suppressed(&self) -> bool {
        let guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        guard
            .suppress_blur_until
            .map(|until| Instant::now() < until)
            .unwrap_or(false)
    }

    fn record_hotkey_result(&self, error: Option<String>) {
        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        guard.last_hotkey_error = error;
        guard.last_hotkey_at = Some(
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|duration| duration.as_millis() as i64)
                .unwrap_or(0),
        );
    }

    pub fn config_snapshot(&self) -> QuickWindowRuntimeConfig {
        self.inner
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .config
            .clone()
    }

    pub fn config(&self) -> QuickWindowRuntimeConfig {
        self.config_snapshot()
    }

    pub fn snapshot_state(&self, app: &AppHandle, gateway: &GatewayState) -> QuickWindowState {
        let _ = self.ensure_loaded(app);
        let guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        let visible = app
            .get_webview_window(QUICK_COMPOSE_WINDOW_LABEL)
            .and_then(|w| w.is_visible().ok())
            .unwrap_or(false);
        let shortcut_status = gateway
            .status()
            .quick_compose_shortcut
            .unwrap_or_else(|| QuickComposeShortcutStatus::disabled(&guard.config.shortcut));
        QuickWindowState {
            shortcut_status,
            enabled: guard.config.enabled,
            shortcut: guard.config.shortcut.clone(),
            last_hotkey_error: guard.last_hotkey_error.clone(),
            last_hotkey_at: guard.last_hotkey_at,
            pinned: guard.config.always_on_top,
            visible,
            expanded: guard.expanded,
            hide_on_blur_when_unpinned: guard.config.hide_on_blur_when_unpinned,
            remember_bounds: guard.config.remember_bounds,
            start_compact: guard.config.start_compact,
        }
    }
}

fn spawn_hotkey_handler(app: &AppHandle, spec: &str) -> Result<(), String> {
    app.global_shortcut()
        .on_shortcut(spec, |app, _shortcut, event| {
            if event.state == ShortcutState::Pressed {
                let app_handle = app.clone();
                if let Err(dispatch_err) = app.run_on_main_thread(move || {
                    let gateway = app_handle.state::<GatewayState>();
                    let mgr = app_handle.state::<QuickWindowManager>();
                    if let Err(error) = toggle_quick_window(&app_handle, &gateway, &mgr) {
                        log::warn!("Could not toggle Quick Window: {error}");
                        mgr.record_hotkey_result(Some(error));
                    } else {
                        mgr.record_hotkey_result(None);
                    }
                }) {
                    let mgr = app.state::<QuickWindowManager>();
                    let message = format!("Could not dispatch Quick Window toggle to main thread: {dispatch_err}");
                    log::warn!("{message}");
                    mgr.record_hotkey_result(Some(message));
                }
            }
        })
        .map_err(|error| error.to_string())
}

pub fn register_startup_shortcut(
    app: &AppHandle,
    gateway: &GatewayState,
    mgr: &QuickWindowManager,
) {
    let config = mgr.ensure_loaded(app);
    let status = apply_shortcut_internal(app, mgr, Some(config.shortcut), config.enabled);
    gateway.set_quick_compose_shortcut(status);
}

fn apply_shortcut_internal(
    app: &AppHandle,
    mgr: &QuickWindowManager,
    requested: Option<String>,
    enabled: bool,
) -> QuickComposeShortcutStatus {
    let prev_spec = {
        mgr.inner
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .registered_spec
            .clone()
    };
    let prev_cfg = mgr.config_snapshot();
    let candidate = requested
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&prev_cfg.shortcut)
        .to_string();

    let (next_spec, next_label) = if enabled {
        match normalize_and_validate_hotkey(&candidate) {
            Ok(pair) => pair,
            Err(err) => {
                return QuickComposeShortcutStatus::from_registration_result_for(
                    &candidate,
                    Err(err),
                );
            }
        }
    } else {
        (QUICK_COMPOSE_SHORTCUT_SPEC.to_string(), candidate)
    };

    if let Some(old) = prev_spec.as_deref() {
        let _ = app.global_shortcut().unregister(old);
    }

    if !enabled {
        let mut guard = mgr.inner.lock().unwrap_or_else(|p| p.into_inner());
        guard.config.enabled = false;
        guard.config.shortcut = next_label.clone();
        guard.registered_spec = None;
        let snapshot = guard.config.clone();
        drop(guard);
        persist_config(app, &snapshot);
        return QuickComposeShortcutStatus::disabled(&next_label);
    }

    match spawn_hotkey_handler(app, &next_spec) {
        Ok(()) => {
            let mut guard = mgr.inner.lock().unwrap_or_else(|p| p.into_inner());
            guard.config.enabled = true;
            guard.config.shortcut = next_label.clone();
            guard.registered_spec = Some(next_spec);
            let snapshot = guard.config.clone();
            drop(guard);
            persist_config(app, &snapshot);
            QuickComposeShortcutStatus::from_registration_result_for(
                &next_label,
                Ok::<(), &str>(()),
            )
        }
        Err(err) => {
            let mut restored = false;
            if prev_cfg.enabled {
                if let Some(old) = prev_spec.as_deref() {
                    restored = spawn_hotkey_handler(app, old).is_ok();
                }
            }
            if !restored {
                mgr.inner
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .registered_spec = None;
            }
            let err = annotate_shortcut_registration_error(&next_label, err);
            QuickComposeShortcutStatus::from_registration_result_for(&next_label, Err(err))
        }
    }
}

fn work_area_logical<R: Runtime>(
    app: &AppHandle<R>,
    window_opt: Option<&WebviewWindow<R>>,
) -> (i32, i32, i32, i32) {
    let monitor = window_opt
        .and_then(|w| w.current_monitor().ok().flatten())
        .or_else(|| {
            app.get_webview_window(MAIN_WINDOW_LABEL)
                .and_then(|w| w.current_monitor().ok().flatten())
        })
        .or_else(|| app.primary_monitor().ok().flatten());
    if let Some(mon) = monitor {
        let scale = mon.scale_factor().max(1.0);
        let wa = mon.work_area();
        return (
            (wa.position.x as f64 / scale).round() as i32,
            (wa.position.y as f64 / scale).round() as i32,
            (wa.size.width as f64 / scale).round() as i32,
            (wa.size.height as f64 / scale).round() as i32,
        );
    }
    (0, 0, 1440, 900)
}

pub(crate) fn should_prewarm(enabled: bool, exists: bool, gateway_phase: &str) -> bool {
    enabled && !exists && gateway_phase == "ready"
}

fn build_quick_window_url<R: Runtime>(
    app: &AppHandle<R>,
    status: &GatewayStatus,
) -> Result<Url, String> {
    let main = app
        .get_webview_window(MAIN_WINDOW_LABEL)
        .ok_or_else(|| "Main application window is unavailable".to_string())?;
    let base_url = status
        .base_url
        .as_deref()
        .ok_or_else(|| "Gateway URL is unavailable".to_string())?;
    let mut url = if cfg!(debug_assertions) {
        main.url().map_err(|e| e.to_string())?
    } else {
        Url::parse(base_url).map_err(|e| e.to_string())?
    };
    url.set_query(None);
    url.query_pairs_mut().append_pair("quick", "1");
    Ok(url)
}

pub fn notify_quick_window_hidden<R: Runtime>(app: &AppHandle<R>, mgr: &QuickWindowManager) {
    mgr.show_gate.cancel();
    if let Some(win) = app.get_webview_window(QUICK_COMPOSE_WINDOW_LABEL) {
        on_quick_window_hidden(app, &win, &mgr.suspend_state, QUICK_SUSPEND_DELAY);
    }
}

fn build_quick_window_hidden<R: Runtime>(
    app: &AppHandle<R>,
    cfg: &QuickWindowRuntimeConfig,
    status: &GatewayStatus,
    mgr: &QuickWindowManager,
    skip_taskbar: bool,
) -> Result<WebviewWindow<R>, String> {
    let url = build_quick_window_url(app, status)?;
    let (target_w, target_h, initial_expanded) = if cfg.start_compact {
        (cfg.bounds.compact_width, cfg.bounds.compact_height, false)
    } else {
        (cfg.bounds.expanded_width, cfg.bounds.expanded_height, true)
    };
    let (wx, wy, ww, wh) = work_area_logical(app, None);
    let (px, py, pw, ph) =
        clamp_bounds_to_work_area(cfg.bounds.x, cfg.bounds.y, target_w, target_h, wx, wy, ww, wh);
    {
        mgr.inner
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .expanded = initial_expanded;
    }
    let mut builder =
        WebviewWindowBuilder::new(app, QUICK_COMPOSE_WINDOW_LABEL, WebviewUrl::External(url))
            .title("Sovrel Quick Window")
            .visible(false)
            .focused(false)
            .background_color(window_chrome::shell_background_color())
            .additional_browser_args(&resolved_webview2_browser_args(app))
            .decorations(false)
            .shadow(true)
            .resizable(true)
            .min_inner_size(MIN_WIDTH, MIN_HEIGHT)
            .inner_size(pw, ph)
            .position(px as f64, py as f64)
            .always_on_top(cfg.always_on_top);
    if skip_taskbar {
        builder = builder.skip_taskbar(true);
    }
    let win = builder
        .build()
        .map_err(|e| format!("Could not open Quick Window: {e}"))?;
    configure_webview2_defaults(&win, window_chrome::SHELL_BACKGROUND_RGBA);
    Ok(win)
}

pub fn prewarm_quick_window<R: Runtime>(
    app: &AppHandle<R>,
    gateway: &GatewayManager,
    quick: &QuickWindowManager,
) {
    let cfg = quick.config();
    let status = gateway.status();
    let exists = app.get_webview_window(QUICK_COMPOSE_WINDOW_LABEL).is_some();
    if !should_prewarm(cfg.enabled, exists, &status.phase) {
        return;
    }
    let Ok(_op) = quick.window_op_lock.lock() else {
        return;
    };
    if app.get_webview_window(QUICK_COMPOSE_WINDOW_LABEL).is_some() {
        return;
    }
    match build_quick_window_hidden(app, &cfg, &status, quick, true) {
        Ok(win) => on_quick_window_hidden(app, &win, &quick.suspend_state, QUICK_SUSPEND_DELAY),
        Err(error) => log::warn!("Could not pre-warm Quick Window: {error}"),
    }
}

pub fn toggle_quick_window(
    app: &AppHandle,
    gateway: &GatewayState,
    mgr: &QuickWindowManager,
) -> Result<(), String> {
    let _op = mgr
        .window_op_lock
        .lock()
        .map_err(|_| "Quick Window lock unavailable".to_string())?;
    let cfg = mgr.ensure_loaded(app);

    if let Some(window) = app.get_webview_window(QUICK_COMPOSE_WINDOW_LABEL) {
        if window.is_visible().unwrap_or(false) {
            mgr.show_gate.cancel();
            let res = window.hide().map_err(|e| e.to_string());
            if res.is_ok() {
                on_quick_window_hidden(app, &window, &mgr.suspend_state, QUICK_SUSPEND_DELAY);
            }
            return res;
        }
        let _ = window.unminimize();
        let _ = window.set_always_on_top(cfg.always_on_top);
        window_chrome::apply_frameless_chrome(&window);
        mgr.suppress_blur(350);
        on_quick_window_showing(&window, &mgr.suspend_state);
        schedule_quick_window_show(app, &mgr.show_gate, QUICK_SHOW_FALLBACK_DELAY);
        return Ok(());
    }

    let status = gateway.status();
    if status.phase != "ready" {
        if let Some(main) = app.get_webview_window(MAIN_WINDOW_LABEL) {
            crate::webview_memory::set_main_webview_visible(app, true);
            let _ = main.unminimize();
            main.show().map_err(|e| e.to_string())?;
            main.set_focus().map_err(|e| e.to_string())?;
            return Ok(());
        }
        return Err("Gateway is not ready".to_string());
    }

    mgr.suppress_blur(450);
    let window = build_quick_window_hidden(app, &cfg, &status, mgr, true)?;
    window_chrome::apply_frameless_chrome(&window);
    on_quick_window_showing(&window, &mgr.suspend_state);
    schedule_quick_window_show(app, &mgr.show_gate, QUICK_SHOW_COLD_FALLBACK_DELAY);
    Ok(())
}

pub fn hide_quick_window(app: &AppHandle) -> Result<(), String> {
    if let Some(mgr) = app.try_state::<QuickWindowManager>() {
        mgr.show_gate.cancel();
    }
    let window = app
        .get_webview_window(QUICK_COMPOSE_WINDOW_LABEL)
        .ok_or_else(|| "Quick Window is unavailable".to_string())?;
    let res = window.hide().map_err(|e| e.to_string());
    if res.is_ok() {
        if let Some(mgr) = app.try_state::<QuickWindowManager>() {
            on_quick_window_hidden(app, &window, &mgr.suspend_state, QUICK_SUSPEND_DELAY);
        } else {
            set_webview_memory_target(&window, true);
        }
    }
    res
}

pub fn handle_quick_window_blur(app: &AppHandle, mgr: &QuickWindowManager) {
    let cfg = mgr.ensure_loaded(app);
    if should_hide_on_blur(
        cfg.always_on_top,
        cfg.hide_on_blur_when_unpinned,
        mgr.is_blur_suppressed(),
    ) {
        if let Some(win) = app.get_webview_window(QUICK_COMPOSE_WINDOW_LABEL) {
            mgr.show_gate.cancel();
            let _ = win.hide();
            on_quick_window_hidden(app, &win, &mgr.suspend_state, QUICK_SUSPEND_DELAY);
        }
    }
}

pub fn record_quick_window_geometry(app: &AppHandle, mgr: &QuickWindowManager) {
    if mgr.is_geometry_suppressed() {
        return;
    }
    let cfg = mgr.config_snapshot();
    if !cfg.remember_bounds {
        return;
    }
    let Some(win) = app.get_webview_window(QUICK_COMPOSE_WINDOW_LABEL) else {
        return;
    };
    if !win.is_visible().unwrap_or(false) || win.is_minimized().unwrap_or(false) {
        return;
    }
    let scale = win.scale_factor().unwrap_or(1.0).max(1.0);
    let pos = win.outer_position().ok().map(|p| p.to_logical::<i32>(scale));
    let size = win.inner_size().ok().map(|s| s.to_logical::<f64>(scale));
    if pos.is_none() && size.is_none() {
        return;
    }
    let changed = {
        let mut guard = mgr.inner.lock().unwrap_or_else(|p| p.into_inner());
        let before = guard.config.bounds.clone();
        if let Some(p) = pos {
            guard.config.bounds.x = Some(p.x);
            guard.config.bounds.y = Some(p.y);
        }
        if let Some(s) = size {
            if s.width >= MIN_WIDTH && s.height >= MIN_HEIGHT {
                let ratio = compute_aspect_ratio(s.width, s.height);
                if guard.expanded {
                    guard.config.bounds.expanded_width = s.width;
                    guard.config.bounds.expanded_height = s.height;
                    guard.config.bounds.expanded_aspect_ratio = ratio;
                } else {
                    guard.config.bounds.compact_width = s.width;
                    guard.config.bounds.compact_height = s.height;
                    guard.config.bounds.compact_aspect_ratio = ratio;
                }
            }
        }
        guard.config.bounds != before
    };
    if changed {
        mgr.schedule_persist(app);
    }
}

#[tauri::command]
pub fn confirm_quick_window_ready(app: AppHandle, mgr: State<'_, QuickWindowManager>, seq: Option<u64>) -> Result<bool, String> {
    present_quick_window_if_claimed(&app, &mgr.show_gate, seq)
}

#[tauri::command]
pub fn update_quick_window_shortcut(
    app: AppHandle,
    gateway: State<'_, GatewayState>,
    mgr: State<'_, QuickWindowManager>,
    shortcut: Option<String>,
    enabled: bool,
) -> QuickComposeShortcutStatus {
    let _ = mgr.ensure_loaded(&app);
    let status = apply_shortcut_internal(&app, &mgr, shortcut, enabled);
    gateway.set_quick_compose_shortcut(status.clone());
    status
}

#[tauri::command]
pub fn set_quick_window_pinned(
    app: AppHandle,
    mgr: State<'_, QuickWindowManager>,
    pinned: bool,
) -> Result<bool, String> {
    let _ = mgr.ensure_loaded(&app);
    mgr.suppress_blur(250);
    if let Some(win) = app.get_webview_window(QUICK_COMPOSE_WINDOW_LABEL) {
        win.set_always_on_top(pinned).map_err(|e| e.to_string())?;
    }
    let snapshot = {
        let mut guard = mgr.inner.lock().unwrap_or_else(|p| p.into_inner());
        guard.config.always_on_top = pinned;
        guard.config.clone()
    };
    persist_config(&app, &snapshot);
    Ok(pinned)
}

#[tauri::command]
pub fn get_quick_window_state(
    app: AppHandle,
    gateway: State<'_, GatewayState>,
    mgr: State<'_, QuickWindowManager>,
) -> QuickWindowState {
    mgr.snapshot_state(&app, &gateway)
}

#[tauri::command]
pub fn set_quick_window_behavior(
    app: AppHandle,
    mgr: State<'_, QuickWindowManager>,
    hide_on_blur_when_unpinned: bool,
    remember_bounds: bool,
    start_compact: bool,
) -> Result<(), String> {
    let _ = mgr.ensure_loaded(&app);
    let snapshot = {
        let mut guard = mgr.inner.lock().unwrap_or_else(|p| p.into_inner());
        guard.config.hide_on_blur_when_unpinned = hide_on_blur_when_unpinned;
        guard.config.remember_bounds = remember_bounds;
        guard.config.start_compact = start_compact;
        guard.config.clone()
    };
    persist_config(&app, &snapshot);
    Ok(())
}

#[tauri::command]
pub fn resize_quick_window(
    app: AppHandle,
    mgr: State<'_, QuickWindowManager>,
    width: Option<f64>,
    height: Option<f64>,
    anchor: Option<String>,
    expanded: bool,
) -> Result<(), String> {
    let cfg = mgr.ensure_loaded(&app);
    let anchor_ref = anchor.as_deref().unwrap_or("top");
    let is_user_corner_resize = anchor_ref == "top-left" && width.is_some() && height.is_some();

    // Suppress synchronous Moved/Resized echoes BEFORE flipping `expanded`
    // so old dimensions are never recorded under the new mode.
    mgr.suppress_geometry(300);
    {
        mgr.inner
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .expanded = expanded;
    }
    let Some(win) = app.get_webview_window(QUICK_COMPOSE_WINDOW_LABEL) else {
        return Ok(());
    };
    let target_w = width.unwrap_or(if expanded {
        cfg.bounds.expanded_width
    } else {
        cfg.bounds.compact_width
    });
    let target_h = height.unwrap_or(if expanded {
        cfg.bounds.expanded_height
    } else {
        cfg.bounds.compact_height
    });
    let scale = win.scale_factor().unwrap_or(1.0).max(1.0);
    let old_pos = win
        .outer_position()
        .map(|p| p.to_logical::<i32>(scale))
        .unwrap_or(LogicalPosition::new(100, 100));
    let old_size = win
        .inner_size()
        .map(|s| s.to_logical::<f64>(scale))
        .unwrap_or(LogicalSize::new(target_w, target_h));
    let (cand_x, cand_y) = compute_resized_position(
        old_pos.x,
        old_pos.y,
        old_size.width,
        old_size.height,
        target_w,
        target_h,
        anchor_ref,
    );
    let (wx, wy, ww, wh) = work_area_logical(&app, Some(&win));
    let (px, py, pw, ph) =
        clamp_bounds_to_work_area(Some(cand_x), Some(cand_y), target_w, target_h, wx, wy, ww, wh);
    mgr.suppress_blur(350);
    if !is_user_corner_resize {
        let _ = win.set_position(Position::Logical(LogicalPosition::new(px as f64, py as f64)));
    }
    let res = win
        .set_size(Size::Logical(LogicalSize::new(pw, ph)))
        .map_err(|e| e.to_string());
    if res.is_ok() && is_user_corner_resize && cfg.remember_bounds {
        let ratio = compute_aspect_ratio(pw, ph);
        {
            let mut guard = mgr.inner.lock().unwrap_or_else(|p| p.into_inner());
            if expanded {
                guard.config.bounds.expanded_width = pw;
                guard.config.bounds.expanded_height = ph;
                guard.config.bounds.expanded_aspect_ratio = ratio;
            } else {
                guard.config.bounds.compact_width = pw;
                guard.config.bounds.compact_height = ph;
                guard.config.bounds.compact_aspect_ratio = ratio;
            }
        }
        mgr.schedule_persist(&app);
    }
    res
}

#[tauri::command]
pub fn reset_quick_window_bounds(
    app: AppHandle,
    mgr: State<'_, QuickWindowManager>,
) -> Result<(), String> {
    let _ = mgr.ensure_loaded(&app);
    let snapshot = {
        let mut guard = mgr.inner.lock().unwrap_or_else(|p| p.into_inner());
        guard.config.bounds = QuickWindowBounds::default();
        guard.expanded = !guard.config.start_compact;
        guard.config.clone()
    };
    persist_config(&app, &snapshot);
    if let Some(win) = app.get_webview_window(QUICK_COMPOSE_WINDOW_LABEL) {
        let (wx, wy, ww, wh) = work_area_logical(&app, Some(&win));
        let (px, py, pw, ph) = clamp_bounds_to_work_area(
            None,
            None,
            snapshot.bounds.compact_width,
            snapshot.bounds.compact_height,
            wx,
            wy,
            ww,
            wh,
        );
        mgr.suppress_blur(350);
        mgr.suppress_geometry(350);
        let _ = win.set_position(Position::Logical(LogicalPosition::new(px as f64, py as f64)));
        let _ = win.set_size(Size::Logical(LogicalSize::new(pw, ph)));
    }
    Ok(())
}

#[tauri::command]
pub fn open_in_main_window(
    app: AppHandle,
    host_id: String,
    session_id: String,
) -> Result<(), String> {
    let h = host_id.trim();
    let s = session_id.trim();
    if h.is_empty()
        || s.is_empty()
        || h.len() > 256
        || s.len() > 256
        || h.chars().any(char::is_control)
        || s.chars().any(char::is_control)
    {
        return Err("Invalid host or session identifier".to_string());
    }
    if let Some(main) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        crate::webview_memory::set_main_webview_visible(&app, true);
        let _ = main.unminimize();
        main.show().map_err(|e| e.to_string())?;
        main.set_focus().map_err(|e| e.to_string())?;
    }
    app.emit_to(
        MAIN_WINDOW_LABEL,
        QUICK_WINDOW_OPEN_SESSION_EVENT,
        QuickWindowOpenSessionPayload {
            host_id: h.to_string(),
            session_id: s.to_string(),
        },
    )
    .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hotkey_summon_result_is_visible_and_cleared() {
        let manager = QuickWindowManager::default();
        manager.record_hotkey_result(Some("Gateway is not ready".to_string()));
        {
            let guard = manager.inner.lock().unwrap_or_else(|p| p.into_inner());
            assert_eq!(guard.last_hotkey_error.as_deref(), Some("Gateway is not ready"));
            assert!(guard.last_hotkey_at.unwrap_or_default() > 0);
        }
        manager.record_hotkey_result(None);
        assert_eq!(manager.inner.lock().unwrap_or_else(|p| p.into_inner()).last_hotkey_error, None);
    }

    #[test]
    fn geometry_suppression_prevents_programmatic_resize_echo() {
        let manager = QuickWindowManager::default();
        assert!(!manager.is_geometry_suppressed());
        manager.suppress_geometry(500);
        assert!(manager.is_geometry_suppressed());
    }

    #[test]
    fn prewarm_runs_only_when_enabled_absent_and_gateway_ready() {
        assert!(should_prewarm(true, false, "ready"));
        assert!(!should_prewarm(false, false, "ready"));
        assert!(!should_prewarm(true, true, "ready"));
        assert!(!should_prewarm(true, false, "starting"));
        assert!(!should_prewarm(true, false, "failed"));
    }

    #[test]
    fn manager_show_gate_cancels_pending_show_on_hide() {
        let manager = QuickWindowManager::default();
        let seq = manager.show_gate.begin_show();
        assert!(manager.show_gate.is_pending(seq));
        manager.show_gate.cancel();
        assert!(!manager.show_gate.claim_show(seq));
    }
}
