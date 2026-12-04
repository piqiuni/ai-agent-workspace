use super::*;
use crate::device_identity::{DeviceKeyRecord, KeystoreBackend, KeystoreError};
use crate::device_types::device_key_fingerprint;
use serde_json::json;

const SCOPE_ID: &str = "profile:v1:11111111-2222-4333-8444-555555555555";
const BUNDLE_ID: &str = "sb:v1:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

struct MockStore {
    record: Option<DeviceKeyRecord>,
    unavailable: bool,
}

impl Keystore for MockStore {
    fn backend(&self) -> KeystoreBackend {
        KeystoreBackend::Unsupported
    }
    fn load(&self) -> Result<Option<DeviceKeyRecord>, KeystoreError> {
        if self.unavailable {
            return Err(KeystoreError::Unavailable);
        }
        Ok(self.record.clone())
    }
    fn save(&mut self, record: &DeviceKeyRecord) -> Result<(), KeystoreError> {
        self.record = Some(record.clone());
        Ok(())
    }
    fn reset(&mut self) -> Result<(), KeystoreError> {
        self.record = None;
        Ok(())
    }
}

struct MockBundleHttp {
    create_calls: usize,
    rekey_calls: usize,
    fetch_calls: usize,
    last_upload: Option<UploadBundleRequest>,
    last_headers: Option<FetchEnvelopeHeaders>,
    sender_ed25519_pk: String,
}

impl SecretBundleHttp for MockBundleHttp {
    fn create_bundle(
        &mut self,
        request: &UploadBundleRequest,
    ) -> CommandResult<SecretBundleSealUploadResult> {
        self.create_calls += 1;
        self.last_upload = Some(request.clone());
        let manifest_bytes = build_manifest_transcript(&SecretBundleManifestInput {
            bundle_id: &request.bundle_id,
            sender_device_id: &request.sender_device_id,
            sender_key_fingerprint: &request.sender_key_fingerprint,
            scope_type: request.scope_type,
            scope_id: &request.scope_id,
            revision: request.revision,
            ciphertext_sha256: &request.ciphertext_sha256,
            aad_sha256: &request.aad_sha256,
            recipients_digest: &request.recipients_digest,
            nonce: &request.nonce,
            issued_at: request.issued_at,
        })
        .unwrap();
        Ok(SecretBundleSealUploadResult {
            bundle_id: request.bundle_id.clone(),
            scope_type: request.scope_type,
            scope_id: request.scope_id.clone(),
            revision: request.revision,
            key_epoch: request.key_epoch,
            recipient_count: request.recipients.len(),
            aad_sha256: request.aad_sha256.clone(),
            ciphertext_sha256: request.ciphertext_sha256.clone(),
            recipients_digest: request.recipients_digest.clone(),
            manifest_transcript_hash: sha256_hex(&manifest_bytes),
            created_at: 1_700_000_005_000,
        })
    }

    fn rekey_bundle(
        &mut self,
        _bundle_id: &str,
        request: &UploadBundleRequest,
    ) -> CommandResult<SecretBundleSealUploadResult> {
        self.rekey_calls += 1;
        self.create_bundle(request)
    }

