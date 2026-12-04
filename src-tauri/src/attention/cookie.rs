use std::{
    io::{Read, Write},
    net::{SocketAddr, TcpStream},
    time::Duration,
};

use serde_json::Value;
use tauri::{AppHandle, Manager};
use url::Url;

use crate::gateway::GatewayState;

const CONNECT_TIMEOUT: Duration = Duration::from_millis(400);
const READ_TIMEOUT: Duration = Duration::from_millis(1500);
const MAX_RESPONSE_BYTES: usize = 1024 * 1024;
// The Hub session cookie name (server/src/auth.ts). Only the value is read, in
// memory, from the WebView2 cookie store; it is never persisted or logged.
const SESSION_COOKIE: &str = "ch_session";

pub(super) enum CookieRead {
    Found(String),
    Missing,
    Unavailable,
}

pub(super) fn read_session_cookie(app: &AppHandle) -> CookieRead {
    let Some(window) = app.get_webview_window("main") else {
        return CookieRead::Unavailable;
    };
    let cookies = match window.cookies() {
        Ok(cookies) => cookies,
        Err(error) => {
            log::warn!("Could not read attention cookies: {error}");
            return CookieRead::Unavailable;
        }
    };
    match cookies
        .into_iter()
        .find(|cookie| cookie.name() == SESSION_COOKIE)
        .map(|cookie| cookie.value().to_string())
    {
        Some(value) if is_safe_cookie_value(&value) => CookieRead::Found(value),
        Some(_) => CookieRead::Unavailable,
        None => CookieRead::Missing,
    }
}

pub(super) fn is_safe_cookie_value(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 4096
        && value.bytes().all(|byte| {
            byte.is_ascii_alphanumeric()
                || matches!(byte, b'-' | b'_' | b'.' | b'~' | b'+' | b'/' | b'=')
        })
}

pub(super) fn gateway_address(app: &AppHandle) -> Option<SocketAddr> {
    let status = app.state::<GatewayState>().status();
    let Some(base_url) = status.base_url else {
        return None;
    };
    let url = Url::parse(&base_url).ok()?;
    let host = url.host_str();
    if host != Some("127.0.0.1") && host != Some("localhost") {
        return None;
    }
    let port = url.port().unwrap_or(8060);
    Some(SocketAddr::from(([127, 0, 0, 1], port)))
}

pub(super) enum JsonRead {
    Ok(Value),
    Unauthorized,
    Error,
}

pub(super) fn get_json(address: SocketAddr, path: &str, cookie: &str) -> JsonRead {
    let mut stream = match TcpStream::connect_timeout(&address, CONNECT_TIMEOUT) {
        Ok(stream) => stream,
        Err(_) => return JsonRead::Error,
    };
    let _ = stream.set_read_timeout(Some(READ_TIMEOUT));
    let _ = stream.set_write_timeout(Some(READ_TIMEOUT));

    let request = format!(
        "GET {path} HTTP/1.1\r\nHost: {host}:{port}\r\nAccept: application/json\r\nCookie: {cookie_name}={cookie}\r\nConnection: close\r\n\r\n",
        host = address.ip(),
        port = address.port(),
        cookie_name = SESSION_COOKIE,
        cookie = cookie,
    );
    if stream.write_all(request.as_bytes()).is_err() {
        return JsonRead::Error;
    }

    let mut response = Vec::new();
    let mut buffer = [0u8; 8192];
    while response.len() < MAX_RESPONSE_BYTES {
        match stream.read(&mut buffer) {
            Ok(0) => break,
            Ok(read) => response.extend_from_slice(&buffer[..read]),
            Err(_) => break,
        }
    }
    if response.len() >= MAX_RESPONSE_BYTES {
        return JsonRead::Error;
    }
    if response.is_empty() {
        return JsonRead::Error;
    }

    let Some((headers, body)) = split_response(&response) else {
        return JsonRead::Error;
    };
    match response_status(&headers) {
        Some(200) => match serde_json::from_slice(&body) {
            Ok(value) => JsonRead::Ok(value),
            Err(_) => JsonRead::Error,
        },
        Some(401 | 403) => JsonRead::Unauthorized,
        _ => JsonRead::Error,
    }
}

pub(super) fn response_status(headers: &str) -> Option<u16> {
    headers
        .lines()
        .next()?
        .split_ascii_whitespace()
        .nth(1)?
        .parse()
        .ok()
}

fn split_response(response: &[u8]) -> Option<(String, Vec<u8>)> {
    let index = response.windows(4).position(|window| window == b"\r\n\r\n");
    let Some(index) = index else {
        return None;
    };
    let headers = String::from_utf8(response[..index].to_vec()).ok();
    headers.map(|headers| (headers, response[index + 4..].to_vec()))
}
