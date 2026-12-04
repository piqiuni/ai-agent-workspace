//! Device identity derivation and fail-closed operating-system key storage.
//!
//! Only the 32-byte root seed is persisted. Ed25519 and X25519 private values
//! are derived for use and are never part of the public bundle.

use std::fmt;
use std::time::{SystemTime, UNIX_EPOCH};

use ed25519_dalek::{Signer, SigningKey};
use getrandom::fill;
use hkdf::Hkdf;
use sha2::{Digest, Sha256};
use x25519_dalek::{PublicKey as X25519PublicKey, StaticSecret};
use zeroize::Zeroizing;

#[cfg(target_os = "windows")]
use std::fs::{self, OpenOptions};
#[cfg(target_os = "windows")]
use std::io::{ErrorKind, Read, Write};
#[cfg(target_os = "windows")]
use std::path::{Path, PathBuf};
#[cfg(target_os = "windows")]
use tauri::Manager;

use crate::device_types::{
    DEVICE_PUBLIC_BUNDLE_VERSION, DevicePublicBundle, base64url_encode, valid_device_id,
    validate_public_bundle,
};

pub(crate) const DEVICE_ED25519_SEED_INFO: &[u8] =
    b"ai-agent-workspace/device-identity/ed25519-seed/v1\0";
pub(crate) const DEVICE_X25519_STATIC_SECRET_INFO: &[u8] =
    b"ai-agent-workspace/device-identity/x25519-static-secret/v1\0";

const RECORD_MAGIC: &[u8; 8] = b"AIAWDEV1";
const RECORD_VERSION: u8 = 1;
const MAX_RECORD_BYTES: usize = 8 * 1024;
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
const IDENTITY_FILE_NAME: &str = "device-identity.dpapi";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum KeystoreError {
    Unavailable,
    Corrupt,
}

impl KeystoreError {
    pub(crate) const fn code(self) -> &'static str {
        match self {
            Self::Unavailable => "keystore_unavailable",
            Self::Corrupt => "keystore_corrupt",
        }
    }
}

impl fmt::Display for KeystoreError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(self.code())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum KeyAgreementError { Keystore(KeystoreError), NonContributoryPeerKey }

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum KeystoreBackend {
    WindowsDpapi,
    Unsupported,
}

impl KeystoreBackend {
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::WindowsDpapi => "windows-dpapi",
            Self::Unsupported => "unsupported",
        }
    }
}

/// The root seed and metadata that may be persisted behind an OS key store.
/// Its fields are intentionally not serializable or printable.
#[derive(Clone)]
pub(crate) struct DeviceKeyRecord {
    seed: Zeroizing<[u8; 32]>,
    device_id: String,
    key_epoch: u64,
    created_at: u64,
}

impl DeviceKeyRecord {
    pub(crate) fn device_id(&self) -> &str {
        &self.device_id
    }
}

pub(crate) trait Keystore {
    fn backend(&self) -> KeystoreBackend;
    fn load(&self) -> Result<Option<DeviceKeyRecord>, KeystoreError>;
    fn save(&mut self, record: &DeviceKeyRecord) -> Result<(), KeystoreError>;
    fn reset(&mut self) -> Result<(), KeystoreError>;
}

pub(crate) struct DeviceIdentity {
    seed: Zeroizing<[u8; 32]>,
    bundle: DevicePublicBundle,
}

