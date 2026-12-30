mod attention;
mod delegation_capability;
mod desktop_diagnostics;
mod device_challenge;
mod device_identity;
mod device_pairing;
mod device_types;
mod gateway;
mod gateway_resources;
mod job;
mod notifications;
mod popout_window;
mod quick_window;
mod quick_window_capture;
mod quick_window_config;
mod secret_bundle_crypto;
mod secret_bundle_ipc;
mod webview_memory;
mod window_chrome;

use attention::{ACTIVITY_EVENT_NAME, ACTIVITY_MENU_ID, AttentionState, INBOX_MENU_ID, TRAY_ID};
use gateway::{GatewayState, GatewayStatus};
use std::{
    sync::atomic::{AtomicBool, AtomicU64, Ordering},
    thread,
    time::Duration,
};
use tauri::{
    Emitter, Manager, RunEvent, State, WindowEvent,
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
};
use webview_memory::MEMORY_TRIM_EVENT_NAME;
#[cfg(target_os = "windows")]
use webview_memory::configure_webview2_memory_env;

const BLUR_TRIM_DELAY: Duration = Duration::from_secs(45);

/// Tracks main-window focus state so working-set trimming and LOW/NORMAL
/// WebView2 memory target hints fire symmetrically after sustained unfocus
/// without interrupting active interaction or hiding visible windows.
#[derive(Debug)]
pub(crate) struct MemoryTrimState {
    focused: AtomicBool,
    blur_seq: AtomicU64,
    blur_low_memory: AtomicBool,
}

impl Default for MemoryTrimState {
    fn default() -> Self {
        Self {
            focused: AtomicBool::new(true),
            blur_seq: AtomicU64::new(0),
            blur_low_memory: AtomicBool::new(false),
        }
    }
}

impl MemoryTrimState {
    /// Returns `true` once when refocusing after blur-induced LOW memory mode.
    pub(crate) fn on_focus(&self) -> bool {
        self.focused.store(true, Ordering::SeqCst);
        self.blur_seq.fetch_add(1, Ordering::SeqCst);
        self.blur_low_memory.swap(false, Ordering::SeqCst)
    }

    pub(crate) fn on_blur(&self) -> u64 {
        self.focused.store(false, Ordering::SeqCst);
        self.blur_seq.fetch_add(1, Ordering::SeqCst) + 1
    }

    pub(crate) fn should_trim_for_blur(&self, expected_seq: u64) -> bool {
        !self.focused.load(Ordering::SeqCst) && self.blur_seq.load(Ordering::SeqCst) == expected_seq
    }

    /// Marks blur-induced LOW memory mode once per sustained blur cycle.
    pub(crate) fn mark_blur_low_memory(&self, expected_seq: u64) -> bool {
        if !self.should_trim_for_blur(expected_seq) {
            return false;
        }
        !self.blur_low_memory.swap(true, Ordering::SeqCst)
    }

    pub(crate) fn clear_blur_low_memory(&self) {
        self.blur_low_memory.store(false, Ordering::SeqCst);
    }
}

#[cfg(target_os = "windows")]
fn trim_process_working_set() -> bool {
    use windows_sys::Win32::System::Threading::GetCurrentProcess;
    unsafe extern "system" {
        fn SetProcessWorkingSetSize(
            h_process: *mut core::ffi::c_void,
            dw_minimum_working_set_size: usize,
            dw_maximum_working_set_size: usize,
        ) -> i32;
    }
    // SAFETY: Passing (usize::MAX, usize::MAX) to SetProcessWorkingSetSize on the
    // current process is the documented Win32 hint to trim unused resident pages.
    unsafe { SetProcessWorkingSetSize(GetCurrentProcess(), usize::MAX, usize::MAX) != 0 }
}

#[cfg(not(target_os = "windows"))]
fn trim_process_working_set() -> bool {
    true
}

fn trigger_memory_trim(app: &tauri::AppHandle) -> bool {
    let _ = app.emit(MEMORY_TRIM_EVENT_NAME, ());
    trim_process_working_set()
}

#[tauri::command]
fn gateway_status(state: State<'_, GatewayState>) -> GatewayStatus {
    state.status()
}

#[tauri::command]
fn restart_gateway(app: tauri::AppHandle, state: State<'_, GatewayState>) -> GatewayStatus {
    state.restart(&app)
}

#[tauri::command]
fn quit_app(app: tauri::AppHandle) {
    // `AppHandle::exit` follows the normal RunEvent::Exit path, where the
    // `app.run` callback stops the managed Gateway. Repeated calls are safe:
    // the process is already exiting.
    app.exit(0);
}

#[tauri::command]
fn open_logs_dir(app: tauri::AppHandle) -> gateway::LogsDirOutcome {
    gateway::open_logs_dir(&app)
}

