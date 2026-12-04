//! ADR 0024 SecretBundle v1 end-to-end encryption, key wrapping, and transcripts.
//!
//! Uses AES-256-GCM (detached tag), per-recipient ephemeral-static X25519 +
//! HKDF-SHA256 key wrapping, and big-endian length-prefixed framing matching
//! Node's `node:crypto` implementation byte-for-byte.

use std::collections::HashSet;
use std::fmt;

use aes_gcm::aead::AeadInPlace;
use aes_gcm::{Aes256Gcm, KeyInit, Nonce, Tag};
use getrandom::fill;
use hkdf::Hkdf;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use x25519_dalek::{PublicKey as X25519PublicKey, StaticSecret};
use zeroize::{Zeroize, Zeroizing};

use crate::device_identity::{DeviceIdentity, KeyAgreementError};
use crate::device_types::{
    PairingScopeType, base64url_decode_canonical, base64url_encode, device_key_fingerprint,
    valid_device_id, verify_ed25519_signature,
};

pub(crate) const SECRET_BUNDLE_PAYLOAD_VERSION: &str = "secret-bundle-payload-v1";
pub(crate) const SECRET_BUNDLE_PAYLOAD_ALGORITHM: &str = "AES-256-GCM";
pub(crate) const SECRET_BUNDLE_WRAP_ALGORITHM: &str = "X25519-HKDF-SHA256-AES-256-GCM";
pub(crate) const SECRET_BUNDLE_FETCH_KIND: &str = "secret-bundle-fetch";

pub(crate) const SECRET_BUNDLE_PAYLOAD_AAD_DOMAIN: &[u8] =
    b"ai-agent-workspace/secret-bundle-payload/v1\0";
pub(crate) const SECRET_BUNDLE_WRAP_INFO_DOMAIN: &[u8] =
    b"ai-agent-workspace/secret-bundle-wrap/v1\0";
pub(crate) const SECRET_BUNDLE_WRAP_AAD_DOMAIN: &[u8] =
    b"ai-agent-workspace/secret-bundle-wrap-aad/v1\0";
pub(crate) const SECRET_BUNDLE_RECIPIENTS_DOMAIN: &[u8] =
    b"ai-agent-workspace/secret-bundle-recipients/v1\0";
pub(crate) const SECRET_BUNDLE_MANIFEST_DOMAIN: &[u8] =
    b"ai-agent-workspace/secret-bundle-manifest/v1\0";
pub(crate) const SECRET_BUNDLE_FETCH_DOMAIN: &[u8] =
    b"ai-agent-workspace/secret-bundle-fetch/v1\0";

pub(crate) const MAX_PAYLOAD_BYTES: usize = 262_144;
pub(crate) const MAX_PAYLOAD_ENTRIES: usize = 64;
pub(crate) const MAX_RECIPIENTS: usize = 64;
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SecretBundleCryptoError {
    InvalidInput,
    InvalidPayload,
    InvalidRecipients,
    DuplicateRecipient,
    NonContributorySharedSecret,
    KeystoreUnavailable,
    RandomUnavailable,
    EncryptionFailed,
    DecryptionFailed,
    SignatureInvalid,
    DigestMismatch,
    RecipientMismatch,
}

impl SecretBundleCryptoError {
    pub(crate) const fn code(self) -> &'static str {
        match self {
            Self::InvalidInput => "secret_bundle_input_invalid",
            Self::InvalidPayload => "secret_bundle_payload_invalid",
            Self::InvalidRecipients => "secret_bundle_recipients_invalid",
            Self::DuplicateRecipient => "secret_bundle_duplicate_recipient",
            Self::NonContributorySharedSecret => "secret_bundle_non_contributory_key",
            Self::KeystoreUnavailable => "keystore_unavailable",
            Self::RandomUnavailable => "random_unavailable",
            Self::EncryptionFailed => "secret_bundle_encrypt_failed",
            Self::DecryptionFailed => "secret_bundle_decrypt_failed",
            Self::SignatureInvalid => "secret_bundle_signature_invalid",
            Self::DigestMismatch => "secret_bundle_digest_mismatch",
            Self::RecipientMismatch => "secret_bundle_recipient_mismatch",
        }
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SecretBundleEntry {
    pub name: String,
    pub kind: String,
    pub value: String,
}

impl fmt::Debug for SecretBundleEntry {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SecretBundleEntry")
            .field("name", &self.name)
            .field("kind", &self.kind)
            .field("value", &"[REDACTED]")
            .finish()
    }
}

