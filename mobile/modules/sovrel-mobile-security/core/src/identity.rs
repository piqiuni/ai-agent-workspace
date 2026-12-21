use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
use hkdf::Hkdf;
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use x25519_dalek::{PublicKey, StaticSecret};
use zeroize::Zeroizing;

const ROOT_KDF_SALT: &[u8] = b"sovrel-mobile-identity-root-v1";
const DEVICE_FINGERPRINT_DOMAIN: &[u8] = b"ai-agent-workspace/device-key-fingerprint/v1\0";
const GATEWAY_FINGERPRINT_DOMAIN: &[u8] = b"ai-agent-workspace/gateway-key-fingerprint/v1\0";
const MOBILE_PAIRING_CODE_DOMAIN: &[u8] = b"ai-agent-workspace/mobile-pairing-code/v1\0";
const MOBILE_GRANT_SET_DIGEST_DOMAIN: &[u8] = b"ai-agent-workspace/mobile-grants-digest/v1\0";
const MOBILE_PAIRING_TRANSCRIPT_DOMAIN: &[u8] = b"ai-agent-workspace/mobile-pairing/v1\0";
const MOBILE_PAIRING_TRANSCRIPT_KIND: &str = "mobile-device-pairing-redeem";
const PAIRING_DECISION_DOMAIN: &[u8] = b"ai-agent-workspace/mobile-pairing-decision/v1\0";
const RELAY_REFRESH_DOMAIN: &[u8] = b"ai-agent-workspace/mobile-relay-credential-refresh/v1\0";
const RELAY_JOIN_SALT: &[u8] = b"sovrel-relay-join-v1\0";
const RELAY_MOBILE_EPOCH_SALT: &[u8] = b"sovrel-relay-epoch-v1\0";
const RELAY_RECOVERY_SALT: &[u8] = b"sovrel-relay-recovery-v1\0";
pub(crate) const RELAY_CREDENTIAL_TTL_MS: u64 = 15 * 60_000;
pub(crate) const RELAY_RECOVERY_TTL_MS: u64 = 30 * 24 * 60 * 60_000;

pub(crate) struct DerivedIdentity {
    pub signing_seed: Zeroizing<[u8; 32]>,
    pub encryption_secret: Zeroizing<[u8; 32]>,
    pub signing_public: [u8; 32],
    pub encryption_public: [u8; 32],
    pub fingerprint: String,
}

pub(crate) fn derive_identity(
    root_seed: &[u8; 32],
    device_id: &str,
    key_epoch: u64,
    created_at: u64,
) -> DerivedIdentity {
    let signing_seed = derive_key(root_seed, b"ed25519-device-signing");
    let signing = SigningKey::from_bytes(&signing_seed);
    let signing_public = signing.verifying_key().to_bytes();
    let encryption_secret = derive_key(root_seed, b"x25519-noise-static");
    let x25519 = StaticSecret::from(*encryption_secret);
    let encryption_public = PublicKey::from(&x25519).to_bytes();
    let bundle = DeviceBundle {
        device_id,
        ed25519_public_key: &URL_SAFE_NO_PAD.encode(signing_public),
        x25519_public_key: &URL_SAFE_NO_PAD.encode(encryption_public),
        key_epoch,
        created_at,
    };
    let fingerprint = domain_hash(
        DEVICE_FINGERPRINT_DOMAIN,
        bundle.canonical_json().as_bytes(),
    );
    DerivedIdentity {
        signing_seed,
        encryption_secret,
        signing_public,
        encryption_public,
        fingerprint,
    }
}

pub(crate) fn sign_device_payload(signing_seed: &[u8; 32], payload: &[u8]) -> [u8; 64] {
    SigningKey::from_bytes(signing_seed)
        .sign(payload)
        .to_bytes()
}

pub(crate) fn gateway_fingerprint(bundle: &GatewayBundle<'_>) -> String {
    domain_hash(
        GATEWAY_FINGERPRINT_DOMAIN,
        bundle.canonical_json().as_bytes(),
    )
}

