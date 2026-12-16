use serde::Serialize;
#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;
use std::{fmt::Display, fs, path::PathBuf, process::Command};
use tauri::{AppHandle, Manager};
use url::Url;

const MAX_EXTERNAL_URL_LEN: usize = 4096;

pub const QUICK_COMPOSE_SHORTCUT_SPEC: &str = "CTRL+SHIFT+SPACE";
pub const QUICK_COMPOSE_SHORTCUT_LABEL: &str = "Ctrl+Shift+Space";

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickComposeShortcutStatus {
    pub shortcut: String,
    pub registered: bool,
    /// Stable UI state: registered | conflict | unavailable | disabled.
    pub status: String,
    pub error: Option<String>,
}

impl QuickComposeShortcutStatus {
    pub fn from_registration_result<E: Display>(result: Result<(), E>) -> Self {
        Self::from_registration_result_for(QUICK_COMPOSE_SHORTCUT_LABEL, result)
    }

    pub fn from_registration_result_for<E: Display>(label: &str, result: Result<(), E>) -> Self {
        let shortcut = if label.trim().is_empty() {
            QUICK_COMPOSE_SHORTCUT_LABEL.to_string()
        } else {
            label.trim().to_string()
        };
        match result {
            Ok(()) => Self {
                shortcut,
                registered: true,
                status: "registered".to_string(),
                error: None,
            },
            Err(error) => {
                let detail = error.to_string().trim().to_string();
                let message = if detail.is_empty() {
                    "Global shortcut registration failed".to_string()
                } else {
                    detail
                };
                Self {
                    shortcut,
                    registered: false,
                    status: classify_shortcut_error(&message),
                    error: Some(message),
                }
            }
        }
    }

    pub fn disabled(label: &str) -> Self {
        let shortcut = if label.trim().is_empty() {
            QUICK_COMPOSE_SHORTCUT_LABEL.to_string()
        } else {
            label.trim().to_string()
        };
        Self {
            shortcut,
            registered: false,
            status: "disabled".to_string(),
            error: None,
        }
    }
}

fn classify_shortcut_error(message: &str) -> String {
    let lower = message.to_ascii_lowercase();
    if lower.contains("already registered")
        || lower.contains("conflict")
        || lower.contains("in use")
        || lower.contains("occupied")
    {
        "conflict".to_string()
    } else {
        "unavailable".to_string()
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

/// Validates that an external URL uses an explicit `http://` or `https://`
/// scheme with a valid host and contains no ASCII control characters.
pub fn validate_external_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("External URL must not be empty".to_string());
    }
    if trimmed.len() > MAX_EXTERNAL_URL_LEN {
        return Err("External URL exceeds maximum allowed length".to_string());
    }
    if trimmed.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return Err("External URL contains invalid control characters".to_string());
    }
    let parsed = Url::parse(trimmed).map_err(|_| "External URL is malformed".to_string())?;
    match parsed.scheme() {
        "http" | "https" => {}
        scheme => {
            return Err(format!(
                "Unsupported URL protocol '{scheme}': only http and https are allowed"
            ));
        }
    }
    if !parsed.has_host() {
        return Err("External URL must include a valid host".to_string());
    }
    Ok(parsed.into())
}

/// Opens a validated `http://` or `https://` URL in the user's default system
/// browser without invoking an intermediate shell interpreter.
pub fn open_external_url(raw: &str) -> Result<(), String> {
    let validated = validate_external_url(raw)?;
    open_url_with_system_browser(&validated)
        .map_err(|error| format!("Could not launch system browser: {error}"))
}

fn open_url_with_system_browser(url: &str) -> std::io::Result<()> {
    #[cfg(target_os = "windows")]
    {
        let mut command = Command::new("rundll32.exe");
        command
            .args(["url.dll,FileProtocolHandler", url])
            .creation_flags(0x0800_0000);
        command.spawn().map(|_| ())
    }
    #[cfg(target_os = "macos")]
    {
        Command::new("open").arg(url).spawn().map(|_| ())
    }
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        Command::new("xdg-open").arg(url).spawn().map(|_| ())
    }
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
        assert_eq!(json["status"], "registered");
        assert!(json["error"].is_null());
    }

    #[test]
    fn shortcut_status_records_conflict_error_and_fallback() {
        let conflict = QuickComposeShortcutStatus::from_registration_result(Err(
            "HotKey already registered by IME",
        ));
        assert_eq!(conflict.shortcut, "Ctrl+Shift+Space");
        assert!(!conflict.registered);
        assert_eq!(conflict.status, "conflict");
        assert_eq!(
            conflict.error.as_deref(),
            Some("HotKey already registered by IME")
        );

        let empty = QuickComposeShortcutStatus::from_registration_result(Err("   "));
        assert!(!empty.registered);
        assert_eq!(empty.status, "unavailable");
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

    #[test]
    fn validate_external_url_accepts_http_and_https_loopback_and_public() {
        assert_eq!(
            validate_external_url("http://127.0.0.1:3000/").as_deref(),
            Ok("http://127.0.0.1:3000/")
        );
        assert_eq!(
            validate_external_url("  http://127.0.0.1:8060/svc/abc/?foo=1&bar=2  ").as_deref(),
            Ok("http://127.0.0.1:8060/svc/abc/?foo=1&bar=2")
        );
        assert_eq!(
            validate_external_url("https://example.com/docs#top").as_deref(),
            Ok("https://example.com/docs#top")
        );
    }

    #[test]
    fn validate_external_url_rejects_non_http_schemes_and_malformed_inputs() {
        for rejected in [
            "",
            "   ",
            "file:///C:/Windows/win.ini",
            "javascript:alert(1)",
            "data:text/html,<script>alert(1)</script>",
            "ftp://example.com/file.txt",
            "ms-msdt:/id PCWDiagnostic",
            "cmd://calc.exe",
            "http://",
            "http://127.0.0.1:3000/\r\ncalc.exe",
            "https://example.com/\0null",
        ] {
            assert!(
                validate_external_url(rejected).is_err(),
                "expected URL to be rejected: {rejected:?}"
            );
        }
        let oversized = format!("https://example.com/{}", "a".repeat(MAX_EXTERNAL_URL_LEN));
        assert!(validate_external_url(&oversized).is_err());
    }
}
