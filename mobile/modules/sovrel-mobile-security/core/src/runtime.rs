use crate::identity::{
    canonical_grant_array, canonical_json, derive_identity, derive_relay_epoch_credential,
    derive_relay_join_credential, digest_canonical, gateway_fingerprint, mobile_grant_set_digest,
    mobile_pairing_code_hash, sign_device_payload, sign_mobile_pairing_transcript,
    verify_pairing_decision, verify_relay_credential_refresh, DerivedIdentity, DeviceBundle,
    GatewayBundle, MobilePairingTranscriptInput, RELAY_CREDENTIAL_TTL_MS, RELAY_RECOVERY_TTL_MS,
};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use serde_json::{json, Map, Value};
use sovrel_mobile_e2ee::{
    ChannelBinding, InitiatorHandshake, RouteBinding, SecureSession, StaticKeypair, StaticPublicKey,
};
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use zeroize::Zeroizing;

#[derive(Debug)]
pub(crate) struct CoreError {
    code: &'static str,
}

impl CoreError {
    const fn new(code: &'static str) -> Self {
        Self { code }
    }

    pub(crate) const fn code(&self) -> &'static str {
        self.code
    }
}

type Result<T> = std::result::Result<T, CoreError>;

struct IdentityState {
    signing_seed: Zeroizing<[u8; 32]>,
    noise_secret: Zeroizing<[u8; 32]>,
    signing_public: [u8; 32],
    encryption_public: [u8; 32],
    device_id: String,
    key_epoch: u64,
    created_at: u64,
    fingerprint: String,
}

struct HandshakeSlot {
    state: InitiatorHandshake,
    owner: String,
}

struct SessionSlot {
    state: SecureSession,
    owner: String,
}

#[derive(Default)]
pub(crate) struct CoreRuntime {
    identities: HashMap<String, IdentityState>,
    handshakes: HashMap<String, HandshakeSlot>,
    sessions: HashMap<String, SessionSlot>,
}

static RUNTIME: OnceLock<Mutex<CoreRuntime>> = OnceLock::new();

fn runtime() -> &'static Mutex<CoreRuntime> {
    RUNTIME.get_or_init(|| Mutex::new(CoreRuntime::default()))
}

pub(crate) fn dispatch(request: &Value) -> Value {
    match execute(request) {
        Ok(result) => json!({ "ok": true, "result": result }),
        Err(error) => json!({ "ok": false, "error": { "code": error.code() } }),
    }
}

fn execute(request: &Value) -> Result<Value> {
    let object = record(request)?;
    let operation = text(object, "op")?;
    match operation {
        "ssh_route_install" => return crate::ssh::install_route(object).map_err(CoreError::new),
        "ssh_route_revoke" => return crate::ssh::revoke_route(object).map_err(CoreError::new),
        "ssh_poll" => return crate::ssh::poll(object).map_err(CoreError::new),
        "ssh_send" => return crate::ssh::send(object).map_err(CoreError::new),
        "ssh_close" => return crate::ssh::close(object).map_err(CoreError::new),
        "ssh_revoke_credential" => {
            return crate::ssh::revoke_credential(object).map_err(CoreError::new)
        }
        "ssh_quiesce_credential" => {
            return crate::ssh::quiesce_credential(object).map_err(CoreError::new)
        }
        "ssh_revoke_all" => return crate::ssh::revoke_all().map_err(CoreError::new),
        "ssh_key_forget" => return crate::ssh::forget_key(object).map_err(CoreError::new),
        _ => {}
    }
    let mut state = runtime()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    match operation {
        "register_identity" => register_identity(&mut state, object),
        "verify_gateway" => verify_gateway(object),
        "hash_canonical" => Ok(json!({
            "digest": digest_canonical(map_value(object, "value")?)
        })),
        "hash_mobile_grants" => Ok(json!({
            "digest": mobile_grant_set_digest(field(object, "grants")?)
                .map_err(CoreError::new)?
        })),
        "random_uuid" => Ok(json!({ "uuid": random_uuid()? })),
        "derive_relay_credential" => derive_relay_credential_op(object),
        "derive_relay_epoch_credential" => derive_relay_epoch_credential_op(object),
        "sign_mobile_pairing_enrollment" => sign_mobile_pairing_enrollment(&state, object),
        "sign_ssh_authorized_key_mutation" => sign_ssh_authorized_key_mutation(&state, object),
        "verify_pairing_decision" => verify_pairing_decision_op(object),
        "verify_relay_credential_refresh" => verify_relay_credential_refresh_op(object),
        "sign_payload" => sign_payload(&state, object),
        "revoke_identity" => revoke_identity(&mut state, object),
        "e2ee_start" => e2ee_start(&mut state, object),
        "e2ee_create_initiator_message" => e2ee_create_message(&mut state, object),
        "e2ee_accept_responder_message" => e2ee_accept_message(&mut state, object),
        "e2ee_finish" => e2ee_finish(&mut state, object),
        "e2ee_seal" => e2ee_seal(&mut state, object),
        "e2ee_open" => e2ee_open(&mut state, object),
        "e2ee_close" => e2ee_close(&mut state, object),
        _ => Err(CoreError::new("unknown_operation")),
    }
}

