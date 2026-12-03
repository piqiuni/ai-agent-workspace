//! Local Tauri issuance of the one-use CLI delegation capability.
//!
//! The Gateway owns the bearer secret. JavaScript only receives the resulting
//! file path, nonce and expiry; neither the Gateway control secret nor a
//! dispatch/execution authority crosses this boundary.
//!
//! Windows ACLs are not verified here. The capability is not private from
//! another process running as the same user, and a same-user agent could also
//! drive the confirmation dialog; the one-use nonce remains the boundary.

use std::fs;
use std::fs::{File, OpenOptions};
use std::io::Read;
use std::path::Path;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use reqwest::StatusCode;
use reqwest::blocking::{Client, Response};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, WebviewWindow};
use url::Url;
use zeroize::Zeroizing;

use crate::gateway::gateway_data_dir;

const GATEWAY_ORIGIN: &str = "http://127.0.0.1:8060";
const ISSUER_PATH: &str = "/internal/v1/delegation-capabilities";
const CAPABILITY_DIRECTORY: &str = "agent-capabilities";
const CONTROL_FILE: &str = ".control";
const CONTROL_MAX_BYTES: u64 = 256;
const MAX_RESPONSE_BYTES: usize = 4 * 1024;
const ISSUER_TIMEOUT: Duration = Duration::from_secs(3);
const ISSUER_CONNECT_TIMEOUT: Duration = Duration::from_secs(1);
const CAPABILITY_TTL_MS: u64 = 60_000;
const MAX_CLOCK_SKEW_MS: u64 = 1_000;

type CommandResult<T> = Result<T, DelegationIssuerError>;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DelegationIssuerError {
    pub code: String,
}

