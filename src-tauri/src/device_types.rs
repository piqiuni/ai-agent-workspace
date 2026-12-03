//! Canonical device identity and pairing bytes shared with ADR 0016 D0.
//!
//! The server's canonical JSON and transcript encoding are deliberately
//! reproduced here instead of relying on a generic serializer.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

pub(crate) const DEVICE_PUBLIC_BUNDLE_VERSION: &str = "device-public-bundle-v1";
pub(crate) const DEVICE_FINGERPRINT_DOMAIN: &[u8] =
    b"ai-agent-workspace/device-key-fingerprint/v1\0";
pub(crate) const PAIRING_TRANSCRIPT_DOMAIN: &[u8] = b"ai-agent-workspace/device-pairing/v1\0";
pub(crate) const PAIRING_TRANSCRIPT_KIND: &str = "device-pairing-redeem";
pub(crate) const PROBE_TRANSCRIPT_DOMAIN: &[u8] = b"ai-agent-workspace/device-pairing-probe/v1\0";
pub(crate) const PROBE_TRANSCRIPT_KIND: &str = "device-pairing-probe";

const MAX_SCOPE_ENTRIES: usize = 100;
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum PairingScopeType {
    Profile,
    Provider,
    Host,
}

impl PairingScopeType {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Profile => "profile",
            Self::Provider => "provider",
            Self::Host => "host",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct PairingScopeEntry {
    #[serde(rename = "type")]
    pub scope_type: PairingScopeType,
    pub id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DevicePublicBundle {
    pub version: String,
    pub device_id: String,
    pub ed25519_public_key: String,
    pub x25519_public_key: String,
    pub signing_algorithm: String,
    pub encryption_algorithm: String,
    pub key_epoch: u64,
    pub created_at: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum DeviceTranscriptError {
    InvalidBundle,
    InvalidScope,
    IntegerOutOfRange,
}

pub(crate) fn validate_public_bundle(bundle: &DevicePublicBundle) -> bool {
    bundle.version == DEVICE_PUBLIC_BUNDLE_VERSION
        && valid_device_id(&bundle.device_id)
        && canonical_public_key(&bundle.ed25519_public_key)
        && canonical_public_key(&bundle.x25519_public_key)
        && bundle.signing_algorithm == "Ed25519"
        && bundle.encryption_algorithm == "X25519"
        && bundle.key_epoch >= 1
        && bundle.key_epoch <= MAX_SAFE_INTEGER
        && bundle.created_at >= 1
        && bundle.created_at <= MAX_SAFE_INTEGER
}

pub(crate) fn normalize_pairing_scope(
    input: &[PairingScopeEntry],
) -> Result<Vec<PairingScopeEntry>, DeviceTranscriptError> {
    if input.is_empty() || input.len() > MAX_SCOPE_ENTRIES {
        return Err(DeviceTranscriptError::InvalidScope);
    }

    let mut scope: Vec<PairingScopeEntry> = Vec::with_capacity(input.len());
    for entry in input {
        if !valid_object_id(&entry.id) {
            return Err(DeviceTranscriptError::InvalidScope);
        }
        let duplicate = scope
            .iter()
            .any(|existing| existing.scope_type == entry.scope_type && existing.id == entry.id);
        if !duplicate {
            scope.push(PairingScopeEntry {
                scope_type: entry.scope_type,
                id: entry.id.clone(),
            });
        }
    }

    scope.sort_by(|left, right| {
        left.scope_type
            .as_str()
            .cmp(right.scope_type.as_str())
            .then_with(|| left.id.cmp(&right.id))
    });
    Ok(scope)
}

pub(crate) fn canonical_pairing_scope_json(scope: &[PairingScopeEntry]) -> String {
    let entries = scope
        .iter()
        .map(|entry| {
            format!(
                r#"{{"type":"{}","id":"{}"}}"#,
                entry.scope_type.as_str(),
                entry.id
            )
        })
        .collect::<Vec<_>>()
        .join(",");
    format!("[{entries}]")
}

pub(crate) fn canonical_public_bundle_json(
    bundle: &DevicePublicBundle,
) -> Result<String, DeviceTranscriptError> {
    if !validate_public_bundle(bundle) {
        return Err(DeviceTranscriptError::InvalidBundle);
    }
    Ok(format!(
        concat!(
            r#"{{"version":"{}","deviceId":"{}","ed25519PublicKey":"{}","#,
            r#""x25519PublicKey":"{}","signingAlgorithm":"{}","#,
            r#""encryptionAlgorithm":"{}","keyEpoch":{},"createdAt":{}}}"#
        ),
        bundle.version,
        bundle.device_id,
        bundle.ed25519_public_key,
        bundle.x25519_public_key,
        bundle.signing_algorithm,
        bundle.encryption_algorithm,
        bundle.key_epoch,
        bundle.created_at,
    ))
}

pub(crate) fn device_key_fingerprint(
    bundle: &DevicePublicBundle,
) -> Result<String, DeviceTranscriptError> {
    let canonical = canonical_public_bundle_json(bundle)?;
    let mut hasher = Sha256::new();
    hasher.update(DEVICE_FINGERPRINT_DOMAIN);
    hasher.update(canonical.as_bytes());
    Ok(hex_lower(&hasher.finalize()))
}

pub(crate) struct PairingTranscriptInput<'a> {
    pub intent_code_hash: &'a str,
    pub public_bundle: &'a DevicePublicBundle,
    pub scope: &'a [PairingScopeEntry],
    pub nonce: &'a str,
    pub issued_at: u64,
}

/// v1 fields: kind, intent_code_hash, device_id, key_fingerprint,
/// public_bundle, scope, nonce, issued_at.
pub(crate) fn build_pairing_transcript(
    input: &PairingTranscriptInput<'_>,
) -> Result<Vec<u8>, DeviceTranscriptError> {
    if !validate_public_bundle(input.public_bundle) {
        return Err(DeviceTranscriptError::InvalidBundle);
    }
    let scope = normalize_pairing_scope(input.scope)?;
    let canonical_bundle = canonical_public_bundle_json(input.public_bundle)?;
    let fingerprint = device_key_fingerprint(input.public_bundle)?;

    Ok(transcript(
        PAIRING_TRANSCRIPT_DOMAIN,
        &[
            transcript_field(1, PAIRING_TRANSCRIPT_KIND.as_bytes()),
            transcript_field(2, input.intent_code_hash.as_bytes()),
            transcript_field(3, input.public_bundle.device_id.as_bytes()),
            transcript_field(4, fingerprint.as_bytes()),
            transcript_field(5, canonical_bundle.as_bytes()),
            transcript_field(6, canonical_pairing_scope_json(&scope).as_bytes()),
            transcript_field(7, input.nonce.as_bytes()),
            transcript_field(8, &u64_be(input.issued_at)?),
        ],
    ))
}

pub(crate) struct ProbeTranscriptInput<'a> {
    pub request_id: &'a str,
    pub public_bundle: &'a DevicePublicBundle,
    pub nonce: &'a str,
    pub issued_at: u64,
}

/// Probe uses a separate domain so a redeem signature cannot be replayed as a
/// status query. Fields: kind, request_id, device_id, key_fingerprint,
/// public_bundle, nonce, issued_at.
pub(crate) fn build_probe_transcript(
    input: &ProbeTranscriptInput<'_>,
) -> Result<Vec<u8>, DeviceTranscriptError> {
    if !validate_public_bundle(input.public_bundle) {
        return Err(DeviceTranscriptError::InvalidBundle);
    }
    let canonical_bundle = canonical_public_bundle_json(input.public_bundle)?;
    let fingerprint = device_key_fingerprint(input.public_bundle)?;

    Ok(transcript(
        PROBE_TRANSCRIPT_DOMAIN,
        &[
            transcript_field(1, PROBE_TRANSCRIPT_KIND.as_bytes()),
            transcript_field(2, input.request_id.as_bytes()),
            transcript_field(3, input.public_bundle.device_id.as_bytes()),
            transcript_field(4, fingerprint.as_bytes()),
            transcript_field(5, canonical_bundle.as_bytes()),
            transcript_field(6, input.nonce.as_bytes()),
            transcript_field(7, &u64_be(input.issued_at)?),
        ],
    ))
}

pub(crate) fn transcript_hash(bytes: &[u8]) -> String {
    hex_lower(&Sha256::digest(bytes))
}

pub(crate) fn verify_ed25519_signature(
    public_key_base64url: &str,
    message: &[u8],
    signature_base64url: &str,
) -> bool {
    let public_key =
        base64url_decode_canonical(public_key_base64url).filter(|bytes| bytes.len() == 32);
    let signature =
        base64url_decode_canonical(signature_base64url).filter(|bytes| bytes.len() == 64);
    let (Some(public_key), Some(signature)) = (public_key, signature) else {
        return false;
    };

    let mut public_key_bytes = [0u8; 32];
    public_key_bytes.copy_from_slice(&public_key);
    let mut signature_bytes = [0u8; 64];
    signature_bytes.copy_from_slice(&signature);
    let signature = ed25519_dalek::Signature::from_bytes(&signature_bytes);
    match ed25519_dalek::VerifyingKey::from_bytes(&public_key_bytes) {
        Ok(key) => key.verify_strict(message, &signature).is_ok(),
        Err(_) => false,
    }
}

fn transcript(domain: &[u8], fields: &[Vec<u8>]) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(domain);
    out.extend_from_slice(&u32_be(fields.len() as u32));
    for field in fields {
        out.extend_from_slice(field);
    }
    out
}

