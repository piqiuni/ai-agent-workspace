use std::{
    collections::{HashMap, HashSet},
    fs,
    path::PathBuf,
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_notification::{ActionPerformed, NotificationExt};

pub const TARGET_EVENT: &str = "sovrel:open-notification-target";
const SETTINGS_FILE: &str = "notifications.json";
const MAX_DELIVERIES_PER_POLL: usize = 24;
const MAX_ID_LEN: usize = 240;
const MAX_HOST_LABEL_LEN: usize = 80;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum NotificationKind {
    Approval,
    Failure,
    Completion,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct NotificationSettings {
    pub enabled: bool,
    pub approvals: bool,
    pub failures: bool,
    pub completions: bool,
    pub show_host_name: bool,
}

impl Default for NotificationSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            approvals: true,
            failures: true,
            completions: true,
            show_host_name: true,
        }
    }
}

impl NotificationSettings {
    fn sanitized(self) -> Self {
        Self {
            enabled: self.enabled,
            approvals: self.approvals,
            failures: self.failures,
            completions: self.completions,
            show_host_name: self.show_host_name,
        }
    }

    fn allows(&self, kind: NotificationKind) -> bool {
        self.enabled
            && match kind {
                NotificationKind::Approval => self.approvals,
                NotificationKind::Failure => self.failures,
                NotificationKind::Completion => self.completions,
            }
    }
}

/// A navigation intent, never an authorization token. The WebView validates it
/// again before selecting a session or opening the Approval Inbox.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationTarget {
    pub kind: NotificationKind,
    pub host_id: String,
    pub session_id: String,
    pub request_id: Option<String>,
    pub turn_id: Option<String>,
    pub created_at: i64,
}

impl NotificationTarget {
    fn is_valid(&self) -> bool {
        if !safe_id(&self.host_id) || !safe_id(&self.session_id) {
            return false;
        }
        if self.created_at <= 0 {
            return false;
        }
        match self.kind {
            NotificationKind::Approval => {
                self.request_id.as_deref().is_some_and(safe_id)
                    && self.turn_id.is_none()
            }
            NotificationKind::Failure | NotificationKind::Completion => {
                self.turn_id.as_deref().is_some_and(safe_id)
                    && self.request_id.is_none()
            }
        }
    }
}