impl DeviceIdentity {
    pub(crate) fn generate() -> Result<Self, KeystoreError> {
        let mut seed = [0u8; 32];
        fill(&mut seed).map_err(|_| KeystoreError::Unavailable)?;
        let mut uuid = [0u8; 16];
        fill(&mut uuid).map_err(|_| KeystoreError::Unavailable)?;
        let device_id = format!("dev:v1:{}", format_uuid_v4(uuid));
        let created_at = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| KeystoreError::Unavailable)?
            .as_millis() as u64;
        Self::from_seed(seed, device_id, 1, created_at)
    }

    fn from_seed(
        seed: [u8; 32],
        device_id: String,
        key_epoch: u64,
        created_at: u64,
    ) -> Result<Self, KeystoreError> {
        if !valid_device_id(&device_id)
            || key_epoch < 1
            || key_epoch > MAX_SAFE_INTEGER
            || created_at < 1
            || created_at > MAX_SAFE_INTEGER
        {
            return Err(KeystoreError::Corrupt);
        }

        let protected_seed = Zeroizing::new(seed);
        let signing_key = derive_signing_key(&protected_seed)?;
        let x25519_public = derive_x25519_public(&protected_seed)?;
        let bundle = DevicePublicBundle {
            version: DEVICE_PUBLIC_BUNDLE_VERSION.to_string(),
            device_id,
            ed25519_public_key: base64url_encode(signing_key.verifying_key().to_bytes().as_slice()),
            x25519_public_key: base64url_encode(&x25519_public),
            signing_algorithm: "Ed25519".to_string(),
            encryption_algorithm: "X25519".to_string(),
            key_epoch,
            created_at,
        };
        if !validate_public_bundle(&bundle) {
            return Err(KeystoreError::Corrupt);
        }
        Ok(Self {
            seed: protected_seed,
            bundle,
        })
    }

    fn from_record(record: &DeviceKeyRecord) -> Result<Self, KeystoreError> {
        Self::from_seed(
            *record.seed,
            record.device_id.clone(),
            record.key_epoch,
            record.created_at,
        )
    }

    pub(crate) fn public_bundle(&self) -> &DevicePublicBundle {
        &self.bundle
    }

    pub(crate) fn device_id(&self) -> &str {
        &self.bundle.device_id
    }

    /// Signs protocol bytes and returns the server's canonical base64url form.
    /// Signature bytes never cross the eventual Tauri IPC boundary.
    pub(crate) fn sign(&self, message: &[u8]) -> Result<String, KeystoreError> {
        let signing_key = derive_signing_key(&self.seed)?;
        Ok(base64url_encode(&signing_key.sign(message).to_bytes()))
    }

    /// Computes an X25519 shared secret without exposing `StaticSecret` and rejects non-contributory keys.
    pub(crate) fn x25519_shared_secret(
        &self,
        peer_public_key: &[u8; 32],
    ) -> Result<Zeroizing<[u8; 32]>, KeyAgreementError> {
        let secret = derive_x25519_secret(&self.seed).map_err(KeyAgreementError::Keystore)?;
        let shared = secret.diffie_hellman(&X25519PublicKey::from(*peer_public_key));
        if !shared.was_contributory() {
            return Err(KeyAgreementError::NonContributoryPeerKey);
        }
        Ok(Zeroizing::new(*shared.as_bytes()))
    }

    #[cfg(test)]
    pub(crate) fn from_seed_for_test(seed: [u8; 32], id: String, epoch: u64, ts: u64) -> Result<Self, KeystoreError> {
        Self::from_seed(seed, id, epoch, ts)
    }

    fn key_record(&self) -> DeviceKeyRecord {
        DeviceKeyRecord {
            seed: Zeroizing::new(*self.seed),
            device_id: self.bundle.device_id.clone(),
            key_epoch: self.bundle.key_epoch,
            created_at: self.bundle.created_at,
        }
    }
}

pub(crate) struct DeviceIdentityManager<K: Keystore> {
    keystore: K,
}

impl<K: Keystore> DeviceIdentityManager<K> {
    pub(crate) fn new(keystore: K) -> Self {
        Self { keystore }
    }

    pub(crate) fn backend(&self) -> KeystoreBackend {
        self.keystore.backend()
    }

    pub(crate) fn load(&self) -> Result<Option<DeviceIdentity>, KeystoreError> {
        let record = self.keystore.load()?;
        record
            .map(|value| DeviceIdentity::from_record(&value))
            .transpose()
    }

    pub(crate) fn load_or_create(&mut self) -> Result<DeviceIdentity, KeystoreError> {
        if let Some(identity) = self.load()? {
            return Ok(identity);
        }
        let identity = DeviceIdentity::generate()?;
        self.keystore.save(&identity.key_record())?;
        Ok(identity)
    }

    /// An explicit reset always creates a fresh device ID and key epoch. It
    /// atomically replaces the old encrypted record rather than reusing it.
    pub(crate) fn reset(&mut self) -> Result<DeviceIdentity, KeystoreError> {
        let identity = DeviceIdentity::generate()?;
        self.keystore.save(&identity.key_record())?;
        Ok(identity)
    }
}

fn derive_signing_key(seed: &[u8; 32]) -> Result<SigningKey, KeystoreError> {
    let hkdf = Hkdf::<Sha256>::new(None, seed);
    let mut derived = Zeroizing::new([0u8; 32]);
    hkdf.expand(DEVICE_ED25519_SEED_INFO, &mut *derived)
        .map_err(|_| KeystoreError::Unavailable)?;
    Ok(SigningKey::from_bytes(&derived))
}