fn transcript_field(id: u8, bytes: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(5 + bytes.len());
    out.push(id);
    out.extend_from_slice(&u32_be(bytes.len() as u32));
    out.extend_from_slice(bytes);
    out
}

fn u32_be(value: u32) -> [u8; 4] {
    value.to_be_bytes()
}

fn u64_be(value: u64) -> Result<[u8; 8], DeviceTranscriptError> {
    if value > MAX_SAFE_INTEGER {
        return Err(DeviceTranscriptError::IntegerOutOfRange);
    }
    Ok(value.to_be_bytes())
}

pub(crate) fn valid_device_id(value: &str) -> bool {
    let Some(uuid) = value.strip_prefix("dev:v1:") else {
        return false;
    };
    if uuid.len() != 36 {
        return false;
    }
    for (index, byte) in uuid.bytes().enumerate() {
        let separator = matches!(index, 8 | 13 | 18 | 23);
        if separator {
            if byte != b'-' {
                return false;
            }
        } else if !matches!(byte, b'0'..=b'9' | b'a'..=b'f') {
            return false;
        }
    }
    true
}

fn valid_object_id(value: &str) -> bool {
    if value.is_empty() || value.len() > 200 || !value.is_ascii() {
        return false;
    }
    let first = value.as_bytes()[0];
    if !matches!(first, b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9') {
        return false;
    }
    if !value.bytes().all(
        |byte| matches!(byte, b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'.' | b'_' | b':' | b'-'),
    ) {
        return false;
    }
    !matches!(
        value.to_ascii_lowercase().as_str(),
        "*" | "global" | "secret_bundle"
    )
}