fn sign_mobile_pairing_enrollment(
    state: &CoreRuntime,
    object: &Map<String, Value>,
) -> Result<Value> {
    let handle = text(object, "handleId")?;
    ensure_handle(handle, "keyh:v1:")?;
    let identity = state
        .identities
        .get(handle)
        .ok_or_else(|| CoreError::new("identity_unavailable"))?;
    let pairing_code = text(object, "pairingCode")?;
    let pairing_bytes = URL_SAFE_NO_PAD
        .decode(pairing_code)
        .map_err(|_| CoreError::new("invalid_pairing_code"))?;
    if !(24..=96).contains(&pairing_bytes.len()) {
        return Err(CoreError::new("invalid_pairing_code"));
    }
    let nonce = text(object, "nonce")?;
    let nonce_bytes = URL_SAFE_NO_PAD
        .decode(nonce)
        .map_err(|_| CoreError::new("invalid_parameter"))?;
    if nonce_bytes.len() != 32 || nonce_bytes.iter().all(|byte| *byte == 0) {
        return Err(CoreError::new("invalid_parameter"));
    }
    let issued_at = integer(object, "issuedAt")?;
    let ed25519_public_key = URL_SAFE_NO_PAD.encode(identity.signing_public);
    let x25519_public_key = URL_SAFE_NO_PAD.encode(identity.encryption_public);
    let device_bundle = DeviceBundle {
        device_id: &identity.device_id,
        ed25519_public_key: &ed25519_public_key,
        x25519_public_key: &x25519_public_key,
        key_epoch: identity.key_epoch,
        created_at: identity.created_at,
    };
    let device_bundle_json = device_bundle.canonical_json();
    let grants_json =
        canonical_grant_array(field(object, "requestedGrants")?).map_err(CoreError::new)?;
    let pairing_code_hash = mobile_pairing_code_hash(pairing_code);
    let signature = sign_mobile_pairing_transcript(&MobilePairingTranscriptInput {
        signing_seed: &identity.signing_seed,
        gateway_id: text(object, "gatewayId")?,
        gateway_fingerprint: text(object, "gatewayFingerprint")?,
        intent_id: text(object, "intentId")?,
        pairing_code_hash: &pairing_code_hash,
        device_bundle_json: &device_bundle_json,
        device_id: &identity.device_id,
        device_fingerprint: &identity.fingerprint,
        grants_json: &grants_json,
        nonce,
        issued_at,
    });
    Ok(json!({
        "signature": URL_SAFE_NO_PAD.encode(signature),
        "nonce": nonce,
        "issuedAt": issued_at,
        "pairingCodeHash": pairing_code_hash,
        "devicePublicBundle": {
            "version": "device-public-bundle-v1",
            "deviceId": identity.device_id,
            "ed25519PublicKey": ed25519_public_key,
            "x25519PublicKey": x25519_public_key,
            "signingAlgorithm": "Ed25519",
            "encryptionAlgorithm": "X25519",
            "keyEpoch": identity.key_epoch,
            "createdAt": identity.created_at
        },
    }))
}

fn derive_relay_credential_op(object: &Map<String, Value>) -> Result<Value> {
    let credential = derive_relay_join_credential(
        text(object, "pairingCode")?,
        text(object, "gatewayId")?,
        text(object, "routeId")?,
    )
    .map_err(CoreError::new)?;
    Ok(json!({
        "bytes": URL_SAFE_NO_PAD.encode(credential),
        "expiresAt": integer(object, "expiresAt")?,
    }))
}

fn derive_relay_epoch_credential_op(object: &Map<String, Value>) -> Result<Value> {
    let seed = decode_fixed::<32>(text(object, "seed")?)?;
    let credential = derive_relay_epoch_credential(
        &seed,
        text(object, "gatewayId")?,
        text(object, "routeId")?,
        integer(object, "epoch")?,
        text(object, "kind")?,
    )
    .map_err(CoreError::new)?;
    Ok(json!({ "bytes": URL_SAFE_NO_PAD.encode(credential) }))
}

