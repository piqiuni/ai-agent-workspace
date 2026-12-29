use crate::window_chrome::{MAIN_WINDOW_LABEL, QUICK_COMPOSE_WINDOW_LABEL};
use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    thread,
    time::Duration,
};
use tauri::{AppHandle, Emitter, Manager, Runtime, WebviewWindow};

pub(crate) const MEMORY_TRIM_EVENT_NAME: &str = "sovrel:trim-memory";
pub(crate) const QUICK_SUSPEND_DELAY: Duration = Duration::from_secs(15);
pub(crate) const MAIN_SUSPEND_DELAY: Duration = Duration::from_secs(120);

/// Safe Chromium/WebView2 low-memory flags that preserve sandbox, CSP, GPU acceleration,
/// and wry's default WebView2 feature/autoplay settings.
const WEBVIEW2_LOW_MEMORY_FLAGS: &[(&str, &str)] = &[
    ("--disable-background-networking", "--disable-background-networking"),
    ("--disable-component-update", "--disable-component-update"),
    ("--disable-extensions", "--disable-extensions"),
    ("--disable-sync", "--disable-sync"),
    ("--disable-default-apps", "--disable-default-apps"),
    ("--disable-domain-reliability", "--disable-domain-reliability"),
    (
        "--disable-features=",
        "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,Translate,OptimizationHints,MediaRouter,DialMediaRouteProvider,BackForwardCache,AcceptCHFrame,AutofillServerCommunication,HeavyAdIntervention",
    ),
    ("--autoplay-policy=", "--autoplay-policy=no-user-gesture-required"),
    ("--disk-cache-size=", "--disk-cache-size=33554432"),
    ("--media-cache-size=", "--media-cache-size=16777216"),
    ("--renderer-process-limit=", "--renderer-process-limit=3"),
    ("--js-flags=", "--js-flags=--max-old-space-size=320"),
];

pub(crate) fn build_webview2_browser_args(existing: Option<&str>) -> String {
    let base = existing.unwrap_or("").trim();
    let mut parts: Vec<String> = Vec::new();
    if !base.is_empty() {
        for token in base.split_whitespace() {
            if !parts.iter().any(|existing_token| existing_token == token) {
                parts.push(token.to_owned());
            }
        }
    }
    for (prefix, flag) in WEBVIEW2_LOW_MEMORY_FLAGS {
        let already_present = parts
            .iter()
            .any(|token| token == prefix || token.starts_with(prefix));
        if !already_present {
            parts.push((*flag).to_owned());
        }
    }
    parts.join(" ")
}

/// Resolve the browser arguments shared by main, Quick Window, and popout WebView2 instances.
pub(crate) fn resolved_webview2_browser_args<R: Runtime>(app: &AppHandle<R>) -> String {
    app.config()
        .app
        .windows
        .first()
        .and_then(|w| w.additional_browser_args.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| build_webview2_browser_args(None))
}

#[cfg(target_os = "windows")]
pub(crate) fn configure_webview2_memory_env() {
    let existing = std::env::var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS").ok();
    let merged = build_webview2_browser_args(existing.as_deref());
    // SAFETY: invoked once at single-threaded process startup before Builder::default() spawns threads.
    unsafe {
        std::env::set_var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", merged);
    }
}

/// Ask WebView2 to adjust memory target level for hidden/visible windows (best effort).
#[cfg(target_os = "windows")]
pub(crate) fn set_webview_memory_target<R: Runtime>(win: &WebviewWindow<R>, low: bool) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
        ICoreWebView2_19,
    };
    use windows_core::Interface;
    let level = if low {
        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW
    } else {
        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL
    };
    let result = win.with_webview(move |wv| unsafe {
        if let Ok(core) = wv.controller().CoreWebView2() {
            if let Ok(core19) = core.cast::<ICoreWebView2_19>() {
                let _ = core19.SetMemoryUsageTargetLevel(level);
            }
        }
    });
    if let Err(error) = result {
        log::warn!("WebView2 memory target not applied: {error}");
    }
}

