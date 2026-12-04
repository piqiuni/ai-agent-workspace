use tauri::{AppHandle, Emitter, Manager, UserAttentionType, Wry, menu::MenuItem};

use super::{EVENT_NAME, TRAY_ID, snapshot::AttentionSnapshot};

pub(super) fn tooltip_text(snapshot: &AttentionSnapshot) -> String {
    if snapshot.muted {
        return "Sovrel - tray alerts muted".to_string();
    }
    let mut parts = Vec::new();
    if snapshot.approvals > 0 {
        parts.push(format!("{} awaiting approval", snapshot.approvals));
    }
    if snapshot.failures > 0 {
        parts.push(format!("{} new turn failure", snapshot.failures));
    }
    if snapshot.completed > 0 {
        let reliable = snapshot
            .completion_sources
            .iter()
            .filter(|source| source.reliable)
            .map(|source| format!("{}: {}", source.provider, source.source))
            .collect::<Vec<_>>()
            .join(", ");
        parts.push(format!(
            "{} task completed ({})",
            snapshot.completed,
            if reliable.is_empty() {
                "unknown source"
            } else {
                reliable.as_str()
            }
        ));
        let unknown = snapshot.unknown_completion_providers();
        if !unknown.is_empty() {
            parts.push(format!("completion unknown: {}", unknown.join(", ")));
        }
    }
    if snapshot.running > 0 {
        parts.push(format!("{} turn running", snapshot.running));
    }
    if parts.is_empty() {
        "Sovrel".to_string()
    } else {
        format!("Sovrel - {}", parts.join(", "))
    }
}

pub(super) fn inbox_label(approvals: u32) -> String {
    match approvals {
        0 => "Approval inbox".to_string(),
        count => format!("Approval inbox ({count})"),
    }
}

pub(super) fn activity_label(running: u64) -> String {
    match running {
        0 => "Activity".to_string(),
        count => format!("Running ({count})"),
    }
}

pub(super) fn stop_user_attention(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.request_user_attention(None);
    }
}

pub(super) fn publish(
    app: &AppHandle,
    snapshot: AttentionSnapshot,
    previous: AttentionSnapshot,
    inbox_item: Option<MenuItem<Wry>>,
    activity_item: Option<MenuItem<Wry>>,
    new_alerts: u32,
    force_emit: bool,
) {
    // MenuItem::set_text dispatches to the main thread. Clone the item out of
    // the lock first so UI work never runs while the state mutex is held.
    if let Some(item) = inbox_item {
        if let Err(error) = item.set_text(inbox_label(snapshot.approvals)) {
            log::warn!("Could not set inbox menu label: {error}");
        }
    }
    if let Some(item) = activity_item {
        if let Err(error) = item.set_text(activity_label(snapshot.running)) {
            log::warn!("Could not set activity menu label: {error}");
        }
    }

    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        if let Err(error) = tray.set_tooltip(Some(tooltip_text(&snapshot))) {
            log::warn!("Could not set tray tooltip: {error}");
        }
    }

    if force_emit || snapshot != previous {
        // Counts only: no session titles, paths, cookies or model names.
        let _ = app.emit(EVENT_NAME, snapshot.clone());
    }

    if snapshot.muted {
        stop_user_attention(app);
        return;
    }
    if let Some(window) = app.get_webview_window("main") {
        if new_alerts > 0 {
            if !window.is_focused().unwrap_or(false) {
                if let Err(error) =
                    window.request_user_attention(Some(UserAttentionType::Informational))
                {
                    log::warn!("Could not request user attention: {error}");
                }
            }
        } else if snapshot.alert_total() == 0 && previous.alert_total() > 0 {
            let _ = window.request_user_attention(None);
        }
    }
}
