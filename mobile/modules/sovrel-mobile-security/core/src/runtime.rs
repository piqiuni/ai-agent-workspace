use crate::identity::{
    derive_identity, digest_canonical, gateway_fingerprint, sign_device_payload, DerivedIdentity,
    GatewayBundle,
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
    device_id: String,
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
    let mut state = runtime()
        .lock()
        .map_err(|_| CoreError::new("core_state_failed"))?;
    match operation {
        "register_identity" => register_identity(&mut state, object),
        "verify_gateway" => verify_gateway(object),
        "hash_canonical" => Ok(json!({
            "digest": digest_canonical(map_value(object, "value")?)
        })),
        "random_uuid" => Ok(json!({ "uuid": random_uuid()? })),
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
            device_id: device_id.to_owned(),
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
    let route = match text(route_object, "kind")? {
        "relay" => RouteBinding::Relay {
            route_id: text(route_object, "routeId")?.to_owned(),
        },
        "ssh" => RouteBinding::Ssh {
            host_key_fingerprint: text(route_object, "hostKeyFingerprint")?.to_owned(),
        },
        _ => return Err(CoreError::new("invalid_binding")),
    };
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

#[cfg(test)]
pub(crate) fn reset_runtime() {
    let mut state = runtime().lock().expect("runtime lock");
    state.identities.clear();
    state.handshakes.clear();
    state.sessions.clear();
}
