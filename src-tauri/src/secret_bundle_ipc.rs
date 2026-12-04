//! Loopback-only Tauri IPC commands for SecretBundle v1 seal/upload and fetch/unseal.
//!
//! Private keys, CEKs, KEKs, and raw Ed25519 signatures stay inside Rust.
//! All operations require exact `http://127.0.0.1:8060` origin, an already
//! initialized OS-keystore DeviceIdentity, and an OS-native confirmation dialog
//! with Cancel as the default button.

use std::collections::HashSet;
use std::io::Read;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use reqwest::StatusCode;
use reqwest::blocking::{Client, Response};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, WebviewWindow};
use url::Url;

#[cfg(not(target_os = "windows"))]
use crate::device_identity::UnsupportedKeystore;
#[cfg(target_os = "windows")]
use crate::device_identity::WindowsDpapiKeystore;
use crate::device_identity::{DeviceIdentity, DeviceIdentityManager, Keystore};
use crate::device_pairing::{DeviceCommandError, loopback_origin_allowed};
use crate::device_types::{PairingScopeType, base64url_encode, valid_device_id};
use crate::secret_bundle_crypto::{
    MAX_RECIPIENTS, SECRET_BUNDLE_PAYLOAD_ALGORITHM, SECRET_BUNDLE_PAYLOAD_VERSION,
    SecretBundleEntry, SecretBundleFetchInput, SecretBundleManifestInput, SecretBundlePayloadV1,
    SecretBundleRecipientTarget, SecretBundleWrappedKey, UnsealEnvelopeInput,
    build_fetch_transcript, build_manifest_transcript, generate_bundle_id, seal_secret_bundle,
    sha256_hex, unseal_secret_bundle, valid_bundle_id, valid_hex_sha256, valid_scope_id,
    validate_payload,
};

const HUB_ORIGIN: &str = "http://127.0.0.1:8060";
const MAX_HTTP_RESPONSE_BYTES: usize = 512 * 1024;
const HTTP_TIMEOUT: Duration = Duration::from_secs(5);
const HTTP_CONNECT_TIMEOUT: Duration = Duration::from_secs(1);
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