#[derive(Clone, Debug)]
pub struct NotificationIntent {
    pub key: String,
    pub kind: NotificationKind,
    pub host_label: String,
    pub target: NotificationTarget,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationCapabilities {
    pub desktop_supported: bool,
    pub permission: &'static str,
    pub platform: &'static str,
    pub focus_assist_hint: bool,
    pub last_error: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationTestResult {
    pub ok: bool,
    pub error: Option<String>,
}

struct NotificationInner {
    settings: NotificationSettings,
    config_path: Option<PathBuf>,
    pending: Option<NotificationTarget>,
    last_error: Option<String>,
}

pub struct NotificationState {
    inner: Mutex<NotificationInner>,
}

impl Default for NotificationState {
    fn default() -> Self {
        Self {
            inner: Mutex::new(NotificationInner {
                settings: NotificationSettings::default(),
                config_path: None,
                pending: None,
                last_error: None,
            }),
        }
    }
}

impl NotificationState {
    pub fn settings(&self) -> NotificationSettings {
        self.inner
            .lock()
            .map(|inner| inner.settings.clone())
            .unwrap_or_default()
    }

    fn set_last_error(&self, error: Option<String>) {
        if let Ok(mut inner) = self.inner.lock() {
            inner.last_error = error.map(|value| bounded_text(&value, 300));
        }
    }
}

pub fn epoch_ms() -> i64 {
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis())
        .unwrap_or(0);
    i64::try_from(millis).unwrap_or(i64::MAX)
}

fn bounded_text(value: &str, max: usize) -> String {
    value
        .chars()
        .filter(|character| !character.is_control())
        .take(max)
        .collect()
}

fn safe_id(value: &str) -> bool {
    let trimmed = value.trim();
    !trimmed.is_empty()
        && trimmed.len() <= MAX_ID_LEN
        && trimmed == value
        && !trimmed.chars().any(char::is_control)
}

fn safe_timestamp(value: Option<i64>, fallback: i64) -> i64 {
    match value {
        Some(value) if value > 0 => value.min(fallback),
        _ => fallback,
    }
}

fn read_string(record: &Value, key: &str) -> Option<String> {
    record
        .get(key)
        .and_then(Value::as_str)
        .filter(|value| safe_id(value))
        .map(str::to_owned)
}

fn request_id(request: &Value) -> Option<String> {
    match request.get("id") {
        Some(Value::String(value)) if safe_id(value) => Some(value.clone()),
        Some(Value::Number(value)) => Some(value.to_string()),
        _ => None,
    }
}

fn approval_method(method: &str) -> bool {
    method == "item/commandExecution/requestApproval"
        || method == "item/fileChange/requestApproval"
}

/// Converts a readable Host request snapshot into only actionable approvals.
pub fn approval_intents(
    value: &Value,
    host_id: &str,
    host_name: &str,
    now: i64,
) -> Vec<NotificationIntent> {
    if value.get("connected").and_then(Value::as_bool) != Some(true) {
        return Vec::new();
    }
    if value.get("hostStatus").and_then(Value::as_str) != Some("online") {
        return Vec::new();
    }
    let Some(requests) = value.get("requests").and_then(Value::as_array) else {
        return Vec::new();
    };
    requests
        .iter()
        .filter_map(|request| {
            let method = request.get("method").and_then(Value::as_str).unwrap_or("");
            if !approval_method(method) {
                return None;
            }
            let request_id = request_id(request)?;
            let params = request.get("params").unwrap_or(&Value::Null);
            let session_id = read_string(params, "threadId")?;
            let created_at = safe_timestamp(
                request.get("at").and_then(Value::as_i64),
                now,
            );
            let target = NotificationTarget {
                kind: NotificationKind::Approval,
                host_id: host_id.to_owned(),
                session_id,
                request_id: Some(request_id.clone()),
                turn_id: None,
                created_at,
            };
            if !target.is_valid() {
                return None;
            }
            Some(NotificationIntent {
                key: format!("{host_id}:{request_id}"),
                kind: NotificationKind::Approval,
                host_label: host_name.to_owned(),
                target,
            })
        })
        .collect()
}

pub fn failure_intents(value: &Value, now: i64) -> Vec<NotificationIntent> {
    let Some(failures) = value.get("failures").and_then(Value::as_array) else {
        return Vec::new();
    };
    failures
        .iter()
        .filter_map(|failure| {
            let host_id = read_string(failure, "hostId")?;
            let session_id = read_string(failure, "threadId")?;
            let turn_id = read_string(failure, "turnId")?;
            let created_at = safe_timestamp(
                failure.get("at").and_then(Value::as_i64),
                now,
            );
            let target = NotificationTarget {
                kind: NotificationKind::Failure,
                host_id: host_id.clone(),
                session_id: session_id.clone(),
                request_id: None,
                turn_id: Some(turn_id.clone()),
                created_at,
            };
            if !target.is_valid() {
                return None;
            }
            Some(NotificationIntent {
                key: format!("{host_id}:{session_id}:{turn_id}"),
                kind: NotificationKind::Failure,
                host_label: failure
                    .get("hostName")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned(),
                target,
            })
        })
        .collect()
}

pub fn completion_intents(value: &Value, now: i64) -> Vec<NotificationIntent> {
    let Some(completions) = value.get("completions").and_then(Value::as_array) else {
        return Vec::new();
    };
    completions
        .iter()
        .filter_map(|completion| {
            if completion.get("status").and_then(Value::as_str) != Some("completed") {
                return None;
            }
            let provider = completion
                .get("provider")
                .or_else(|| completion.get("providerId"))
                .and_then(Value::as_str)
                .unwrap_or("codex");
            if provider != "codex" {
                return None;
            }
            let host_id = read_string(completion, "hostId")?;
            let session_id = read_string(completion, "threadId")?;
            let turn_id = read_string(completion, "turnId")?;
            let created_at = safe_timestamp(
                completion
                    .get("endedAt")
                    .and_then(Value::as_i64)
                    .or_else(|| completion.get("at").and_then(Value::as_i64)),
                now,
            );
            let target = NotificationTarget {
                kind: NotificationKind::Completion,
                host_id: host_id.clone(),
                session_id: session_id.clone(),
                request_id: None,
                turn_id: Some(turn_id.clone()),
                created_at,
            };
            if !target.is_valid() {
                return None;
            }
            Some(NotificationIntent {
                key: format!("{host_id}:{session_id}:{turn_id}"),
                kind: NotificationKind::Completion,
                host_label: completion
                    .get("hostName")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned(),
                target,
            })
        })
        .collect()
}

pub fn select_fresh_intents(
    intents: Vec<NotificationIntent>,
    fresh_keys: &[String],
) -> Vec<NotificationIntent> {
    if intents.is_empty() || fresh_keys.is_empty() {
        return Vec::new();
    }
    let fresh: HashSet<&str> = fresh_keys.iter().map(String::as_str).collect();
    intents
        .into_iter()
        .filter(|intent| fresh.contains(intent.key.as_str()))
        .collect()
}

pub fn host_display_names(value: &Value) -> HashMap<String, String> {
    value
        .get("hosts")
        .and_then(Value::as_array)
        .map(|hosts| {
            hosts
                .iter()
                .filter_map(|host| {
                    let id = host.get("id").and_then(Value::as_str);
                    let name = host.get("name").and_then(Value::as_str);
                    id.zip(name).map(|(id, name)| (id.to_owned(), name.to_owned()))
                })
                .collect()
        })
        .unwrap_or_default()
}

fn stable_notification_id(key: &str) -> i32 {
    let digest = Sha256::digest(key.as_bytes());
    let value = u32::from_be_bytes([digest[0], digest[1], digest[2], digest[3]]);
    (value & 0x7fff_ffff) as i32
}

fn notification_body(kind: NotificationKind, host_label: &str, show_host_name: bool) -> String {
    let event = match kind {
        NotificationKind::Approval => "Approval required",
        NotificationKind::Failure => "Turn failed",
        NotificationKind::Completion => "Task completed",
    };
    let host = if show_host_name {
        let bounded = bounded_text(host_label, MAX_HOST_LABEL_LEN);
        bounded.trim().to_owned()
    } else {
        String::new()
    };
    if host.is_empty() {
        event.to_string()
    } else {
        format!("{event} - {host}")
    }
}

fn show_main(app: &AppHandle) {
    crate::webview_memory::set_main_webview_visible(app, true);
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn pending_target(app: &AppHandle, target: NotificationTarget) {
    show_main(app);
    if let Ok(mut inner) = app.state::<NotificationState>().inner.lock() {
        inner.pending = Some(target.clone());
    }
    let _ = app.emit(TARGET_EVENT, target);
}

fn handle_notification_action(app: &AppHandle, action: &ActionPerformed) {
    if action.action_id() != "tap" && action.action_id() != "default" {
        return;
    }
    let Some(value) = action
        .notification()
        .and_then(|notification| notification.extra().get("sovrelTarget"))
        .cloned()
    else {
        return;
    };
    let target: NotificationTarget = match serde_json::from_value(value) {
        Ok(target) => target,
        Err(error) => {
            log::warn!("Ignoring malformed notification target: {error}");
            return;
        }
    };
    if !target.is_valid() {
        log::warn!("Ignoring invalid notification target");
        return;
    }
    pending_target(app, target);
}

fn settings_path(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_config_dir()
        .ok()
        .map(|directory| directory.join(SETTINGS_FILE))
}

fn load_settings(path: Option<&PathBuf>) -> NotificationSettings {
    let Some(path) = path else {
        return NotificationSettings::default();
    };
    let Ok(text) = fs::read_to_string(path) else {
        return NotificationSettings::default();
    };
    serde_json::from_str::<NotificationSettings>(&text)
        .map(NotificationSettings::sanitized)
        .unwrap_or_default()
}

fn persist_settings(path: Option<&PathBuf>, settings: &NotificationSettings) -> Result<(), String> {
    let Some(path) = path else {
        return Err("notification settings directory is unavailable".to_string());
    };
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|error| format!("notification settings directory: {error}"))?;
    }
    let text = serde_json::to_string(settings)
        .map_err(|error| format!("notification settings serialization: {error}"))?;
    fs::write(path, text)
        .map_err(|error| format!("notification settings write: {error}"))
}