    fn fetch_envelope(
        &mut self,
        _bundle_id: &str,
        _revision: u64,
        headers: &FetchEnvelopeHeaders,
    ) -> CommandResult<EnvelopeWire> {
        self.fetch_calls += 1;
        self.last_headers = Some(headers.clone());
        let req = self.last_upload.as_ref().unwrap();
        let wk = req
            .recipients
            .iter()
            .find(|r| r.recipient_device_id == headers.device_id)
            .unwrap()
            .clone();
        let manifest_bytes = build_manifest_transcript(&SecretBundleManifestInput {
            bundle_id: &req.bundle_id,
            sender_device_id: &req.sender_device_id,
            sender_key_fingerprint: &req.sender_key_fingerprint,
            scope_type: req.scope_type,
            scope_id: &req.scope_id,
            revision: req.revision,
            ciphertext_sha256: &req.ciphertext_sha256,
            aad_sha256: &req.aad_sha256,
            recipients_digest: &req.recipients_digest,
            nonce: &req.nonce,
            issued_at: req.issued_at,
        })
        .unwrap();
        Ok(EnvelopeWire {
            bundle_id: req.bundle_id.clone(),
            scope_type: req.scope_type,
            scope_id: req.scope_id.clone(),
            revision: req.revision,
            key_epoch: req.key_epoch,
            payload_alg: req.payload_alg.clone(),
            payload_nonce: req.payload_nonce.clone(),
            ciphertext: req.ciphertext.clone(),
            payload_auth_tag: req.payload_auth_tag.clone(),
            aad_sha256: req.aad_sha256.clone(),
            ciphertext_sha256: req.ciphertext_sha256.clone(),
            recipients_digest: req.recipients_digest.clone(),
            sender_device_id: req.sender_device_id.clone(),
            sender_key_fingerprint: req.sender_key_fingerprint.clone(),
            sender_ed25519_public_key: self.sender_ed25519_pk.clone(),
            manifest_nonce: req.nonce.clone(),
            manifest_issued_at: req.issued_at,
            manifest_transcript_hash: sha256_hex(&manifest_bytes),
            manifest_signature: req.manifest_signature.clone(),
            wrapped_key: wk,
            created_at: 1_700_000_005_000,
        })
    }
}

fn sample_identities() -> (DeviceIdentity, DeviceIdentity) {
    let sender = DeviceIdentity::from_seed_for_test(
        [0x42; 32],
        "dev:v1:123e4567-e89b-42d3-a456-426614174000".to_string(),
        1,
        1_700_000_000_000,
    )
    .unwrap();
    let recipient = DeviceIdentity::from_seed_for_test(
        [0x53; 32],
        "dev:v1:223e4567-e89b-42d3-a456-426614174001".to_string(),
        1,
        1_700_000_000_000,
    )
    .unwrap();
    (sender, recipient)
}

#[test]
fn non_loopback_origins_are_rejected_for_secret_bundle_ipc() {
    assert!(loopback_origin_allowed(&Url::parse("http://127.0.0.1:8060/settings").unwrap()));
    for rejected in [
        "http://localhost:8060/",
        "http://localhost:5173/",
        "https://127.0.0.1:8060/",
        "https://hub.example.com/",
        "http://127.0.0.1:8061/",
    ] {
        assert!(!loopback_origin_allowed(&Url::parse(rejected).unwrap()));
    }
}

#[test]
fn existing_identity_fails_closed_when_uninitialized_or_unavailable() {
    let empty = DeviceIdentityManager::new(MockStore {
        record: None,
        unavailable: false,
    });
    assert_eq!(
        load_existing_identity_from(&empty).err().unwrap().code,
        "device_identity_uninitialized"
    );
    let broken = DeviceIdentityManager::new(MockStore {
        record: None,
        unavailable: true,
    });
    assert_eq!(
        load_existing_identity_from(&broken).err().unwrap().code,
        "keystore_unavailable"
    );
}