fn verify_relay_credential_refresh_op(object: &Map<String, Value>) -> Result<Value> {
    let public_key = text(object, "gatewayEd25519PublicKey")?;
    let decision = field(object, "decision")?;
    let descriptor = record(decision)?;
    let signature = text(object, "signature")?;
    verify_relay_credential_refresh(public_key, decision, signature).map_err(CoreError::new)?;
    let allowed_keys = [
        "v",
        "type",
        "gatewayId",
        "deviceId",
        "routeId",
        "epoch",
        "issuedAt",
        "expiresAt",
        "recoveryEpoch",
        "recoveryIssuedAt",
        "recoveryExpiresAt",
        "operationId",
    ];
    if descriptor
        .keys()
        .any(|key| !allowed_keys.contains(&key.as_str()))
        || !allowed_keys.iter().all(|key| descriptor.contains_key(*key))
        || descriptor.get("v").and_then(Value::as_u64) != Some(1)
        || text(descriptor, "type")? != "mobile-relay-credential-refresh"
        || text(descriptor, "gatewayId")? != text(object, "expectedGatewayId")?
        || text(descriptor, "deviceId")? != text(object, "expectedDeviceId")?
        || text(descriptor, "routeId")? != text(object, "expectedRouteId")?
        || !valid_uuid(text(descriptor, "operationId")?)
    {
        return Err(CoreError::new("relay_refresh_invalid"));
    }
    let now = integer(object, "now")?;
    let epoch = integer(descriptor, "epoch")?;
    let issued_at = integer(descriptor, "issuedAt")?;
    let expires_at = integer(descriptor, "expiresAt")?;
    let recovery_epoch = integer(descriptor, "recoveryEpoch")?;
    let recovery_issued_at = integer(descriptor, "recoveryIssuedAt")?;
    let recovery_expires_at = integer(descriptor, "recoveryExpiresAt")?;
    let current_epoch = integer(object, "currentEpoch")?;
    let current_expires_at = integer(object, "currentExpiresAt")?;
    let current_recovery_epoch = integer(object, "currentRecoveryEpoch")?;
    let current_recovery_expires_at = integer(object, "currentRecoveryExpiresAt")?;
    if epoch == 0
        || recovery_epoch == 0
        || epoch < current_epoch
        || recovery_epoch < current_recovery_epoch
    {
        return Err(CoreError::new("relay_refresh_epoch_rollback"));
    }
    if epoch == current_epoch && expires_at != current_expires_at {
        return Err(CoreError::new("relay_refresh_expiry_invalid"));
    }
    if recovery_epoch == current_recovery_epoch
        && recovery_expires_at != current_recovery_expires_at
    {
        return Err(CoreError::new("relay_refresh_expiry_invalid"));
    }
    if issued_at > now.saturating_add(300_000)
        || expires_at <= now
        || expires_at != issued_at.saturating_add(RELAY_CREDENTIAL_TTL_MS)
        || recovery_issued_at > now.saturating_add(300_000)
        || recovery_expires_at <= now
        || recovery_expires_at != recovery_issued_at.saturating_add(RELAY_RECOVERY_TTL_MS)
    {
        return Err(CoreError::new("relay_refresh_expiry_invalid"));
    }
    Ok(json!({
        "verified": true,
        "epoch": epoch,
        "expiresAt": expires_at,
        "recoveryEpoch": recovery_epoch,
        "recoveryExpiresAt": recovery_expires_at,
        "decisionDigest": digest_canonical(decision),
    }))
}

