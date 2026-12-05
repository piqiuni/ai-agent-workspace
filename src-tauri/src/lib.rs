mod attention;
mod delegation_capability;
mod desktop_diagnostics;
mod device_challenge;
mod device_identity;
mod device_pairing;
mod device_types;
mod gateway;
mod job;
mod secret_bundle_crypto;
mod secret_bundle_ipc;
mod window_chrome;

use attention::{ACTIVITY_EVENT_NAME, ACTIVITY_MENU_ID, AttentionState, INBOX_MENU_ID, TRAY_ID};
use gateway::{GatewayState, GatewayStatus};
use std::thread;
use tauri::{
    Emitter, Manager, RunEvent, State, WindowEvent,
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

const MEMORY_TRIM_EVENT_NAME: &str = "sovrel:trim-memory";

/// Safe Chromium/WebView2 low-memory flags that preserve sandbox, CSP, and GPU acceleration.
const WEBVIEW2_LOW_MEMORY_FLAGS: &[(&str, &str)] = &[
    ("--disable-background-networking", "--disable-background-networking"),
    ("--disable-component-update", "--disable-component-update"),
    (
        "--disable-features=",
        "--disable-features=Translate,OptimizationHints,MediaRouter,DialMediaRouteProvider",
    ),
    ("--renderer-process-limit=", "--renderer-process-limit=2"),
    ("--js-flags=", "--js-flags=--max-old-space-size=256"),
];

pub(crate) fn build_webview2_browser_args(existing: Option<&str>) -> String {
    let base = existing.unwrap_or("").trim();
    let mut parts: Vec<String> = if base.is_empty() {
        Vec::new()
    } else {
        base.split_whitespace().map(str::to_owned).collect()
    };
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

#[cfg(target_os = "windows")]
fn configure_webview2_memory_env() {
    let existing = std::env::var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS").ok();
    let merged = build_webview2_browser_args(existing.as_deref());
    // SAFETY: invoked once at single-threaded process startup before Builder::default() spawns threads.
    unsafe {
        std::env::set_var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", merged);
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
fn hide_quick_compose(app: tauri::AppHandle, state: State<'_, GatewayState>) -> Result<(), String> {
    state.hide_quick_compose(&app)
}

#[tauri::command]
fn trim_webview_memory(app: tauri::AppHandle) -> bool {
    trigger_memory_trim(&app)
}

fn show_main(app: &tauri::AppHandle) {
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
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(window_chrome::window_state_flags())
                .build(),
        )
        .manage(GatewayState::default())
        .manage(AttentionState::default())
        .manage(window_chrome::WindowChromeTracker::default())
        .invoke_handler(tauri::generate_handler![
            gateway_status,
            restart_gateway,
            quit_app,
            open_logs_dir,
            hide_quick_compose,
            trim_webview_memory,
            window_chrome::window_chrome_state,
            attention::attention_snapshot,
            attention::set_attention_muted,
            attention::acknowledge_attention_completions,
            attention::consume_activity_open,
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
            let shortcut_result = app.global_shortcut().on_shortcut(
                desktop_diagnostics::QUICK_COMPOSE_SHORTCUT_SPEC,
                |app, _shortcut, event| {
                    if event.state == ShortcutState::Pressed {
                        let app = app.clone();
                        thread::spawn(move || {
                            let state = app.state::<GatewayState>();
                            if let Err(error) = state.toggle_quick_compose(&app) {
                                log::warn!("Could not toggle Quick Compose: {error}");
                            }
                        });
                    }
                },
            );
            if let Err(ref error) = shortcut_result {
                log::warn!("Could not register Ctrl+Shift+Space: {error}");
            }
            app.state::<GatewayState>().set_quick_compose_shortcut(
                desktop_diagnostics::QuickComposeShortcutStatus::from_registration_result(
                    shortcut_result,
                ),
            );
            app.state::<GatewayState>()
                .start_background(app.handle().clone());
            attention::start_monitor(app.handle());
            Ok(())
        })
        .on_window_event(|window, event| match event {
            WindowEvent::CloseRequested { api, .. } => {
                api.prevent_close();
                let _ = window.hide();
                let _ = trigger_memory_trim(window.app_handle());
            }
            WindowEvent::Resized(_) => {
                window_chrome::handle_window_resized(window);
                if window.is_minimized().unwrap_or(false) {
                    let _ = trigger_memory_trim(window.app_handle());
                }
            }
            _ => {}
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(|app_handle, event| {
        if matches!(event, RunEvent::Exit) {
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
    fn webview2_browser_args_apply_safe_low_memory_defaults() {
        let args = build_webview2_browser_args(None);
        assert!(args.contains("--disable-background-networking"));
        assert!(args.contains("--disable-component-update"));
        assert!(args.contains("--renderer-process-limit=2"));
        assert!(args.contains("--js-flags=--max-old-space-size=256"));
        assert!(!args.contains("--no-sandbox"));
        assert!(!args.contains("--disable-web-security"));
        assert!(!args.contains("--disable-gpu"));
    }

    #[test]
    fn webview2_browser_args_preserve_existing_overrides_without_duplicates() {
        let args = build_webview2_browser_args(Some(
            "--custom-flag --renderer-process-limit=4 --js-flags=--max-old-space-size=512",
        ));
        assert!(args.contains("--custom-flag"));
        assert!(args.contains("--renderer-process-limit=4"));
        assert!(!args.contains("--renderer-process-limit=2"));
        assert!(args.contains("--js-flags=--max-old-space-size=512"));
        assert!(!args.contains("--js-flags=--max-old-space-size=256"));
        assert!(args.contains("--disable-background-networking"));
    }

    #[test]
    fn desktop_bridge_permission_allows_trim_webview_memory() {
        let toml = include_str!("../permissions/desktop-bridge.toml");
        assert!(
            toml.contains("\"trim_webview_memory\""),
            "desktop-bridge.toml must allow trim_webview_memory in commands.allow"
        );
    }
}