/// Loads persisted settings and installs the notification action handler. It is
/// called once during Tauri setup, before the attention worker can deliver.
pub fn initialize(app: &AppHandle) {
    let path = settings_path(app);
    let settings = load_settings(path.as_ref());
    let state = app.state::<NotificationState>();
    if let Ok(mut inner) = state.inner.lock() {
        inner.settings = settings.clone();
        inner.config_path = path;
    }

    let worker = app.clone();
    if let Err(error) = app
        .notification()
        .on_action(move |action| handle_notification_action(&worker, action))
    {
        log::warn!("Could not register notification action handler: {error}");
        state.set_last_error(Some(error.to_string()));
    }
}

#[tauri::command]
pub fn notification_settings(state: State<'_, NotificationState>) -> NotificationSettings {
    state.settings()
}

#[tauri::command]
pub fn notification_capabilities(
    state: State<'_, NotificationState>,
) -> NotificationCapabilities {
    let last_error = state
        .inner
        .lock()
        .map(|inner| inner.last_error.clone())
        .unwrap_or(None);
    NotificationCapabilities {
        desktop_supported: true,
        permission: "granted",
        platform: std::env::consts::OS,
        focus_assist_hint: cfg!(windows) || cfg!(target_os = "macos"),
        last_error,
    }
}