#[test]
fn cancel_has_zero_side_effects_and_dialog_hides_secret_values() {
    let (sender, recipient) = sample_identities();
    let mut http = MockBundleHttp {
        create_calls: 0,
        rekey_calls: 0,
        fetch_calls: 0,
        last_upload: None,
        last_headers: None,
        sender_ed25519_pk: sender.public_bundle().ed25519_public_key.clone(),
    };
    let mut rendered_dialog = String::new();
    let secret_value = "sk-never-show-in-dialog-12345";
    let err = seal_upload_after_confirmation(
        HUB_ORIGIN,
        SecretBundleSealUploadInput {
            mode: SealUploadMode::Create,
            bundle_id: Some(BUNDLE_ID.to_string()),
            expected_revision: None,
            current_key_epoch: None,
            scope_type: PairingScopeType::Profile,
            scope_id: SCOPE_ID.to_string(),
            entries: vec![SecretBundleEntry {
                name: "OPENAI_API_KEY".to_string(),
                kind: "api_key".to_string(),
                value: secret_value.to_string(),
            }],
            recipients: vec![SealRecipientInput {
                recipient_device_id: recipient.device_id().to_string(),
                recipient_key_epoch: 1,
                recipient_x25519_public_key: recipient.public_bundle().x25519_public_key.clone(),
                key_fingerprint: Some(device_key_fingerprint(recipient.public_bundle()).unwrap()),
            }],
        },
        |c| {
            rendered_dialog = seal_confirmation_text(c);
            false
        },
        || unreachable!("identity must not load on cancel"),
        &mut http,
    )
    .err()
    .unwrap();
    assert_eq!(err.code, "user_cancelled");
    assert_eq!(http.create_calls, 0);
    assert!(rendered_dialog.contains("OPENAI_API_KEY (api_key)"));
    assert!(rendered_dialog.contains("Cancel is the default action"));
    assert!(!rendered_dialog.contains(secret_value));

    let fetch_err = fetch_unseal_after_confirmation(
        HUB_ORIGIN,
        SecretBundleFetchUnsealInput {
            bundle_id: BUNDLE_ID.to_string(),
            revision: None,
            scope_type: Some(PairingScopeType::Profile),
            scope_id: Some(SCOPE_ID.to_string()),
            sender_key_fingerprint: Some(device_key_fingerprint(sender.public_bundle()).unwrap()),
            keys_only: Some(true),
        },
        |c| {
            let text = fetch_confirmation_text(c);
            assert!(text.contains(BUNDLE_ID));
            assert!(text.contains("Cancel is the default action"));
            false
        },
        || unreachable!("identity must not load on cancel"),
        &mut http,
    )
    .err()
    .unwrap();
    assert_eq!(fetch_err.code, "user_cancelled");
    assert_eq!(http.fetch_calls, 0);
}

