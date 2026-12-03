//! Device identity IPC and the loopback-only pairing HTTP boundary.
//!
//! Secret key material and signatures remain inside this module. JavaScript
//! receives identity metadata, pending request metadata, or a structured error.

use std::io::Read;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use reqwest::StatusCode;
use reqwest::blocking::{Client, Response};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tauri::{AppHandle, WebviewWindow};
use url::Url;

#[cfg(not(target_os = "windows"))]
use crate::device_identity::UnsupportedKeystore;
#[cfg(target_os = "windows")]
use crate::device_identity::WindowsDpapiKeystore;
use crate::device_identity::{
    DeviceIdentity, DeviceIdentityManager, KeystoreBackend, KeystoreError,
};
use crate::device_types::{
    DevicePublicBundle, PairingScopeEntry, PairingTranscriptInput, ProbeTranscriptInput,
    base64url_encode, build_pairing_transcript, build_probe_transcript,
    canonical_pairing_scope_json, canonical_public_bundle_json, device_key_fingerprint,
    normalize_pairing_scope,
};

const HUB_ORIGIN: &str = "http://127.0.0.1:8060";
const HUB_USER_PATH: &str = "/api/auth/me";
const PAIRING_CODE_DOMAIN: &[u8] = b"pairing-code/v1\0";
const SESSION_COOKIE: &str = "ch_session";
const MIN_PAIRING_CODE_LEN: usize = 16;
const MAX_PAIRING_CODE_LEN: usize = 256;
const MAX_COOKIE_LEN: usize = 4096;
const MAX_USERNAME_LEN: usize = 64;
const MAX_ROLE_LEN: usize = 32;
const MAX_HTTP_RESPONSE_BYTES: usize = 64 * 1024;
const HTTP_TIMEOUT: Duration = Duration::from_secs(3);
const HTTP_CONNECT_TIMEOUT: Duration = Duration::from_secs(1);

type CommandResult<T> = Result<T, DeviceCommandError>;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DeviceCommandError {
    pub code: String,
}

