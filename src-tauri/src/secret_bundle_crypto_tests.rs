use super::*;

const VEC_BUNDLE_ID: &str = "sb:v1:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const VEC_SCOPE_ID: &str = "profile:v1:11111111-2222-4333-8444-555555555555";
const VEC_SENDER_ID: &str = "dev:v1:123e4567-e89b-42d3-a456-426614174000";
const VEC_RECIPIENT_ID: &str = "dev:v1:223e4567-e89b-42d3-a456-426614174001";
const VEC_PLAINTEXT: &str = r#"{"version":"secret-bundle-payload-v1","entries":[{"name":"OPENAI_API_KEY","kind":"api_key","value":"sk-test-vector-only-0000"}]}"#;

fn vec_sender() -> DeviceIdentity {
    DeviceIdentity::from_seed_for_test(
        [0x42; 32],
        VEC_SENDER_ID.to_string(),
        1,
        1_700_000_000_000,
    )
    .unwrap()
}

fn vec_recipient() -> DeviceIdentity {
    DeviceIdentity::from_seed_for_test(
        [0x53; 32],
        VEC_RECIPIENT_ID.to_string(),
        1,
        1_700_000_000_000,
    )
    .unwrap()
}

#[test]
fn adr_0024_golden_vectors_match_byte_for_byte() {
    let sender = vec_sender();
    let recipient = vec_recipient();

    assert_eq!(
        sender.public_bundle().ed25519_public_key,
        "P9vAeH--fbyCHzVHWi8e-R4UKqWx8VQnhrx_LS4T13Y"
    );
    assert_eq!(
        sender.public_bundle().x25519_public_key,
        "zKviKj1ogZN7nFOH5l2ct98yTGIcVfjRoDb8xmNRNjo"
    );
    assert_eq!(
        device_key_fingerprint(sender.public_bundle()).unwrap(),
        "f9662a93f2ce95b1b3489d4a52900a7ffa928bc9fb2ae57a5284e105dd3af602"
    );
    assert_eq!(
        recipient.public_bundle().ed25519_public_key,
        "I9K2UwB7BwtaFduMjdmPU1JxP0oIE64ninzSAaOxcFo"
    );
    assert_eq!(
        recipient.public_bundle().x25519_public_key,
        "y4xvBDGcX-Tgcfd3-106_5OIHx-KLSusCVFZ-L75Sn0"
    );
    assert_eq!(
        device_key_fingerprint(recipient.public_bundle()).unwrap(),
        "40214f548ea628c6282c6f34b5f8590c6e81e91dfa38eab0c98560166242c3cd"
    );

    // 1. sharedSecret & ephemeralPublicKey & kek
    let eph_sk = StaticSecret::from([0x99u8; 32]);
    let eph_pk = X25519PublicKey::from(&eph_sk).to_bytes();
    assert_eq!(
        base64url_encode(&eph_pk),
        "uhk4Ns_x9OhmwTlxXTBkCNJqdvdtY4o5r8EAEITSVBE"
    );
    let recipient_pk =
        decode_fixed_b64::<32>(&recipient.public_bundle().x25519_public_key).unwrap();
    let shared_from_sender = eph_sk.diffie_hellman(&X25519PublicKey::from(recipient_pk));
    assert!(shared_from_sender.was_contributory());
    assert_eq!(
        hex_lower(shared_from_sender.as_bytes()),
        "459f1a6ef334adc068c18344602e57d5a2e57b747d96f149448c807888dfd945"
    );
    let shared_from_recipient = recipient.x25519_shared_secret(&eph_pk).unwrap();
    assert_eq!(
        hex_lower(&*shared_from_recipient),
        "459f1a6ef334adc068c18344602e57d5a2e57b747d96f149448c807888dfd945"
    );

    let wrap_info = build_wrap_info(VEC_BUNDLE_ID, VEC_RECIPIENT_ID, 1, 1).unwrap();
    let kek =
        derive_wrap_kek(&shared_from_recipient, &eph_pk, &recipient_pk, &wrap_info).unwrap();
    assert_eq!(
        hex_lower(&*kek),
        "eaaad349f409a595672b761a577d668af447bda7f2b024084303636a9b5a24d0"
    );

    // 2. Payload AAD & Seal (all 7 golden hashes + detached ciphertexts/tags/signatures)
    let payload_aad =
        build_payload_aad(VEC_BUNDLE_ID, PairingScopeType::Profile, VEC_SCOPE_ID, 1, 1).unwrap();
    assert_eq!(payload_aad.len(), 185);
    assert_eq!(
        sha256_hex(&payload_aad),
        "b69bae766d72a237e0b74f3e704919baa0469d042e34acee77477e8bdacc19a5"
    );

    let target = SecretBundleRecipientTarget {
        recipient_device_id: VEC_RECIPIENT_ID.to_string(),
        recipient_key_epoch: 1,
        recipient_x25519_public_key: recipient.public_bundle().x25519_public_key.clone(),
    };
    let sealed = seal_secret_bundle_raw(
        &sender,
        VEC_BUNDLE_ID,
        PairingScopeType::Profile,
        VEC_SCOPE_ID,
        1,
        1,
        VEC_PLAINTEXT.as_bytes(),
        &[target],
        "nonce-sb-vector-0001",
        1_700_000_001_000,
        &[0x7a; 32],
        &[0x31; 12],
        |cek, bid, epoch, tgt| {
            wrap_cek_with_ephemeral(cek, bid, epoch, tgt, Zeroizing::new([0x99; 32]), &[0x44; 12])
        },
    )
    .unwrap();

    assert_eq!(sealed.payload_nonce, "MTExMTExMTExMTEx");
    assert_eq!(
        sealed.ciphertext,
        "zAL7aQG6zrP6ZC63A6lngzYFOa3-CHMTqBNe0e35HevK3TgpZn7xJxeUsve2KHQkCARFVnqK1pj6SjyHU_LWNrf9RnbBoSNX2KS2OGJtsJKvAdL7nMk4XJSOOY_oodGK8dLdShdCdBduyr1MVSqiZIzSrGifblNOojN_UbEwfHk"
    );
    assert_eq!(sealed.payload_auth_tag, "1-1Vd4lGt3PYB_QmPCjS_w");
    assert_eq!(
        sealed.aad_sha256,
        "b69bae766d72a237e0b74f3e704919baa0469d042e34acee77477e8bdacc19a5"
    );
    assert_eq!(
        sealed.ciphertext_sha256,
        "33703e3e3a2603b0af552f7f68d77e1253aacda90ce0e672b13de92e35c605b0"
    );
    assert_eq!(sealed.recipients.len(), 1);
    assert_eq!(
        sealed.recipients[0].ephemeral_public_key,
        "uhk4Ns_x9OhmwTlxXTBkCNJqdvdtY4o5r8EAEITSVBE"
    );
    assert_eq!(sealed.recipients[0].wrap_nonce, "RERERERERERERERE");
    assert_eq!(
        sealed.recipients[0].wrapped_cek,
        "5hHNdpgmdP8iB9ZfpGx5392h0nnUTUJi3cA2ZBSu374"
    );
    assert_eq!(
        sealed.recipients[0].wrap_auth_tag,
        "j7lxi8mtQmG-zpPEwoFKjA"
    );
    assert_eq!(
        sealed.recipients_digest,
        "bb5d7d270f63a88a9ab23341f469497616164b4c2d7ed2c69f177c962a39980c"
    );

    let manifest_bytes = build_manifest_transcript(&SecretBundleManifestInput {
        bundle_id: &sealed.bundle_id,
        sender_device_id: &sealed.sender_device_id,
        sender_key_fingerprint: &sealed.sender_key_fingerprint,
        scope_type: sealed.scope_type,
        scope_id: &sealed.scope_id,
        revision: sealed.revision,
        ciphertext_sha256: &sealed.ciphertext_sha256,
        aad_sha256: &sealed.aad_sha256,
        recipients_digest: &sealed.recipients_digest,
        nonce: &sealed.nonce,
        issued_at: sealed.issued_at,
    })
    .unwrap();
    assert_eq!(manifest_bytes.len(), 535);
    assert_eq!(
        sealed.manifest_transcript_hash,
        "56bc61ba2c889378b093dd20e8f3b0a4c145b0d7c558dbf0d1f50018be5dc1f0"
    );
    assert_eq!(
        sealed.manifest_signature,
        "1qa9GRvAkQGqZes1n709qPmitBEtk8rBsalFFR6jFr1PgUELLEFNTroWkK-o3VO0Z3K5yy5-TH2zVj2FFTidAA"
    );

    // 3. Fetch transcript & signature
    let fetch_bytes = build_fetch_transcript(&SecretBundleFetchInput {
        bundle_id: VEC_BUNDLE_ID,
        revision: 0,
        device_id: VEC_RECIPIENT_ID,
        nonce: "nonce-sb-fetch-0001",
        issued_at: 1_700_000_002_000,
    })
    .unwrap();
    assert_eq!(fetch_bytes.len(), 215);
    assert_eq!(
        sha256_hex(&fetch_bytes),
        "fac6831d7d59c3b27c8680f625d4165b93d1874e02f1924a2964efcc488fccdf"
    );
    assert_eq!(
        recipient.sign(&fetch_bytes).unwrap(),
        "LGPylEak5IPswYVsNguyJqMszy_I5r1L0jC45WkQfoaK1yLvrrQQJsfQJ-A2rXCveqPw1PH0sSis2sHQLthtDg"
    );

    // 4. Unseal golden vector back to exact plaintext
    let unsealed = unseal_secret_bundle(
        &recipient,
        &UnsealEnvelopeInput {
            bundle_id: &sealed.bundle_id,
            scope_type: sealed.scope_type,
            scope_id: &sealed.scope_id,
            key_epoch: sealed.key_epoch,
            revision: sealed.revision,
            sender_device_id: &sealed.sender_device_id,
            sender_key_fingerprint: &sealed.sender_key_fingerprint,
            sender_ed25519_public_key: &sender.public_bundle().ed25519_public_key,
            payload_nonce: &sealed.payload_nonce,
            ciphertext: &sealed.ciphertext,
            payload_auth_tag: &sealed.payload_auth_tag,
            aad_sha256: &sealed.aad_sha256,
            ciphertext_sha256: &sealed.ciphertext_sha256,
            recipients_digest: &sealed.recipients_digest,
            nonce: &sealed.nonce,
            issued_at: sealed.issued_at,
            manifest_signature: &sealed.manifest_signature,
            wrapped_key: &sealed.recipients[0],
        },
    )
    .unwrap();
    assert_eq!(unsealed.version, SECRET_BUNDLE_PAYLOAD_VERSION);
    assert_eq!(unsealed.entries.len(), 1);
    assert_eq!(unsealed.entries[0].name, "OPENAI_API_KEY");
    assert_eq!(unsealed.entries[0].value, "sk-test-vector-only-0000");
}

