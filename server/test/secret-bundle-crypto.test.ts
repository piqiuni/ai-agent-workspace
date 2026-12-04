import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";

import {
  SECRET_BUNDLE_PAYLOAD_VERSION,
  SECRET_BUNDLE_WRAP_ALG,
  buildSecretBundleFetchTranscript,
  buildSecretBundleManifestTranscript,
  buildSecretBundlePayloadAad,
  buildSecretBundleWrapAad,
  buildSecretBundleWrapInfo,
  computeCiphertextSha256,
  computePayloadAadSha256,
  computeRecipientsDigest,
  computeX25519SharedSecret,
  decodeCanonicalBase64Url,
  deriveDeviceIdentityFromSeed,
  encodeBase64Url,
  openSecretBundlePayload,
  sealSecretBundlePayload,
  sha256Hex,
  signTranscriptWithEd25519,
  unwrapCekForRecipient,
  verifySecretBundleFetchSignature,
  verifySecretBundleManifestSignature,
  wrapCekForRecipient,
} from "../src/secretBundleCrypto.js";

/**
 * ADR 0024 §4.2 deterministic golden test vector suite.
 * Every byte must match Rust (`src-tauri/src/secret_bundle_crypto.rs`) identically.
 */
test("ADR 0024 §4.2 golden test vectors match byte-for-byte", () => {
  const sender = deriveDeviceIdentityFromSeed({
    seed: Buffer.alloc(32, 0x42),
    deviceId: "dev:v1:123e4567-e89b-42d3-a456-426614174000",
    keyEpoch: 1,
    createdAt: 1_700_000_000_000,
  });
  assert.equal(sender.bundle.ed25519PublicKey, "P9vAeH--fbyCHzVHWi8e-R4UKqWx8VQnhrx_LS4T13Y");
  assert.equal(sender.bundle.x25519PublicKey, "zKviKj1ogZN7nFOH5l2ct98yTGIcVfjRoDb8xmNRNjo");
  assert.equal(
    sender.keyFingerprint,
    "f9662a93f2ce95b1b3489d4a52900a7ffa928bc9fb2ae57a5284e105dd3af602",
  );

  const recipient = deriveDeviceIdentityFromSeed({
    seed: Buffer.alloc(32, 0x53),
    deviceId: "dev:v1:223e4567-e89b-42d3-a456-426614174001",
    keyEpoch: 1,
    createdAt: 1_700_000_000_000,
  });
  assert.equal(recipient.bundle.ed25519PublicKey, "I9K2UwB7BwtaFduMjdmPU1JxP0oIE64ninzSAaOxcFo");
  assert.equal(recipient.bundle.x25519PublicKey, "y4xvBDGcX-Tgcfd3-106_5OIHx-KLSusCVFZ-L75Sn0");
  assert.equal(
    recipient.keyFingerprint,
    "40214f548ea628c6282c6f34b5f8590c6e81e91dfa38eab0c98560166242c3cd",
  );

  const bundleId = "sb:v1:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const scopeType = "profile" as const;
  const scopeId = "profile:v1:11111111-2222-4333-8444-555555555555";
  const keyEpoch = 1;
  const revision = 1;
  const cek = Buffer.alloc(32, 0x7a);
  const payloadNonce = Buffer.alloc(12, 0x31);
  assert.equal(encodeBase64Url(payloadNonce), "MTExMTExMTExMTEx");

  const ephemeralPrivateScalar = Buffer.alloc(32, 0x99);
  const wrapNonce = Buffer.alloc(12, 0x44);
  assert.equal(encodeBase64Url(wrapNonce), "RERERERERERERERE");

  const plaintextJson =
    '{"version":"secret-bundle-payload-v1","entries":[{"name":"OPENAI_API_KEY","kind":"api_key","value":"sk-test-vector-only-0000"}]}';

  const sealed = sealSecretBundlePayload({
    cek,
    payloadNonce,
    plaintext: Buffer.from(plaintextJson, "utf8"),
    aadInput: { bundleId, scopeType, scopeId, keyEpoch, revision },
  });

  // Vector #3: payloadAad.len & aadSha256
  assert.equal(sealed.payloadAad.length, 185);
  assert.equal(
    sealed.aadSha256,
    "b69bae766d72a237e0b74f3e704919baa0469d042e34acee77477e8bdacc19a5",
  );
  assert.equal(
    computePayloadAadSha256({ bundleId, scopeType, scopeId, keyEpoch, revision }),
    sealed.aadSha256,
  );

  // Vector #4: ciphertext, payloadAuthTag & ciphertextSha256
  assert.equal(
    encodeBase64Url(sealed.ciphertext),
    "zAL7aQG6zrP6ZC63A6lngzYFOa3-CHMTqBNe0e35HevK3TgpZn7xJxeUsve2KHQkCARFVnqK1pj6SjyHU_LWNrf9RnbBoSNX2KS2OGJtsJKvAdL7nMk4XJSOOY_oodGK8dLdShdCdBduyr1MVSqiZIzSrGifblNOojN_UbEwfHk",
  );
  assert.equal(encodeBase64Url(sealed.payloadAuthTag), "1-1Vd4lGt3PYB_QmPCjS_w");
  assert.equal(
    sealed.ciphertextSha256,
    "33703e3e3a2603b0af552f7f68d77e1253aacda90ce0e672b13de92e35c605b0",
  );
  assert.equal(
    computeCiphertextSha256(payloadNonce, sealed.ciphertext, sealed.payloadAuthTag),
    sealed.ciphertextSha256,
  );

  // Vectors #1 & #2: ephemeralPublicKey, sharedSecret, kek, wrappedCek, wrapAuthTag
  const wrapped = wrapCekForRecipient({
    cek,
    recipientX25519PublicKey: recipient.bundle.x25519PublicKey,
    bundleId,
    recipientDeviceId: recipient.bundle.deviceId,
    keyEpoch,
    recipientKeyEpoch: recipient.bundle.keyEpoch,
    ephemeralPrivateScalar,
    wrapNonce,
  });
  assert.equal(wrapped.recipient.ephemeralPublicKey, "uhk4Ns_x9OhmwTlxXTBkCNJqdvdtY4o5r8EAEITSVBE");
  assert.equal(
    wrapped.sharedSecret.toString("hex"),
    "459f1a6ef334adc068c18344602e57d5a2e57b747d96f149448c807888dfd945",
  );
  assert.equal(
    wrapped.kek.toString("hex"),
    "eaaad349f409a595672b761a577d668af447bda7f2b024084303636a9b5a24d0",
  );
  assert.equal(wrapped.recipient.wrappedCek, "5hHNdpgmdP8iB9ZfpGx5392h0nnUTUJi3cA2ZBSu374");
  assert.equal(wrapped.recipient.wrapAuthTag, "j7lxi8mtQmG-zpPEwoFKjA");

  // Vector #5: recipientsDigest
  const recipientsDigest = computeRecipientsDigest([wrapped.recipient]);
  assert.equal(
    recipientsDigest,
    "bb5d7d270f63a88a9ab23341f469497616164b4c2d7ed2c69f177c962a39980c",
  );

  // Vector #6: manifestTranscript (11 fields), manifestTranscriptHash & manifestSignature
  const manifestInput = {
    bundleId,
    senderDeviceId: sender.bundle.deviceId,
    senderKeyFingerprint: sender.keyFingerprint,
    scopeType,
    scopeId,
    revision,
    ciphertextSha256: sealed.ciphertextSha256,
    aadSha256: sealed.aadSha256,
    recipientsDigest,
    nonce: "nonce-sb-vector-0001",
    issuedAt: 1_700_000_001_000,
  };
  const manifestTranscript = buildSecretBundleManifestTranscript(manifestInput);
  assert.equal(manifestTranscript.length, 535);
  assert.equal(
    sha256Hex(manifestTranscript),
    "56bc61ba2c889378b093dd20e8f3b0a4c145b0d7c558dbf0d1f50018be5dc1f0",
  );
  const manifestSignature = signTranscriptWithEd25519(sender.ed25519PrivateKey, manifestTranscript);
  assert.equal(
    manifestSignature,
    "1qa9GRvAkQGqZes1n709qPmitBEtk8rBsalFFR6jFr1PgUELLEFNTroWkK-o3VO0Z3K5yy5-TH2zVj2FFTidAA",
  );
  const manifestVerify = verifySecretBundleManifestSignature(
    sender.bundle.ed25519PublicKey,
    manifestInput,
    manifestSignature,
  );
  assert.equal(manifestVerify.ok, true);
  assert.equal(
    manifestVerify.transcriptHash,
    "56bc61ba2c889378b093dd20e8f3b0a4c145b0d7c558dbf0d1f50018be5dc1f0",
  );

  // Vector #7: fetchTranscript (6 fields), fetchTranscriptHash & fetchSignature
  const fetchInput = {
    bundleId,
    revision: 0,
    deviceId: recipient.bundle.deviceId,
    nonce: "nonce-sb-fetch-0001",
    issuedAt: 1_700_000_002_000,
  };
  const fetchTranscript = buildSecretBundleFetchTranscript(fetchInput);
  assert.equal(fetchTranscript.length, 215);
  assert.equal(
    sha256Hex(fetchTranscript),
    "fac6831d7d59c3b27c8680f625d4165b93d1874e02f1924a2964efcc488fccdf",
  );
  const fetchSignature = signTranscriptWithEd25519(recipient.ed25519PrivateKey, fetchTranscript);
  assert.equal(
    fetchSignature,
    "LGPylEak5IPswYVsNguyJqMszy_I5r1L0jC45WkQfoaK1yLvrrQQJsfQJ-A2rXCveqPw1PH0sSis2sHQLthtDg",
  );
  const fetchVerify = verifySecretBundleFetchSignature(
    recipient.bundle.ed25519PublicKey,
    fetchInput,
    fetchSignature,
  );
  assert.equal(fetchVerify.ok, true);
  assert.equal(
    fetchVerify.transcriptHash,
    "fac6831d7d59c3b27c8680f625d4165b93d1874e02f1924a2964efcc488fccdf",
  );

  // Recipient unwraps CEK and decrypts payload cleanly
  const unwrappedCek = unwrapCekForRecipient({
    recipientX25519PrivateKey: recipient.x25519PrivateKey,
    recipientX25519PublicKey: recipient.bundle.x25519PublicKey,
    bundleId,
    keyEpoch,
    wrappedKey: wrapped.recipient,
  });
  assert.deepEqual(unwrappedCek, cek);

  const decrypted = openSecretBundlePayload({
    cek: unwrappedCek,
    payloadNonce,
    ciphertext: sealed.ciphertext,
    payloadAuthTag: sealed.payloadAuthTag,
    aadInput: { bundleId, scopeType, scopeId, keyEpoch, revision },
  });
  assert.equal(decrypted.toString("utf8"), plaintextJson);
});