impl Drop for SecretBundleEntry {
    fn drop(&mut self) {
        self.value.zeroize();
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SecretBundlePayloadV1 {
    pub version: String,
    pub entries: Vec<SecretBundleEntry>,
}

impl fmt::Debug for SecretBundlePayloadV1 {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SecretBundlePayloadV1")
            .field("version", &self.version)
            .field("entry_count", &self.entries.len())
            .finish()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SecretBundleRecipientTarget {
    pub recipient_device_id: String,
    pub recipient_key_epoch: u64,
    pub recipient_x25519_public_key: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SecretBundleWrappedKey {
    pub recipient_device_id: String,
    pub recipient_key_epoch: u64,
    pub wrap_alg: String,
    pub ephemeral_public_key: String,
    pub wrap_nonce: String,
    pub wrapped_cek: String,
    pub wrap_auth_tag: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SealedSecretBundle {
    pub bundle_id: String,
    pub scope_type: PairingScopeType,
    pub scope_id: String,
    pub key_epoch: u64,
    pub revision: u64,
    pub sender_device_id: String,
    pub sender_key_fingerprint: String,
    pub payload_nonce: String,
    pub ciphertext: String,
    pub payload_auth_tag: String,
    pub aad_sha256: String,
    pub ciphertext_sha256: String,
    pub recipients_digest: String,
    pub recipients: Vec<SecretBundleWrappedKey>,
    pub nonce: String,
    pub issued_at: u64,
    pub manifest_transcript_hash: String,
    pub manifest_signature: String,
}

pub(crate) struct SecretBundleManifestInput<'a> {
    pub bundle_id: &'a str,
    pub sender_device_id: &'a str,
    pub sender_key_fingerprint: &'a str,
    pub scope_type: PairingScopeType,
    pub scope_id: &'a str,
    pub revision: u64,
    pub ciphertext_sha256: &'a str,
    pub aad_sha256: &'a str,
    pub recipients_digest: &'a str,
    pub nonce: &'a str,
    pub issued_at: u64,
}

pub(crate) struct SecretBundleFetchInput<'a> {
    pub bundle_id: &'a str,
    pub revision: u64,
    pub device_id: &'a str,
    pub nonce: &'a str,
    pub issued_at: u64,
}

pub(crate) struct UnsealEnvelopeInput<'a> {
    pub bundle_id: &'a str,
    pub scope_type: PairingScopeType,
    pub scope_id: &'a str,
    pub key_epoch: u64,
    pub revision: u64,
    pub sender_device_id: &'a str,
    pub sender_key_fingerprint: &'a str,
    pub sender_ed25519_public_key: &'a str,
    pub payload_nonce: &'a str,
    pub ciphertext: &'a str,
    pub payload_auth_tag: &'a str,
    pub aad_sha256: &'a str,
    pub ciphertext_sha256: &'a str,
    pub recipients_digest: &'a str,
    pub nonce: &'a str,
    pub issued_at: u64,
    pub manifest_signature: &'a str,
    pub wrapped_key: &'a SecretBundleWrappedKey,
}

pub(crate) fn generate_bundle_id() -> Result<String, SecretBundleCryptoError> {
    let mut bytes = [0u8; 16];
    fill(&mut bytes).map_err(|_| SecretBundleCryptoError::RandomUnavailable)?;
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let mut uuid = String::with_capacity(36);
    for (index, byte) in bytes.iter().enumerate() {
        if matches!(index, 4 | 6 | 8 | 10) {
            uuid.push('-');
        }
        uuid.push(char::from_digit((*byte >> 4) as u32, 16).unwrap());
        uuid.push(char::from_digit((*byte & 0x0f) as u32, 16).unwrap());
    }
    Ok(format!("sb:v1:{uuid}"))
}

pub(crate) fn valid_bundle_id(value: &str) -> bool {
    let Some(uuid) = value.strip_prefix("sb:v1:") else {
        return false;
    };
    uuid.len() == 36
        && uuid.bytes().enumerate().all(|(i, b)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                b == b'-'
            } else {
                matches!(b, b'0'..=b'9' | b'a'..=b'f')
            }
        })
}