#[test]
fn seal_unseal_round_trip_and_tamper_rejection() {
    let sender = vec_sender();
    let recipient = vec_recipient();
    let other = DeviceIdentity::generate().unwrap();
    let bundle_id = generate_bundle_id().unwrap();
    assert!(valid_bundle_id(&bundle_id));

    let payload = SecretBundlePayloadV1 {
        version: SECRET_BUNDLE_PAYLOAD_VERSION.to_string(),
        entries: vec![SecretBundleEntry {
            name: "ANTHROPIC_API_KEY".to_string(),
            kind: "api_key".to_string(),
            value: "sk-ant-roundtrip-secret".to_string(),
        }],
    };
    let sealed = seal_secret_bundle(
        &sender,
        &bundle_id,
        PairingScopeType::Profile,
        VEC_SCOPE_ID,
        1,
        1,
        &payload,
        &[SecretBundleRecipientTarget {
            recipient_device_id: recipient.device_id().to_string(),
            recipient_key_epoch: recipient.public_bundle().key_epoch,
            recipient_x25519_public_key: recipient.public_bundle().x25519_public_key.clone(),
        }],
        "nonce-roundtrip-0001",
        1_700_000_100_000,
    )
    .unwrap();

    let try_unseal = |id: &DeviceIdentity,
                      ct: &str,
                      tag: &str,
                      scope_id: &str,
                      sig: &str,
                      wk: &SecretBundleWrappedKey| {
        unseal_secret_bundle(
            id,
            &UnsealEnvelopeInput {
                bundle_id: &sealed.bundle_id,
                scope_type: sealed.scope_type,
                scope_id,
                key_epoch: sealed.key_epoch,
                revision: sealed.revision,
                sender_device_id: &sealed.sender_device_id,
                sender_key_fingerprint: &sealed.sender_key_fingerprint,
                sender_ed25519_public_key: &sender.public_bundle().ed25519_public_key,
                payload_nonce: &sealed.payload_nonce,
                ciphertext: ct,
                payload_auth_tag: tag,
                aad_sha256: &sealed.aad_sha256,
                ciphertext_sha256: &sealed.ciphertext_sha256,
                recipients_digest: &sealed.recipients_digest,
                nonce: &sealed.nonce,
                issued_at: sealed.issued_at,
                manifest_signature: sig,
                wrapped_key: wk,
            },
        )
    };

    assert_eq!(
        try_unseal(
            &recipient,
            &sealed.ciphertext,
            &sealed.payload_auth_tag,
            &sealed.scope_id,
            &sealed.manifest_signature,
            &sealed.recipients[0]
        )
        .unwrap(),
        payload
    );

    // Tamper ciphertext -> digest mismatch
    let mut ct_bytes = base64url_decode_canonical(&sealed.ciphertext).unwrap();
    ct_bytes[0] ^= 0x01;
    assert_eq!(
        try_unseal(
            &recipient,
            &base64url_encode(&ct_bytes),
            &sealed.payload_auth_tag,
            &sealed.scope_id,
            &sealed.manifest_signature,
            &sealed.recipients[0]
        )
        .unwrap_err(),
        SecretBundleCryptoError::DigestMismatch
    );

    // Tamper payload auth tag -> digest mismatch
    let mut tag_bytes = base64url_decode_canonical(&sealed.payload_auth_tag).unwrap();
    tag_bytes[0] ^= 0x80;
    assert_eq!(
        try_unseal(
            &recipient,
            &sealed.ciphertext,
            &base64url_encode(&tag_bytes),
            &sealed.scope_id,
            &sealed.manifest_signature,
            &sealed.recipients[0]
        )
        .unwrap_err(),
        SecretBundleCryptoError::DigestMismatch
    );

    // Tamper AAD (scope_id) -> digest mismatch
    assert_eq!(
        try_unseal(
            &recipient,
            &sealed.ciphertext,
            &sealed.payload_auth_tag,
            "profile:v1:22222222-2222-4333-8444-555555555555",
            &sealed.manifest_signature,
            &sealed.recipients[0]
        )
        .unwrap_err(),
        SecretBundleCryptoError::DigestMismatch
    );

    // Tamper wrapped key tag -> AEAD unwrap fails
    let mut bad_wk = sealed.recipients[0].clone();
    let mut wtag = base64url_decode_canonical(&bad_wk.wrap_auth_tag).unwrap();
    wtag[0] ^= 0x01;
    bad_wk.wrap_auth_tag = base64url_encode(&wtag);
    assert_eq!(
        try_unseal(
            &recipient,
            &sealed.ciphertext,
            &sealed.payload_auth_tag,
            &sealed.scope_id,
            &sealed.manifest_signature,
            &bad_wk
        )
        .unwrap_err(),
        SecretBundleCryptoError::DecryptionFailed
    );

    // Wrong recipient identity -> RecipientMismatch
    assert_eq!(
        try_unseal(
            &other,
            &sealed.ciphertext,
            &sealed.payload_auth_tag,
            &sealed.scope_id,
            &sealed.manifest_signature,
            &sealed.recipients[0]
        )
        .unwrap_err(),
        SecretBundleCryptoError::RecipientMismatch
    );

    // Forged manifest signature -> SignatureInvalid
    let mut bad_sig = base64url_decode_canonical(&sealed.manifest_signature).unwrap();
    bad_sig[0] ^= 0x01;
    assert_eq!(
        try_unseal(
            &recipient,
            &sealed.ciphertext,
            &sealed.payload_auth_tag,
            &sealed.scope_id,
            &base64url_encode(&bad_sig),
            &sealed.recipients[0]
        )
        .unwrap_err(),
        SecretBundleCryptoError::SignatureInvalid
    );
}