fn derive_x25519_secret(seed: &[u8; 32]) -> Result<StaticSecret, KeystoreError> {
    let hkdf = Hkdf::<Sha256>::new(None, seed);
    let mut derived = Zeroizing::new([0u8; 32]);
    hkdf.expand(DEVICE_X25519_STATIC_SECRET_INFO, &mut *derived)
        .map_err(|_| KeystoreError::Unavailable)?;
    Ok(StaticSecret::from(*derived))
}

fn derive_x25519_public(seed: &[u8; 32]) -> Result<[u8; 32], KeystoreError> {
    Ok(X25519PublicKey::from(&derive_x25519_secret(seed)?).to_bytes())
}

fn format_uuid_v4(mut bytes: [u8; 16]) -> String {
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let mut out = String::with_capacity(36);
    for (index, byte) in bytes.iter().enumerate() {
        if matches!(index, 4 | 6 | 8 | 10) {
            out.push('-');
        }
        out.push(char::from_digit((*byte >> 4) as u32, 16).unwrap());
        out.push(char::from_digit((*byte & 0x0f) as u32, 16).unwrap());
    }
    out
}

fn serialize_record(record: &DeviceKeyRecord) -> Result<Zeroizing<Vec<u8>>, KeystoreError> {
    if !valid_device_id(&record.device_id)
        || record.device_id.len() > u8::MAX as usize
        || record.key_epoch < 1
        || record.key_epoch > MAX_SAFE_INTEGER
        || record.created_at < 1
        || record.created_at > MAX_SAFE_INTEGER
    {
        return Err(KeystoreError::Corrupt);
    }

    let payload_len = 32 + 1 + record.device_id.len() + 8 + 8;
    let mut payload = Zeroizing::new(Vec::with_capacity(payload_len));
    payload.extend_from_slice(&*record.seed);
    payload.push(record.device_id.len() as u8);
    payload.extend_from_slice(record.device_id.as_bytes());
    payload.extend_from_slice(&record.key_epoch.to_be_bytes());
    payload.extend_from_slice(&record.created_at.to_be_bytes());

    let mut blob = Zeroizing::new(Vec::with_capacity(13 + payload.len() + 32));
    blob.extend_from_slice(RECORD_MAGIC);
    blob.push(RECORD_VERSION);
    blob.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    blob.extend_from_slice(&payload);
    blob.extend_from_slice(&Sha256::digest(&payload));
    Ok(blob)
}

fn deserialize_record(blob: &[u8]) -> Result<DeviceKeyRecord, KeystoreError> {
    if blob.len() < 13 + 32
        || &blob[..RECORD_MAGIC.len()] != RECORD_MAGIC
        || blob[RECORD_MAGIC.len()] != RECORD_VERSION
    {
        return Err(KeystoreError::Corrupt);
    }
    let payload_len =
        u32::from_be_bytes(blob[9..13].try_into().map_err(|_| KeystoreError::Corrupt)?) as usize;
    if blob.len() != 13 + payload_len + 32 {
        return Err(KeystoreError::Corrupt);
    }
    let payload = &blob[13..13 + payload_len];
    let digest = &blob[13 + payload_len..];
    if Sha256::digest(payload).as_slice() != digest || payload.len() < 49 {
        return Err(KeystoreError::Corrupt);
    }

    let mut seed = [0u8; 32];
    seed.copy_from_slice(&payload[..32]);
    let id_len = payload[32] as usize;
    if id_len == 0 || payload.len() != 33 + id_len + 16 {
        return Err(KeystoreError::Corrupt);
    }
    let device_id =
        String::from_utf8(payload[33..33 + id_len].to_vec()).map_err(|_| KeystoreError::Corrupt)?;
    if !valid_device_id(&device_id) {
        return Err(KeystoreError::Corrupt);
    }
    let epoch_offset = 33 + id_len;
    let key_epoch = u64::from_be_bytes(
        payload[epoch_offset..epoch_offset + 8]
            .try_into()
            .map_err(|_| KeystoreError::Corrupt)?,
    );
    let created_at = u64::from_be_bytes(
        payload[epoch_offset + 8..epoch_offset + 16]
            .try_into()
            .map_err(|_| KeystoreError::Corrupt)?,
    );
    if key_epoch < 1
        || key_epoch > MAX_SAFE_INTEGER
        || created_at < 1
        || created_at > MAX_SAFE_INTEGER
    {
        return Err(KeystoreError::Corrupt);
    }
    Ok(DeviceKeyRecord {
        seed: Zeroizing::new(seed),
        device_id,
        key_epoch,
        created_at,
    })
}