#[cfg(not(target_os = "windows"))]
pub(crate) fn set_webview_memory_target<R: Runtime>(_win: &WebviewWindow<R>, _low: bool) {}

/// Hide the WebView2 controller and request suspension only if the hide sequence is still current
/// on the UI thread, closing the race with a concurrent hotkey show().
#[cfg(target_os = "windows")]
pub(crate) fn try_suspend_webview_if_current<R: Runtime>(
    win: &WebviewWindow<R>,
    state: Arc<HiddenSuspendState>,
    expected_seq: u64,
) {
    use webview2_com::{Microsoft::Web::WebView2::Win32::ICoreWebView2_3, TrySuspendCompletedHandler};
    use windows_core::Interface;
    let result = win.with_webview(move |wv| unsafe {
        if !state.should_suspend(expected_seq) {
            return;
        }
        let controller = wv.controller();
        let _ = controller.SetIsVisible(false);
        if let Ok(core) = controller.CoreWebView2() {
            if let Ok(core3) = core.cast::<ICoreWebView2_3>() {
                let handler = TrySuspendCompletedHandler::create(Box::new(|_res, _succeeded| Ok(())));
                let _ = core3.TrySuspend(&handler);
            }
        }
    });
    if let Err(error) = result {
        log::warn!("WebView2 suspend skipped: {error}");
    }
}

#[cfg(not(target_os = "windows"))]
pub(crate) fn try_suspend_webview_if_current<R: Runtime>(
    _win: &WebviewWindow<R>,
    _state: Arc<HiddenSuspendState>,
    _expected_seq: u64,
) {}

/// Restore WebView2 visibility and resume rendering before showing a suspended window.
#[cfg(target_os = "windows")]
pub(crate) fn resume_webview<R: Runtime>(win: &WebviewWindow<R>) {
    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2_3;
    use windows_core::Interface;
    let result = win.with_webview(move |wv| unsafe {
        let controller = wv.controller();
        let _ = controller.SetIsVisible(true);
        if let Ok(core) = controller.CoreWebView2() {
            if let Ok(core3) = core.cast::<ICoreWebView2_3>() {
                let _ = core3.Resume();
            }
        }
    });
    if let Err(error) = result {
        log::warn!("WebView2 resume skipped: {error}");
    }
}

#[cfg(not(target_os = "windows"))]
pub(crate) fn resume_webview<R: Runtime>(_win: &WebviewWindow<R>) {}

/// Tracks whether the main window's WebView2 controller is currently visible so
/// resize/focus events skip redundant COM calls, and guards delayed TrySuspend.
#[derive(Debug)]
pub(crate) struct MainWebviewVisibilityState {
    visible: AtomicBool,
    suspend_state: Arc<HiddenSuspendState>,
}

impl Default for MainWebviewVisibilityState {
    fn default() -> Self {
        Self {
            visible: AtomicBool::new(true),
            suspend_state: Arc::new(HiddenSuspendState::default()),
        }
    }
}

impl MainWebviewVisibilityState {
    pub(crate) fn transition(&self, next_visible: bool) -> bool {
        self.visible.swap(next_visible, Ordering::SeqCst) != next_visible
    }

    pub(crate) fn on_hidden(&self) -> u64 {
        self.suspend_state.on_hide()
    }

    pub(crate) fn on_shown(&self) {
        self.suspend_state.on_show();
    }

    #[cfg(test)]
    pub(crate) fn is_visible(&self) -> bool {
        self.visible.load(Ordering::SeqCst)
    }

    #[cfg(test)]
    pub(crate) fn should_suspend(&self, expected_seq: u64) -> bool {
        self.suspend_state.should_suspend(expected_seq)
    }
}