#[test]
fn zero_public_key_and_duplicate_recipients_are_rejected() {
    let recipient = vec_recipient();
    assert_eq!(
        recipient.x25519_shared_secret(&[0u8; 32]).unwrap_err(),
        KeyAgreementError::NonContributoryPeerKey
    );

    let zero_target = SecretBundleRecipientTarget {
        recipient_device_id: VEC_RECIPIENT_ID.to_string(),
        recipient_key_epoch: 1,
        recipient_x25519_public_key: base64url_encode(&[0u8; 32]),
    };
    assert_eq!(
        wrap_cek_for_recipient(&[0x7a; 32], VEC_BUNDLE_ID, 1, &zero_target).unwrap_err(),
        SecretBundleCryptoError::NonContributorySharedSecret
    );

    let zero_wrapped = SecretBundleWrappedKey {
        recipient_device_id: VEC_RECIPIENT_ID.to_string(),
        recipient_key_epoch: 1,
        wrap_alg: SECRET_BUNDLE_WRAP_ALGORITHM.to_string(),
        ephemeral_public_key: base64url_encode(&[0u8; 32]),
        wrap_nonce: base64url_encode(&[0x44; 12]),
        wrapped_cek: base64url_encode(&[0x11; 32]),
        wrap_auth_tag: base64url_encode(&[0x22; 16]),
    };
    assert_eq!(
        unwrap_cek_for_recipient(&recipient, VEC_BUNDLE_ID, 1, &zero_wrapped).unwrap_err(),
        SecretBundleCryptoError::NonContributorySharedSecret
    );

    let sender = vec_sender();
    let valid_target = SecretBundleRecipientTarget {
        recipient_device_id: VEC_RECIPIENT_ID.to_string(),
        recipient_key_epoch: 1,
        recipient_x25519_public_key: recipient.public_bundle().x25519_public_key.clone(),
    };
    let payload = SecretBundlePayloadV1 {
        version: SECRET_BUNDLE_PAYLOAD_VERSION.to_string(),
        entries: vec![SecretBundleEntry {
            name: "K".to_string(),
            kind: "api_key".to_string(),
            value: "v".to_string(),
        }],
    };
    assert_eq!(
        seal_secret_bundle(
            &sender,
            VEC_BUNDLE_ID,
            PairingScopeType::Profile,
            VEC_SCOPE_ID,
            1,
            1,
            &payload,
            &[valid_target.clone(), valid_target],
            "nonce-dup-check-0001",
            1_700_000_001_000,
        )
        .unwrap_err(),
        SecretBundleCryptoError::DuplicateRecipient
    );
}

#[test]
fn debug_formatting_redacts_secret_values() {
    let entry = SecretBundleEntry {
        name: "OPENAI_API_KEY".to_string(),
        kind: "api_key".to_string(),
        value: "sk-super-secret-value".to_string(),
    };
    let rendered = format!("{entry:?}");
    assert!(rendered.contains("OPENAI_API_KEY"));
    assert!(rendered.contains("[REDACTED]"));
    assert!(!rendered.contains("sk-super-secret-value"));
}