type CommandResult<T> = Result<T, DeviceCommandError>;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum SealUploadMode {
    Create,
    Rekey,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SealRecipientInput {
    pub recipient_device_id: String,
    pub recipient_key_epoch: u64,
    pub recipient_x25519_public_key: String,
    #[serde(default)]
    pub key_fingerprint: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SecretBundleSealUploadInput {
    pub mode: SealUploadMode,
    #[serde(default)]
    pub bundle_id: Option<String>,
    #[serde(default)]
    pub expected_revision: Option<u64>,
    #[serde(default)]
    pub current_key_epoch: Option<u64>,
    pub scope_type: PairingScopeType,
    pub scope_id: String,
    pub entries: Vec<SecretBundleEntry>,
    pub recipients: Vec<SealRecipientInput>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SecretBundleSealUploadResult {
    pub bundle_id: String,
    pub scope_type: PairingScopeType,
    pub scope_id: String,
    pub revision: u64,
    pub key_epoch: u64,
    pub recipient_count: usize,
    pub aad_sha256: String,
    pub ciphertext_sha256: String,
    pub recipients_digest: String,
    pub manifest_transcript_hash: String,
    pub created_at: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SecretBundleFetchUnsealInput {
    pub bundle_id: String,
    #[serde(default)]
    pub revision: Option<u64>,
    #[serde(default)]
    pub scope_type: Option<PairingScopeType>,
    #[serde(default)]
    pub scope_id: Option<String>,
    #[serde(default)]
    pub sender_key_fingerprint: Option<String>,
    #[serde(default)]
    pub keys_only: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SecretBundleEntrySummary {
    pub name: String,
    pub kind: String,
    pub value_length: usize,
}

#[derive(Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SecretBundleFetchUnsealResult {
    pub bundle_id: String,
    pub scope_type: PairingScopeType,
    pub scope_id: String,
    pub revision: u64,
    pub key_epoch: u64,
    pub sender_device_id: String,
    pub sender_key_fingerprint: String,
    pub manifest_transcript_hash: String,
    pub keys_only: bool,
    pub entry_summaries: Vec<SecretBundleEntrySummary>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub entries: Option<Vec<SecretBundleEntry>>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct UploadBundleRequest {
    #[serde(skip_serializing_if = "Option::is_none")]
    expected_revision: Option<u64>,
    bundle_id: String,
    scope_type: PairingScopeType,
    scope_id: String,
    key_epoch: u64,
    revision: u64,
    payload_alg: String,
    payload_nonce: String,
    ciphertext: String,
    payload_auth_tag: String,
    aad_sha256: String,
    ciphertext_sha256: String,
    recipients_digest: String,
    sender_device_id: String,
    sender_key_fingerprint: String,
    nonce: String,
    issued_at: u64,
    manifest_signature: String,
    recipients: Vec<SecretBundleWrappedKey>,
}

#[derive(Debug, Clone)]
struct FetchEnvelopeHeaders {
    device_id: String,
    signature: String,
    nonce: String,
    issued_at: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct EnvelopeWire {
    bundle_id: String,
    scope_type: PairingScopeType,
    scope_id: String,
    revision: u64,
    key_epoch: u64,
    payload_alg: String,
    payload_nonce: String,
    ciphertext: String,
    payload_auth_tag: String,
    aad_sha256: String,
    ciphertext_sha256: String,
    recipients_digest: String,
    sender_device_id: String,
    sender_key_fingerprint: String,
    sender_ed25519_public_key: String,
    manifest_nonce: String,
    manifest_issued_at: u64,
    manifest_transcript_hash: String,
    manifest_signature: String,
    wrapped_key: SecretBundleWrappedKey,
    #[allow(dead_code)]
    created_at: u64,
}

struct SealConfirmation {
    origin: String,
    mode: SealUploadMode,
    bundle_id: String,
    scope_type: PairingScopeType,
    scope_id: String,
    revision: u64,
    key_epoch: u64,
    recipient_lines: Vec<String>,
    entry_labels: Vec<String>,
}

struct FetchConfirmation {
    origin: String,
    bundle_id: String,
    revision: u64,
    scope_label: String,
    sender_fingerprint_label: String,
    keys_only: bool,
}

trait SecretBundleHttp {
    fn create_bundle(&mut self, request: &UploadBundleRequest) -> CommandResult<SecretBundleSealUploadResult>;
    fn rekey_bundle(&mut self, bundle_id: &str, request: &UploadBundleRequest) -> CommandResult<SecretBundleSealUploadResult>;
    fn fetch_envelope(&mut self, bundle_id: &str, revision: u64, headers: &FetchEnvelopeHeaders) -> CommandResult<EnvelopeWire>;
}

struct LoopbackBundleHttp {
    client: Client,
}

impl LoopbackBundleHttp {
    fn new() -> CommandResult<Self> {
        let base = Url::parse(HUB_ORIGIN).map_err(|_| DeviceCommandError::new("hub_origin_invalid"))?;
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
        Ok(Self { client })
    }

    fn endpoint(path: &str) -> CommandResult<Url> {
        let url = Url::parse(&format!("{HUB_ORIGIN}{path}"))
            .map_err(|_| DeviceCommandError::new("hub_origin_invalid"))?;
        if !loopback_origin_allowed(&url) {
            return Err(DeviceCommandError::new("hub_origin_invalid"));
        }
        Ok(url)
    }

    fn post_upload(&self, path: &str, request: &UploadBundleRequest) -> CommandResult<SecretBundleSealUploadResult> {
        let response = self.client.post(Self::endpoint(path)?)
            .header(reqwest::header::ACCEPT, "application/json")
            .json(request)
            .send()
            .map_err(|_| DeviceCommandError::new("hub_unreachable"))?;
        let (status, value) = read_response(response)?;
        if !status.is_success() {
            return Err(response_error(status, &value));
        }
        serde_json::from_value(value).map_err(|_| DeviceCommandError::new("hub_response_invalid"))
    }
}

impl SecretBundleHttp for LoopbackBundleHttp {
    fn create_bundle(&mut self, request: &UploadBundleRequest) -> CommandResult<SecretBundleSealUploadResult> {
        self.post_upload("/api/secret-bundles", request)
    }

    fn rekey_bundle(&mut self, bundle_id: &str, request: &UploadBundleRequest) -> CommandResult<SecretBundleSealUploadResult> {
        self.post_upload(&format!("/api/secret-bundles/{bundle_id}/rekey"), request)
    }

    fn fetch_envelope(&mut self, bundle_id: &str, revision: u64, headers: &FetchEnvelopeHeaders) -> CommandResult<EnvelopeWire> {
        let path = if revision == 0 {
            format!("/api/secret-bundles/{bundle_id}/envelope")
        } else {
            format!("/api/secret-bundles/{bundle_id}/envelope?revision={revision}")
        };
        let response = self.client.get(Self::endpoint(&path)?)
            .header(reqwest::header::ACCEPT, "application/json")
            .header("x-device-id", &headers.device_id)
            .header("x-device-signature", &headers.signature)
            .header("x-device-nonce", &headers.nonce)
            .header("x-device-issued-at", headers.issued_at.to_string())
            .send()
            .map_err(|_| DeviceCommandError::new("hub_unreachable"))?;
        let (status, value) = read_response(response)?;
        if !status.is_success() {
            return Err(response_error(status, &value));
        }
        serde_json::from_value(value).map_err(|_| DeviceCommandError::new("hub_response_invalid"))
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
        StatusCode::FORBIDDEN => "hub_forbidden",
        StatusCode::NOT_FOUND => "hub_not_found",
        StatusCode::CONFLICT => "hub_conflict",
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

fn require_window_origin(window: &WebviewWindow) -> CommandResult<Url> {
    let url = window
        .url()
        .map_err(|_| DeviceCommandError::new("ipc_origin_rejected"))?;
    if !loopback_origin_allowed(&url) {
        return Err(DeviceCommandError::new("ipc_origin_rejected"));
    }
    Ok(url)
}

fn load_existing_identity_from<K: Keystore>(
    manager: &DeviceIdentityManager<K>,
) -> CommandResult<DeviceIdentity> {
    match manager.load() {
        Ok(Some(identity)) => Ok(identity),
        Ok(None) => Err(DeviceCommandError::new("device_identity_uninitialized")),
        Err(error) => Err(DeviceCommandError::new(error.code())),
    }
}

fn load_existing_identity(app: &AppHandle) -> CommandResult<DeviceIdentity> {
    #[cfg(target_os = "windows")]
    {
        let store = WindowsDpapiKeystore::for_app(app)
            .map_err(|error| DeviceCommandError::new(error.code()))?;
        let manager = DeviceIdentityManager::new(store);
        load_existing_identity_from(&manager)
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = app;
        let manager = DeviceIdentityManager::new(UnsupportedKeystore::new());
        load_existing_identity_from(&manager)
    }
}

#[tauri::command(rename_all = "camelCase")]
pub(crate) async fn secret_bundle_seal_upload(
    window: WebviewWindow,
    app: AppHandle,
    input: SecretBundleSealUploadInput,
) -> CommandResult<SecretBundleSealUploadResult> {
    let origin = require_window_origin(&window)?;
    if !native_confirmation_available() {
        return Err(DeviceCommandError::new("native_confirm_unavailable"));
    }
    let origin_label = origin.origin().ascii_serialization();
    let mut http = LoopbackBundleHttp::new()?;
    seal_upload_after_confirmation(
        &origin_label,
        input,
        |confirmation| native_confirm_dialog("SecretBundle upload confirmation", &seal_confirmation_text(confirmation)),
        || load_existing_identity(&app),
        &mut http,
    )
}

#[tauri::command(rename_all = "camelCase")]
pub(crate) async fn secret_bundle_fetch_unseal(
    window: WebviewWindow,
    app: AppHandle,
    input: SecretBundleFetchUnsealInput,
) -> CommandResult<SecretBundleFetchUnsealResult> {
    let origin = require_window_origin(&window)?;
    if !native_confirmation_available() {
        return Err(DeviceCommandError::new("native_confirm_unavailable"));
    }
    let origin_label = origin.origin().ascii_serialization();
    let mut http = LoopbackBundleHttp::new()?;
    fetch_unseal_after_confirmation(
        &origin_label,
        input,
        |confirmation| native_confirm_dialog("SecretBundle unseal confirmation", &fetch_confirmation_text(confirmation)),
        || load_existing_identity(&app),
        &mut http,
    )
}

fn seal_upload_after_confirmation<H: SecretBundleHttp>(
    origin: &str,
    input: SecretBundleSealUploadInput,
    confirm: impl FnOnce(&SealConfirmation) -> bool,
    load_identity: impl FnOnce() -> CommandResult<DeviceIdentity>,
    http: &mut H,
) -> CommandResult<SecretBundleSealUploadResult> {
    if !valid_scope_id(&input.scope_id) {
        return Err(DeviceCommandError::new("secret_bundle_scope_invalid"));
    }
    let payload = SecretBundlePayloadV1 {
        version: SECRET_BUNDLE_PAYLOAD_VERSION.to_string(),
        entries: input.entries,
    };
    validate_payload(&payload).map_err(|error| DeviceCommandError::new(error.code()))?;

    let (bundle_id, revision, key_epoch, expected_revision) = match input.mode {
        SealUploadMode::Create => {
            if input.expected_revision.is_some() {
                return Err(DeviceCommandError::new("secret_bundle_input_invalid"));
            }
            let bid = match input.bundle_id {
                Some(ref id) if valid_bundle_id(id) => id.clone(),
                Some(_) => return Err(DeviceCommandError::new("secret_bundle_id_invalid")),
                None => generate_bundle_id()
                    .map_err(|error| DeviceCommandError::new(error.code()))?,
            };
            (bid, 1u64, 1u64, None)
        }
        SealUploadMode::Rekey => {
            let bid = input
                .bundle_id
                .filter(|id| valid_bundle_id(id))
                .ok_or_else(|| DeviceCommandError::new("secret_bundle_id_invalid"))?;
            let exp_rev = input
                .expected_revision
                .filter(|r| (1..MAX_SAFE_INTEGER).contains(r))
                .ok_or_else(|| DeviceCommandError::new("secret_bundle_expected_revision_required"))?;
            let cur_epoch = input
                .current_key_epoch
                .unwrap_or(exp_rev);
            if !(1..MAX_SAFE_INTEGER).contains(&cur_epoch) {
                return Err(DeviceCommandError::new("secret_bundle_input_invalid"));
            }
            (bid, exp_rev + 1, cur_epoch + 1, Some(exp_rev))
        }
    };

    if input.recipients.is_empty() || input.recipients.len() > MAX_RECIPIENTS {
        return Err(DeviceCommandError::new("secret_bundle_recipients_invalid"));
    }
    let mut seen_recipients = HashSet::with_capacity(input.recipients.len());
    let mut targets = Vec::with_capacity(input.recipients.len());
    let mut recipient_lines = Vec::with_capacity(input.recipients.len());
    for recipient in &input.recipients {
        if !valid_device_id(&recipient.recipient_device_id)
            || !(1..=MAX_SAFE_INTEGER).contains(&recipient.recipient_key_epoch)
        {
            return Err(DeviceCommandError::new("secret_bundle_recipients_invalid"));
        }
        if !seen_recipients.insert(recipient.recipient_device_id.as_str()) {
            return Err(DeviceCommandError::new("secret_bundle_duplicate_recipient"));
        }
        let fp_summary = match recipient.key_fingerprint.as_deref() {
            Some(fp) if valid_hex_sha256(fp) => format!("fp:{}..{}", &fp[..8], &fp[56..]),
            Some(_) => return Err(DeviceCommandError::new("secret_bundle_input_invalid")),
            None => format!("x25519:{}", &sha256_hex(recipient.recipient_x25519_public_key.as_bytes())[..12]),
        };
        recipient_lines.push(format!(
            "{} (epoch {}, {})",
            recipient.recipient_device_id, recipient.recipient_key_epoch, fp_summary
        ));
        targets.push(SecretBundleRecipientTarget {
            recipient_device_id: recipient.recipient_device_id.clone(),
            recipient_key_epoch: recipient.recipient_key_epoch,
            recipient_x25519_public_key: recipient.recipient_x25519_public_key.clone(),
        });
    }
    recipient_lines.sort();

    let entry_labels: Vec<String> = payload
        .entries
        .iter()
        .map(|entry| format!("{} ({})", entry.name, entry.kind))
        .collect();

    let confirmation = SealConfirmation {
        origin: origin.to_string(),
        mode: input.mode,
        bundle_id: bundle_id.clone(),
        scope_type: input.scope_type,
        scope_id: input.scope_id.clone(),
        revision,
        key_epoch,
        recipient_lines,
        entry_labels,
    };
    if !confirm(&confirmation) {
        return Err(DeviceCommandError::new("user_cancelled"));
    }

    let identity = load_identity()?;
    let nonce = fresh_nonce()?;
    let issued_at = now_millis()?;
    let sealed = seal_secret_bundle(
        &identity, &bundle_id, input.scope_type, &input.scope_id, key_epoch, revision, &payload,
        &targets, &nonce, issued_at,
    )
    .map_err(|error| DeviceCommandError::new(error.code()))?;

    let request = UploadBundleRequest {
        expected_revision, bundle_id: sealed.bundle_id, scope_type: sealed.scope_type,
        scope_id: sealed.scope_id, key_epoch: sealed.key_epoch, revision: sealed.revision,
        payload_alg: SECRET_BUNDLE_PAYLOAD_ALGORITHM.to_string(),
        payload_nonce: sealed.payload_nonce, ciphertext: sealed.ciphertext,
        payload_auth_tag: sealed.payload_auth_tag, aad_sha256: sealed.aad_sha256,
        ciphertext_sha256: sealed.ciphertext_sha256, recipients_digest: sealed.recipients_digest,
        sender_device_id: sealed.sender_device_id, sender_key_fingerprint: sealed.sender_key_fingerprint,
        nonce: sealed.nonce, issued_at: sealed.issued_at,
        manifest_signature: sealed.manifest_signature, recipients: sealed.recipients,
    };

    match input.mode {
        SealUploadMode::Create => http.create_bundle(&request),
        SealUploadMode::Rekey => http.rekey_bundle(&bundle_id, &request),
    }
}

fn fetch_unseal_after_confirmation<H: SecretBundleHttp>(
    origin: &str, input: SecretBundleFetchUnsealInput,
    confirm: impl FnOnce(&FetchConfirmation) -> bool,
    load_identity: impl FnOnce() -> CommandResult<DeviceIdentity>, http: &mut H,
) -> CommandResult<SecretBundleFetchUnsealResult> {
    if !valid_bundle_id(&input.bundle_id) {
        return Err(DeviceCommandError::new("secret_bundle_id_invalid"));
    }
    let requested_revision = input.revision.unwrap_or(0);
    if requested_revision > MAX_SAFE_INTEGER {
        return Err(DeviceCommandError::new("secret_bundle_input_invalid"));
    }
    if input.scope_id.as_deref().is_some_and(|id| !valid_scope_id(id)) {
        return Err(DeviceCommandError::new("secret_bundle_scope_invalid"));
    }
    if input.sender_key_fingerprint.as_deref().is_some_and(|fp| !valid_hex_sha256(fp)) {
        return Err(DeviceCommandError::new("secret_bundle_input_invalid"));
    }

    let keys_only = input.keys_only.unwrap_or(true);
    let scope_label = match (input.scope_type, input.scope_id.as_deref()) {
        (Some(st), Some(sid)) => format!("{}:{sid}", st.as_str()),
        (Some(st), None) => format!("{}:(from signed manifest)", st.as_str()),
        _ => "(verified from signed manifest)".to_string(),
    };
    let sender_fingerprint_label = input
        .sender_key_fingerprint
        .as_deref()
        .map(|fp| format!("{}..{}", &fp[..12], &fp[52..]))
        .unwrap_or_else(|| "(verified by Ed25519 signature)".to_string());

    let confirmation = FetchConfirmation {
        origin: origin.to_string(), bundle_id: input.bundle_id.clone(),
        revision: requested_revision, scope_label, sender_fingerprint_label, keys_only,
    };
    if !confirm(&confirmation) {
        return Err(DeviceCommandError::new("user_cancelled"));
    }

    let identity = load_identity()?;
    let nonce = fresh_nonce()?;
    let issued_at = now_millis()?;
    let fetch_transcript = build_fetch_transcript(&SecretBundleFetchInput {
        bundle_id: &input.bundle_id, revision: requested_revision,
        device_id: identity.device_id(), nonce: &nonce, issued_at,
    })
    .map_err(|error| DeviceCommandError::new(error.code()))?;
    let signature = identity
        .sign(&fetch_transcript)
        .map_err(|error| DeviceCommandError::new(error.code()))?;

    let envelope = http.fetch_envelope(
        &input.bundle_id, requested_revision,
        &FetchEnvelopeHeaders { device_id: identity.device_id().to_string(), signature, nonce, issued_at },
    )?;

    if envelope.bundle_id != input.bundle_id
        || envelope.payload_alg != SECRET_BUNDLE_PAYLOAD_ALGORITHM
        || (requested_revision > 0 && envelope.revision != requested_revision)
    {
        return Err(DeviceCommandError::new("hub_response_invalid"));
    }
    if input.scope_type.is_some_and(|st| envelope.scope_type != st)
        || input.scope_id.as_deref().is_some_and(|id| envelope.scope_id != id)
    {
        return Err(DeviceCommandError::new("secret_bundle_scope_mismatch"));
    }
    if input.sender_key_fingerprint.as_deref().is_some_and(|fp| envelope.sender_key_fingerprint != fp) {
        return Err(DeviceCommandError::new("secret_bundle_sender_mismatch"));
    }

    let manifest_bytes = build_manifest_transcript(&SecretBundleManifestInput {
        bundle_id: &envelope.bundle_id, sender_device_id: &envelope.sender_device_id,
        sender_key_fingerprint: &envelope.sender_key_fingerprint, scope_type: envelope.scope_type,
        scope_id: &envelope.scope_id, revision: envelope.revision,
        ciphertext_sha256: &envelope.ciphertext_sha256, aad_sha256: &envelope.aad_sha256,
        recipients_digest: &envelope.recipients_digest, nonce: &envelope.manifest_nonce,
        issued_at: envelope.manifest_issued_at,
    })
    .map_err(|error| DeviceCommandError::new(error.code()))?;
    let computed_manifest_hash = sha256_hex(&manifest_bytes);
    if computed_manifest_hash != envelope.manifest_transcript_hash {
        return Err(DeviceCommandError::new("secret_bundle_digest_mismatch"));
    }

    let payload = unseal_secret_bundle(
        &identity,
        &UnsealEnvelopeInput {
            bundle_id: &envelope.bundle_id, scope_type: envelope.scope_type,
            scope_id: &envelope.scope_id, key_epoch: envelope.key_epoch,
            revision: envelope.revision, sender_device_id: &envelope.sender_device_id,
            sender_key_fingerprint: &envelope.sender_key_fingerprint,
            sender_ed25519_public_key: &envelope.sender_ed25519_public_key,
            payload_nonce: &envelope.payload_nonce, ciphertext: &envelope.ciphertext,
            payload_auth_tag: &envelope.payload_auth_tag, aad_sha256: &envelope.aad_sha256,
            ciphertext_sha256: &envelope.ciphertext_sha256,
            recipients_digest: &envelope.recipients_digest, nonce: &envelope.manifest_nonce,
            issued_at: envelope.manifest_issued_at, manifest_signature: &envelope.manifest_signature,
            wrapped_key: &envelope.wrapped_key,
        },
    )
    .map_err(|error| DeviceCommandError::new(error.code()))?;

    let entry_summaries = payload.entries.iter().map(|entry| SecretBundleEntrySummary {
        name: entry.name.clone(), kind: entry.kind.clone(), value_length: entry.value.len(),
    }).collect();
    let entries = if keys_only { None } else { Some(payload.entries.clone()) };

    Ok(SecretBundleFetchUnsealResult {
        bundle_id: envelope.bundle_id, scope_type: envelope.scope_type,
        scope_id: envelope.scope_id, revision: envelope.revision, key_epoch: envelope.key_epoch,
        sender_device_id: envelope.sender_device_id,
        sender_key_fingerprint: envelope.sender_key_fingerprint,
        manifest_transcript_hash: computed_manifest_hash,
        keys_only, entry_summaries, entries,
    })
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
    if millis == 0 || millis > MAX_SAFE_INTEGER as u128 {
        return Err(DeviceCommandError::new("clock_unavailable"));
    }
    Ok(millis as u64)
}

fn seal_confirmation_text(c: &SealConfirmation) -> String {
    let action = match c.mode {
        SealUploadMode::Create => "Create SecretBundle",
        SealUploadMode::Rekey => "Rekey SecretBundle",
    };
    format!(
        concat!(
            "Encrypt and upload SecretBundle to local Hub?\n\n",
            "Request origin: {}\n",
            "Action: {}\n",
            "Bundle ID: {}\n",
            "Scope: {}:{}\n",
            "Revision / Key Epoch: {} / {}\n",
            "Recipients ({}): {}\n",
            "Secret keys (values hidden): {}\n\n",
            "Cancel is the default action. Only OK encrypts and uploads."
        ),
        c.origin,
        action,
        c.bundle_id,
        c.scope_type.as_str(),
        c.scope_id,
        c.revision,
        c.key_epoch,
        c.recipient_lines.len(),
        c.recipient_lines.join(", "),
        c.entry_labels.join(", "),
    )
}

fn fetch_confirmation_text(c: &FetchConfirmation) -> String {
    let rev_label = if c.revision == 0 {
        "latest".to_string()
    } else {
        c.revision.to_string()
    };
    let mode_label = if c.keys_only {
        "keys-only summary (secret values stay hidden)"
    } else {
        "full unseal (returns decrypted entries to this loopback view)"
    };
    format!(
        concat!(
            "Fetch and locally unseal SecretBundle from local Hub?\n\n",
            "Request origin: {}\n",
            "Bundle ID: {}\n",
            "Revision: {}\n",
            "Scope: {}\n",
            "Sender fingerprint: {}\n",
            "Mode: {}\n\n",
            "Cancel is the default action. Only OK fetches and unseals."
        ),
        c.origin, c.bundle_id, rev_label, c.scope_label, c.sender_fingerprint_label, mode_label,
    )
}

fn native_confirmation_available() -> bool {
    cfg!(target_os = "windows")
}

#[cfg(target_os = "windows")]
fn native_confirm_dialog(caption: &str, text: &str) -> bool {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        IDOK, MB_DEFBUTTON2, MB_ICONWARNING, MB_OKCANCEL, MB_SETFOREGROUND, MessageBoxW,
    };
    let wide_text: Vec<u16> = text.encode_utf16().chain([0]).collect();
    let wide_caption: Vec<u16> = caption.encode_utf16().chain([0]).collect();
    let result = unsafe {
        MessageBoxW(
            std::ptr::null_mut(),
            wide_text.as_ptr(),
            wide_caption.as_ptr(),
            MB_OKCANCEL | MB_DEFBUTTON2 | MB_ICONWARNING | MB_SETFOREGROUND,
        )
    };
    result == IDOK
}

#[cfg(not(target_os = "windows"))]
fn native_confirm_dialog(_caption: &str, _text: &str) -> bool {
    false
}

#[cfg(test)]
#[path = "secret_bundle_ipc_tests.rs"]
mod tests;