#[cfg(target_os = "windows")]
fn set_webview_controller_visible<R: Runtime>(win: &WebviewWindow<R>, visible: bool) {
    let result = win.with_webview(move |wv| unsafe {
        let _ = wv.controller().SetIsVisible(visible);
    });
    if let Err(error) = result {
        log::warn!("WebView2 visibility update skipped: {error}");
    }
}

#[cfg(not(target_os = "windows"))]
fn set_webview_controller_visible<R: Runtime>(_win: &WebviewWindow<R>, _visible: bool) {}

/// Toggle main-window WebView2 visibility and memory target. When hidden or
/// minimized past `MAIN_SUSPEND_DELAY`, schedules a sequence-guarded TrySuspend
/// while the Rust attention worker continues delivering tray notifications.
pub(crate) fn set_main_webview_visible<R: Runtime>(app: &AppHandle<R>, visible: bool) {
    let Some(state) = app.try_state::<MainWebviewVisibilityState>() else {
        return;
    };
    let Some(win) = app.get_webview_window(MAIN_WINDOW_LABEL) else {
        return;
    };
    if !state.transition(visible) {
        return;
    }
    if visible {
        state.on_shown();
        resume_webview(&win);
        set_webview_controller_visible(&win, true);
        set_webview_memory_target(&win, false);
        return;
    }
    set_webview_controller_visible(&win, false);
    set_webview_memory_target(&win, true);
    let _ = app.emit_to(MAIN_WINDOW_LABEL, MEMORY_TRIM_EVENT_NAME, ());
    let seq = state.on_hidden();
    let app_clone = app.clone();
    let state_clone = Arc::clone(&state.suspend_state);
    thread::spawn(move || {
        thread::sleep(MAIN_SUSPEND_DELAY);
        if !state_clone.should_suspend(seq) {
            return;
        }
        let Some(target) = app_clone.get_webview_window(MAIN_WINDOW_LABEL) else {
            return;
        };
        if !target.is_visible().unwrap_or(true) || target.is_minimized().unwrap_or(false) {
            try_suspend_webview_if_current(&target, state_clone, seq);
        }
    });
}

/// Sequence-guarded visibility tracker so rapid hide/show toggles cancel stale suspend timers.
#[derive(Debug, Default)]
pub(crate) struct HiddenSuspendState {
    hidden: AtomicBool,
    seq: AtomicU64,
}

impl HiddenSuspendState {
    pub(crate) fn on_hide(&self) -> u64 {
        self.hidden.store(true, Ordering::SeqCst);
        self.seq.fetch_add(1, Ordering::SeqCst) + 1
    }

    pub(crate) fn on_show(&self) {
        self.hidden.store(false, Ordering::SeqCst);
        self.seq.fetch_add(1, Ordering::SeqCst);
    }

    pub(crate) fn should_suspend(&self, expected_seq: u64) -> bool {
        self.hidden.load(Ordering::SeqCst) && self.seq.load(Ordering::SeqCst) == expected_seq
    }
}

pub(crate) fn on_quick_window_hidden<R: Runtime>(
    app: &AppHandle<R>,
    win: &WebviewWindow<R>,
    state: &Arc<HiddenSuspendState>,
    delay: Duration,
) {
    set_webview_memory_target(win, true);
    let _ = app.emit_to(QUICK_COMPOSE_WINDOW_LABEL, MEMORY_TRIM_EVENT_NAME, ());
    let seq = state.on_hide();
    let app_clone = app.clone();
    let state_clone = Arc::clone(state);
    thread::spawn(move || {
        thread::sleep(delay);
        if !state_clone.should_suspend(seq) {
            return;
        }
        let Some(target) = app_clone.get_webview_window(QUICK_COMPOSE_WINDOW_LABEL) else {
            return;
        };
        if !target.is_visible().unwrap_or(true) {
            try_suspend_webview_if_current(&target, state_clone, seq);
        }
    });
}