#[test]
fn seal_upload_rekey_and_fetch_unseal_round_trip_with_keys_only_and_full_mode() {
    let (sender, recipient) = sample_identities();
    let sender_fp = device_key_fingerprint(sender.public_bundle()).unwrap();
    let mut http = MockBundleHttp {
        create_calls: 0,
        rekey_calls: 0,
        fetch_calls: 0,
        last_upload: None,
        last_headers: None,
        sender_ed25519_pk: sender.public_bundle().ed25519_public_key.clone(),
    };

    let created = seal_upload_after_confirmation(
        HUB_ORIGIN,
        SecretBundleSealUploadInput {
            mode: SealUploadMode::Create,
            bundle_id: Some(BUNDLE_ID.to_string()),
            expected_revision: None,
            current_key_epoch: None,
            scope_type: PairingScopeType::Profile,
            scope_id: SCOPE_ID.to_string(),
            entries: vec![SecretBundleEntry {
                name: "OPENAI_API_KEY".to_string(),
                kind: "api_key".to_string(),
                value: "sk-ipc-e2ee-secret".to_string(),
            }],
            recipients: vec![SealRecipientInput {
                recipient_device_id: recipient.device_id().to_string(),
                recipient_key_epoch: 1,
                recipient_x25519_public_key: recipient.public_bundle().x25519_public_key.clone(),
                key_fingerprint: None,
            }],
        },
        |_| true,
        || Ok(sender),
        &mut http,
    )
    .unwrap();
    assert_eq!(created.revision, 1);
    assert_eq!(created.key_epoch, 1);
    assert_eq!(created.recipient_count, 1);
    let created_json = serde_json::to_string(&created).unwrap();
    for forbidden in ["sk-ipc-e2ee-secret", "manifestSignature", "wrappedCek", "cek"] {
        assert!(!created_json.contains(forbidden));
    }

    // Default keys_only = true returns redacted summary without secret values
    let (sender2, recipient2) = sample_identities();
    let summary_only = fetch_unseal_after_confirmation(
        HUB_ORIGIN,
        SecretBundleFetchUnsealInput {
            bundle_id: BUNDLE_ID.to_string(),
            revision: None,
            scope_type: Some(PairingScopeType::Profile),
            scope_id: Some(SCOPE_ID.to_string()),
            sender_key_fingerprint: Some(sender_fp.clone()),
            keys_only: None,
        },
        |_| true,
        || Ok(recipient2),
        &mut http,
    )
    .unwrap();
    assert!(summary_only.keys_only);
    assert!(summary_only.entries.is_none());
    assert_eq!(summary_only.entry_summaries.len(), 1);
    assert_eq!(summary_only.entry_summaries[0].name, "OPENAI_API_KEY");
    assert_eq!(
        summary_only.entry_summaries[0].value_length,
        "sk-ipc-e2ee-secret".len()
    );
    assert!(
        !serde_json::to_string(&summary_only)
            .unwrap()
            .contains("sk-ipc-e2ee-secret")
    );

    // Scope mismatch fails closed before returning decrypted entries
    let (_, recipient_mismatch) = sample_identities();
    let scope_err = fetch_unseal_after_confirmation(
        HUB_ORIGIN,
        SecretBundleFetchUnsealInput {
            bundle_id: BUNDLE_ID.to_string(),
            revision: Some(1),
            scope_type: Some(PairingScopeType::Host),
            scope_id: Some(SCOPE_ID.to_string()),
            sender_key_fingerprint: None,
            keys_only: Some(false),
        },
        |_| true,
        || Ok(recipient_mismatch),
        &mut http,
    )
    .err()
    .unwrap();
    assert_eq!(scope_err.code, "secret_bundle_scope_mismatch");

    // Explicit keys_only = false returns decrypted entry
    let (_, recipient3) = sample_identities();
    let full = fetch_unseal_after_confirmation(
        HUB_ORIGIN,
        SecretBundleFetchUnsealInput {
            bundle_id: BUNDLE_ID.to_string(),
            revision: Some(1),
            scope_type: Some(PairingScopeType::Profile),
            scope_id: Some(SCOPE_ID.to_string()),
            sender_key_fingerprint: Some(sender_fp),
            keys_only: Some(false),
        },
        |_| true,
        || Ok(recipient3),
        &mut http,
    )
    .unwrap();
    assert!(!full.keys_only);
    assert_eq!(full.entries.as_ref().unwrap()[0].value, "sk-ipc-e2ee-secret");

    // Rekey increments revision & keyEpoch
    let rekeyed = seal_upload_after_confirmation(
        HUB_ORIGIN,
        SecretBundleSealUploadInput {
            mode: SealUploadMode::Rekey,
            bundle_id: Some(BUNDLE_ID.to_string()),
            expected_revision: Some(1),
            current_key_epoch: Some(1),
            scope_type: PairingScopeType::Profile,
            scope_id: SCOPE_ID.to_string(),
            entries: vec![SecretBundleEntry {
                name: "OPENAI_API_KEY".to_string(),
                kind: "api_key".to_string(),
                value: "sk-rotated-key".to_string(),
            }],
            recipients: vec![SealRecipientInput {
                recipient_device_id: recipient.device_id().to_string(),
                recipient_key_epoch: 1,
                recipient_x25519_public_key: recipient.public_bundle().x25519_public_key.clone(),
                key_fingerprint: None,
            }],
        },
        |_| true,
        || Ok(sender2),
        &mut http,
    )
    .unwrap();
    assert_eq!(rekeyed.revision, 2);
    assert_eq!(rekeyed.key_epoch, 2);
    assert_eq!(http.rekey_calls, 1);
}

#[test]
fn permissions_isolate_secret_bundle_commands_to_loopback_device_identity_only() {
    let perms = include_str!("../permissions/device-identity.toml");
    assert!(perms.contains("\"secret_bundle_seal_upload\""));
    assert!(perms.contains("\"secret_bundle_fetch_unseal\""));

    let default_cap = include_str!("../capabilities/default.json");
    let remote_cap = include_str!("../capabilities/gateway-remote.json");
    for cap in [default_cap, remote_cap] {
        assert!(!cap.contains("allow-device-identity"));
        assert!(!cap.contains("secret_bundle_"));
    }

    let device_cap: Value =
        serde_json::from_str(include_str!("../capabilities/device-identity.json")).unwrap();
    assert_eq!(device_cap["local"], json!(false));
    assert_eq!(
        device_cap["remote"]["urls"],
        json!(["http://127.0.0.1:8060/*"])
    );
}