#[cfg(target_os = "windows")]
pub(crate) struct WindowsDpapiKeystore {
    path: PathBuf,
}

#[cfg(target_os = "windows")]
impl WindowsDpapiKeystore {
    pub(crate) fn new(path: PathBuf) -> Self {
        Self { path }
    }

    #[allow(dead_code)] // Wired by the later IPC slice, not by this protocol-only slice.
    pub(crate) fn for_app(app: &tauri::AppHandle) -> Result<Self, KeystoreError> {
        let app_local = app
            .path()
            .app_local_data_dir()
            .map_err(|_| KeystoreError::Unavailable)?;
        Ok(Self::new(app_local.join(IDENTITY_FILE_NAME)))
    }
}

#[cfg(target_os = "windows")]
impl Keystore for WindowsDpapiKeystore {
    fn backend(&self) -> KeystoreBackend {
        KeystoreBackend::WindowsDpapi
    }

    fn load(&self) -> Result<Option<DeviceKeyRecord>, KeystoreError> {
        let file = match fs::File::open(&self.path) {
            Ok(file) => file,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
            Err(_) => return Err(KeystoreError::Unavailable),
        };
        let mut encrypted = Vec::new();
        file.take(MAX_RECORD_BYTES as u64 + 1)
            .read_to_end(&mut encrypted)
            .map_err(|_| KeystoreError::Unavailable)?;
        if encrypted.is_empty() || encrypted.len() > MAX_RECORD_BYTES {
            return Err(KeystoreError::Corrupt);
        }

        let plaintext = dpapi_unprotect(&encrypted)?;
        Ok(Some(deserialize_record(&plaintext)?))
    }

    fn save(&mut self, record: &DeviceKeyRecord) -> Result<(), KeystoreError> {
        let plaintext = serialize_record(record)?;
        let encrypted = dpapi_protect(&plaintext)?;
        atomic_replace(&self.path, &encrypted)
    }

    fn reset(&mut self) -> Result<(), KeystoreError> {
        match fs::remove_file(&self.path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
            Err(_) => Err(KeystoreError::Unavailable),
        }
    }
}

#[cfg(target_os = "windows")]
fn dpapi_protect(plaintext: &[u8]) -> Result<Vec<u8>, KeystoreError> {
    use windows_sys::Win32::Foundation::{HLOCAL, LocalFree};
    use windows_sys::Win32::Security::Cryptography::{
        CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN, CryptProtectData,
    };

    let input = CRYPT_INTEGER_BLOB {
        cbData: plaintext.len() as u32,
        pbData: plaintext.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: std::ptr::null_mut(),
    };
    let protected = unsafe {
        CryptProtectData(
            &input,
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        )
    };
    if protected == 0 || output.pbData.is_null() {
        return Err(KeystoreError::Unavailable);
    }
    let encrypted =
        unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize) }.to_vec();
    unsafe {
        LocalFree(output.pbData as HLOCAL);
    }
    Ok(encrypted)
}

#[cfg(target_os = "windows")]
fn dpapi_unprotect(encrypted: &[u8]) -> Result<Zeroizing<Vec<u8>>, KeystoreError> {
    use windows_sys::Win32::Foundation::{HLOCAL, LocalFree};
    use windows_sys::Win32::Security::Cryptography::{
        CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN, CryptUnprotectData,
    };

    let input = CRYPT_INTEGER_BLOB {
        cbData: encrypted.len() as u32,
        pbData: encrypted.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: std::ptr::null_mut(),
    };
    let unprotected = unsafe {
        CryptUnprotectData(
            &input,
            std::ptr::null_mut(),
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        )
    };
    if unprotected == 0 || output.pbData.is_null() {
        return Err(KeystoreError::Corrupt);
    }
    let plaintext =
        unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize) }.to_vec();
    unsafe {
        LocalFree(output.pbData as HLOCAL);
    }
    Ok(Zeroizing::new(plaintext))
}