pub(crate) fn valid_scope_id(value: &str) -> bool {
    let bytes = value.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 200
        && bytes[0].is_ascii_alphanumeric()
        && bytes
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'))
        && !matches!(
            value.to_ascii_lowercase().as_str(),
            "*" | "global" | "secret_bundle"
        )
}

pub(crate) fn valid_hex_sha256(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub(crate) fn valid_nonce(value: &str) -> bool {
    (16..=128).contains(&value.len())
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'))
}

fn valid_positive_safe(value: u64) -> bool {
    (1..=MAX_SAFE_INTEGER).contains(&value)
}

fn u64_be(value: u64) -> Result<[u8; 8], SecretBundleCryptoError> {
    if value > MAX_SAFE_INTEGER {
        return Err(SecretBundleCryptoError::InvalidInput);
    }
    Ok(value.to_be_bytes())
}

fn push_field(out: &mut Vec<u8>, id: u8, data: &[u8]) {
    out.push(id);
    out.extend_from_slice(&(data.len() as u32).to_be_bytes());
    out.extend_from_slice(data);
}

fn frame(domain: &[u8], fields: &[(u8, &[u8])]) -> Vec<u8> {
    let total: usize = fields.iter().map(|(_, d)| 5 + d.len()).sum();
    let mut out = Vec::with_capacity(domain.len() + 4 + total);
    out.extend_from_slice(domain);
    out.extend_from_slice(&(fields.len() as u32).to_be_bytes());
    for (id, data) in fields {
        push_field(&mut out, *id, data);
    }
    out
}

pub(crate) fn hex_lower(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        out.push(char::from_digit((b >> 4) as u32, 16).unwrap());
        out.push(char::from_digit((b & 0x0f) as u32, 16).unwrap());
    }
    out
}

pub(crate) fn sha256_hex(bytes: &[u8]) -> String {
    hex_lower(&Sha256::digest(bytes))
}

fn decode_fixed_b64<const N: usize>(value: &str) -> Result<[u8; N], SecretBundleCryptoError> {
    let bytes = base64url_decode_canonical(value).ok_or(SecretBundleCryptoError::InvalidInput)?;
    bytes
        .try_into()
        .map_err(|_| SecretBundleCryptoError::InvalidInput)
}

pub(crate) fn validate_payload(
    payload: &SecretBundlePayloadV1,
) -> Result<(), SecretBundleCryptoError> {
    if payload.version != SECRET_BUNDLE_PAYLOAD_VERSION
        || payload.entries.is_empty()
        || payload.entries.len() > MAX_PAYLOAD_ENTRIES
    {
        return Err(SecretBundleCryptoError::InvalidPayload);
    }
    let mut seen = HashSet::with_capacity(payload.entries.len());
    for entry in &payload.entries {
        if entry.name.is_empty()
            || entry.name.len() > 128
            || !entry.name.bytes().all(|b| (0x20..=0x7e).contains(&b))
            || entry.kind.is_empty()
            || entry.kind.len() > 64
            || !entry.kind.bytes().all(|b| (0x20..=0x7e).contains(&b))
            || !seen.insert(entry.name.as_str())
        {
            return Err(SecretBundleCryptoError::InvalidPayload);
        }
    }
    Ok(())
}

pub(crate) fn build_payload_aad(
    bundle_id: &str,
    scope_type: PairingScopeType,
    scope_id: &str,
    key_epoch: u64,
    revision: u64,
) -> Result<Vec<u8>, SecretBundleCryptoError> {
    if !valid_bundle_id(bundle_id)
        || !valid_scope_id(scope_id)
        || !valid_positive_safe(key_epoch)
        || !valid_positive_safe(revision)
    {
        return Err(SecretBundleCryptoError::InvalidInput);
    }
    let (epoch_be, rev_be) = (u64_be(key_epoch)?, u64_be(revision)?);
    Ok(frame(
        SECRET_BUNDLE_PAYLOAD_AAD_DOMAIN,
        &[
            (1, bundle_id.as_bytes()),
            (2, scope_type.as_str().as_bytes()),
            (3, scope_id.as_bytes()),
            (4, &epoch_be),
            (5, &rev_be),
        ],
    ))
}

pub(crate) fn compute_ciphertext_sha256(
    payload_nonce: &[u8; 12],
    ciphertext: &[u8],
    payload_auth_tag: &[u8; 16],
) -> String {
    let mut hasher = Sha256::new();
    hasher.update(payload_nonce);
    hasher.update(ciphertext);
    hasher.update(payload_auth_tag);
    hex_lower(&hasher.finalize())
}