fn derive_key(root: &[u8; 32], info: &[u8]) -> Zeroizing<[u8; 32]> {
    let hkdf = Hkdf::<Sha256>::new(Some(ROOT_KDF_SALT), root);
    let mut output = Zeroizing::new([0_u8; 32]);
    hkdf.expand(info, &mut *output)
        .expect("fixed HKDF output length must be valid");
    output
}

fn domain_hash(domain: &[u8], bytes: &[u8]) -> String {
    let mut digest = Sha256::new();
    digest.update(domain);
    digest.update(bytes);
    hex::encode(digest.finalize())
}

fn json_string(value: &str) -> String {
    serde_json::to_string(value).expect("JSON string serialization cannot fail")
}

pub(crate) struct DeviceBundle<'a> {
    pub device_id: &'a str,
    pub ed25519_public_key: &'a str,
    pub x25519_public_key: &'a str,
    pub key_epoch: u64,
    pub created_at: u64,
}

impl DeviceBundle<'_> {
    pub(crate) fn canonical_json(&self) -> String {
        format!(
            concat!(
                "{{",
                "\"version\":\"device-public-bundle-v1\",",
                "\"deviceId\":{},",
                "\"ed25519PublicKey\":{},",
                "\"x25519PublicKey\":{},",
                "\"signingAlgorithm\":\"Ed25519\",",
                "\"encryptionAlgorithm\":\"X25519\",",
                "\"keyEpoch\":{},",
                "\"createdAt\":{}",
                "}}"
            ),
            json_string(self.device_id),
            json_string(self.ed25519_public_key),
            json_string(self.x25519_public_key),
            self.key_epoch,
            self.created_at,
        )
    }
}

pub(crate) struct GatewayBundle<'a> {
    pub gateway_id: &'a str,
    pub ed25519_public_key: &'a str,
    pub x25519_public_key: &'a str,
    pub key_epoch: u64,
    pub created_at: u64,
}

impl GatewayBundle<'_> {
    fn canonical_json(&self) -> String {
        format!(
            concat!(
                "{{",
                "\"version\":\"gateway-public-bundle-v1\",",
                "\"gatewayId\":{},",
                "\"ed25519PublicKey\":{},",
                "\"x25519PublicKey\":{},",
                "\"signingAlgorithm\":\"Ed25519\",",
                "\"encryptionAlgorithm\":\"X25519\",",
                "\"keyEpoch\":{},",
                "\"createdAt\":{}",
                "}}"
            ),
            json_string(self.gateway_id),
            json_string(self.ed25519_public_key),
            json_string(self.x25519_public_key),
            self.key_epoch,
            self.created_at,
        )
    }
}

pub(crate) fn canonical_json(value: &Value) -> String {
    match value {
        Value::Null => "null".to_owned(),
        Value::Bool(boolean) => boolean.to_string(),
        Value::Number(number) => number.to_string(),
        Value::String(string) => json_string(string),
        Value::Array(values) => format!(
            "[{}]",
            values
                .iter()
                .map(canonical_json)
                .collect::<Vec<_>>()
                .join(",")
        ),
        Value::Object(object) => canonical_object(object),
    }
}

fn canonical_object(object: &Map<String, Value>) -> String {
    let mut keys = object.keys().collect::<Vec<_>>();
    keys.sort();
    format!(
        "{{{}}}",
        keys.into_iter()
            .map(|key| format!("{}:{}", json_string(key), canonical_json(&object[key])))
            .collect::<Vec<_>>()
            .join(",")
    )
}

pub(crate) fn digest_canonical(value: &Value) -> String {
    hex::encode(Sha256::digest(canonical_json(value).as_bytes()))
}

pub(crate) fn mobile_pairing_code_hash(pairing_code: &str) -> String {
    domain_hash(MOBILE_PAIRING_CODE_DOMAIN, pairing_code.as_bytes())
}