impl DeviceCommandError {
    pub(crate) fn new(code: impl Into<String>) -> Self {
        Self { code: code.into() }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DeviceIdentityStatus {
    pub state: String,
    pub backend: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub key_fingerprint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DevicePairingRedeemResult {
    pub request_id: String,
    pub key_fingerprint: String,
    pub pending: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DevicePairingProbeResult {
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub key_fingerprint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct HubUser {
    username: String,
    role: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RedeemRequest {
    code: String,
    public_bundle: DevicePublicBundle,
    requested_scope: Vec<PairingScopeEntry>,
    signature: String,
    nonce: String,
    issued_at: u64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RedeemWire {
    request_id: String,
    key_fingerprint: String,
    status: String,
    pending: bool,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProbeWire {
    status: String,
    key_fingerprint: Option<String>,
    device_id: Option<String>,
}

#[derive(Debug, Clone)]
struct ProbeHeaders {
    public_bundle: DevicePublicBundle,
    signature: String,
    nonce: String,
    issued_at: u64,
}

struct NativeConfirmation {
    origin: String,
    user: Option<HubUser>,
    code_prefix: String,
    code_len: usize,
    scope: Vec<PairingScopeEntry>,
}

trait PairingHttp {
    fn redeem(&mut self, request: &RedeemRequest) -> CommandResult<DevicePairingRedeemResult>;
    fn probe(
        &mut self,
        request_id: &str,
        headers: &ProbeHeaders,
    ) -> CommandResult<DevicePairingProbeResult>;
}

struct LoopbackHttp {
    client: Client,
    session_cookie: Option<String>,
}

impl LoopbackHttp {
    fn new(session_cookie: Option<String>) -> CommandResult<Self> {
        let base =
            Url::parse(HUB_ORIGIN).map_err(|_| DeviceCommandError::new("hub_origin_invalid"))?;
        if !loopback_origin_allowed(&base) {
            return Err(DeviceCommandError::new("hub_origin_invalid"));
        }
        let client = Client::builder()
            .connect_timeout(HTTP_CONNECT_TIMEOUT)
            .timeout(HTTP_TIMEOUT)
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .build()
            .map_err(|_| DeviceCommandError::new("hub_client_unavailable"))?;
        Ok(Self {
            client,
            session_cookie,
        })
    }

    fn endpoint(path: &str) -> CommandResult<Url> {
        let url = Url::parse(&format!("{HUB_ORIGIN}{path}"))
            .map_err(|_| DeviceCommandError::new("hub_origin_invalid"))?;
        if !loopback_origin_allowed(&url) {
            return Err(DeviceCommandError::new("hub_origin_invalid"));
        }
        Ok(url)
    }

    fn current_user(&self) -> CommandResult<Option<HubUser>> {
        let mut request = self
            .client
            .get(Self::endpoint(HUB_USER_PATH)?)
            .header(reqwest::header::ACCEPT, "application/json");
        if let Some(cookie) = self.session_cookie.as_deref() {
            request = request.header(
                reqwest::header::COOKIE,
                format!("{SESSION_COOKIE}={cookie}"),
            );
        }
        let response = request
            .send()
            .map_err(|_| DeviceCommandError::new("hub_unreachable"))?;
        let (status, value) = read_response(response)?;
        if status == StatusCode::UNAUTHORIZED {
            return Ok(None);
        }
        if !status.is_success() {
            return Err(response_error(status, &value));
        }
        let user = value
            .get("user")
            .and_then(Value::as_object)
            .ok_or_else(|| DeviceCommandError::new("hub_response_invalid"))?;
        let username = bounded_text(user.get("username"), MAX_USERNAME_LEN)
            .ok_or_else(|| DeviceCommandError::new("hub_response_invalid"))?;
        let role = bounded_text(user.get("role"), MAX_ROLE_LEN)
            .ok_or_else(|| DeviceCommandError::new("hub_response_invalid"))?;
        Ok(Some(HubUser { username, role }))
    }

    fn redeem(&self, request: &RedeemRequest) -> CommandResult<DevicePairingRedeemResult> {
        let response = self
            .client
            .post(Self::endpoint("/api/auth/device-pairing/redeem")?)
            .header(reqwest::header::ACCEPT, "application/json")
            .json(request)
            .send()
            .map_err(|_| DeviceCommandError::new("hub_unreachable"))?;
        let (status, value) = read_response(response)?;
        if !status.is_success() {
            return Err(response_error(status, &value));
        }
        let wire: RedeemWire = serde_json::from_value(value)
            .map_err(|_| DeviceCommandError::new("hub_response_invalid"))?;
        if wire.status != "pending_owner_confirmation" || !wire.pending {
            return Err(DeviceCommandError::new("pairing_response_not_pending"));
        }
        Ok(DevicePairingRedeemResult {
            request_id: wire.request_id,
            key_fingerprint: wire.key_fingerprint,
            pending: true,
        })
    }

    fn probe(
        &self,
        request_id: &str,
        headers: &ProbeHeaders,
    ) -> CommandResult<DevicePairingProbeResult> {
        let bundle = canonical_public_bundle_json(&headers.public_bundle)
            .map_err(|_| DeviceCommandError::new("device_public_bundle_invalid"))?;
        let response = self
            .client
            .get(Self::endpoint(&format!(
                "/api/auth/device-pairing/request/{request_id}"
            ))?)
            .header(reqwest::header::ACCEPT, "application/json")
            .header("x-device-public-bundle", bundle)
            .header("x-device-signature", &headers.signature)
            .header("x-device-nonce", &headers.nonce)
            .header("x-device-issued-at", headers.issued_at.to_string())
            .send()
            .map_err(|_| DeviceCommandError::new("hub_unreachable"))?;
        let (status, value) = read_response(response)?;
        if !status.is_success() {
            return Err(response_error(status, &value));
        }
        let wire: ProbeWire = serde_json::from_value(value)
            .map_err(|_| DeviceCommandError::new("hub_response_invalid"))?;
        if !valid_probe_status(&wire.status) {
            return Err(DeviceCommandError::new("hub_response_invalid"));
        }
        Ok(DevicePairingProbeResult {
            status: wire.status,
            key_fingerprint: wire.key_fingerprint,
            device_id: wire.device_id,
        })
    }
}

impl PairingHttp for LoopbackHttp {
    fn redeem(&mut self, request: &RedeemRequest) -> CommandResult<DevicePairingRedeemResult> {
        LoopbackHttp::redeem(self, request)
    }

    fn probe(
        &mut self,
        request_id: &str,
        headers: &ProbeHeaders,
    ) -> CommandResult<DevicePairingProbeResult> {
        LoopbackHttp::probe(self, request_id, headers)
    }
}

fn read_response(response: Response) -> CommandResult<(StatusCode, Value)> {
    let status = response.status();
    let mut body = Vec::new();
    response
        .take(MAX_HTTP_RESPONSE_BYTES as u64 + 1)
        .read_to_end(&mut body)
        .map_err(|_| DeviceCommandError::new("hub_response_unreadable"))?;
    if body.len() > MAX_HTTP_RESPONSE_BYTES {
        return Err(DeviceCommandError::new("hub_response_too_large"));
    }
    let value = if body.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&body)
            .map_err(|_| DeviceCommandError::new("hub_response_invalid"))?
    };
    Ok((status, value))
}

fn response_error(status: StatusCode, value: &Value) -> DeviceCommandError {
    if let Some(code) = value
        .get("code")
        .and_then(Value::as_str)
        .filter(|code| valid_error_code(code))
    {
        return DeviceCommandError::new(code);
    }
    let fallback = match status {
        StatusCode::UNAUTHORIZED => "hub_unauthenticated",
        StatusCode::NOT_FOUND => "hub_not_found",
        _ => "hub_request_failed",
    };
    DeviceCommandError::new(fallback)
}

fn valid_error_code(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_')
}

fn bounded_text(value: Option<&Value>, max_len: usize) -> Option<String> {
    value
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty() && text.len() <= max_len)
        .filter(|text| text.bytes().all(|byte| byte >= 0x20 && byte != 0x7f))
        .map(str::to_owned)
}

fn valid_probe_status(value: &str) -> bool {
    matches!(
        value,
        "pending_owner_confirmation" | "approved" | "denied" | "expired" | "burned"
    )
}

pub(crate) fn loopback_origin_allowed(url: &Url) -> bool {
    url.scheme() == "http"
        && url.host_str() == Some("127.0.0.1")
        && url.port() == Some(8060)
        && url.username().is_empty()
        && url.password().is_none()
}

fn require_window_origin(window: &WebviewWindow) -> CommandResult<Url> {
    let url = window
        .url()
        .map_err(|_| DeviceCommandError::new("ipc_origin_rejected"))?;
    if !loopback_origin_allowed(&url) {
        return Err(DeviceCommandError::new("ipc_origin_rejected"));
    }
    Ok(url)
}

fn platform_backend() -> KeystoreBackend {
    if cfg!(target_os = "windows") {
        KeystoreBackend::WindowsDpapi
    } else {
        KeystoreBackend::Unsupported
    }
}

fn load_identity(app: &AppHandle) -> Result<DeviceIdentity, KeystoreError> {
    #[cfg(target_os = "windows")]
    {
        let store = WindowsDpapiKeystore::for_app(app)?;
        DeviceIdentityManager::new(store).load_or_create()
    }
    #[cfg(not(target_os = "windows"))]
    {
        DeviceIdentityManager::new(UnsupportedKeystore::new()).load_or_create()
    }
}

fn load_identity_command(app: &AppHandle) -> CommandResult<DeviceIdentity> {
    load_identity(app).map_err(|error| DeviceCommandError::new(error.code()))
}

fn identity_status(app: &AppHandle) -> DeviceIdentityStatus {
    let backend = platform_backend().as_str().to_string();
    match load_identity(app) {
        Ok(identity) => {
            let fingerprint = device_key_fingerprint(identity.public_bundle())
                .map_err(|_| DeviceCommandError::new("device_public_bundle_invalid"));
            match fingerprint {
                Ok(key_fingerprint) => DeviceIdentityStatus {
                    state: "ready".to_string(),
                    backend,
                    device_id: Some(identity.device_id().to_string()),
                    key_fingerprint: Some(key_fingerprint),
                    error_code: None,
                },
                Err(error) => DeviceIdentityStatus {
                    state: "blocked".to_string(),
                    backend,
                    device_id: None,
                    key_fingerprint: None,
                    error_code: Some(error.code),
                },
            }
        }
        Err(error) => DeviceIdentityStatus {
            state: "blocked".to_string(),
            backend,
            device_id: None,
            key_fingerprint: None,
            error_code: Some(error.code().to_string()),
        },
    }
}

#[tauri::command]
pub(crate) async fn device_identity_status(
    window: WebviewWindow,
    app: AppHandle,
) -> CommandResult<DeviceIdentityStatus> {
    require_window_origin(&window)?;
    Ok(identity_status(&app))
}

#[tauri::command(rename_all = "camelCase")]
pub(crate) async fn device_pairing_redeem(
    window: WebviewWindow,
    app: AppHandle,
    code: String,
    requested_scope: Value,
) -> CommandResult<DevicePairingRedeemResult> {
    let origin = require_window_origin(&window)?;
    let code = normalize_pairing_code(&code)?;
    let scope = parse_pairing_scope(&requested_scope)?;
    if !native_confirmation_available() {
        return Err(DeviceCommandError::new("native_confirm_unavailable"));
    }

    let cookie = read_session_cookie(&window)?;
    let mut http = LoopbackHttp::new(cookie)?;
    let user = http.current_user()?;
    let origin_label = origin.origin().ascii_serialization();

    redeem_after_confirmation(
        &origin_label,
        user.as_ref(),
        &code,
        &scope,
        native_confirm,
        || load_identity_command(&app),
        &mut http,
    )
}

#[tauri::command(rename_all = "camelCase")]
pub(crate) async fn device_pairing_probe(
    window: WebviewWindow,
    app: AppHandle,
    request_id: String,
) -> CommandResult<DevicePairingProbeResult> {
    require_window_origin(&window)?;
    if !valid_request_id(&request_id) {
        return Err(DeviceCommandError::new("pairing_request_id_invalid"));
    }
    let identity = load_identity_command(&app)?;
    let mut http = LoopbackHttp::new(None)?;
    probe_request(&identity, &request_id, &mut http)
}

fn normalize_pairing_code(input: &str) -> CommandResult<String> {
    let code = input.trim();
    if code.len() < MIN_PAIRING_CODE_LEN
        || code.len() > MAX_PAIRING_CODE_LEN
        || !code.bytes().all(|byte| byte.is_ascii_graphic())
    {
        return Err(DeviceCommandError::new("pairing_code_invalid"));
    }
    Ok(code.to_string())
}

fn parse_pairing_scope(value: &Value) -> CommandResult<Vec<PairingScopeEntry>> {
    let entries: Vec<PairingScopeEntry> = serde_json::from_value(value.clone())
        .map_err(|_| DeviceCommandError::new("pairing_scope_invalid"))?;
    normalize_pairing_scope(&entries).map_err(|_| DeviceCommandError::new("pairing_scope_invalid"))
}

fn valid_request_id(value: &str) -> bool {
    if value.len() != 36 {
        return false;
    }
    value.bytes().enumerate().all(|(index, byte)| {
        if matches!(index, 8 | 13 | 18 | 23) {
            byte == b'-'
        } else {
            matches!(byte, b'0'..=b'9' | b'a'..=b'f')
        }
    })
}

fn read_session_cookie(window: &WebviewWindow) -> CommandResult<Option<String>> {
    let cookies = window
        .cookies()
        .map_err(|_| DeviceCommandError::new("hub_session_unavailable"))?;
    match cookies
        .into_iter()
        .find(|cookie| cookie.name() == SESSION_COOKIE)
        .map(|cookie| cookie.value().to_string())
    {
        None => Ok(None),
        Some(value) if safe_cookie_value(&value) => Ok(Some(value)),
        Some(_) => Err(DeviceCommandError::new("hub_session_unavailable")),
    }
}

fn safe_cookie_value(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= MAX_COOKIE_LEN
        && value.bytes().all(|byte| {
            byte.is_ascii_alphanumeric()
                || matches!(byte, b'-' | b'_' | b'.' | b'~' | b'+' | b'/' | b'=')
        })
}

fn redeem_after_confirmation<H: PairingHttp>(
    origin: &str,
    user: Option<&HubUser>,
    code: &str,
    scope: &[PairingScopeEntry],
    confirm: impl FnOnce(&NativeConfirmation) -> bool,
    identity: impl FnOnce() -> CommandResult<DeviceIdentity>,
    http: &mut H,
) -> CommandResult<DevicePairingRedeemResult> {
    let confirmation = NativeConfirmation {
        origin: origin.to_string(),
        user: user.cloned(),
        code_prefix: code.chars().take(4).collect(),
        code_len: code.chars().count(),
        scope: scope.to_vec(),
    };
    if !confirm(&confirmation) {
        return Err(DeviceCommandError::new("user_cancelled"));
    }

    let identity = identity()?;
    let nonce = fresh_nonce()?;
    let issued_at = now_millis()?;
    let transcript = build_pairing_transcript(&PairingTranscriptInput {
        intent_code_hash: &pairing_code_hash(code),
        public_bundle: identity.public_bundle(),
        scope,
        nonce: &nonce,
        issued_at,
    })
    .map_err(|_| DeviceCommandError::new("pairing_transcript_invalid"))?;
    let signature = identity
        .sign(&transcript)
        .map_err(|error| DeviceCommandError::new(error.code()))?;
    let request = RedeemRequest {
        code: code.to_string(),
        public_bundle: identity.public_bundle().clone(),
        requested_scope: scope.to_vec(),
        signature,
        nonce,
        issued_at,
    };
    http.redeem(&request)
}

fn probe_request<H: PairingHttp>(
    identity: &DeviceIdentity,
    request_id: &str,
    http: &mut H,
) -> CommandResult<DevicePairingProbeResult> {
    let nonce = fresh_nonce()?;
    let issued_at = now_millis()?;
    let transcript = build_probe_transcript(&ProbeTranscriptInput {
        request_id,
        public_bundle: identity.public_bundle(),
        nonce: &nonce,
        issued_at,
    })
    .map_err(|_| DeviceCommandError::new("pairing_transcript_invalid"))?;
    let signature = identity
        .sign(&transcript)
        .map_err(|error| DeviceCommandError::new(error.code()))?;
    http.probe(
        request_id,
        &ProbeHeaders {
            public_bundle: identity.public_bundle().clone(),
            signature,
            nonce,
            issued_at,
        },
    )
}

fn pairing_code_hash(code: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(PAIRING_CODE_DOMAIN);
    hasher.update(code.as_bytes());
    hex_lower(&hasher.finalize())
}

fn fresh_nonce() -> CommandResult<String> {
    let mut bytes = [0u8; 24];
    getrandom::fill(&mut bytes).map_err(|_| DeviceCommandError::new("random_unavailable"))?;
    Ok(base64url_encode(&bytes))
}

fn now_millis() -> CommandResult<u64> {
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| DeviceCommandError::new("clock_unavailable"))?
        .as_millis();
    if millis == 0 || millis > 9_007_199_254_740_991 {
        return Err(DeviceCommandError::new("clock_unavailable"));
    }
    Ok(millis as u64)
}

fn hex_lower(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(char::from_digit((byte >> 4) as u32, 16).unwrap());
        out.push(char::from_digit((byte & 0x0f) as u32, 16).unwrap());
    }
    out
}

fn confirmation_text(confirmation: &NativeConfirmation) -> String {
    let user = confirmation
        .user
        .as_ref()
        .map(|user| format!("{} ({})", user.username, user.role))
        .unwrap_or_else(|| "not signed in".to_string());
    format!(
        concat!(
            "Request a device pairing confirmation?\n\n",
            "Request origin: {}\n",
            "Current Hub user: {}\n",
            "Pairing code: {}... ({} characters)\n",
            "Requested scope: {}\n\n",
            "Cancel is the default action. Only OK submits the signed request."
        ),
        confirmation.origin,
        user,
        confirmation.code_prefix,
        confirmation.code_len,
        canonical_pairing_scope_json(&confirmation.scope),
    )
}

fn native_confirmation_available() -> bool {
    cfg!(target_os = "windows")
}

#[cfg(target_os = "windows")]
fn native_confirm(confirmation: &NativeConfirmation) -> bool {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        IDOK, MB_DEFBUTTON2, MB_ICONWARNING, MB_OKCANCEL, MB_SETFOREGROUND, MessageBoxW,
    };

    let text: Vec<u16> = confirmation_text(confirmation)
        .encode_utf16()
        .chain([0])
        .collect();
    let caption: Vec<u16> = "Device pairing confirmation"
        .encode_utf16()
        .chain([0])
        .collect();
    let result = unsafe {
        MessageBoxW(
            std::ptr::null_mut(),
            text.as_ptr(),
            caption.as_ptr(),
            MB_OKCANCEL | MB_DEFBUTTON2 | MB_ICONWARNING | MB_SETFOREGROUND,
        )
    };
    result == IDOK
}

#[cfg(not(target_os = "windows"))]
fn native_confirm(_confirmation: &NativeConfirmation) -> bool {
    false
}

#[cfg(test)]
#[path = "device_pairing_tests.rs"]
mod tests;