fn verify_pairing_decision_op(object: &Map<String, Value>) -> Result<Value> {
    let public_key = text(object, "gatewayEd25519PublicKey")?;
    let decision = field(object, "decision")?;
    let decision_object = record(decision)?;
    let signature = text(object, "signature")?;
    verify_pairing_decision(public_key, decision, signature).map_err(CoreError::new)?;
    let expected_decision_id = format!(
        "mpd:v1:{}",
        text(decision_object, "requestId")?
            .strip_prefix("mpr:v1:")
            .unwrap_or("")
    );
    if text(decision_object, "decisionId")? != expected_decision_id
        || text(decision_object, "gatewayId")? != text(object, "expectedGatewayId")?
        || text(decision_object, "requestId")? != text(object, "expectedRequestId")?
        || text(decision_object, "bootstrapDigest")? != text(object, "expectedBootstrapDigest")?
        || text(decision_object, "deviceId")? != text(object, "expectedDeviceId")?
        || integer(decision_object, "deviceKeyEpoch")? != integer(object, "expectedDeviceKeyEpoch")?
    {
        return Err(CoreError::new("pairing_decision_binding_invalid"));
    }

    const COMMON_KEYS: &[&str] = &[
        "v",
        "type",
        "decisionId",
        "gatewayId",
        "requestId",
        "bootstrapDigest",
        "deviceId",
        "deviceKeyEpoch",
        "status",
        "issuedAt",
        "expiresAt",
    ];
    const APPROVED_REQUIRED_KEYS: &[&str] = &[
        "grantRevision",
        "capabilitySetDigest",
        "approvedGrants",
        "approvedRoutes",
        "credentialExpiresAt",
    ];
    const APPROVED_OPTIONAL_KEYS: &[&str] = &["relayCredentials"];
    let status = text(decision_object, "status")?;
    let allowed = if status == "approved" {
        COMMON_KEYS
            .iter()
            .chain(APPROVED_REQUIRED_KEYS.iter())
            .chain(APPROVED_OPTIONAL_KEYS.iter())
            .copied()
            .collect::<Vec<_>>()
    } else {
        COMMON_KEYS.to_vec()
    };
    if decision_object
        .keys()
        .any(|key| !allowed.contains(&key.as_str()))
    {
        return Err(CoreError::new("pairing_decision_invalid"));
    }
    if !COMMON_KEYS
        .iter()
        .all(|key| decision_object.contains_key(*key))
    {
        return Err(CoreError::new("pairing_decision_invalid"));
    }
    let now = integer(object, "now")?;
    let issued_at = integer(decision_object, "issuedAt")?;
    let expires_at = integer(decision_object, "expiresAt")?;
    if decision_object.get("v").and_then(Value::as_u64) != Some(1)
        || text(decision_object, "type")? != "mobile-pairing-decision"
        || !valid_prefixed_uuid(text(decision_object, "decisionId")?, "mpd:v1:")
        || !valid_scoped_id(text(decision_object, "gatewayId")?, "gw:v1:")
        || !valid_scoped_id(text(decision_object, "requestId")?, "mpr:v1:")
        || !valid_scoped_id(text(decision_object, "deviceId")?, "dev:v1:")
        || !valid_digest(text(decision_object, "bootstrapDigest")?)
        || integer(decision_object, "deviceKeyEpoch")? == 0
        || !matches!(
            status,
            "approved" | "denied" | "expired" | "burned" | "revoked"
        )
        || issued_at > now.saturating_add(300_000)
        || expires_at <= now
        || expires_at <= issued_at
    {
        return Err(CoreError::new("pairing_decision_invalid"));
    }
    let current_status = text(object, "currentStatus")?;
    let idempotent = pairing_transition(current_status, status)?;
    if status == "approved" && !idempotent {
        if !APPROVED_REQUIRED_KEYS
            .iter()
            .all(|key| decision_object.contains_key(*key))
            || integer(decision_object, "grantRevision")? == 0
            || !valid_digest(text(decision_object, "capabilitySetDigest")?)
            || integer(decision_object, "credentialExpiresAt")? <= now
            || integer(decision_object, "credentialExpiresAt")? > expires_at
        {
            return Err(CoreError::new("pairing_decision_invalid"));
        }
        validate_scope(
            field(object, "requestedGrants")?,
            field(decision_object, "approvedGrants")?,
        )?;
        if mobile_grant_set_digest(field(decision_object, "approvedGrants")?)
            .map_err(CoreError::new)?
            != text(decision_object, "capabilitySetDigest")?
        {
            return Err(CoreError::new("pairing_scope_invalid"));
        }
        validate_scope(
            field(object, "requestedRoutes")?,
            field(decision_object, "approvedRoutes")?,
        )?;
        validate_pairing_relay_credentials(decision_object, now, issued_at, expires_at)?;
    }
    Ok(json!({
        "verified": true,
        "idempotent": idempotent,
        "status": status,
        "decisionDigest": digest_canonical(decision),
    }))
}

fn validate_pairing_relay_credentials(
    decision: &Map<String, Value>,
    now: u64,
    issued_at: u64,
    expires_at: u64,
) -> Result<()> {
    let Some(value) = decision.get("relayCredentials") else {
        return Ok(());
    };
    let entries = value
        .as_array()
        .ok_or_else(|| CoreError::new("pairing_decision_invalid"))?;
    let approved_routes = decision
        .get("approvedRoutes")
        .and_then(Value::as_array)
        .ok_or_else(|| CoreError::new("pairing_decision_invalid"))?;
    let mut relay_routes = std::collections::HashSet::new();
    for route in approved_routes {
        let route = record(route)?;
        if text(route, "kind")? == "relay" {
            let route_id = text(route, "routeId")?;
            if !valid_route_id(route_id) {
                return Err(CoreError::new("pairing_decision_invalid"));
            }
            relay_routes.insert(route_id.to_owned());
        }
    }
    if entries.is_empty() || entries.len() != relay_routes.len() {
        return Err(CoreError::new("pairing_decision_invalid"));
    }
    let mut seen = std::collections::HashSet::new();
    for entry in entries {
        let entry = record(entry)?;
        const KEYS: &[&str] = &[
            "routeId",
            "epoch",
            "expiresAt",
            "recoveryEpoch",
            "recoveryExpiresAt",
        ];
        if entry.keys().any(|key| !KEYS.contains(&key.as_str()))
            || !KEYS.iter().all(|key| entry.contains_key(*key))
        {
            return Err(CoreError::new("pairing_decision_invalid"));
        }
        let route_id = text(entry, "routeId")?;
        let epoch = integer(entry, "epoch")?;
        let credential_expires_at = integer(entry, "expiresAt")?;
        let recovery_epoch = integer(entry, "recoveryEpoch")?;
        let recovery_expires_at = integer(entry, "recoveryExpiresAt")?;
        if !valid_route_id(route_id)
            || !relay_routes.contains(route_id)
            || !seen.insert(route_id)
            || epoch == 0
            || recovery_epoch == 0
            || credential_expires_at <= now
            || credential_expires_at > expires_at
            || credential_expires_at > issued_at.saturating_add(RELAY_CREDENTIAL_TTL_MS)
            || recovery_expires_at <= credential_expires_at
            || recovery_expires_at > issued_at.saturating_add(RELAY_RECOVERY_TTL_MS)
        {
            return Err(CoreError::new("pairing_decision_invalid"));
        }
    }
    Ok(())
}