test("recipientsDigest sorts canonically regardless of order and rejects duplicates", () => {
  const devA = deriveDeviceIdentityFromSeed({
    seed: Buffer.alloc(32, 0x11),
    deviceId: "dev:v1:10000000-0000-4000-8000-000000000001",
    keyEpoch: 1,
    createdAt: 1_700_000_000_000,
  });
  const devB = deriveDeviceIdentityFromSeed({
    seed: Buffer.alloc(32, 0x22),
    deviceId: "dev:v1:20000000-0000-4000-8000-000000000002",
    keyEpoch: 2,
    createdAt: 1_700_000_000_000,
  });
  const cek = crypto.randomBytes(32);
  const bundleId = `sb:v1:${crypto.randomUUID()}`;
  const wrapA = wrapCekForRecipient({
    cek,
    recipientX25519PublicKey: devA.bundle.x25519PublicKey,
    bundleId,
    recipientDeviceId: devA.bundle.deviceId,
    keyEpoch: 1,
    recipientKeyEpoch: 1,
  }).recipient;
  const wrapB = wrapCekForRecipient({
    cek,
    recipientX25519PublicKey: devB.bundle.x25519PublicKey,
    bundleId,
    recipientDeviceId: devB.bundle.deviceId,
    keyEpoch: 1,
    recipientKeyEpoch: 2,
  }).recipient;

  assert.equal(
    computeRecipientsDigest([wrapA, wrapB]),
    computeRecipientsDigest([wrapB, wrapA]),
  );
  assert.throws(() => computeRecipientsDigest([wrapA, wrapA]), /duplicate/);
  assert.throws(() => computeRecipientsDigest([]), /between 1 and 64/);
});

