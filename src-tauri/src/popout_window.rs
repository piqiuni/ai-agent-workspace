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

pub(crate) fn build_popout_url(
    base: &Url,
    host_id: &str,
    session_id: &str,
) -> Result<Url, String> {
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
    let mut url = base.clone();
    url.set_path("/");
    url.set_query(None);
    url.set_fragment(None);
    url.query_pairs_mut()
        .append_pair("mode", "popout")
        .append_pair("host", clean_host)
        .append_pair("session", clean_session);
    Ok(url)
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
    let base = if cfg!(debug_assertions) {
        main.url().map_err(|error| error.to_string())?
    } else {
        Url::parse(&base_url).map_err(|error| error.to_string())?
    };
    let url = build_popout_url(&base, host_id, session_id)?;

    let clean_title = title
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .map(|t| format!("Sovrel — {t}"))
        .unwrap_or_else(|| "Sovrel".to_string());

    let win = WebviewWindowBuilder::new(app, &label, WebviewUrl::External(url))
        .title(clean_title)
        .background_color(crate::window_chrome::shell_background_color())
        .additional_browser_args(&crate::webview_memory::resolved_webview2_browser_args(app))
        .inner_size(1120.0, 780.0)
        .min_inner_size(680.0, 480.0)
        .resizable(true)
        .decorations(false)
        .shadow(true)
        .center()
        .build()
        .map_err(|error| format!("Could not open session window: {error}"))?;
    crate::webview_memory::configure_webview2_defaults(&win, crate::window_chrome::SHELL_BACKGROUND_RGBA);
    Ok(label)
}

#[cfg(test)]
mod tests {
    use super::{build_popout_url, session_window_label};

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

    #[test]
    fn popout_url_replaces_inherited_route_and_encodes_identity() {
        let base = url::Url::parse("http://127.0.0.1:8060/old/path?x=1#fragment")
            .expect("valid base");
        let built = build_popout_url(&base, "host-1", "agy:conv 1").expect("valid popout URL");
        assert_eq!(built.path(), "/");
        assert_eq!(built.fragment(), None);
        let params = built
            .query_pairs()
            .map(|(key, value)| (key.to_string(), value.to_string()))
            .collect::<Vec<_>>();
        assert_eq!(
            params,
            vec![
                ("mode".to_string(), "popout".to_string()),
                ("host".to_string(), "host-1".to_string()),
                ("session".to_string(), "agy:conv 1".to_string()),
            ]
        );
        assert!(build_popout_url(&base, "", "s").is_err());
        assert!(build_popout_url(&base, "h", "bad\nid").is_err());
    }
}
