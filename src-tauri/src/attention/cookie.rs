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

pub(super) struct KeepAliveClient {
    address: Option<SocketAddr>,
    stream: Option<TcpStream>,
}

impl KeepAliveClient {
    pub(super) fn new() -> Self {
        Self {
            address: None,
            stream: None,
        }
    }

    pub(super) fn reset(&mut self) {
        self.stream = None;
        self.address = None;
    }

    pub(super) fn get_json(&mut self, address: SocketAddr, path: &str, cookie: &str) -> JsonRead {
        self.get_json_with_optional_cookie(address, path, Some(cookie))
    }

    pub(super) fn get_json_with_optional_cookie(
        &mut self,
        address: SocketAddr,
        path: &str,
        cookie: Option<&str>,
    ) -> JsonRead {
        if self.address != Some(address) {
            self.stream = None;
            self.address = Some(address);
        }
        // Try reusing an existing keep-alive socket once; if it fails (stale EOF), reconnect once.
        let reused = self.stream.is_some();
        match self.send_once(address, path, cookie) {
            Ok(read) => read,
            Err(()) if reused => {
                self.stream = None;
                self.send_once(address, path, cookie).unwrap_or(JsonRead::Error)
            }
            Err(()) => {
                self.stream = None;
                JsonRead::Error
            }
        }
    }

    fn send_once(
        &mut self,
        address: SocketAddr,
        path: &str,
        cookie: Option<&str>,
    ) -> Result<JsonRead, ()> {
        if self.stream.is_none() {
            let stream = TcpStream::connect_timeout(&address, CONNECT_TIMEOUT).map_err(|_| ())?;
            let _ = stream.set_read_timeout(Some(READ_TIMEOUT));
            let _ = stream.set_write_timeout(Some(READ_TIMEOUT));
            let _ = stream.set_nodelay(true);
            self.stream = Some(stream);
        }
        let stream = self.stream.as_mut().ok_or(())?;
        let cookie_header = match cookie {
            Some(value) if !value.is_empty() => format!("Cookie: {SESSION_COOKIE}={value}\r\n"),
            _ => String::new(),
        };
        let request = format!(
            "GET {path} HTTP/1.1\r\nHost: {host}:{port}\r\nAccept: application/json\r\n{cookie_header}Connection: keep-alive\r\n\r\n",
            host = address.ip(),
            port = address.port(),
            cookie_header = cookie_header,
        );
        if stream.write_all(request.as_bytes()).is_err() {
            self.stream = None;
            return Err(());
        }

        let (headers, body, server_close) = match read_http_response(stream) {
            Ok(parts) => parts,
            Err(()) => {
                self.stream = None;
                return Err(());
            }
        };
        if server_close {
            self.stream = None;
        }
        match response_status(&headers) {
            Some(200) => match serde_json::from_slice(&body) {
                Ok(value) => Ok(JsonRead::Ok(value)),
                Err(_) => Ok(JsonRead::Error),
            },
            Some(401 | 403) => Ok(JsonRead::Unauthorized),
            _ => Ok(JsonRead::Error),
        }
    }
}

#[cfg(test)]
pub(super) fn get_json(address: SocketAddr, path: &str, cookie: &str) -> JsonRead {
    let mut client = KeepAliveClient::new();
    client.get_json(address, path, cookie)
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

fn header_value<'a>(headers: &'a str, name: &str) -> Option<&'a str> {
    for line in headers.lines().skip(1) {
        if let Some((key, value)) = line.split_once(':') {
            if key.trim().eq_ignore_ascii_case(name) {
                return Some(value.trim());
            }
        }
    }
    None
}

