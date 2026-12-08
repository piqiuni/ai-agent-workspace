use crate::gateway::GatewayStatus;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};
use url::Url;

const MAX_POPOUT_SESSION_WINDOWS: usize = 6;

pub(crate) fn session_window_label(host_id: &str, session_id: &str) -> Result<String, String> {
    let clean_host = host_id.trim();
    let clean_session = session_id.trim();
    if clean_host.is_empty()
        || clean_session.is_empty()
        || clean_host.len() > 256
        || clean_session.len() > 256
        || clean_host.chars().any(char::is_control)
        || clean_session.chars().any(char::is_control)
    {
        return Err("Invalid host or session identifier for popout window".to_string());
    }
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in clean_host
        .as_bytes()
        .iter()
        .chain(std::iter::once(&0u8))
        .chain(clean_session.as_bytes().iter())
    {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    Ok(format!("session-{hash:016x}"))
}

pub fn open_session_window(
    app: &AppHandle,
    status: GatewayStatus,
    host_id: &str,
    session_id: &str,
    title: Option<&str>,
) -> Result<String, String> {
    let label = session_window_label(host_id, session_id)?;
    if let Some(existing) = app.get_webview_window(&label) {
        let _ = existing.unminimize();
        let _ = existing.show();
        let _ = existing.set_focus();
        return Ok(label);
    }

    let open_popouts = app
        .webview_windows()
        .keys()
        .filter(|name| name.starts_with("session-"))
        .count();
    if open_popouts >= MAX_POPOUT_SESSION_WINDOWS {
        return Err(format!(
            "Maximum of {MAX_POPOUT_SESSION_WINDOWS} concurrent popout windows reached"
        ));
    }

    if status.phase != "ready" {
        return Err("Gateway is not ready".to_string());
    }

    let main = app
        .get_webview_window("main")
        .ok_or_else(|| "Main application window is unavailable".to_string())?;
    let base_url = status
        .base_url
        .ok_or_else(|| "Gateway URL is unavailable".to_string())?;
    let mut url = if cfg!(debug_assertions) {
        main.url().map_err(|error| error.to_string())?
    } else {
        Url::parse(&base_url).map_err(|error| error.to_string())?
    };
    url.set_query(None);
    url.query_pairs_mut()
        .append_pair("mode", "popout")
        .append_pair("host", host_id.trim())
        .append_pair("session", session_id.trim());

    let clean_title = title
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .map(|t| format!("Sovrel — {t}"))
        .unwrap_or_else(|| "Sovrel".to_string());

    WebviewWindowBuilder::new(app, &label, WebviewUrl::External(url))
        .title(clean_title)
        .inner_size(1120.0, 780.0)
        .min_inner_size(680.0, 480.0)
        .resizable(true)
        .decorations(false)
        .shadow(true)
        .center()
        .build()
        .map(|_| label)
        .map_err(|error| format!("Could not open session window: {error}"))
}

#[cfg(test)]
mod tests {
    use super::session_window_label;

    #[test]
    fn deterministic_safe_popout_labels() {
        let a1 = session_window_label("h1", "agy:conv-1").expect("valid label");
        let a2 = session_window_label("h1", "agy:conv-1").expect("valid label");
        let b = session_window_label("h1", "codex-2").expect("valid label");
        assert_eq!(a1, a2);
        assert_ne!(a1, b);
        assert!(a1.starts_with("session-"));
        assert!(session_window_label("", "s").is_err());
        assert!(session_window_label("h", "bad\nid").is_err());
    }
}
