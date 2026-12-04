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
            }
            WindowEvent::Resized(_) => {
                window_chrome::handle_window_resized(window);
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