fn read_http_response(stream: &mut TcpStream) -> Result<(String, Vec<u8>, bool), ()> {
    let mut buf = Vec::new();
    let mut tmp = [0u8; 4096];
    let header_end = loop {
        if let Some(pos) = buf.windows(4).position(|window| window == b"\r\n\r\n") {
            break pos;
        }
        if buf.len() >= MAX_RESPONSE_BYTES {
            return Err(());
        }
        match stream.read(&mut tmp) {
            Ok(0) => return Err(()),
            Ok(n) => buf.extend_from_slice(&tmp[..n]),
            Err(_) => return Err(()),
        }
    };
    let headers = String::from_utf8(buf[..header_end].to_vec()).map_err(|_| ())?;
    let mut rest = buf[header_end + 4..].to_vec();
    let server_close = header_value(&headers, "connection")
        .map(|v| v.eq_ignore_ascii_case("close"))
        .unwrap_or(false);
    let is_chunked = header_value(&headers, "transfer-encoding")
        .map(|v| v.to_ascii_lowercase().contains("chunked"))
        .unwrap_or(false);

    if is_chunked {
        let body = read_chunked_body(stream, &mut rest)?;
        return Ok((headers, body, server_close));
    }

    if let Some(len_str) = header_value(&headers, "content-length") {
        let content_length = len_str.parse::<usize>().map_err(|_| ())?;
        if content_length > MAX_RESPONSE_BYTES {
            return Err(());
        }
        while rest.len() < content_length {
            match stream.read(&mut tmp) {
                Ok(0) => return Err(()),
                Ok(n) => {
                    rest.extend_from_slice(&tmp[..n]);
                    if rest.len() > MAX_RESPONSE_BYTES {
                        return Err(());
                    }
                }
                Err(_) => return Err(()),
            }
        }
        rest.truncate(content_length);
        return Ok((headers, rest, server_close));
    }

    // No Content-Length and not chunked: read until EOF and close socket.
    while rest.len() < MAX_RESPONSE_BYTES {
        match stream.read(&mut tmp) {
            Ok(0) => break,
            Ok(n) => rest.extend_from_slice(&tmp[..n]),
            Err(_) => break,
        }
    }
    if rest.len() >= MAX_RESPONSE_BYTES {
        return Err(());
    }
    Ok((headers, rest, true))
}

fn read_chunked_body(stream: &mut TcpStream, buf: &mut Vec<u8>) -> Result<Vec<u8>, ()> {
    let mut out = Vec::new();
    let mut tmp = [0u8; 4096];
    let mut cursor = 0usize;

    loop {
        let line_end = loop {
            if let Some(rel) = buf[cursor..].windows(2).position(|w| w == b"\r\n") {
                break cursor + rel;
            }
            if buf.len() > MAX_RESPONSE_BYTES {
                return Err(());
            }
            match stream.read(&mut tmp) {
                Ok(0) => return Err(()),
                Ok(n) => buf.extend_from_slice(&tmp[..n]),
                Err(_) => return Err(()),
            }
        };
        let size_line = std::str::from_utf8(&buf[cursor..line_end]).map_err(|_| ())?;
        let hex = size_line.split(';').next().unwrap_or("").trim();
        let chunk_size = usize::from_str_radix(hex, 16).map_err(|_| ())?;
        cursor = line_end + 2;
        if chunk_size == 0 {
            // Drain trailing CRLF ending the final chunk.
            while buf.len() < cursor + 2 {
                match stream.read(&mut tmp) {
                    Ok(0) => return Ok(out),
                    Ok(n) => buf.extend_from_slice(&tmp[..n]),
                    Err(_) => return Err(()),
                }
            }
            return Ok(out);
        }
        if out.len().saturating_add(chunk_size) > MAX_RESPONSE_BYTES {
            return Err(());
        }
        let needed = cursor + chunk_size + 2;
        while buf.len() < needed {
            if buf.len() > MAX_RESPONSE_BYTES + 1024 {
                return Err(());
            }
            match stream.read(&mut tmp) {
                Ok(0) => return Err(()),
                Ok(n) => buf.extend_from_slice(&tmp[..n]),
                Err(_) => return Err(()),
            }
        }
        out.extend_from_slice(&buf[cursor..cursor + chunk_size]);
        cursor = needed;
    }
}