pub(crate) struct MobilePairingTranscriptInput<'a> {
    pub signing_seed: &'a [u8; 32],
    pub gateway_id: &'a str,
    pub gateway_fingerprint: &'a str,
    pub intent_id: &'a str,
    pub pairing_code_hash: &'a str,
    pub device_bundle_json: &'a str,
    pub device_id: &'a str,
    pub device_fingerprint: &'a str,
    pub grants_json: &'a str,
    pub nonce: &'a str,
    pub issued_at: u64,
}

pub(crate) fn sign_mobile_pairing_transcript(input: &MobilePairingTranscriptInput<'_>) -> [u8; 64] {
    let fields = [
        pairing_field(1, MOBILE_PAIRING_TRANSCRIPT_KIND.as_bytes()),
        pairing_field(2, input.gateway_id.as_bytes()),
        pairing_field(3, input.gateway_fingerprint.as_bytes()),
        pairing_field(4, input.intent_id.as_bytes()),
        pairing_field(5, input.pairing_code_hash.as_bytes()),
        pairing_field(6, input.device_id.as_bytes()),
        pairing_field(7, input.device_fingerprint.as_bytes()),
        pairing_field(8, input.device_bundle_json.as_bytes()),
        pairing_field(9, input.grants_json.as_bytes()),
        pairing_field(10, input.nonce.as_bytes()),
        pairing_field(11, &input.issued_at.to_be_bytes()),
    ];
    let mut transcript = Vec::with_capacity(256);
    transcript.extend_from_slice(MOBILE_PAIRING_TRANSCRIPT_DOMAIN);
    transcript.extend_from_slice(&(fields.len() as u32).to_be_bytes());
    for field in fields {
        transcript.extend_from_slice(&field);
    }
    sign_device_payload(input.signing_seed, &transcript)
}

fn pairing_field(id: u8, bytes: &[u8]) -> Vec<u8> {
    let mut output = Vec::with_capacity(5 + bytes.len());
    output.push(id);
    output.extend_from_slice(&(bytes.len() as u32).to_be_bytes());
    output.extend_from_slice(bytes);
    output
}

pub(crate) fn canonical_grant_array(value: &Value) -> Result<String, &'static str> {
    let grants = value.as_array().ok_or("invalid_pairing_grants")?;
    let mut encoded = grants.iter().map(canonical_json).collect::<Vec<_>>();
    encoded.sort();
    Ok(format!("[{}]", encoded.join(",")))
}

pub(crate) fn mobile_grant_set_digest(value: &Value) -> Result<String, &'static str> {
    let canonical = canonical_grant_array(value)?;
    let mut input = Vec::with_capacity(MOBILE_GRANT_SET_DIGEST_DOMAIN.len() + canonical.len());
    input.extend_from_slice(MOBILE_GRANT_SET_DIGEST_DOMAIN);
    input.extend_from_slice(canonical.as_bytes());
    Ok(hex::encode(Sha256::digest(input)))
}

pub(crate) fn derive_relay_join_credential(
    pairing_code: &str,
    gateway_id: &str,
    route_id: &str,
) -> Result<[u8; 32], &'static str> {
    let pairing_bytes = Zeroizing::new(
        URL_SAFE_NO_PAD
            .decode(pairing_code)
            .map_err(|_| "invalid_pairing_code")?,
    );
    if !(24..=96).contains(&pairing_bytes.len()) {
        return Err("invalid_pairing_code");
    }
    if !valid_gateway_id(gateway_id) || !valid_route_id(route_id) {
        return Err("invalid_relay_binding");
    }
    let hkdf = Hkdf::<Sha256>::new(Some(RELAY_JOIN_SALT), pairing_bytes.as_ref());
    let info = format!("sovrel-relay-join-token-v1\0{gateway_id}\0{route_id}");
    let mut output = [0_u8; 32];
    hkdf.expand(info.as_bytes(), &mut output)
        .map_err(|_| "credential_derivation_failed")?;
    Ok(output)
}