fn pairing_transition(current: &str, next: &str) -> Result<bool> {
    match (current, next) {
        (
            "pending_owner_confirmation",
            "approved" | "denied" | "expired" | "burned" | "revoked",
        ) => Ok(false),
        ("approved", "approved") => Ok(true),
        ("approved", "revoked") => Ok(false),
        ("denied", "denied")
        | ("expired", "expired")
        | ("burned", "burned")
        | ("revoked", "revoked") => Ok(true),
        _ => Err(CoreError::new("pairing_state_transition_rejected")),
    }
}

fn validate_scope(requested: &Value, approved: &Value) -> Result<()> {
    let requested = requested
        .as_array()
        .ok_or_else(|| CoreError::new("pairing_scope_invalid"))?;
    let approved = approved
        .as_array()
        .ok_or_else(|| CoreError::new("pairing_scope_invalid"))?;
    if approved.is_empty() || approved.len() > requested.len() {
        return Err(CoreError::new("pairing_scope_invalid"));
    }
    let allowed = requested
        .iter()
        .map(canonical_json)
        .collect::<std::collections::HashSet<_>>();
    let mut seen = std::collections::HashSet::new();
    if approved
        .iter()
        .map(canonical_json)
        .any(|item| !allowed.contains(&item) || !seen.insert(item))
    {
        return Err(CoreError::new("pairing_scope_invalid"));
    }
    Ok(())
}

fn register_identity(state: &mut CoreRuntime, object: &Map<String, Value>) -> Result<Value> {
    let handle = text(object, "handleId")?;
    ensure_handle(handle, "keyh:v1:")?;
    let root_seed = Zeroizing::new(decode_fixed::<32>(text(object, "rootSeed")?)?);
    if root_seed.iter().all(|byte| *byte == 0) {
        return Err(CoreError::new("invalid_seed"));
    }
    let device_id = text(object, "deviceId")?;
    if !valid_scoped_id(device_id, "dev:v1:") {
        return Err(CoreError::new("invalid_parameter"));
    }
    let key_epoch = integer(object, "keyEpoch")?;
    let created_at = integer(object, "createdAt")?;
    let derived = derive_identity(&root_seed, device_id, key_epoch, created_at);
    let output = identity_output(&derived, handle, device_id, key_epoch, created_at);
    state.identities.insert(
        handle.to_owned(),
        IdentityState {
            signing_seed: derived.signing_seed,
            noise_secret: derived.encryption_secret,
            signing_public: derived.signing_public,
            encryption_public: derived.encryption_public,
            device_id: device_id.to_owned(),
            key_epoch,
            created_at,
            fingerprint: derived.fingerprint.clone(),
        },
    );
    Ok(output)
}

fn identity_output(
    derived: &DerivedIdentity,
    handle: &str,
    device_id: &str,
    key_epoch: u64,
    created_at: u64,
) -> Value {
    json!({
        "keyHandle": { "kind": "opaque-key-handle", "id": handle },
        "deviceId": device_id,
        "publicBundle": {
            "version": "device-public-bundle-v1",
            "deviceId": device_id,
            "ed25519PublicKey": URL_SAFE_NO_PAD.encode(derived.signing_public),
            "x25519PublicKey": URL_SAFE_NO_PAD.encode(derived.encryption_public),
            "signingAlgorithm": "Ed25519",
            "encryptionAlgorithm": "X25519",
            "keyEpoch": key_epoch,
            "createdAt": created_at
        },
        "keyFingerprint": derived.fingerprint
    })
}

fn verify_gateway(object: &Map<String, Value>) -> Result<Value> {
    let bundle = record(field(object, "publicBundle")?)?;
    let expected = text(object, "expectedFingerprint")?;
    if text(bundle, "version")? != "gateway-public-bundle-v1"
        || text(bundle, "signingAlgorithm")? != "Ed25519"
        || text(bundle, "encryptionAlgorithm")? != "X25519"
    {
        return Err(CoreError::new("gateway_verification_failed"));
    }
    let fingerprint = gateway_fingerprint(&GatewayBundle {
        gateway_id: text(bundle, "gatewayId")?,
        ed25519_public_key: text(bundle, "ed25519PublicKey")?,
        x25519_public_key: text(bundle, "x25519PublicKey")?,
        key_epoch: integer(bundle, "keyEpoch")?,
        created_at: integer(bundle, "createdAt")?,
    });
    if fingerprint != expected {
        return Err(CoreError::new("gateway_verification_failed"));
    }
    Ok(json!({}))
}