fn build_wrap_frame(
    domain: &[u8],
    bundle_id: &str,
    recipient_device_id: &str,
    key_epoch: u64,
    recipient_key_epoch: u64,
) -> Result<Vec<u8>, SecretBundleCryptoError> {
    if !valid_bundle_id(bundle_id)
        || !valid_device_id(recipient_device_id)
        || !valid_positive_safe(key_epoch)
        || !valid_positive_safe(recipient_key_epoch)
    {
        return Err(SecretBundleCryptoError::InvalidInput);
    }
    let (epoch_be, rec_epoch_be) = (u64_be(key_epoch)?, u64_be(recipient_key_epoch)?);
    Ok(frame(
        domain,
        &[
            (1, bundle_id.as_bytes()),
            (2, recipient_device_id.as_bytes()),
            (3, &epoch_be),
            (4, &rec_epoch_be),
        ],
    ))
}

pub(crate) fn build_wrap_info(
    bundle_id: &str, recipient_device_id: &str, key_epoch: u64, recipient_key_epoch: u64,
) -> Result<Vec<u8>, SecretBundleCryptoError> {
    build_wrap_frame(SECRET_BUNDLE_WRAP_INFO_DOMAIN, bundle_id, recipient_device_id, key_epoch, recipient_key_epoch)
}

pub(crate) fn build_wrap_aad(
    bundle_id: &str, recipient_device_id: &str, key_epoch: u64, recipient_key_epoch: u64,
) -> Result<Vec<u8>, SecretBundleCryptoError> {
    build_wrap_frame(SECRET_BUNDLE_WRAP_AAD_DOMAIN, bundle_id, recipient_device_id, key_epoch, recipient_key_epoch)
}

pub(crate) fn derive_wrap_kek(
    shared_secret: &[u8; 32], ephemeral_public_key: &[u8; 32], recipient_x25519_public_key: &[u8; 32], wrap_info: &[u8],
) -> Result<Zeroizing<[u8; 32]>, SecretBundleCryptoError> {
    let mut salt = [0u8; 64];
    salt[..32].copy_from_slice(ephemeral_public_key);
    salt[32..].copy_from_slice(recipient_x25519_public_key);
    let hkdf = Hkdf::<Sha256>::new(Some(&salt), shared_secret);
    let mut kek = Zeroizing::new([0u8; 32]);
    hkdf.expand(wrap_info, &mut *kek).map_err(|_| SecretBundleCryptoError::EncryptionFailed)?;
    Ok(kek)
}

fn wrap_cek_with_ephemeral(
    cek: &[u8; 32], bundle_id: &str, key_epoch: u64,
    recipient: &SecretBundleRecipientTarget, ephemeral_scalar: Zeroizing<[u8; 32]>, wrap_nonce: &[u8; 12],
) -> Result<SecretBundleWrappedKey, SecretBundleCryptoError> {
    let recipient_pk = decode_fixed_b64::<32>(&recipient.recipient_x25519_public_key)?;
    let eph_sk = StaticSecret::from(*ephemeral_scalar);
    let eph_pk = X25519PublicKey::from(&eph_sk).to_bytes();
    let shared = eph_sk.diffie_hellman(&X25519PublicKey::from(recipient_pk));
    if !shared.was_contributory() {
        return Err(SecretBundleCryptoError::NonContributorySharedSecret);
    }
    let shared_bytes = Zeroizing::new(*shared.as_bytes());
    let wrap_info = build_wrap_info(bundle_id, &recipient.recipient_device_id, key_epoch, recipient.recipient_key_epoch)?;
    let wrap_aad = build_wrap_aad(bundle_id, &recipient.recipient_device_id, key_epoch, recipient.recipient_key_epoch)?;
    let kek = derive_wrap_kek(&shared_bytes, &eph_pk, &recipient_pk, &wrap_info)?;
    let cipher = Aes256Gcm::new_from_slice(&*kek).map_err(|_| SecretBundleCryptoError::EncryptionFailed)?;
    let mut wrapped = Zeroizing::new(*cek);
    let tag = cipher
        .encrypt_in_place_detached(Nonce::from_slice(wrap_nonce), &wrap_aad, &mut *wrapped)
        .map_err(|_| SecretBundleCryptoError::EncryptionFailed)?;
    Ok(SecretBundleWrappedKey {
        recipient_device_id: recipient.recipient_device_id.clone(),
        recipient_key_epoch: recipient.recipient_key_epoch,
        wrap_alg: SECRET_BUNDLE_WRAP_ALGORITHM.to_string(),
        ephemeral_public_key: base64url_encode(&eph_pk),
        wrap_nonce: base64url_encode(wrap_nonce),
        wrapped_cek: base64url_encode(&*wrapped),
        wrap_auth_tag: base64url_encode(tag.as_slice()),
    })
}