#[tauri::command]
fn open_external_url(url: String) -> Result<(), String> {
    desktop_diagnostics::open_external_url(&url)
}

#[tauri::command]
fn hide_quick_compose(app: tauri::AppHandle, state: State<'_, GatewayState>) -> Result<(), String> {
    state.hide_quick_compose(&app)
}

#[tauri::command]
fn open_session_window(
    app: tauri::AppHandle,
    state: State<'_, GatewayState>,
    host_id: String,
    session_id: String,
    title: Option<String>,
) -> Result<String, String> {
    popout_window::open_session_window(&app, state.status(), &host_id, &session_id, title.as_deref())
}

#[tauri::command]
fn trim_webview_memory(app: tauri::AppHandle) -> bool {
    trigger_memory_trim(&app)
}

fn show_main(app: &tauri::AppHandle) {
    if let Some(trim_state) = app.try_state::<MemoryTrimState>() {
        trim_state.clear_blur_low_memory();
    }
    webview_memory::set_main_webview_visible(app, true);
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn install_tray(app: &mut tauri::App) -> tauri::Result<()> {
    let inbox = MenuItem::with_id(app, INBOX_MENU_ID, "Approval inbox", true, None::<&str>)?;
    let activity = MenuItem::with_id(app, ACTIVITY_MENU_ID, "Activity", true, None::<&str>)?;
    let open = MenuItem::with_id(app, "open", "Open Sovrel", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&inbox, &activity, &open, &quit])?;

    let mut tray = TrayIconBuilder::with_id(TRAY_ID)
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "inbox" => show_main(app),
            "activity" => {
                show_main(app);
                app.state::<AttentionState>().mark_activity_open();
                let _ = app.emit(ACTIVITY_EVENT_NAME, ());
            }
            "open" => show_main(app),
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if matches!(
                event,
                TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                }
            ) {
                show_main(tray.app_handle());
            }
        });

    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    app.state::<AttentionState>().attach_inbox_item(inbox);
    app.state::<AttentionState>().attach_activity_item(activity);
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(target_os = "windows")]
    configure_webview2_memory_env();

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            show_main(app);
        }))
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_notification::init())
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(window_chrome::window_state_flags())
                .with_denylist(&[
                    window_chrome::MAIN_WINDOW_LABEL,
                    window_chrome::QUICK_COMPOSE_WINDOW_LABEL,
                ])
                .build(),
        )
        .manage(GatewayState::default())
        .manage(AttentionState::default())
        .manage(notifications::NotificationState::default())
        .manage(MemoryTrimState::default())
        .manage(webview_memory::MainWebviewVisibilityState::default())
        .manage(window_chrome::WindowChromeTracker::default())
        .manage(window_chrome::MainWindowStateManager::default())
        .manage(quick_window::QuickWindowManager::default())
        .invoke_handler(tauri::generate_handler![
            gateway_status,
            restart_gateway,
            quit_app,
            open_logs_dir,
            open_external_url,
            hide_quick_compose,
            open_session_window,
            trim_webview_memory,
            window_chrome::window_chrome_state,
            quick_window::update_quick_window_shortcut,
            quick_window::confirm_quick_window_ready,
            quick_window::set_quick_window_pinned,
            quick_window::get_quick_window_state,
            quick_window::set_quick_window_behavior,
            quick_window::resize_quick_window,
            quick_window::reset_quick_window_bounds,
            quick_window::open_in_main_window,
            quick_window_capture::capture_quick_window_screen,
            attention::attention_snapshot,
            attention::set_attention_muted,
            attention::acknowledge_attention_completions,
            attention::consume_activity_open,
            notifications::notification_settings,
            notifications::notification_capabilities,
            notifications::set_notification_settings,
            notifications::send_test_notification,
            notifications::consume_notification_target,
            delegation_capability::issue_delegation_capability,
            device_pairing::device_identity_status,
            device_pairing::device_pairing_redeem,
            device_pairing::device_pairing_probe,
            device_challenge::device_sign_challenge,
            secret_bundle_ipc::secret_bundle_seal_upload,
            secret_bundle_ipc::secret_bundle_fetch_unseal
        ])
        .setup(|app| {
            if cfg!(debug_assertions) {
                app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(log::LevelFilter::Info)
                        .build(),
                )?;
            }
            window_chrome::configure_main_window(app);
            install_tray(app)?;
            notifications::initialize(app.handle());
            let gateway_state = app.state::<GatewayState>();
            let quick_mgr = app.state::<quick_window::QuickWindowManager>();
            quick_window::register_startup_shortcut(app.handle(), &gateway_state, &quick_mgr);
            app.state::<GatewayState>()
                .start_background(app.handle().clone());
            attention::start_monitor(app.handle());
            Ok(())
        })
        .on_window_event(|window, event| match event {
            WindowEvent::CloseRequested { api, .. } => {
                if window.label().starts_with("session-") {
                    let _ = trigger_memory_trim(window.app_handle());
                    return;
                }
                if window.label() == window_chrome::MAIN_WINDOW_LABEL {
                    window_chrome::persist_main_window_state_now(window);
                }
                api.prevent_close();
                let _ = window.hide();
                if window.label() == window_chrome::MAIN_WINDOW_LABEL {
                    if let Some(trim_state) = window.app_handle().try_state::<MemoryTrimState>() {
                        trim_state.clear_blur_low_memory();
                    }
                    webview_memory::set_main_webview_visible(window.app_handle(), false);
                    let _ = trigger_memory_trim(window.app_handle());
                } else if window.label() == window_chrome::QUICK_COMPOSE_WINDOW_LABEL {
                    let mgr = window.app_handle().state::<quick_window::QuickWindowManager>();
                    quick_window::notify_quick_window_hidden(window.app_handle(), &mgr);
                }
            }
            WindowEvent::Resized(_) => {
                window_chrome::handle_window_resized(window);
                if window.label() == window_chrome::MAIN_WINDOW_LABEL {
                    window_chrome::handle_main_window_geometry_event(window);
                    if window.is_minimized().unwrap_or(false) {
                        if let Some(trim_state) = window.app_handle().try_state::<MemoryTrimState>() {
                            trim_state.clear_blur_low_memory();
                        }
                        webview_memory::set_main_webview_visible(window.app_handle(), false);
                        let _ = trigger_memory_trim(window.app_handle());
                    } else if window.is_visible().unwrap_or(true) {
                        webview_memory::set_main_webview_visible(window.app_handle(), true);
                    }
                }
                if window.label() == window_chrome::QUICK_COMPOSE_WINDOW_LABEL {
                    let mgr = window.app_handle().state::<quick_window::QuickWindowManager>();
                    quick_window::record_quick_window_geometry(window.app_handle(), &mgr);
                } else if window.label() != window_chrome::MAIN_WINDOW_LABEL
                    && window.is_minimized().unwrap_or(false)
                {
                    let _ = trigger_memory_trim(window.app_handle());
                }
            }
            WindowEvent::Moved(_) => {
                if window.label() == window_chrome::MAIN_WINDOW_LABEL {
                    window_chrome::handle_main_window_geometry_event(window);
                } else if window.label() == window_chrome::QUICK_COMPOSE_WINDOW_LABEL {
                    let mgr = window.app_handle().state::<quick_window::QuickWindowManager>();
                    quick_window::record_quick_window_geometry(window.app_handle(), &mgr);
                }
            }
            WindowEvent::Focused(focused) => {
                if window.label() == window_chrome::QUICK_COMPOSE_WINDOW_LABEL {
                    if !*focused {
                        let mgr = window.app_handle().state::<quick_window::QuickWindowManager>();
                        quick_window::handle_quick_window_blur(window.app_handle(), &mgr);
                    }
                    return;
                }
                if window.label() != window_chrome::MAIN_WINDOW_LABEL {
                    return;
                }
                let _ = window.app_handle().emit_to(
                    window_chrome::MAIN_WINDOW_LABEL,
                    "sovrel:window-focus",
                    *focused,
                );
                let trim_state = window.app_handle().state::<MemoryTrimState>();
                if *focused {
                    let restore_normal = trim_state.on_focus();
                    if !window.is_minimized().unwrap_or(false) && window.is_visible().unwrap_or(true)
                    {
                        webview_memory::set_main_webview_visible(window.app_handle(), true);
                        // Visible blurred windows keep WebView2 visible, so restore NORMAL even when
                        // visibility transition early-returns.
                        if restore_normal {
                            if let Some(win) =
                                window.app_handle().get_webview_window(window_chrome::MAIN_WINDOW_LABEL)
                            {
                                webview_memory::set_webview_memory_target(&win, false);
                            }
                        }
                    }
                } else {
                    let seq = trim_state.on_blur();
                    let app_handle = window.app_handle().clone();
                    thread::spawn(move || {
                        thread::sleep(BLUR_TRIM_DELAY);
                        let state = app_handle.state::<MemoryTrimState>();
                        if state.should_trim_for_blur(seq) {
                            let _ = trigger_memory_trim(&app_handle);
                            // Blurred visible windows may only lower memory target (LOW); never
                            // call SetIsVisible(false) or TrySuspend while the window is visible.
                            if let Some(win) =
                                app_handle.get_webview_window(window_chrome::MAIN_WINDOW_LABEL)
                            {
                                if !win.is_minimized().unwrap_or(false)
                                    && win.is_visible().unwrap_or(true)
                                    && state.mark_blur_low_memory(seq)
                                {
                                    webview_memory::set_webview_memory_target(&win, true);
                                }
                            }
                        }
                    });
                }
            }
            _ => {}
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(|app_handle, event| {
        if matches!(event, RunEvent::Exit) {
            window_chrome::flush_main_window_state_on_exit(app_handle);
            if let Some(state) = app_handle.try_state::<GatewayState>() {
                state.stop();
            }
            attention::stop_monitor(app_handle);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn memory_trim_state_cancels_pending_blur_trim_when_refocused() {
        let state = MemoryTrimState::default();
        let seq1 = state.on_blur();
        assert!(state.should_trim_for_blur(seq1));
        assert!(!state.on_focus());
        assert!(!state.should_trim_for_blur(seq1));
        let seq2 = state.on_blur();
        assert!(!state.should_trim_for_blur(seq1));
        assert!(state.should_trim_for_blur(seq2));
        assert!(state.mark_blur_low_memory(seq2));
        assert!(!state.mark_blur_low_memory(seq2), "LOW hint must deduplicate per blur cycle");
        assert!(!state.mark_blur_low_memory(seq1), "stale blur seq must not lower memory target");
        assert!(state.on_focus(), "refocus after LOW mode must restore NORMAL once");
        assert!(!state.on_focus(), "repeated focus must not issue redundant NORMAL restore");
        let seq3 = state.on_blur();
        assert!(state.mark_blur_low_memory(seq3));
        state.clear_blur_low_memory();
        assert!(!state.on_focus(), "clearing on hide/minimize avoids redundant NORMAL restore");
    }

    #[test]
    fn desktop_bridge_permission_allows_trim_webview_memory_and_open_external_url() {
        let toml = include_str!("../permissions/desktop-bridge.toml");
        assert!(
            toml.contains("\"trim_webview_memory\""),
            "desktop-bridge.toml must allow trim_webview_memory in commands.allow"
        );
        assert!(
            toml.contains("\"open_external_url\""),
            "desktop-bridge.toml must allow open_external_url in commands.allow"
        );
        assert!(
            toml.contains("\"open_session_window\""),
            "desktop-bridge.toml must allow open_session_window in commands.allow"
        );
        for cmd in [
            "update_quick_window_shortcut",
            "confirm_quick_window_ready",
            "set_quick_window_pinned",
            "get_quick_window_state",
            "set_quick_window_behavior",
            "resize_quick_window",
            "reset_quick_window_bounds",
            "open_in_main_window",
            "capture_quick_window_screen",
        ] {
            assert!(
                toml.contains(cmd),
                "desktop-bridge.toml must allow {cmd} in commands.allow"
            );
        }
    }

    #[test]
    fn capabilities_include_popout_session_window_wildcard() {
        for (name, raw) in [
            ("default.json", include_str!("../capabilities/default.json")),
            ("gateway-remote.json", include_str!("../capabilities/gateway-remote.json")),
        ] {
            let doc: serde_json::Value =
                serde_json::from_str(raw).unwrap_or_else(|e| panic!("{name} invalid json: {e}"));
            let windows: Vec<&str> = doc["windows"]
                .as_array()
                .unwrap_or_else(|| panic!("{name} missing windows array"))
                .iter()
                .filter_map(|v| v.as_str())
                .collect();
            assert!(windows.contains(&"session-*"), "{name} must allow session-* windows");
        }
    }

    #[test]
    fn capabilities_grant_full_window_controls_and_desktop_bridge_for_local_and_remote() {
        let required_window_permissions = [
            "core:window:allow-minimize",
            "core:window:allow-maximize",
            "core:window:allow-unmaximize",
            "core:window:allow-toggle-maximize",
            "core:window:allow-internal-toggle-maximize",
            "core:window:allow-close",
            "core:window:allow-is-maximized",
            "core:window:allow-start-dragging",
            "allow-desktop-bridge",
        ];

        for (name, raw) in [
            ("default.json", include_str!("../capabilities/default.json")),
            (
                "gateway-remote.json",
                include_str!("../capabilities/gateway-remote.json"),
            ),
        ] {
            let doc: serde_json::Value =
                serde_json::from_str(raw).unwrap_or_else(|e| panic!("{name} invalid json: {e}"));
            let perms: Vec<&str> = doc["permissions"]
                .as_array()
                .unwrap_or_else(|| panic!("{name} missing permissions array"))
                .iter()
                .filter_map(|value| value.as_str())
                .collect();
            for required in required_window_permissions {
                assert!(
                    perms.contains(&required),
                    "{name} is missing required permission {required}"
                );
            }
            assert!(
                !perms.contains(&"core:window:allow-destroy"),
                "{name} must not grant core:window:allow-destroy (close hides to tray)"
            );
        }
    }
}