fn sign_payload(state: &CoreRuntime, object: &Map<String, Value>) -> Result<Value> {
    let handle = text(object, "handleId")?;
    let identity = state
        .identities
        .get(handle)
        .ok_or_else(|| CoreError::new("identity_unavailable"))?;
    let payload = decode_bytes(text(object, "payload")?)?;
    let signature = sign_device_payload(&identity.signing_seed, &payload);
    Ok(json!({ "signature": URL_SAFE_NO_PAD.encode(signature) }))
}

fn sign_ssh_authorized_key_mutation(
    state: &CoreRuntime,
    object: &Map<String, Value>,
) -> Result<Value> {
    const DOMAIN: &str = "ai-agent-workspace/mobile-ssh-authorized-key/v1\0";
    let handle = text(object, "handleId")?;
    ensure_handle(handle, "keyh:v1:")?;
    let identity = state
        .identities
        .get(handle)
        .ok_or_else(|| CoreError::new("identity_unavailable"))?;
    let payload = record(field(object, "payload")?)?;
    let allowed = [
        "v",
        "type",
        "action",
        "gatewayId",
        "deviceId",
        "bootstrapDigest",
        "route",
        "routeHandle",
        "keyHandle",
        "publicKey",
        "issuedAt",
        "nonce",
    ];
    if payload.keys().any(|key| !allowed.contains(&key.as_str()))
        || !allowed.iter().all(|key| payload.contains_key(*key))
        || payload.get("v").and_then(Value::as_u64) != Some(1)
        || text(payload, "type")? != "mobile-ssh-authorized-key"
        || !matches!(text(payload, "action")?, "upsert" | "remove")
        || !text(payload, "gatewayId")?.starts_with("gw:v1:")
        || text(payload, "deviceId")? != identity.device_id
        || !identity.device_id.starts_with("dev:v1:")
        || !valid_digest(text(payload, "bootstrapDigest")?)
        || !text(payload, "routeHandle")?.starts_with("sshroute:v1:")
        || !text(payload, "keyHandle")?.starts_with("sshkey:v1:")
        || !text(payload, "publicKey")?.starts_with("ssh-ed25519 ")
        || text(payload, "publicKey")?.len() > 4096
        || integer(payload, "issuedAt")? == 0
        || !text(payload, "nonce")?
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
        || text(payload, "nonce")?.len() != 43
    {
        return Err(CoreError::new("invalid_ssh_authorized_key_proof"));
    }
    let route = record(field(payload, "route")?)?;
    let route_keys = [
        "kind",
        "host",
        "port",
        "username",
        "hostKeyFingerprint",
        "mobileProtocolPort",
    ];
    if route.keys().any(|key| !route_keys.contains(&key.as_str()))
        || !route_keys.iter().all(|key| route.contains_key(*key))
        || text(route, "kind")? != "ssh"
        || text(route, "host")?.is_empty()
        || text(route, "host")?.len() > 253
        || text(route, "username")?.is_empty()
        || !text(route, "username")?.starts_with("sovrel-mobile-")
        || !text(route, "hostKeyFingerprint")?.starts_with("SHA256:")
        || !(1..=65_535).contains(&integer(route, "port")?)
        || !(1_024..=65_535).contains(&integer(route, "mobileProtocolPort")?)
    {
        return Err(CoreError::new("invalid_ssh_authorized_key_proof"));
    }
    let canonical = canonical_json(&Value::Object(payload.clone()));
    let mut transcript = Vec::with_capacity(DOMAIN.len() + canonical.len());
    transcript.extend_from_slice(DOMAIN.as_bytes());
    transcript.extend_from_slice(canonical.as_bytes());
    let signature = sign_device_payload(&identity.signing_seed, &transcript);
    Ok(json!({ "signature": URL_SAFE_NO_PAD.encode(signature) }))
}

fn revoke_identity(state: &mut CoreRuntime, object: &Map<String, Value>) -> Result<Value> {
    let handle = object.get("handleId").and_then(Value::as_str);
    if let Some(handle) = handle {
        ensure_handle(handle, "keyh:v1:")?;
        state.identities.remove(handle);
        state.handshakes.retain(|_, slot| slot.owner != handle);
        state.sessions.retain(|_, slot| slot.owner != handle);
    } else {
        state.identities.clear();
        state.handshakes.clear();
        state.sessions.clear();
    }
    crate::ssh::drop_all_sessions();
    Ok(json!({ "revoked": true }))
}