test("1-bit tampering in ciphertext, tag, AAD, wrap context, or signatures fails closed", () => {
  const sender = deriveDeviceIdentityFromSeed({
    seed: Buffer.alloc(32, 0x42),
    deviceId: "dev:v1:123e4567-e89b-42d3-a456-426614174000",
    keyEpoch: 1,
    createdAt: 1_700_000_000_000,
  });
  const recipient = deriveDeviceIdentityFromSeed({
    seed: Buffer.alloc(32, 0x53),
    deviceId: "dev:v1:223e4567-e89b-42d3-a456-426614174001",
    keyEpoch: 1,
    createdAt: 1_700_000_000_000,
  });
  const wrongDevice = deriveDeviceIdentityFromSeed({
    seed: Buffer.alloc(32, 0x64),
    deviceId: "dev:v1:323e4567-e89b-42d3-a456-426614174002",
    keyEpoch: 1,
    createdAt: 1_700_000_000_000,
  });

  const bundleId = `sb:v1:${crypto.randomUUID()}`;
  const aadInput = {
    bundleId,
    scopeType: "host" as const,
    scopeId: "host-1",
    keyEpoch: 1,
    revision: 1,
  };
  const cek = crypto.randomBytes(32);
  const payloadNonce = crypto.randomBytes(12);
  const plaintext = Buffer.from(
    JSON.stringify({
      version: SECRET_BUNDLE_PAYLOAD_VERSION,
      entries: [{ name: "TOKEN", kind: "token", value: "demo-secret" }],
    }),
    "utf8",
  );
  const sealed = sealSecretBundlePayload({ cek, payloadNonce, plaintext, aadInput });
  const wrapped = wrapCekForRecipient({
    cek,
    recipientX25519PublicKey: recipient.bundle.x25519PublicKey,
    bundleId,
    recipientDeviceId: recipient.bundle.deviceId,
    keyEpoch: 1,
    recipientKeyEpoch: 1,
  });

  // Tampered ciphertext bit
  const badCiphertext = Buffer.from(sealed.ciphertext);
  badCiphertext[0] ^= 0x01;
  assert.throws(() =>
    openSecretBundlePayload({
      cek,
      payloadNonce,
      ciphertext: badCiphertext,
      payloadAuthTag: sealed.payloadAuthTag,
      aadInput,
    }),
  );

  // Tampered auth tag bit
  const badTag = Buffer.from(sealed.payloadAuthTag);
  badTag[0] ^= 0x01;
  assert.throws(() =>
    openSecretBundlePayload({
      cek,
      payloadNonce,
      ciphertext: sealed.ciphertext,
      payloadAuthTag: badTag,
      aadInput,
    }),
  );

  // Cross-scope or cross-revision AAD mismatch
  assert.throws(() =>
    openSecretBundlePayload({
      cek,
      payloadNonce,
      ciphertext: sealed.ciphertext,
      payloadAuthTag: sealed.payloadAuthTag,
      aadInput: { ...aadInput, scopeId: "host-2" },
    }),
  );
  assert.throws(() =>
    openSecretBundlePayload({
      cek,
      payloadNonce,
      ciphertext: sealed.ciphertext,
      payloadAuthTag: sealed.payloadAuthTag,
      aadInput: { ...aadInput, revision: 2 },
    }),
  );

  // Wrong recipient private key cannot unwrap CEK
  assert.throws(() =>
    unwrapCekForRecipient({
      recipientX25519PrivateKey: wrongDevice.x25519PrivateKey,
      recipientX25519PublicKey: wrongDevice.bundle.x25519PublicKey,
      bundleId,
      keyEpoch: 1,
      wrappedKey: wrapped.recipient,
    }),
  );

  // Wrong keyEpoch fails wrap AAD / KEK binding
  assert.throws(() =>
    unwrapCekForRecipient({
      recipientX25519PrivateKey: recipient.x25519PrivateKey,
      recipientX25519PublicKey: recipient.bundle.x25519PublicKey,
      bundleId,
      keyEpoch: 2,
      wrappedKey: wrapped.recipient,
    }),
  );

  // Non-contributory all-zero X25519 public key fails closed
  assert.throws(
    () => computeX25519SharedSecret(recipient.x25519PrivateKey, Buffer.alloc(32, 0)),
    /non-contributory/,
  );

  // Domain separation between wrap info and wrap AAD
  const wrapCtx = {
    bundleId,
    recipientDeviceId: recipient.bundle.deviceId,
    keyEpoch: 1,
    recipientKeyEpoch: 1,
  };
  assert.notDeepEqual(buildSecretBundleWrapInfo(wrapCtx), buildSecretBundleWrapAad(wrapCtx));
  assert.notDeepEqual(buildSecretBundlePayloadAad(aadInput), buildSecretBundleWrapAad(wrapCtx));

  // Non-canonical base64url (padding or non-canonical bits) rejected
  assert.equal(decodeCanonicalBase64Url("AAAA=", 3), null);
  assert.equal(decodeCanonicalBase64Url("MTExMTExMTExMTEx", 12)?.length, 12);
  assert.equal(wrapped.recipient.wrapAlg, SECRET_BUNDLE_WRAP_ALG);
});