pub(crate) fn wrap_cek_for_recipient(
    cek: &[u8; 32], bundle_id: &str, key_epoch: u64, recipient: &SecretBundleRecipientTarget,
) -> Result<SecretBundleWrappedKey, SecretBundleCryptoError> {
    let mut ephemeral_scalar = Zeroizing::new([0u8; 32]);
    fill(&mut *ephemeral_scalar).map_err(|_| SecretBundleCryptoError::RandomUnavailable)?;
    let mut wrap_nonce = [0u8; 12];
    fill(&mut wrap_nonce).map_err(|_| SecretBundleCryptoError::RandomUnavailable)?;
    wrap_cek_with_ephemeral(cek, bundle_id, key_epoch, recipient, ephemeral_scalar, &wrap_nonce)
}

pub(crate) fn unwrap_cek_for_recipient(
    recipient_identity: &DeviceIdentity, bundle_id: &str, key_epoch: u64, wrapped: &SecretBundleWrappedKey,
) -> Result<Zeroizing<[u8; 32]>, SecretBundleCryptoError> {
    let bundle = recipient_identity.public_bundle();
    if wrapped.recipient_device_id != bundle.device_id || wrapped.recipient_key_epoch != bundle.key_epoch {
        return Err(SecretBundleCryptoError::RecipientMismatch);
    }
    if wrapped.wrap_alg != SECRET_BUNDLE_WRAP_ALGORITHM {
        return Err(SecretBundleCryptoError::InvalidInput);
    }
    let eph_pk = decode_fixed_b64::<32>(&wrapped.ephemeral_public_key)?;
    let wrap_nonce = decode_fixed_b64::<12>(&wrapped.wrap_nonce)?;
    let wrapped_cek = decode_fixed_b64::<32>(&wrapped.wrapped_cek)?;
    let wrap_auth_tag = decode_fixed_b64::<16>(&wrapped.wrap_auth_tag)?;
    let recipient_pk = decode_fixed_b64::<32>(&bundle.x25519_public_key)?;
    let shared = recipient_identity.x25519_shared_secret(&eph_pk).map_err(|err| match err {
        KeyAgreementError::NonContributoryPeerKey => SecretBundleCryptoError::NonContributorySharedSecret,
        KeyAgreementError::Keystore(_) => SecretBundleCryptoError::KeystoreUnavailable,
    })?;
    let wrap_info = build_wrap_info(bundle_id, &wrapped.recipient_device_id, key_epoch, wrapped.recipient_key_epoch)?;
    let wrap_aad = build_wrap_aad(bundle_id, &wrapped.recipient_device_id, key_epoch, wrapped.recipient_key_epoch)?;
    let kek = derive_wrap_kek(&shared, &eph_pk, &recipient_pk, &wrap_info)?;
    let cipher = Aes256Gcm::new_from_slice(&*kek).map_err(|_| SecretBundleCryptoError::DecryptionFailed)?;
    let mut cek = Zeroizing::new(wrapped_cek);
    cipher
        .decrypt_in_place_detached(Nonce::from_slice(&wrap_nonce), &wrap_aad, &mut *cek, Tag::from_slice(&wrap_auth_tag))
        .map_err(|_| SecretBundleCryptoError::DecryptionFailed)?;
    Ok(cek)
}