#[tauri::command]
pub fn set_notification_settings(
    state: State<'_, NotificationState>,
    settings: NotificationSettings,
) -> Result<NotificationSettings, String> {
    let settings = settings.sanitized();
    let path = state
        .inner
        .lock()
        .map(|inner| inner.config_path.clone())
        .unwrap_or(None);
    persist_settings(path.as_ref(), &settings)?;
    if let Ok(mut inner) = state.inner.lock() {
        inner.settings = settings.clone();
        inner.last_error = None;
    }
    Ok(settings)
}

#[tauri::command]
pub fn send_test_notification(app: AppHandle) -> NotificationTestResult {
    let state = app.state::<NotificationState>();
    let result = app
        .notification()
        .builder()
        .title("Sovrel")
        .body("Test notification - notifications are available on this device.")
        .show();
    match result {
        Ok(()) => {
            state.set_last_error(None);
            NotificationTestResult { ok: true, error: None }
        }
        Err(error) => {
            let raw = bounded_text(&error.to_string(), 300);
            let message = if raw.trim().is_empty() { "notification_send_failed".to_string() } else { raw };
            state.set_last_error(Some(message.clone()));
            NotificationTestResult {
                ok: false,
                error: Some(message),
            }
        }
    }
}

#[tauri::command]
pub fn consume_notification_target(
    state: State<'_, NotificationState>,
) -> Option<NotificationTarget> {
    state
        .inner
        .lock()
        .map(|mut inner| inner.pending.take())
        .unwrap_or(None)
}