#[cfg(target_os = "windows")]
fn atomic_replace(path: &Path, bytes: &[u8]) -> Result<(), KeystoreError> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{
        MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH, MoveFileExW,
    };

    let parent = path.parent().ok_or(KeystoreError::Unavailable)?;
    fs::create_dir_all(parent).map_err(|_| KeystoreError::Unavailable)?;

    let mut temporary = None;
    for _ in 0..8 {
        let mut suffix = [0u8; 8];
        fill(&mut suffix).map_err(|_| KeystoreError::Unavailable)?;
        let name = format!(
            ".{}.{}.{}.tmp",
            IDENTITY_FILE_NAME,
            std::process::id(),
            suffix
                .iter()
                .map(|byte| format!("{byte:02x}"))
                .collect::<String>()
        );
        let candidate = parent.join(name);
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&candidate)
        {
            Ok(file) => {
                temporary = Some((candidate, file));
                break;
            }
            Err(error) if error.kind() == ErrorKind::AlreadyExists => continue,
            Err(_) => return Err(KeystoreError::Unavailable),
        }
    }
    let (temporary_path, mut file) = temporary.ok_or(KeystoreError::Unavailable)?;

    let write_result = file.write_all(bytes).and_then(|_| file.sync_all());
    drop(file);
    if write_result.is_err() {
        let _ = fs::remove_file(&temporary_path);
        return Err(KeystoreError::Unavailable);
    }

    let source: Vec<u16> = OsStr::new(&temporary_path)
        .encode_wide()
        .chain([0])
        .collect();
    let destination: Vec<u16> = OsStr::new(path).encode_wide().chain([0]).collect();
    let moved = unsafe {
        MoveFileExW(
            source.as_ptr(),
            destination.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    };
    if moved == 0 {
        let _ = fs::remove_file(&temporary_path);
        return Err(KeystoreError::Unavailable);
    }
    Ok(())
}

/// macOS Keychain and Linux Secret Service are intentionally absent in this
/// slice. There is no plaintext, environment, SQLite, or Hub-backed fallback.
#[cfg(not(target_os = "windows"))]
pub(crate) struct UnsupportedKeystore;

#[cfg(not(target_os = "windows"))]
impl UnsupportedKeystore {
    pub(crate) fn new() -> Self {
        Self
    }
}

#[cfg(not(target_os = "windows"))]
impl Keystore for UnsupportedKeystore {
    fn backend(&self) -> KeystoreBackend {
        KeystoreBackend::Unsupported
    }

    fn load(&self) -> Result<Option<DeviceKeyRecord>, KeystoreError> {
        Err(KeystoreError::Unavailable)
    }

    fn save(&mut self, _record: &DeviceKeyRecord) -> Result<(), KeystoreError> {
        Err(KeystoreError::Unavailable)
    }

