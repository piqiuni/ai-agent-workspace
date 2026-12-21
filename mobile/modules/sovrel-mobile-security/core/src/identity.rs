use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use ed25519_dalek::{Signer, SigningKey};
use hkdf::Hkdf;
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use x25519_dalek::{PublicKey, StaticSecret};
use zeroize::Zeroizing;

const ROOT_KDF_SALT: &[u8] = b"sovrel-mobile-identity-root-v1";
const DEVICE_FINGERPRINT_DOMAIN: &[u8] = b"ai-agent-workspace/device-key-fingerprint/v1\0";
const GATEWAY_FINGERPRINT_DOMAIN: &[u8] = b"ai-agent-workspace/gateway-key-fingerprint/v1\0";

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
    fn canonical_json(&self) -> String {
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