/// Delivery adapter only. Attention collection, identity dedupe, and count
/// publication remain in `attention`.
pub fn deliver(app: &AppHandle, settings: &NotificationSettings, intents: Vec<NotificationIntent>) {
    if !settings.enabled {
        return;
    }
    let state = app.state::<NotificationState>();
    let mut delivered = 0;
    let mut failed = false;
    for intent in intents {
        if delivered >= MAX_DELIVERIES_PER_POLL || !settings.allows(intent.kind) {
            continue;
        }
        let body = notification_body(intent.kind, &intent.host_label, settings.show_host_name);
        let result = app
            .notification()
            .builder()
            .id(stable_notification_id(&intent.key))
            .title("Sovrel")
            .body(body)
            .auto_cancel()
            .extra("sovrelTarget", intent.target.clone())
            .show();
        delivered += 1;
        if let Err(error) = result {
            let message = bounded_text(&error.to_string(), 300);
            log::warn!("Could not deliver OS notification: {message}");
            state.set_last_error(Some(message));
            failed = true;
        }
    }
    if delivered > 0 && !failed {
        state.set_last_error(None);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn settings_default_to_opt_in_and_preserve_type_choices() {
        let settings = NotificationSettings::default();
        assert!(!settings.enabled);
        assert!(settings.approvals && settings.failures && settings.completions);
        assert!(settings.show_host_name);
        assert!(!settings.allows(NotificationKind::Approval));
    }

    #[test]
    fn actionable_approval_builds_a_session_bound_target() {
        let value = json!({
            "connected": true,
            "hostStatus": "online",
            "requests": [{
                "id": 41,
                "method": "item/commandExecution/requestApproval",
                "params": { "threadId": "thread-1" },
                "at": 1_700_000_000_000_i64
            }]
        });
        let intents = approval_intents(&value, "host-a", "Build host", 1_700_000_100_000);
        assert_eq!(intents.len(), 1);
        assert_eq!(intents[0].key, "host-a:41");
        assert_eq!(intents[0].target.session_id, "thread-1");
        assert_eq!(intents[0].target.request_id.as_deref(), Some("41"));
        assert_eq!(intents[0].target.created_at, 1_700_000_000_000);
        assert!(intents[0].target.is_valid());
    }

    #[test]
    fn disconnected_or_unroutable_approvals_do_not_become_intents() {
        let value = json!({
            "connected": true,
            "hostStatus": "online",
            "requests": [
                {
                    "id": 1,
                    "method": "item/commandExecution/requestApproval",
                    "params": {}
                },
                {
                    "id": 2,
                    "method": "mcpServer/elicitation/request",
                    "params": { "threadId": "thread-2" }
                }
            ]
        });
        assert!(approval_intents(&value, "host-a", "Host", 1).is_empty());
        let disconnected = json!({
            "connected": false,
            "hostStatus": "online",
            "requests": [{
                "id": 1,
                "method": "item/commandExecution/requestApproval",
                "params": { "threadId": "thread-1" }
            }]
        });
        assert!(approval_intents(&disconnected, "host-a", "Host", 1).is_empty());
    }

    #[test]
    fn failures_and_codex_completions_keep_turn_identity() {
        let failures = json!({
            "failures": [{
                "hostId": "host-a",
                "hostName": "Build host",
                "threadId": "thread-1",
                "turnId": "turn-1",
                "at": 10
            }]
        });
        let failure = failure_intents(&failures, 20);
        assert_eq!(failure.len(), 1);
        assert_eq!(failure[0].key, "host-a:thread-1:turn-1");
        assert_eq!(failure[0].target.turn_id.as_deref(), Some("turn-1"));

        let completions = json!({
            "completions": [
                {
                    "hostId": "host-a",
                    "hostName": "Build host",
                    "threadId": "thread-1",
                    "turnId": "turn-2",
                    "status": "completed",
                    "provider": "codex"
                },
                {
                    "hostId": "host-a",
                    "threadId": "thread-1",
                    "turnId": "turn-3",
                    "status": "completed",
                    "provider": "agy"
                }
            ]
        });
        let completion = completion_intents(&completions, 30);
        assert_eq!(completion.len(), 1);
        assert_eq!(completion[0].target.kind, NotificationKind::Completion);
    }

    #[test]
    fn fresh_intent_selection_uses_existing_attention_keys() {
        let targets = completion_intents(
            &json!({
                "completions": [{
                    "hostId": "host-a",
                    "threadId": "thread-1",
                    "turnId": "turn-2",
                    "status": "completed"
                }]
            }),
            1,
        );
        let fresh = select_fresh_intents(targets.clone(), &["host-a:thread-1:turn-2".to_string()]);
        assert_eq!(fresh.len(), 1);
        assert!(select_fresh_intents(targets, &["other".to_string()]).is_empty());
    }

    #[test]
    fn notification_body_never_includes_paths_or_unbounded_text() {
        let body = notification_body(
            NotificationKind::Approval,
            "Build host\nC:\\private\\secret",
            true,
        );
        assert_eq!(body, "Approval required - Build hostC:\\private\\secret");
        assert_eq!(
            notification_body(NotificationKind::Failure, "Build host", false),
            "Turn failed"
        );
    }

    #[test]
    fn stable_ids_are_deterministic_and_non_negative() {
        let first = stable_notification_id("host-a:42");
        assert_eq!(first, stable_notification_id("host-a:42"));
        assert!(first >= 0);
    }

    #[test]
    fn malformed_targets_fail_closed() {
        let target = NotificationTarget {
            kind: NotificationKind::Approval,
            host_id: "host-a".to_string(),
            session_id: "thread-1".to_string(),
            request_id: None,
            turn_id: Some("turn-1".to_string()),
            created_at: 1,
        };
        assert!(!target.is_valid());
        let invalid_chars = NotificationTarget {
            kind: NotificationKind::Failure,
            host_id: "host\n-a".to_string(),
            session_id: "thread-1".to_string(),
            request_id: None,
            turn_id: Some("turn-1".to_string()),
            created_at: 1,
        };
        assert!(!invalid_chars.is_valid());
    }
}