    fn reset(&mut self) -> Result<(), KeystoreError> {
        Err(KeystoreError::Unavailable)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::device_types::{
        PairingScopeEntry, PairingScopeType, PairingTranscriptInput, build_pairing_transcript,
        verify_ed25519_signature,
    };
    use std::fs;

    #[derive(Default)]
    struct MockKeystore {
        record: Option<DeviceKeyRecord>,
        corrupt: bool,
        saves: usize,
    }

    impl Keystore for MockKeystore {
        fn backend(&self) -> KeystoreBackend {
            KeystoreBackend::Unsupported
        }

        fn load(&self) -> Result<Option<DeviceKeyRecord>, KeystoreError> {
            if self.corrupt {
                return Err(KeystoreError::Corrupt);
            }
            Ok(self.record.clone())
        }

        fn save(&mut self, record: &DeviceKeyRecord) -> Result<(), KeystoreError> {
            if self.corrupt {
                return Err(KeystoreError::Corrupt);
            }
            self.record = Some(record.clone());
            self.saves += 1;
            Ok(())
        }

        fn reset(&mut self) -> Result<(), KeystoreError> {
            if self.corrupt {
                return Err(KeystoreError::Corrupt);
            }
            self.record = None;
            Ok(())
        }
    }

    #[test]
    fn mock_keystore_crud_reset_and_corruption_fail_closed() {
        let mut store = MockKeystore::default();
        let first = DeviceIdentity::generate().unwrap();
        assert!(store.load().unwrap().is_none());

        store.save(&first.key_record()).unwrap();
        let loaded = store.load().unwrap().unwrap();
        assert_eq!(loaded.device_id(), first.device_id());
        assert_eq!(store.saves, 1);

        store.reset().unwrap();
        assert!(store.load().unwrap().is_none());

        store.corrupt = true;
        assert!(matches!(store.load(), Err(KeystoreError::Corrupt)));
        assert!(matches!(store.reset(), Err(KeystoreError::Corrupt)));
    }

    #[test]
    fn manager_reset_creates_a_new_identity_and_persists_it() {
        let mut manager = DeviceIdentityManager::new(MockKeystore::default());
        assert_eq!(manager.backend().as_str(), "unsupported");
        let first = manager.load_or_create().unwrap();
        assert_eq!(first.public_bundle().key_epoch, 1);
        assert!(first.public_bundle().created_at > 0);
        assert_eq!(
            manager.load().unwrap().unwrap().device_id(),
            first.device_id()
        );

        let reset = manager.reset().unwrap();
        assert_ne!(reset.device_id(), first.device_id());
        assert_eq!(
            manager.load().unwrap().unwrap().device_id(),
            reset.device_id()
        );
        assert_ne!(
            reset.public_bundle().ed25519_public_key,
            first.public_bundle().ed25519_public_key
        );
    }

    #[test]
    fn uuid_v4_sets_version_and_rfc_variant_bits() {
        assert_eq!(
            format_uuid_v4([0u8; 16]),
            "00000000-0000-4000-8000-000000000000"
        );
        assert_eq!(
            format_uuid_v4([0xff; 16]),
            "ffffffff-ffff-4fff-bfff-ffffffffffff"
        );
    }

    #[test]
    fn hkdf_derivation_has_deterministic_public_keys() {
        let identity = DeviceIdentity::from_seed(
            [0x42; 32],
            "dev:v1:123e4567-e89b-42d3-a456-426614174000".to_string(),
            1,
            1_700_000_000_000,
        )
        .unwrap();
        assert_eq!(
            identity.public_bundle().ed25519_public_key,
            "P9vAeH--fbyCHzVHWi8e-R4UKqWx8VQnhrx_LS4T13Y"
        );
        assert_eq!(
            identity.public_bundle().x25519_public_key,
            "zKviKj1ogZN7nFOH5l2ct98yTGIcVfjRoDb8xmNRNjo"
        );
    }

    #[test]
    fn rust_signature_uses_the_server_verification_contract() {
        let identity = DeviceIdentity::from_seed(
            [0x42; 32],
            "dev:v1:123e4567-e89b-42d3-a456-426614174000".to_string(),
            1,
            1_700_000_000_000,
        )
        .unwrap();
        let transcript = build_pairing_transcript(&PairingTranscriptInput {
            intent_code_hash: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
            public_bundle: identity.public_bundle(),
            scope: &[PairingScopeEntry {
                scope_type: PairingScopeType::Host,
                id: "host-1".to_string(),
            }],
            nonce: "nonce-1700000000123456",
            issued_at: 1_700_000_000_123,
        })
        .unwrap();
        let signature = identity.sign(&transcript).unwrap();
        assert!(verify_ed25519_signature(
            &identity.public_bundle().ed25519_public_key,
            &transcript,
            &signature
        ));
        assert!(!verify_ed25519_signature(
            &identity.public_bundle().ed25519_public_key,
            b"tampered",
            &signature
        ));
    }

    #[test]
    fn record_checksum_rejects_tampered_plaintext() {
        let identity = DeviceIdentity::generate().unwrap();
        let blob = serialize_record(&identity.key_record()).unwrap();
        assert_eq!(
            deserialize_record(&blob).unwrap().device_id(),
            identity.device_id()
        );

        let mut tampered = blob.to_vec();
        tampered[13] ^= 1;
        assert!(matches!(
            deserialize_record(&tampered),
            Err(KeystoreError::Corrupt)
        ));
    }

    #[cfg(target_os = "windows")]
    #[test]
    #[ignore = "local-only DPAPI integration; requires an interactive Windows user profile"]
    fn windows_dpapi_round_trip_and_corruption() {
        let mut suffix = [0u8; 8];
        fill(&mut suffix).unwrap();
        let root = std::env::temp_dir().join(format!(
            "ai-agent-workspace-device-{}-{}",
            std::process::id(),
            suffix
                .iter()
                .map(|byte| format!("{byte:02x}"))
                .collect::<String>()
        ));
        let path = root.join(IDENTITY_FILE_NAME);
        let mut store = WindowsDpapiKeystore::new(path.clone());
        let identity = DeviceIdentity::generate().unwrap();

        store.save(&identity.key_record()).unwrap();
        assert_eq!(
            store.load().unwrap().unwrap().device_id(),
            identity.device_id()
        );
        fs::write(&path, b"not a dpapi blob").unwrap();
        assert!(matches!(store.load(), Err(KeystoreError::Corrupt)));
        store.reset().unwrap();
        assert!(store.load().unwrap().is_none());

        let _ = fs::remove_file(&path);
        let _ = fs::remove_dir(&root);
    }
}