pub(crate) fn derive_relay_epoch_credential(
    seed: &[u8; 32],
    gateway_id: &str,
    route_id: &str,
    epoch: u64,
    kind: &str,
) -> Result<[u8; 32], &'static str> {
    if !valid_gateway_id(gateway_id) || !valid_route_id(route_id) {
        return Err("invalid_relay_binding");
    }
    match (kind, epoch) {
        ("mobile", 0) => return Ok(*seed),
        ("mobile", _) => {}
        ("recovery", 1..) => {}
        _ => return Err("invalid_relay_credential_epoch"),
    }
    let (salt, domain) = if kind == "mobile" {
        (
            RELAY_MOBILE_EPOCH_SALT,
            "sovrel-relay-mobile-credential-v1\0",
        )
    } else {
        (RELAY_RECOVERY_SALT, "sovrel-relay-mobile-recovery-v1\0")
    };
    let hkdf = Hkdf::<Sha256>::new(Some(salt), seed);
    let info = format!("{domain}{gateway_id}\0{route_id}\0{epoch}");
    let mut output = [0_u8; 32];
    hkdf.expand(info.as_bytes(), &mut output)
        .map_err(|_| "credential_derivation_failed")?;
    Ok(output)
}

pub(crate) fn verify_pairing_decision(
    gateway_ed25519_public_key: &str,
    decision: &Value,
    signature: &str,
) -> Result<(), &'static str> {
    let public_key = decode_32(gateway_ed25519_public_key)?;
    let signature_bytes = URL_SAFE_NO_PAD
        .decode(signature)
        .map_err(|_| "pairing_decision_signature_invalid")?;
    let signature_array: [u8; 64] = signature_bytes
        .try_into()
        .map_err(|_| "pairing_decision_signature_invalid")?;
    let verifying =
        VerifyingKey::from_bytes(&public_key).map_err(|_| "pairing_decision_signature_invalid")?;
    let signature = Signature::from_bytes(&signature_array);
    let mut transcript = Vec::with_capacity(PAIRING_DECISION_DOMAIN.len() + 512);
    transcript.extend_from_slice(PAIRING_DECISION_DOMAIN);
    transcript.extend_from_slice(canonical_json(decision).as_bytes());
    verifying
        .verify(&transcript, &signature)
        .map_err(|_| "pairing_decision_signature_invalid")
}

pub(crate) fn verify_relay_credential_refresh(
    gateway_ed25519_public_key: &str,
    decision: &Value,
    signature: &str,
) -> Result<(), &'static str> {
    let public_key = decode_32(gateway_ed25519_public_key)?;
    let signature_bytes = URL_SAFE_NO_PAD
        .decode(signature)
        .map_err(|_| "relay_refresh_signature_invalid")?;
    let signature_array: [u8; 64] = signature_bytes
        .try_into()
        .map_err(|_| "relay_refresh_signature_invalid")?;
    let verifying =
        VerifyingKey::from_bytes(&public_key).map_err(|_| "relay_refresh_signature_invalid")?;
    let signature = Signature::from_bytes(&signature_array);
    let mut transcript = Vec::with_capacity(RELAY_REFRESH_DOMAIN.len() + 512);
    transcript.extend_from_slice(RELAY_REFRESH_DOMAIN);
    transcript.extend_from_slice(canonical_json(decision).as_bytes());
    verifying
        .verify(&transcript, &signature)
        .map_err(|_| "relay_refresh_signature_invalid")
}

fn decode_32(value: &str) -> Result<[u8; 32], &'static str> {
    URL_SAFE_NO_PAD
        .decode(value)
        .ok()
        .and_then(|bytes| bytes.try_into().ok())
        .ok_or("invalid_gateway_key")
}

fn valid_gateway_id(value: &str) -> bool {
    value.starts_with("gw:v1:")
        && value.len() == 6 + 36
        && value
            .bytes()
            .skip(6)
            .enumerate()
            .all(|(index, byte)| match index {
                8 | 13 | 18 | 23 => byte == b'-',
                _ => byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte),
            })
}

fn valid_route_id(value: &str) -> bool {
    (16..=128).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}