fn e2ee_start(state: &mut CoreRuntime, object: &Map<String, Value>) -> Result<Value> {
    let handle = text(object, "keyHandle")?;
    ensure_handle(handle, "keyh:v1:")?;
    let identity = state
        .identities
        .get(handle)
        .ok_or_else(|| CoreError::new("identity_unavailable"))?;
    let gateway_key =
        StaticPublicKey::from_bytes(decode_fixed::<32>(text(object, "gatewayX25519PublicKey")?)?)
            .map_err(|_| CoreError::new("invalid_binding"))?;
    let binding_object = record(field(object, "binding")?)?;
    if text(binding_object, "protocol")? != "Noise_IK_25519_ChaChaPoly_BLAKE2s"
        || integer(binding_object, "protocolVersion")? != 1
    {
        return Err(CoreError::new("invalid_binding"));
    }
    let route_object = record(field(binding_object, "route")?)?;
    let route = (|| -> Result<RouteBinding> {
        match text(route_object, "kind")? {
            "relay" => Ok(RouteBinding::Relay {
                route_id: text(route_object, "routeId")?.to_owned(),
            }),
            "ssh" => Ok(RouteBinding::Ssh {
                host: text(route_object, "host")?.to_owned(),
                port: u16_port(route_object, "port")?,
                username: text(route_object, "username")?.to_owned(),
                host_key_fingerprint: text(route_object, "hostKeyFingerprint")?.to_owned(),
                mobile_protocol_port: u16_port(route_object, "mobileProtocolPort")?,
            }),
            "p2p" => Ok(RouteBinding::P2p {
                p2p_binding_digest: decode_fixed::<32>(text(route_object, "p2pBindingDigest")?)?,
            }),
            _ => Err(CoreError::new("invalid_binding")),
        }
    })()
    .map_err(|_| CoreError::new("invalid_binding"))?;
    let binding = ChannelBinding::new(
        text(binding_object, "gatewayId")?.to_owned(),
        text(binding_object, "deviceId")?.to_owned(),
        integer(binding_object, "gatewayKeyEpoch")?,
        integer(binding_object, "deviceKeyEpoch")?,
        decode_fixed::<32>(text(binding_object, "capabilitySetDigest")?)?,
        route,
        decode_fixed::<32>(text(binding_object, "bootstrapDigest")?)?,
        decode_fixed::<32>(text(binding_object, "connectionNonce")?)?,
    )
    .map_err(|_| CoreError::new("invalid_binding"))?;
    if binding.device_id != identity.device_id {
        return Err(CoreError::new("identity_mismatch"));
    }
    let mobile_static =
        StaticKeypair::from_private_bytes(*identity.noise_secret).map_err(e2ee_error)?;
    let handshake =
        InitiatorHandshake::start(&binding, &mobile_static, &gateway_key).map_err(e2ee_error)?;
    let e2ee_handle = format!("e2ee:v1:{}", compact_uuid(&random_uuid()?));
    state.handshakes.insert(
        e2ee_handle.clone(),
        HandshakeSlot {
            state: handshake,
            owner: handle.to_owned(),
        },
    );
    Ok(json!({ "handleId": e2ee_handle }))
}

fn e2ee_create_message(state: &mut CoreRuntime, object: &Map<String, Value>) -> Result<Value> {
    let handle = text(object, "handleId")?;
    let slot = state
        .handshakes
        .get_mut(handle)
        .ok_or_else(|| CoreError::new("handshake_state_invalid"))?;
    let frame = slot.state.write_frame(&[]).map_err(e2ee_error)?;
    Ok(json!({ "bytes": URL_SAFE_NO_PAD.encode(frame) }))
}

fn e2ee_accept_message(state: &mut CoreRuntime, object: &Map<String, Value>) -> Result<Value> {
    let handle = text(object, "handleId")?;
    let frame = decode_bytes(text(object, "frame")?)?;
    let slot = state
        .handshakes
        .get_mut(handle)
        .ok_or_else(|| CoreError::new("handshake_state_invalid"))?;
    let payload = slot.state.read_frame(&frame).map_err(e2ee_error)?;
    if !payload.is_empty() {
        state.handshakes.remove(handle);
        return Err(CoreError::new("handshake_state_invalid"));
    }
    Ok(json!({}))
}

fn e2ee_finish(state: &mut CoreRuntime, object: &Map<String, Value>) -> Result<Value> {
    let handle = text(object, "handleId")?;
    let slot = state
        .handshakes
        .remove(handle)
        .ok_or_else(|| CoreError::new("handshake_state_invalid"))?;
    let session = slot.state.finish().map_err(e2ee_error)?;
    state.sessions.insert(
        handle.to_owned(),
        SessionSlot {
            state: session,
            owner: slot.owner,
        },
    );
    Ok(json!({}))
}

fn e2ee_seal(state: &mut CoreRuntime, object: &Map<String, Value>) -> Result<Value> {
    let handle = text(object, "handleId")?;
    let payload = decode_bytes(text(object, "payload")?)?;
    let slot = state
        .sessions
        .get_mut(handle)
        .ok_or_else(|| CoreError::new("session_closed"))?;
    let frame = slot.state.seal(&payload).map_err(e2ee_error)?;
    Ok(json!({ "bytes": URL_SAFE_NO_PAD.encode(frame) }))
}