pub(crate) fn compute_recipients_digest(
    recipients: &[SecretBundleWrappedKey],
) -> Result<String, SecretBundleCryptoError> {
    if recipients.is_empty() || recipients.len() > MAX_RECIPIENTS {
        return Err(SecretBundleCryptoError::InvalidRecipients);
    }
    let mut sorted: Vec<&SecretBundleWrappedKey> = recipients.iter().collect();
    sorted.sort_by(|a, b| a.recipient_device_id.cmp(&b.recipient_device_id));

    let mut out = Vec::new();
    out.extend_from_slice(SECRET_BUNDLE_RECIPIENTS_DOMAIN);
    out.extend_from_slice(&(sorted.len() as u32).to_be_bytes());

    let mut prev_id: Option<&str> = None;
    for recipient in sorted {
        if !valid_device_id(&recipient.recipient_device_id)
            || !valid_positive_safe(recipient.recipient_key_epoch)
            || recipient.wrap_alg != SECRET_BUNDLE_WRAP_ALGORITHM
        {
            return Err(SecretBundleCryptoError::InvalidRecipients);
        }
        if prev_id == Some(recipient.recipient_device_id.as_str()) {
            return Err(SecretBundleCryptoError::DuplicateRecipient);
        }
        prev_id = Some(recipient.recipient_device_id.as_str());

        let eph_pk = decode_fixed_b64::<32>(&recipient.ephemeral_public_key)?;
        let wrap_nonce = decode_fixed_b64::<12>(&recipient.wrap_nonce)?;
        let wrapped_cek = decode_fixed_b64::<32>(&recipient.wrapped_cek)?;
        let wrap_auth_tag = decode_fixed_b64::<16>(&recipient.wrap_auth_tag)?;
        let epoch_be = u64_be(recipient.recipient_key_epoch)?;

        out.extend_from_slice(&7u32.to_be_bytes());
        push_field(&mut out, 1, recipient.recipient_device_id.as_bytes());
        push_field(&mut out, 2, &epoch_be);
        push_field(&mut out, 3, recipient.wrap_alg.as_bytes());
        push_field(&mut out, 4, &eph_pk);
        push_field(&mut out, 5, &wrap_nonce);
        push_field(&mut out, 6, &wrapped_cek);
        push_field(&mut out, 7, &wrap_auth_tag);
    }
    Ok(sha256_hex(&out))
}

pub(crate) fn build_manifest_transcript(
    input: &SecretBundleManifestInput<'_>,
) -> Result<Vec<u8>, SecretBundleCryptoError> {
    if !valid_bundle_id(input.bundle_id)
        || !valid_device_id(input.sender_device_id)
        || !valid_hex_sha256(input.sender_key_fingerprint)
        || !valid_scope_id(input.scope_id)
        || !valid_positive_safe(input.revision)
        || !valid_hex_sha256(input.ciphertext_sha256)
        || !valid_hex_sha256(input.aad_sha256)
        || !valid_hex_sha256(input.recipients_digest)
        || !valid_nonce(input.nonce)
        || !valid_positive_safe(input.issued_at)
    {
        return Err(SecretBundleCryptoError::InvalidInput);
    }
    let (rev_be, issued_be) = (u64_be(input.revision)?, u64_be(input.issued_at)?);
    Ok(frame(
        SECRET_BUNDLE_MANIFEST_DOMAIN,
        &[
            (1, input.bundle_id.as_bytes()),
            (2, input.sender_device_id.as_bytes()),
            (3, input.sender_key_fingerprint.as_bytes()),
            (4, input.scope_type.as_str().as_bytes()),
            (5, input.scope_id.as_bytes()),
            (6, &rev_be),
            (7, input.ciphertext_sha256.as_bytes()),
            (8, input.aad_sha256.as_bytes()),
            (9, input.recipients_digest.as_bytes()),
            (10, input.nonce.as_bytes()),
            (11, &issued_be),
        ],
    ))
}

