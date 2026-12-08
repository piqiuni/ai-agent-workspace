use serde::Serialize;
use std::collections::HashMap;
use std::sync::Mutex;
use tauri::{Emitter, Manager, State, WebviewWindow, Window};
use tauri_plugin_window_state::StateFlags;

pub const MAIN_WINDOW_LABEL: &str = "main";
pub const QUICK_COMPOSE_WINDOW_LABEL: &str = "quick-compose";
pub const MAXIMIZED_EVENT_NAME: &str = "window-maximized-changed";

/// Window style bits required on Windows for frameless Snap Layout and edge resize.
pub const WINDOWS_FRAMELESS_SNAP_STYLE_MASK: isize = 0x0004_0000 | 0x0002_0000 | 0x0001_0000;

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
        let mut guard = self
            .last_maximized
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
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
        self.last_maximized
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(MAIN_WINDOW_LABEL)
            .copied()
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
fn apply_windows_chrome_compat(window: &WebviewWindow) {
    use windows_sys::Win32::Foundation::HWND;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GWL_STYLE, GetWindowLongPtrW, SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE,
        SWP_NOZORDER, SetWindowLongPtrW, SetWindowPos,
    };

    let Ok(raw_hwnd) = window.hwnd() else {
        return;
    };
    let hwnd: HWND = raw_hwnd.0 as HWND;
    // SAFETY: `hwnd` is the live Win32 handle owned by this Tauri window.
    // Adding missing snap/resize style bits and notifying the frame via
    // `SWP_FRAMECHANGED` is non-destructive and preserves existing geometry.
    unsafe {
        let current_style = GetWindowLongPtrW(hwnd, GWL_STYLE);
        let next_style = ensure_frameless_snap_style(current_style);
        if next_style != current_style {
            SetWindowLongPtrW(hwnd, GWL_STYLE, next_style);
            SetWindowPos(
                hwnd,
                std::ptr::null_mut(),
                0,
                0,
                0,
                0,
                SWP_FRAMECHANGED | SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE,
            );
        }
    }
}

#[cfg(not(target_os = "windows"))]
fn apply_windows_chrome_compat(_window: &WebviewWindow) {}

pub fn apply_frameless_chrome(window: &WebviewWindow) {
    if !is_frameless_chrome_target(window.label()) {
        return;
    }
    if let Err(error) = window.set_decorations(false) {
        log::warn!("Could not disable native decorations on main window: {error}");
    }
    if let Err(error) = window.set_shadow(true) {
        log::warn!("Could not enable window shadow on main window: {error}");
    }
    apply_windows_chrome_compat(window);
}

pub fn configure_main_window(app: &tauri::App) {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        apply_frameless_chrome(&window);
        if let Ok(maximized) = window.is_maximized() {
            app.state::<WindowChromeTracker>()
                .record_maximized_for(MAIN_WINDOW_LABEL, maximized);
        }
    }
}

pub fn handle_window_resized(window: &Window) {
    let label = window.label();
    if !is_frameless_chrome_target(label) {
        return;
    }
    let Ok(maximized) = window.is_maximized() else {
        return;
    };
    if let Some(tracker) = window.app_handle().try_state::<WindowChromeTracker>() {
        if !tracker.record_maximized_for(label, maximized) {
            return;
        }
    }
    let _ = window.app_handle().emit_to(label, MAXIMIZED_EVENT_NAME, maximized);
}

#[tauri::command]
pub fn window_chrome_state(
    window: WebviewWindow,
    tracker: State<'_, WindowChromeTracker>,
) -> Result<WindowChromeState, String> {
    let maximized = window.is_maximized().map_err(|error| error.to_string())?;
    let decorated = window.is_decorated().map_err(|error| error.to_string())?;
    let resizable = window.is_resizable().map_err(|error| error.to_string())?;
    if is_frameless_chrome_target(window.label()) {
        tracker.record_maximized_for(window.label(), maximized);
    }
    Ok(WindowChromeState {
        maximized,
        decorated,
        resizable,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn window_state_flags_preserve_geometry_and_exclude_decorations() {
        let flags = window_state_flags();
        assert!(flags.contains(StateFlags::SIZE));
        assert!(flags.contains(StateFlags::POSITION));
        assert!(flags.contains(StateFlags::MAXIMIZED));
        assert!(flags.contains(StateFlags::VISIBLE));
        assert!(flags.contains(StateFlags::FULLSCREEN));
        assert!(
            !flags.contains(StateFlags::DECORATIONS),
            "legacy persisted decorated=true must never override frameless config"
        );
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
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            WS_MAXIMIZEBOX, WS_MINIMIZEBOX, WS_THICKFRAME,
        };
        let expected = (WS_THICKFRAME | WS_MINIMIZEBOX | WS_MAXIMIZEBOX) as isize;
        assert_eq!(WINDOWS_FRAMELESS_SNAP_STYLE_MASK, expected);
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
    fn window_chrome_state_serializes_in_camel_case() {
        let state = WindowChromeState {
            maximized: true,
            decorated: false,
            resizable: true,
        };
        let value = serde_json::to_value(state).expect("serialize chrome state");
        assert_eq!(
            value,
            serde_json::json!({
                "maximized": true,
                "decorated": false,
                "resizable": true
            })
        );
    }
}