fn e2ee_open(state: &mut CoreRuntime, object: &Map<String, Value>) -> Result<Value> {
    let handle = text(object, "handleId")?;
    let frame = decode_bytes(text(object, "frame")?)?;
    let slot = state
        .sessions
        .get_mut(handle)
        .ok_or_else(|| CoreError::new("session_closed"))?;
    match slot.state.open(&frame) {
        Ok(payload) => Ok(json!({ "bytes": URL_SAFE_NO_PAD.encode(payload) })),
        Err(error) => {
            let code = e2ee_error(error).code();
            state.sessions.remove(handle);
            Err(CoreError::new(code))
        }
    }
}

fn e2ee_close(state: &mut CoreRuntime, object: &Map<String, Value>) -> Result<Value> {
    let handle = text(object, "handleId")?;
    state.handshakes.remove(handle);
    state.sessions.remove(handle);
    Ok(json!({}))
}

fn e2ee_error(error: sovrel_mobile_e2ee::E2eeError) -> CoreError {
    let code = match error.code() {
        "invalid_parameter" => "invalid_binding",
        "invalid_handshake_frame" | "handshake_state_invalid" => "handshake_failed",
        "remote_static_mismatch" => "identity_mismatch",
        "session_closed" => "session_closed",
        "record_decrypt_failed"
        | "invalid_record_frame"
        | "invalid_record"
        | "record_direction_mismatch"
        | "record_sequence_mismatch" => "record_invalid",
        "random_source_unavailable" | "noise_init_failed" => "native_e2ee_unavailable",
        _ => "handshake_failed",
    };
    CoreError::new(code)
}

fn random_uuid() -> Result<String> {
    let mut bytes = [0_u8; 16];
    getrandom::fill(&mut bytes).map_err(|_| CoreError::new("random_source_unavailable"))?;
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex = hex::encode(bytes);
    Ok(format!(
        "{}-{}-{}-{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..32]
    ))
}

fn compact_uuid(uuid: &str) -> String {
    uuid.replace('-', "")
}

fn ensure_handle(value: &str, prefix: &str) -> Result<()> {
    let Some(suffix) = value.strip_prefix(prefix) else {
        return Err(CoreError::new("invalid_opaque_handle"));
    };
    if (12..=96).contains(&suffix.len())
        && suffix
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
    {
        Ok(())
    } else {
        Err(CoreError::new("invalid_opaque_handle"))
    }
}

fn valid_scoped_id(value: &str, prefix: &str) -> bool {
    let Some(suffix) = value.strip_prefix(prefix) else {
        return false;
    };
    if suffix.len() != 36 {
        return false;
    }
    suffix.bytes().enumerate().all(|(index, byte)| {
        if matches!(index, 8 | 13 | 18 | 23) {
            byte == b'-'
        } else {
            byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)
        }
    })
}

fn valid_prefixed_uuid(value: &str, prefix: &str) -> bool {
    valid_scoped_id(value, prefix)
}

fn valid_uuid(value: &str) -> bool {
    value.len() == 36
        && value.bytes().enumerate().all(|(index, byte)| {
            if matches!(index, 8 | 13 | 18 | 23) {
                byte == b'-'
            } else {
                byte.is_ascii_hexdigit()
            }
        })
}

fn valid_route_id(value: &str) -> bool {
    (16..=128).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

fn valid_digest(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn decode_fixed<const N: usize>(value: &str) -> Result<[u8; N]> {
    let decoded = decode_bytes(value)?;
    decoded
        .try_into()
        .map_err(|_| CoreError::new("invalid_parameter"))
}

fn decode_bytes(value: &str) -> Result<Vec<u8>> {
    URL_SAFE_NO_PAD
        .decode(value)
        .map_err(|_| CoreError::new("invalid_parameter"))
}

fn record(value: &Value) -> Result<&Map<String, Value>> {
    value
        .as_object()
        .ok_or_else(|| CoreError::new("invalid_parameter"))
}

fn field<'a>(object: &'a Map<String, Value>, key: &str) -> Result<&'a Value> {
    object
        .get(key)
        .ok_or_else(|| CoreError::new("invalid_parameter"))
}

fn map_value<'a>(object: &'a Map<String, Value>, key: &str) -> Result<&'a Value> {
    field(object, key)
}

fn text<'a>(object: &'a Map<String, Value>, key: &str) -> Result<&'a str> {
    field(object, key)?
        .as_str()
        .ok_or_else(|| CoreError::new("invalid_parameter"))
}

fn integer(object: &Map<String, Value>, key: &str) -> Result<u64> {
    field(object, key)?
        .as_u64()
        .filter(|value| *value > 0)
        .ok_or_else(|| CoreError::new("invalid_parameter"))
}

fn u16_port(object: &Map<String, Value>, key: &str) -> Result<u16> {
    u16::try_from(integer(object, key)?).map_err(|_| CoreError::new("invalid_binding"))
}

#[cfg(test)]
pub(crate) fn reset_runtime() {
    let mut state = runtime().lock().expect("runtime lock");
    state.identities.clear();
    state.handshakes.clear();
    state.sessions.clear();
}