pub(crate) fn build_fetch_transcript(
    input: &SecretBundleFetchInput<'_>,
) -> Result<Vec<u8>, SecretBundleCryptoError> {
    if !valid_bundle_id(input.bundle_id)
        || input.revision > MAX_SAFE_INTEGER
        || !valid_device_id(input.device_id)
        || !valid_nonce(input.nonce)
        || !valid_positive_safe(input.issued_at)
    {
        return Err(SecretBundleCryptoError::InvalidInput);
    }
    let (rev_be, issued_be) = (u64_be(input.revision)?, u64_be(input.issued_at)?);
    Ok(frame(
        SECRET_BUNDLE_FETCH_DOMAIN,
        &[
            (1, SECRET_BUNDLE_FETCH_KIND.as_bytes()),
            (2, input.bundle_id.as_bytes()),
            (3, &rev_be),
            (4, input.device_id.as_bytes()),
            (5, input.nonce.as_bytes()),
            (6, &issued_be),
        ],
    ))
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn seal_secret_bundle(
    sender_identity: &DeviceIdentity, bundle_id: &str, scope_type: PairingScopeType, scope_id: &str,
    key_epoch: u64, revision: u64, payload: &SecretBundlePayloadV1,
    recipients: &[SecretBundleRecipientTarget], nonce: &str, issued_at: u64,
) -> Result<SealedSecretBundle, SecretBundleCryptoError> {
    validate_payload(payload)?;
    let plaintext = Zeroizing::new(
        serde_json::to_vec(payload).map_err(|_| SecretBundleCryptoError::InvalidPayload)?,
    );
    let mut cek = Zeroizing::new([0u8; 32]);
    fill(&mut *cek).map_err(|_| SecretBundleCryptoError::RandomUnavailable)?;
    let mut payload_nonce = [0u8; 12];
    fill(&mut payload_nonce).map_err(|_| SecretBundleCryptoError::RandomUnavailable)?;
    seal_secret_bundle_raw(
        sender_identity, bundle_id, scope_type, scope_id, key_epoch, revision, &plaintext,
        recipients, nonce, issued_at, &cek, &payload_nonce,
        |c, bid, epoch, tgt| wrap_cek_for_recipient(c, bid, epoch, tgt),
    )
}

#[allow(clippy::too_many_arguments)]
fn seal_secret_bundle_raw(
    sender_identity: &DeviceIdentity, bundle_id: &str, scope_type: PairingScopeType, scope_id: &str,
    key_epoch: u64, revision: u64, plaintext_json: &[u8], recipients: &[SecretBundleRecipientTarget],
    nonce: &str, issued_at: u64, cek: &[u8; 32], payload_nonce: &[u8; 12],
    mut wrap_fn: impl FnMut(&[u8; 32], &str, u64, &SecretBundleRecipientTarget) -> Result<SecretBundleWrappedKey, SecretBundleCryptoError>,
) -> Result<SealedSecretBundle, SecretBundleCryptoError> {
    if plaintext_json.is_empty() || plaintext_json.len() > MAX_PAYLOAD_BYTES {
        return Err(SecretBundleCryptoError::InvalidPayload);
    }
    if recipients.is_empty() || recipients.len() > MAX_RECIPIENTS {
        return Err(SecretBundleCryptoError::InvalidRecipients);
    }
    let payload_aad = build_payload_aad(bundle_id, scope_type, scope_id, key_epoch, revision)?;
    let aad_sha256 = sha256_hex(&payload_aad);

    let cipher = Aes256Gcm::new_from_slice(cek)
        .map_err(|_| SecretBundleCryptoError::EncryptionFailed)?;
    let mut buffer = Zeroizing::new(plaintext_json.to_vec());
    let tag = cipher
        .encrypt_in_place_detached(Nonce::from_slice(payload_nonce), &payload_aad, &mut *buffer)
        .map_err(|_| SecretBundleCryptoError::EncryptionFailed)?;
    let mut tag_bytes = [0u8; 16];
    tag_bytes.copy_from_slice(tag.as_slice());
    let ciphertext_sha256 = compute_ciphertext_sha256(payload_nonce, &buffer, &tag_bytes);

    let mut sorted: Vec<&SecretBundleRecipientTarget> = recipients.iter().collect();
    sorted.sort_by(|a, b| a.recipient_device_id.cmp(&b.recipient_device_id));
    let mut prev: Option<&str> = None;
    let mut wrapped_keys = Vec::with_capacity(sorted.len());
    for target in sorted {
        if prev == Some(target.recipient_device_id.as_str()) {
            return Err(SecretBundleCryptoError::DuplicateRecipient);
        }
        prev = Some(target.recipient_device_id.as_str());
        wrapped_keys.push(wrap_fn(cek, bundle_id, key_epoch, target)?);
    }
    let recipients_digest = compute_recipients_digest(&wrapped_keys)?;

    let sender_fingerprint = device_key_fingerprint(sender_identity.public_bundle())
        .map_err(|_| SecretBundleCryptoError::InvalidInput)?;
    let manifest_transcript = build_manifest_transcript(&SecretBundleManifestInput {
        bundle_id,
        sender_device_id: sender_identity.device_id(),
        sender_key_fingerprint: &sender_fingerprint,
        scope_type,
        scope_id,
        revision,
        ciphertext_sha256: &ciphertext_sha256,
        aad_sha256: &aad_sha256,
        recipients_digest: &recipients_digest,
        nonce,
        issued_at,
    })?;
    let manifest_transcript_hash = sha256_hex(&manifest_transcript);
    let manifest_signature = sender_identity
        .sign(&manifest_transcript)
        .map_err(|_| SecretBundleCryptoError::KeystoreUnavailable)?;

    Ok(SealedSecretBundle {
        bundle_id: bundle_id.to_string(),
        scope_type,
        scope_id: scope_id.to_string(),
        key_epoch,
        revision,
        sender_device_id: sender_identity.device_id().to_string(),
        sender_key_fingerprint: sender_fingerprint,
        payload_nonce: base64url_encode(payload_nonce),
        ciphertext: base64url_encode(&buffer),
        payload_auth_tag: base64url_encode(&tag_bytes),
        aad_sha256,
        ciphertext_sha256,
        recipients_digest,
        recipients: wrapped_keys,
        nonce: nonce.to_string(),
        issued_at,
        manifest_transcript_hash,
        manifest_signature,
    })
}

pub(crate) fn unseal_secret_bundle(
    recipient_identity: &DeviceIdentity,
    envelope: &UnsealEnvelopeInput<'_>,
) -> Result<SecretBundlePayloadV1, SecretBundleCryptoError> {
    let payload_aad = build_payload_aad(
        envelope.bundle_id,
        envelope.scope_type,
        envelope.scope_id,
        envelope.key_epoch,
        envelope.revision,
    )?;
    if sha256_hex(&payload_aad) != envelope.aad_sha256 {
        return Err(SecretBundleCryptoError::DigestMismatch);
    }
    let payload_nonce = decode_fixed_b64::<12>(envelope.payload_nonce)?;
    let payload_auth_tag = decode_fixed_b64::<16>(envelope.payload_auth_tag)?;
    let ciphertext = base64url_decode_canonical(envelope.ciphertext)
        .ok_or(SecretBundleCryptoError::InvalidInput)?;
    if ciphertext.is_empty() || ciphertext.len() > MAX_PAYLOAD_BYTES {
        return Err(SecretBundleCryptoError::InvalidPayload);
    }
    if compute_ciphertext_sha256(&payload_nonce, &ciphertext, &payload_auth_tag)
        != envelope.ciphertext_sha256
    {
        return Err(SecretBundleCryptoError::DigestMismatch);
    }
    let manifest_transcript = build_manifest_transcript(&SecretBundleManifestInput {
        bundle_id: envelope.bundle_id,
        sender_device_id: envelope.sender_device_id,
        sender_key_fingerprint: envelope.sender_key_fingerprint,
        scope_type: envelope.scope_type,
        scope_id: envelope.scope_id,
        revision: envelope.revision,
        ciphertext_sha256: envelope.ciphertext_sha256,
        aad_sha256: envelope.aad_sha256,
        recipients_digest: envelope.recipients_digest,
        nonce: envelope.nonce,
        issued_at: envelope.issued_at,
    })?;
    if !verify_ed25519_signature(
        envelope.sender_ed25519_public_key,
        &manifest_transcript,
        envelope.manifest_signature,
    ) {
        return Err(SecretBundleCryptoError::SignatureInvalid);
    }

    let cek = unwrap_cek_for_recipient(
        recipient_identity,
        envelope.bundle_id,
        envelope.key_epoch,
        envelope.wrapped_key,
    )?;
    let cipher = Aes256Gcm::new_from_slice(&*cek)
        .map_err(|_| SecretBundleCryptoError::DecryptionFailed)?;
    let mut plaintext = Zeroizing::new(ciphertext);
    cipher
        .decrypt_in_place_detached(
            Nonce::from_slice(&payload_nonce),
            &payload_aad,
            &mut *plaintext,
            Tag::from_slice(&payload_auth_tag),
        )
        .map_err(|_| SecretBundleCryptoError::DecryptionFailed)?;
    if plaintext.is_empty() || plaintext.len() > MAX_PAYLOAD_BYTES {
        return Err(SecretBundleCryptoError::InvalidPayload);
    }
    let payload: SecretBundlePayloadV1 =
        serde_json::from_slice(&plaintext).map_err(|_| SecretBundleCryptoError::InvalidPayload)?;
    validate_payload(&payload)?;
    Ok(payload)
}

#[cfg(test)]
#[path = "secret_bundle_crypto_tests.rs"]
mod tests;