fn canonical_public_key(value: &str) -> bool {
    match base64url_decode_canonical(value) {
        Some(bytes) if bytes.len() == 32 => base64url_encode(&bytes) == value,
        _ => false,
    }
}

pub(crate) fn base64url_encode(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::with_capacity((bytes.len() * 4 + 2) / 3);
    let mut index = 0;
    while index + 3 <= bytes.len() {
        let value = (u32::from(bytes[index]) << 16)
            | (u32::from(bytes[index + 1]) << 8)
            | u32::from(bytes[index + 2]);
        for shift in [18, 12, 6, 0] {
            out.push(ALPHABET[((value >> shift) & 0x3f) as usize] as char);
        }
        index += 3;
    }
    match bytes.len() - index {
        1 => {
            let value = u32::from(bytes[index]) << 16;
            out.push(ALPHABET[((value >> 18) & 0x3f) as usize] as char);
            out.push(ALPHABET[((value >> 12) & 0x3f) as usize] as char);
        }
        2 => {
            let value = (u32::from(bytes[index]) << 16) | (u32::from(bytes[index + 1]) << 8);
            for shift in [18, 12, 6] {
                out.push(ALPHABET[((value >> shift) & 0x3f) as usize] as char);
            }
        }
        _ => {}
    }
    out
}