impl DelegationIssuerError {
    fn new(code: impl Into<String>) -> Self {
        Self { code: code.into() }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DelegationCapabilityBinding {
    pub user_id: String,
    pub source_agent_id: String,
    pub source_host_id: String,
    pub source_session_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct IssuedDelegationCapability {
    pub file_path: String,
    pub nonce: String,
    pub expires_at: u64,
    pub acl_unverified: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct DelegationConfirmation {
    user_id: String,
    source_agent_id: String,
    source_host_id: String,
    source_session_id: String,
}

fn unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

fn valid_hex_nonce(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn valid_binding_part(value: &str, maximum: usize) -> bool {
    !value.is_empty()
        && value.len() <= maximum
        && value.bytes().all(|byte| byte >= 0x20 && byte != 0x7f)
}

fn valid_binding(binding: &DelegationCapabilityBinding) -> bool {
    valid_binding_part(&binding.user_id, 100)
        && valid_binding_part(&binding.source_agent_id, 100)
        && valid_binding_part(&binding.source_host_id, 100)
        && valid_binding_part(&binding.source_session_id, 512)
}

/// The WebView must be the main native window on the local Gateway or the
/// development server. HTTPS and arbitrary web origins are rejected even if a
/// capability file were misconfigured.
fn local_shell_origin_allowed(url: &Url) -> bool {
    if url.scheme() != "http" || !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    if url.query().is_some() {
        return false;
    }
    let root_surface = matches!(url.path(), "/" | "/index.html");
    match (url.host_str(), url.port()) {
        (Some("127.0.0.1"), Some(8060)) => root_surface,
        (Some("localhost"), Some(5173)) => cfg!(debug_assertions) && root_surface,
        _ => false,
    }
}

fn require_main_window_origin(window: &WebviewWindow) -> CommandResult<()> {
    if window.label() != "main" {
        return Err(DelegationIssuerError::new("ipc_origin_rejected"));
    }
    let url = window
        .url()
        .map_err(|_| DelegationIssuerError::new("ipc_origin_rejected"))?;
    if !local_shell_origin_allowed(&url) {
        return Err(DelegationIssuerError::new("ipc_origin_rejected"));
    }
    Ok(())
}

fn parse_control_secret(raw: &str) -> Option<Zeroizing<String>> {
    let secret = raw.trim_end_matches(['\r', '\n', ' ']);
    valid_hex_nonce(secret).then(|| Zeroizing::new(secret.to_owned()))
}

#[cfg(target_os = "windows")]
fn open_control_file(path: &Path) -> std::io::Result<File> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;

    OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
}

#[cfg(unix)]
fn open_control_file(path: &Path) -> std::io::Result<File> {
    use std::os::unix::fs::OpenOptionsExt;

    OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)
}

#[cfg(not(any(target_os = "windows", unix)))]
fn open_control_file(path: &Path) -> std::io::Result<File> {
    OpenOptions::new().read(true).open(path)
}

fn read_control_secret(data_dir: &Path) -> CommandResult<Zeroizing<String>> {
    let directory = data_dir.join(CAPABILITY_DIRECTORY);
    let directory_metadata = fs::symlink_metadata(&directory)
        .map_err(|_| DelegationIssuerError::new("gateway_control_unavailable"))?;
    if directory_metadata.file_type().is_symlink() || !directory_metadata.is_dir() {
        return Err(DelegationIssuerError::new("gateway_control_invalid"));
    }

    let path = directory.join(CONTROL_FILE);
    let file = open_control_file(&path)
        .map_err(|_| DelegationIssuerError::new("gateway_control_unavailable"))?;
    let metadata = file
        .metadata()
        .map_err(|_| DelegationIssuerError::new("gateway_control_unavailable"))?;
    if !metadata.is_file()
        || metadata.file_type().is_symlink()
        || metadata.len() > CONTROL_MAX_BYTES
    {
        return Err(DelegationIssuerError::new("gateway_control_invalid"));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if (metadata.mode() & 0o077) != 0 {
            return Err(DelegationIssuerError::new("gateway_control_invalid"));
        }
    }

    let mut raw = Vec::new();
    file
        .take(CONTROL_MAX_BYTES + 1)
        .read_to_end(&mut raw)
        .map_err(|_| DelegationIssuerError::new("gateway_control_unavailable"))?;
    if raw.len() as u64 > CONTROL_MAX_BYTES {
        return Err(DelegationIssuerError::new("gateway_control_invalid"));
    }
    let raw = String::from_utf8(raw)
        .map_err(|_| DelegationIssuerError::new("gateway_control_invalid"))?;
    parse_control_secret(&raw).ok_or_else(|| DelegationIssuerError::new("gateway_control_invalid"))
}

fn confirmation_text(confirmation: &DelegationConfirmation) -> String {
    format!(
        concat!(
            "Create a local CLI delegation capability?\n\n",
            "Source Host: {}\n",
            "Source Agent: {}\n",
            "Source Session: {}\n",
            "User ID: {}\n\n",
            "This only creates a one-use plan capability.\n",
            "It does not dispatch, execute, approve, or confirm a delegation.\n\n",
            "Cancel is the default action."
        ),
        confirmation.source_host_id,
        confirmation.source_agent_id,
        confirmation.source_session_id,
        confirmation.user_id,
    )
}

fn confirm_binding(
    binding: &DelegationCapabilityBinding,
    confirm: impl FnOnce(&DelegationConfirmation) -> bool,
) -> CommandResult<()> {
    let confirmation = DelegationConfirmation {
        user_id: binding.user_id.clone(),
        source_agent_id: binding.source_agent_id.clone(),
        source_host_id: binding.source_host_id.clone(),
        source_session_id: binding.source_session_id.clone(),
    };
    if !confirm(&confirmation) {
        return Err(DelegationIssuerError::new("user_cancelled"));
    }
    Ok(())
}

#[cfg(target_os = "windows")]
fn native_confirm(confirmation: &DelegationConfirmation) -> bool {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        IDOK, MB_DEFBUTTON2, MB_ICONWARNING, MB_OKCANCEL, MB_SETFOREGROUND, MessageBoxW,
    };

    let text: Vec<u16> = confirmation_text(confirmation)
        .encode_utf16()
        .chain([0])
        .collect();
    let caption: Vec<u16> = "Delegation capability confirmation"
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
fn native_confirm(_confirmation: &DelegationConfirmation) -> bool {
    false
}

fn native_confirmation_available() -> bool {
    cfg!(target_os = "windows")
}

fn read_response(response: Response) -> CommandResult<Value> {
    let status = response.status();
    if status != StatusCode::CREATED {
        return Err(match status {
            StatusCode::UNAUTHORIZED => DelegationIssuerError::new("gateway_control_rejected"),
            StatusCode::FORBIDDEN => DelegationIssuerError::new("gateway_binding_forbidden"),
            StatusCode::BAD_REQUEST => DelegationIssuerError::new("gateway_binding_invalid"),
            _ => DelegationIssuerError::new("gateway_issuer_failed"),
        });
    }

    let mut body = Vec::new();
    response
        .take(MAX_RESPONSE_BYTES as u64 + 1)
        .read_to_end(&mut body)
        .map_err(|_| DelegationIssuerError::new("gateway_issuer_response_invalid"))?;
    if body.len() > MAX_RESPONSE_BYTES {
        return Err(DelegationIssuerError::new(
            "gateway_issuer_response_invalid",
        ));
    }
    serde_json::from_slice(&body)
        .map_err(|_| DelegationIssuerError::new("gateway_issuer_response_invalid"))
}

fn issue_capability(
    binding: &DelegationCapabilityBinding,
    control: &Zeroizing<String>,
) -> CommandResult<IssuedDelegationCapability> {
    let endpoint = Url::parse(&format!("{GATEWAY_ORIGIN}{ISSUER_PATH}"))
        .map_err(|_| DelegationIssuerError::new("gateway_issuer_unreachable"))?;
    let client = Client::builder()
        .connect_timeout(ISSUER_CONNECT_TIMEOUT)
        .timeout(ISSUER_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .build()
        .map_err(|_| DelegationIssuerError::new("gateway_issuer_unreachable"))?;
    let response = client
        .post(endpoint)
        .header(
            reqwest::header::AUTHORIZATION,
            format!("Bearer {}", control.as_str()),
        )
        .header(reqwest::header::ACCEPT, "application/json")
        .json(binding)
        .send()
        .map_err(|_| DelegationIssuerError::new("gateway_issuer_unreachable"))?;
    let value = read_response(response)?;
    serde_json::from_value::<IssuedDelegationCapability>(value)
        .map_err(|_| DelegationIssuerError::new("gateway_issuer_response_invalid"))
}

fn issued_capability_valid(issued: &IssuedDelegationCapability, data_dir: &Path, now: u64) -> bool {
    if !valid_hex_nonce(&issued.nonce) {
        return false;
    }
    let path = Path::new(&issued.file_path);
    if !path.is_absolute() {
        return false;
    }
    let capability_dir = data_dir.join(CAPABILITY_DIRECTORY);
    if !path.starts_with(&capability_dir) {
        return false;
    }
    let expected_name = format!("{}.token", issued.nonce);
    if path.file_name().and_then(|name| name.to_str()) != Some(expected_name.as_str()) {
        return false;
    }
    issued.acl_unverified == cfg!(target_os = "windows")
        && issued.expires_at > now
        && issued.expires_at <= now + CAPABILITY_TTL_MS + MAX_CLOCK_SKEW_MS
}

#[tauri::command(rename_all = "camelCase")]
pub(crate) fn issue_delegation_capability(
    window: WebviewWindow,
    app: AppHandle,
    binding: DelegationCapabilityBinding,
) -> CommandResult<IssuedDelegationCapability> {
    require_main_window_origin(&window)?;
    if !valid_binding(&binding) {
        return Err(DelegationIssuerError::new("binding_invalid"));
    }
    if !native_confirmation_available() {
        return Err(DelegationIssuerError::new("native_confirmation_unavailable"));
    }
    // The native dialog is the only consent gate. Cancel returns before the
    // control file is read, the HTTP client is built, or work is dispatched.
    confirm_binding(&binding, native_confirm)?;
    let data_dir = gateway_data_dir(&app)
        .map_err(|_| DelegationIssuerError::new("gateway_data_unavailable"))?;
    // Read per invocation: a Gateway restart rotates the boot control secret.
    let control = read_control_secret(&data_dir)?;
    let issued = issue_capability(&binding, &control)?;
    if !issued_capability_valid(&issued, &data_dir, unix_ms()) {
        return Err(DelegationIssuerError::new(
            "gateway_issuer_response_invalid",
        ));
    }
    Ok(issued)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn binding() -> DelegationCapabilityBinding {
        DelegationCapabilityBinding {
            user_id: "user-1".to_string(),
            source_agent_id: "agent-1".to_string(),
            source_host_id: "host-1".to_string(),
            source_session_id: "session-1".to_string(),
        }
    }

    #[test]
    fn issuer_accepts_only_the_main_local_origin() {
        for allowed in ["http://127.0.0.1:8060/", "http://localhost:5173/index.html"] {
            assert!(local_shell_origin_allowed(&Url::parse(allowed).unwrap()));
        }
        for rejected in [
            "https://127.0.0.1:8060/",
            "http://192.168.1.5:8060/",
            "http://example.com:5173/",
            "http://localhost:8061/",
            "http://user:pass@127.0.0.1:8060/",
            "http://127.0.0.1:8060/svc/application/",
            "http://127.0.0.1:8060/?quick=1",
        ] {
            assert!(!local_shell_origin_allowed(&Url::parse(rejected).unwrap()));
        }
    }

    #[test]
    fn control_secret_is_exact_and_errors_carry_no_secret() {
        let secret = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        assert_eq!(
            parse_control_secret(&format!("{secret}\r\n"))
                .unwrap()
                .as_str(),
            secret
        );
        assert!(parse_control_secret(&format!(" {} \n", secret)).is_none());
        assert!(parse_control_secret(&secret[..63]).is_none());
        assert!(parse_control_secret(&secret.to_uppercase()).is_none());

        let value =
            serde_json::to_value(DelegationIssuerError::new("gateway_control_invalid")).unwrap();
        assert_eq!(value, json!({ "code": "gateway_control_invalid" }));
        assert!(!value.to_string().contains(secret));
    }

    #[test]
    fn request_binding_has_exact_authority_free_shape() {
        let value = serde_json::to_value(binding()).unwrap();
        assert_eq!(
            value,
            json!({
                "userId": "user-1",
                "sourceAgentId": "agent-1",
                "sourceHostId": "host-1",
                "sourceSessionId": "session-1"
            })
        );
        assert!(
            serde_json::from_value::<DelegationCapabilityBinding>(json!({
                "userId": "user-1",
                "sourceAgentId": "agent-1",
                "sourceHostId": "host-1",
                "sourceSessionId": "session-1",
                "execute": true
            }))
            .is_err()
        );
        assert!(!valid_binding(&DelegationCapabilityBinding {
            user_id: "".to_string(),
            source_agent_id: "agent-1".to_string(),
            source_host_id: "host-1".to_string(),
            source_session_id: "session-1".to_string(),
        }));
    }

    #[test]
    fn issued_projection_omits_authority_and_marks_unverified_windows_acl() {
        let issued = IssuedDelegationCapability {
            file_path: "C:\\data\\agent-capabilities\\a.token".to_string(),
            nonce: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef".to_string(),
            expires_at: 2_000,
            acl_unverified: cfg!(target_os = "windows"),
        };
        let value = serde_json::to_value(&issued).unwrap();
        assert_eq!(
            value,
            json!({
                "filePath": "C:\\data\\agent-capabilities\\a.token",
                "nonce": issued.nonce,
                "expiresAt": 2_000,
                "aclUnverified": cfg!(target_os = "windows")
            })
        );
        assert!(
            serde_json::from_value::<IssuedDelegationCapability>(json!({
                "filePath": "C:\\data\\agent-capabilities\\a.token",
                "nonce": issued.nonce,
                "expiresAt": 2_000,
                "aclUnverified": cfg!(target_os = "windows"),
                "confirm": true
            }))
            .is_err()
        );
    }

    #[test]
    fn issued_file_must_stay_in_the_capability_directory_and_live_for_ttl() {
        let data_dir = std::env::temp_dir().join(format!(
            "ai-agent-workspace-delegation-capability-{}-{}",
            std::process::id(),
            unix_ms()
        ));
        let nonce = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        let issued = IssuedDelegationCapability {
            file_path: data_dir
                .join(CAPABILITY_DIRECTORY)
                .join(format!("{nonce}.token"))
                .to_string_lossy()
                .into_owned(),
            nonce: nonce.to_string(),
            expires_at: 30_000,
            acl_unverified: cfg!(target_os = "windows"),
        };
        assert!(issued_capability_valid(&issued, &data_dir, 10_000));
        assert!(!issued_capability_valid(&issued, &data_dir, 30_000));
        assert!(!issued_capability_valid(
            &IssuedDelegationCapability {
                file_path: data_dir.join("outside.token").to_string_lossy().into_owned(),
                nonce: nonce.to_string(),
                expires_at: 30_000,
                acl_unverified: cfg!(target_os = "windows"),
            },
            &data_dir,
            10_000
        ));
    }

    #[test]
    fn native_confirmation_names_the_binding_and_defaults_to_cancel() {
        let confirmation = DelegationConfirmation {
            user_id: "user-1".to_string(),
            source_agent_id: "agent-1".to_string(),
            source_host_id: "host-1".to_string(),
            source_session_id: "session-1".to_string(),
        };
        let text = confirmation_text(&confirmation);
        for expected in [
            "Source Host: host-1",
            "Source Agent: agent-1",
            "Source Session: session-1",
            "User ID: user-1",
            "only creates a one-use plan capability",
            "does not dispatch, execute, approve, or confirm",
            "Cancel is the default action",
        ] {
            assert!(text.contains(expected));
        }

        let result = confirm_binding(&binding(), |_| false);
        assert_eq!(
            result,
            Err(DelegationIssuerError::new("user_cancelled"))
        );
    }

    #[test]
    fn issuer_errors_never_include_a_capability_path() {
        let value =
            serde_json::to_value(DelegationIssuerError::new("gateway_issuer_response_invalid"))
                .unwrap();
        assert_eq!(
            value
                .as_object()
                .unwrap()
                .keys()
                .map(String::as_str)
                .collect::<Vec<_>>(),
            vec!["code"]
        );
        assert!(!value.to_string().contains("agent-capabilities"));
        assert!(!value.to_string().contains(".token"));
    }

    #[test]
    fn control_reader_does_not_follow_a_symlink() {
        let root = std::env::temp_dir().join(format!(
            "ai-agent-workspace-delegation-control-{}-{}",
            std::process::id(),
            unix_ms()
        ));
        let directory = root.join(CAPABILITY_DIRECTORY);
        fs::create_dir_all(&directory).unwrap();
        let secret = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        let outside = root.join("outside-control");
        fs::write(&outside, format!("{secret}\n")).unwrap();
        let marker = directory.join(CONTROL_FILE);

        #[cfg(target_os = "windows")]
        let linked = std::os::windows::fs::symlink_file(&outside, &marker).is_ok();
        #[cfg(unix)]
        let linked = std::os::unix::fs::symlink(&outside, &marker).is_ok();
        #[cfg(not(any(target_os = "windows", unix)))]
        let linked = false;

        if linked {
            assert!(read_control_secret(&root).is_err());
            assert_eq!(
                fs::read_to_string(&outside).unwrap().trim_end(),
                secret
            );
            fs::remove_file(&marker).unwrap();
        }

        fs::write(&marker, format!("{secret}\n")).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&marker, fs::Permissions::from_mode(0o600)).unwrap();
        }
        assert_eq!(
            read_control_secret(&root).unwrap().as_str(),
            secret
        );
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn dedicated_capability_is_main_window_loopback_only() {
        let capability: Value =
            serde_json::from_str(include_str!("../capabilities/delegation-issuer.json")).unwrap();
        assert_eq!(capability["local"], json!(false));
        assert_eq!(capability["windows"], json!(["main"]));
        assert_eq!(
            capability["remote"]["urls"],
            json!(["http://127.0.0.1:8060/", "http://localhost:5173/"])
        );
        assert_eq!(
            capability["permissions"],
            json!(["allow-delegation-issuer"])
        );

        let gateway: Value =
            serde_json::from_str(include_str!("../capabilities/gateway-remote.json")).unwrap();
        assert!(
            !gateway["permissions"]
                .as_array()
                .unwrap()
                .contains(&json!("allow-delegation-issuer"))
        );
    }
}