pub(crate) fn on_quick_window_showing<R: Runtime>(
    win: &WebviewWindow<R>,
    state: &HiddenSuspendState,
) {
    state.on_show();
    resume_webview(win);
    set_webview_memory_target(win, false);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn webview2_browser_args_apply_safe_low_memory_defaults() {
        let args = build_webview2_browser_args(None);
        assert!(args.contains("--disable-background-networking"));
        assert!(args.contains("--disable-component-update"));
        assert!(args.contains("--disable-extensions"));
        assert!(args.contains("--disable-sync"));
        assert!(args.contains("msWebOOUI"));
        assert!(args.contains("msPdfOOUI"));
        assert!(args.contains("msSmartScreenProtection"));
        assert!(args.contains("BackForwardCache"));
        assert!(args.contains("--autoplay-policy=no-user-gesture-required"));
        assert!(args.contains("--disk-cache-size=33554432"));
        assert!(args.contains("--media-cache-size=16777216"));
        assert!(args.contains("--renderer-process-limit=3"));
        assert!(args.contains("--js-flags=--max-old-space-size=320"));
        assert!(!args.contains("--no-sandbox"));
        assert!(!args.contains("--disable-web-security"));
        assert!(!args.contains("--disable-gpu"));
    }

    #[test]
    fn webview2_browser_args_preserve_existing_overrides_without_duplicates() {
        let args = build_webview2_browser_args(Some(
            "--custom-flag --custom-flag --renderer-process-limit=8 --js-flags=--max-old-space-size=1024 --disk-cache-size=67108864",
        ));
        assert_eq!(args.matches("--custom-flag").count(), 1);
        assert!(args.contains("--renderer-process-limit=8"));
        assert!(!args.contains("--renderer-process-limit=3"));
        assert!(args.contains("--js-flags=--max-old-space-size=1024"));
        assert!(!args.contains("--js-flags=--max-old-space-size=320"));
        assert!(args.contains("--disk-cache-size=67108864"));
        assert!(!args.contains("--disk-cache-size=33554432"));
        assert!(args.contains("--disable-background-networking"));
    }

    #[test]
    fn tauri_conf_additional_browser_args_matches_canonical_default() {
        let raw = include_str!("../tauri.conf.json");
        let parsed: serde_json::Value =
            serde_json::from_str(raw).expect("tauri.conf.json must be valid json");
        let configured = parsed["app"]["windows"][0]["additionalBrowserArgs"].as_str();
        let expected = build_webview2_browser_args(None);
        assert_eq!(configured, Some(expected.as_str()));
    }

    #[test]
    fn hidden_suspend_state_cancels_pending_suspend_when_shown_again() {
        let state = HiddenSuspendState::default();
        let seq1 = state.on_hide();
        assert!(state.should_suspend(seq1));
        state.on_show();
        assert!(!state.should_suspend(seq1));
        let seq2 = state.on_hide();
        assert!(!state.should_suspend(seq1));
        assert!(state.should_suspend(seq2));
    }

    #[test]
    fn main_visibility_state_cancels_pending_suspend_on_rapid_toggle() {
        let state = MainWebviewVisibilityState::default();
        assert!(state.is_visible());
        assert!(state.transition(false));
        let seq1 = state.on_hidden();
        assert!(state.should_suspend(seq1));
        assert!(state.transition(true));
        state.on_shown();
        assert!(!state.should_suspend(seq1));
        assert!(state.transition(false));
        let seq2 = state.on_hidden();
        assert!(!state.should_suspend(seq1));
        assert!(state.should_suspend(seq2));
    }

    #[test]
    fn main_webview_visibility_state_deduplicates_transitions() {
        let state = MainWebviewVisibilityState::default();
        assert!(state.is_visible());
        assert!(!state.transition(true));
        assert!(state.transition(false));
        assert!(!state.is_visible());
        assert!(!state.transition(false));
        assert!(state.transition(true));
        assert!(state.is_visible());
    }
}