pub(crate) fn base64url_decode_canonical(value: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(value.len() * 3 / 4);
    let mut accumulator = 0u32;
    let mut bits = 0u8;
    for byte in value.bytes() {
        let value = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'-' => 62,
            b'_' => 63,
            _ => return None,
        };
        accumulator = (accumulator << 6) | u32::from(value);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((accumulator >> bits) & 0xff) as u8);
        }
    }
    // A single dangling six-bit character cannot represent any byte and all
    // encodings produced here use zero padding bits.
    if value.len() % 4 == 1 || (bits > 0 && (accumulator & ((1 << bits) - 1)) != 0) {
        return None;
    }
    if base64url_encode(&out) != value {
        return None;
    }
    Some(out)
}

fn hex_lower(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(char::from_digit((byte >> 4) as u32, 16).unwrap());
        out.push(char::from_digit((byte & 0x0f) as u32, 16).unwrap());
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::Signer;

    fn fixture_bundle() -> DevicePublicBundle {
        DevicePublicBundle {
            version: DEVICE_PUBLIC_BUNDLE_VERSION.to_string(),
            device_id: "dev:v1:123e4567-e89b-42d3-a456-426614174000".to_string(),
            ed25519_public_key: base64url_encode(&[0x11; 32]),
            x25519_public_key: base64url_encode(&[0x22; 32]),
            signing_algorithm: "Ed25519".to_string(),
            encryption_algorithm: "X25519".to_string(),
            key_epoch: 1,
            created_at: 1_700_000_000_000,
        }
    }

    #[test]
    fn canonical_bundle_and_fingerprint_match_node_bytes() {
        let bundle = fixture_bundle();
        assert!(validate_public_bundle(&bundle));
        let canonical = canonical_public_bundle_json(&bundle).unwrap();
        assert_eq!(
            canonical,
            concat!(
                r#"{"version":"device-public-bundle-v1","#,
                r#""deviceId":"dev:v1:123e4567-e89b-42d3-a456-426614174000","#,
                r#""ed25519PublicKey":"ERERERERERERERERERERERERERERERERERERERERERE","#,
                r#""x25519PublicKey":"IiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiI","#,
                r#""signingAlgorithm":"Ed25519","encryptionAlgorithm":"X25519","#,
                r#""keyEpoch":1,"createdAt":1700000000000}"#
            )
        );
        assert_eq!(
            device_key_fingerprint(&bundle).unwrap(),
            "dd360adf0af99929cb5bd776da42bae47d2582cbddf2ffc3ec084e2df2fcd32a"
        );
    }

    #[test]
    fn scope_is_explicit_sorted_and_deduplicated() {
        let scope = normalize_pairing_scope(&[
            PairingScopeEntry {
                scope_type: PairingScopeType::Profile,
                id: "profile-2".to_string(),
            },
            PairingScopeEntry {
                scope_type: PairingScopeType::Host,
                id: "host-2".to_string(),
            },
            PairingScopeEntry {
                scope_type: PairingScopeType::Host,
                id: "host-1".to_string(),
            },
            PairingScopeEntry {
                scope_type: PairingScopeType::Provider,
                id: "provider-1".to_string(),
            },
            PairingScopeEntry {
                scope_type: PairingScopeType::Host,
                id: "host-1".to_string(),
            },
        ])
        .unwrap();
        assert_eq!(
            canonical_pairing_scope_json(&scope),
            r#"[{"type":"host","id":"host-1"},{"type":"host","id":"host-2"},{"type":"profile","id":"profile-2"},{"type":"provider","id":"provider-1"}]"#
        );

        assert!(normalize_pairing_scope(&[]).is_err());
        assert!(
            normalize_pairing_scope(&[PairingScopeEntry {
                scope_type: PairingScopeType::Host,
                id: "*".to_string(),
            }])
            .is_err()
        );
        assert!(
            normalize_pairing_scope(&[PairingScopeEntry {
                scope_type: PairingScopeType::Host,
                id: "has space".to_string(),
            }])
            .is_err()
        );
        assert!(
            normalize_pairing_scope(&[PairingScopeEntry {
                scope_type: PairingScopeType::Host,
                id: "Secret_Bundle".to_string(),
            }])
            .is_err()
        );
    }

    #[test]
    fn pairing_transcript_is_byte_stable() {
        let bundle = fixture_bundle();
        let transcript = build_pairing_transcript(&PairingTranscriptInput {
            intent_code_hash: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
            public_bundle: &bundle,
            scope: &[PairingScopeEntry {
                scope_type: PairingScopeType::Host,
                id: "host-1".to_string(),
            }],
            nonce: "nonce-1700000000123456",
            issued_at: 1_700_000_000_123,
        })
        .unwrap();
        assert_eq!(
            transcript_hash(&transcript),
            "9dde08de07628d10cf40a392c203315371e1dff35a8a9373089b3a8851346c1c"
        );
        assert_eq!(transcript.len(), 656);
    }

    #[test]
    fn probe_transcript_has_an_independent_domain() {
        let bundle = fixture_bundle();
        let transcript = build_probe_transcript(&ProbeTranscriptInput {
            request_id: "123e4567-e89b-42d3-a456-426614174001",
            public_bundle: &bundle,
            nonce: "nonce-1700000000123456",
            issued_at: 1_700_000_000_123,
        })
        .unwrap();
        assert!(transcript.starts_with(PROBE_TRANSCRIPT_DOMAIN));
        assert_eq!(transcript.len(), 597);
        assert_eq!(
            transcript_hash(&transcript),
            "10e8ed584a36e24de962663989e3f5a77c5af4e9d17df3c8d38c5a9a57634723"
        );
    }

    #[test]
    fn rust_signed_transcript_verifies_with_server_semantics() {
        let signing_key = ed25519_dalek::SigningKey::from_bytes(&[7u8; 32]);
        let bundle = DevicePublicBundle {
            version: DEVICE_PUBLIC_BUNDLE_VERSION.to_string(),
            device_id: "dev:v1:123e4567-e89b-42d3-a456-426614174000".to_string(),
            ed25519_public_key: base64url_encode(signing_key.verifying_key().to_bytes().as_slice()),
            x25519_public_key: base64url_encode(&[0x22; 32]),
            signing_algorithm: "Ed25519".to_string(),
            encryption_algorithm: "X25519".to_string(),
            key_epoch: 1,
            created_at: 1_700_000_000_000,
        };
        let mut transcript = build_pairing_transcript(&PairingTranscriptInput {
            intent_code_hash: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
            public_bundle: &bundle,
            scope: &[PairingScopeEntry {
                scope_type: PairingScopeType::Host,
                id: "host-1".to_string(),
            }],
            nonce: "nonce-1700000000123456",
            issued_at: 1_700_000_000_123,
        })
        .unwrap();
        let signature = signing_key.sign(&transcript);
        let encoded = base64url_encode(&signature.to_bytes());
        assert!(verify_ed25519_signature(
            &bundle.ed25519_public_key,
            &transcript,
            &encoded
        ));

        transcript[0] ^= 1;
        assert!(!verify_ed25519_signature(
            &bundle.ed25519_public_key,
            &transcript,
            &encoded
        ));
        assert!(!verify_ed25519_signature(
            &bundle.ed25519_public_key,
            &transcript,
            "A"
        ));
    }
}
