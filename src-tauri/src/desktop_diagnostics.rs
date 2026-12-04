use serde::Serialize;
use std::{fmt::Display, fs, path::PathBuf, process::Command};
use tauri::{AppHandle, Manager};

pub const QUICK_COMPOSE_SHORTCUT_SPEC: &str = "CTRL+SHIFT+SPACE";
pub const QUICK_COMPOSE_SHORTCUT_LABEL: &str = "Ctrl+Shift+Space";

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickComposeShortcutStatus {
    pub shortcut: String,
    pub registered: bool,
    pub error: Option<String>,
}

impl QuickComposeShortcutStatus {
    pub fn from_registration_result<E: Display>(result: Result<(), E>) -> Self {
        match result {
            Ok(()) => Self {
                shortcut: QUICK_COMPOSE_SHORTCUT_LABEL.to_string(),
                registered: true,
                error: None,
            },
            Err(error) => {
                let detail = error.to_string().trim().to_string();
                Self {
                    shortcut: QUICK_COMPOSE_SHORTCUT_LABEL.to_string(),
                    registered: false,
                    error: Some(if detail.is_empty() {
                        "Global shortcut registration failed".to_string()
                    } else {
                        detail
                    }),
                }
            }
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogsDirOutcome {
    pub ok: bool,
    pub path: Option<String>,
    pub error: Option<LogsDirError>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogsDirError {
    pub code: String,
    pub message: String,
}

/// Open the Gateway log directory with the platform's file browser. The path is
/// always derived from the application data directory, never from the caller.
pub fn open_logs_dir(app: &AppHandle) -> LogsDirOutcome {
    let dir = match app.path().app_local_data_dir() {
        Ok(dir) => dir.join("logs"),
        Err(error) => {
            return logs_dir_error(
                "app_data_unavailable",
                format!("Cannot resolve app data directory: {error}"),
            );
        }
    };
    if let Err(error) = fs::create_dir_all(&dir) {
        return logs_dir_error(
            "create_failed",
            format!("Cannot create Gateway log directory: {error}"),
        );
    }

    let path = normal_process_path(dir);
    if let Err(error) = open_with_system_shell(&path) {
        return logs_dir_error(
            "open_failed",
            format!("Could not open {}: {error}", path.display()),
        );
    }
    LogsDirOutcome {
        ok: true,
        path: Some(path.to_string_lossy().into_owned()),
        error: None,
    }
}

fn logs_dir_error(code: &str, message: String) -> LogsDirOutcome {
    LogsDirOutcome {
        ok: false,
        path: None,
        error: Some(LogsDirError {
            code: code.to_string(),
            message,
        }),
    }
}

fn normal_process_path(path: PathBuf) -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        let value = path.to_string_lossy();
        if let Some(stripped) = value.strip_prefix(r"\\?\") {
            return PathBuf::from(stripped);
        }
    }
    path
}

fn open_with_system_shell(path: &PathBuf) -> std::io::Result<()> {
    let mut command = if cfg!(target_os = "windows") {
        Command::new("explorer.exe")
    } else if cfg!(target_os = "macos") {
        Command::new("open")
    } else {
        Command::new("xdg-open")
    };
    command.arg(path).spawn().map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gateway::GatewayState;

    #[test]
    fn shortcut_status_records_successful_registration() {
        let status = QuickComposeShortcutStatus::from_registration_result::<&str>(Ok(()));
        assert_eq!(status.shortcut, "Ctrl+Shift+Space");
        assert!(status.registered);
        assert_eq!(status.error, None);

        let json = serde_json::to_value(&status).expect("shortcut status must serialize");
        assert_eq!(json["shortcut"], "Ctrl+Shift+Space");
        assert_eq!(json["registered"], true);
        assert!(json["error"].is_null());
    }

    #[test]
    fn shortcut_status_records_conflict_error_and_fallback() {
        let conflict = QuickComposeShortcutStatus::from_registration_result(Err(
            "HotKey already registered by IME",
        ));
        assert_eq!(conflict.shortcut, "Ctrl+Shift+Space");
        assert!(!conflict.registered);
        assert_eq!(
            conflict.error.as_deref(),
            Some("HotKey already registered by IME")
        );

        let empty = QuickComposeShortcutStatus::from_registration_result(Err("   "));
        assert!(!empty.registered);
        assert_eq!(
            empty.error.as_deref(),
            Some("Global shortcut registration failed")
        );
    }

    #[test]
    fn gateway_state_preserves_shortcut_status_across_status_updates() {
        let state = GatewayState::default();
        assert_eq!(state.status().quick_compose_shortcut, None);

        let conflict = QuickComposeShortcutStatus::from_registration_result(Err(
            "HotKey already registered",
        ));
        state.set_quick_compose_shortcut(conflict.clone());
        assert_eq!(state.status().quick_compose_shortcut, Some(conflict.clone()));

        // Stopping or republishing gateway status must not wipe hotkey diagnostics.
        state.stop();
        assert_eq!(state.status().quick_compose_shortcut, Some(conflict));
    }
}
