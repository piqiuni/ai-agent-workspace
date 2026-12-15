import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";

import {
  DEVICE_FINGERPRINT_DOMAIN,
  PAIRING_TRANSCRIPT_DOMAIN,
  buildPairingTranscript,
  buildProbeTranscript,
  canonicalPairingScopeJson,
  canonicalPublicBundleJson,
  deviceKeyFingerprint,
  normalizePairingScope,
  parseDevicePublicBundle,
  transcriptHash,
  verifyEd25519Signature,
  type DevicePublicBundle,
  type PairingScopeEntry,
} from "../src/deviceTranscript.js";

function u8(value: number): Buffer {
  const buffer = Buffer.alloc(1);
  buffer.writeUInt8(value, 0);
  return buffer;
}

function u32(value: number): Buffer {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32BE(value, 0);
  return buffer;
}

function u64(value: number): Buffer {
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64BE(BigInt(value), 0);
  return buffer;
}

function field(id: number, bytes: Buffer): Buffer {
  return Buffer.concat([u8(id), u32(bytes.length), bytes]);
}

function deviceBundle(): { bundle: DevicePublicBundle; privateKey: crypto.KeyObject } {
  const signing = crypto.generateKeyPairSync("ed25519");
  const signingJwk = signing.publicKey.export({ format: "jwk" }) as { x: string };
  return {
    privateKey: signing.privateKey,
    bundle: {
      version: "device-public-bundle-v1",
      deviceId: `dev:v1:${crypto.randomUUID()}`,
      ed25519PublicKey: signingJwk.x,
      x25519PublicKey: crypto.randomBytes(32).toString("base64url"),
      signingAlgorithm: "Ed25519",
      encryptionAlgorithm: "X25519",
      keyEpoch: 2,
      createdAt: 1_700_000_000_000,
    },
  };
}

test("device bundle canonicalization fixes field order and fingerprint bytes", () => {
  const { bundle } = deviceBundle();
  const parsed = parseDevicePublicBundle(bundle);
  assert.deepEqual(parsed, bundle);

  const canonical = JSON.stringify({
    version: bundle.version,
    deviceId: bundle.deviceId,
    ed25519PublicKey: bundle.ed25519PublicKey,
    x25519PublicKey: bundle.x25519PublicKey,
    signingAlgorithm: bundle.signingAlgorithm,
    encryptionAlgorithm: bundle.encryptionAlgorithm,
    keyEpoch: bundle.keyEpoch,
    createdAt: bundle.createdAt,
  });
  assert.equal(canonicalPublicBundleJson(bundle), canonical);
  assert.equal(
    deviceKeyFingerprint(bundle),
    crypto
      .createHash("sha256")
      .update(Buffer.from(DEVICE_FINGERPRINT_DOMAIN, "utf8"))
      .update(Buffer.from(canonical, "utf8"))
      .digest("hex"),
  );

  assert.equal(parseDevicePublicBundle({ ...bundle, version: "v2" }), null);
  assert.equal(parseDevicePublicBundle({ ...bundle, deviceId: "host.example" }), null);
  assert.equal(parseDevicePublicBundle({ ...bundle, ed25519PublicKey: "short" }), null);
});

test("pairing scope is explicit, sorted, deduplicated, and rejects implicit all", () => {
  const normalized = normalizePairingScope([
    { type: "profile", id: "profile-2" },
    { type: "host", id: "host-2" },
    { type: "host", id: "host-1" },
    { type: "host", id: "host-1" },
  ]);
  assert.deepEqual(normalized, [
    { type: "host", id: "host-1" },
    { type: "host", id: "host-2" },
    { type: "profile", id: "profile-2" },
  ]);
  assert.equal(
    canonicalPairingScopeJson(normalized!),
    '[{"type":"host","id":"host-1"},{"type":"host","id":"host-2"},{"type":"profile","id":"profile-2"}]',
  );

  for (const rejected of [
    [],
    [{ type: "global", id: "all" }],
    [{ type: "*", id: "x" }],
    [{ type: "host", id: "*" }],
    [{ type: "host", id: "secret_bundle" }],
    [{ type: "host", id: "has space" }],
    Array.from({ length: 101 }, (_, index) => ({ type: "host", id: `host-${index}` })),
  ]) {
    assert.equal(normalizePairingScope(rejected), null);
  }
});

test("pairing transcript v1 is byte-stable and hashes raw bytes", () => {
  const { bundle, privateKey } = deviceBundle();
  const codeHash = crypto.createHash("sha256").update("pairing-code").digest("hex");
  const scope: PairingScopeEntry[] = [
    { type: "profile", id: "profile-2" },
    { type: "host", id: "host-2" },
    { type: "host", id: "host-1" },
    { type: "host", id: "host-1" },
  ];
  const normalizedScope = normalizePairingScope(scope)!;
  const nonce = crypto.randomBytes(18).toString("base64url");
  const issuedAt = 1_700_000_123_456;

  const actual = buildPairingTranscript({
    intentCodeHash: codeHash,
    publicBundle: bundle,
    scope,
    nonce,
    issuedAt,
  });
  const expected = Buffer.concat([
    Buffer.from(PAIRING_TRANSCRIPT_DOMAIN, "utf8"),
    u32(8),
    field(1, Buffer.from("device-pairing-redeem", "utf8")),
    field(2, Buffer.from(codeHash, "utf8")),
    field(3, Buffer.from(bundle.deviceId, "utf8")),
    field(4, Buffer.from(deviceKeyFingerprint(bundle), "utf8")),
    field(5, Buffer.from(canonicalPublicBundleJson(bundle), "utf8")),
    field(6, Buffer.from(canonicalPairingScopeJson(normalizedScope), "utf8")),
    field(7, Buffer.from(nonce, "utf8")),
    field(8, u64(issuedAt)),
  ]);
  assert.deepEqual(actual, expected);
  assert.equal(transcriptHash(actual), crypto.createHash("sha256").update(expected).digest("hex"));

  const signature = crypto.sign(null, actual, privateKey).toString("base64url");
  assert.equal(verifyEd25519Signature(bundle.ed25519PublicKey, actual, signature), true);
  const tampered = Buffer.from(actual);
  tampered[tampered.length - 1] ^= 1;
  assert.equal(verifyEd25519Signature(bundle.ed25519PublicKey, tampered, signature), false);
  const tamperedSignature = Buffer.from(signature, "base64url");
  tamperedSignature[0] ^= 1;
  assert.equal(
    verifyEd25519Signature(bundle.ed25519PublicKey, actual, tamperedSignature.toString("base64url")),
    false,
  );
});

test("probe transcript uses its own domain, request id, and bundle", () => {
  const { bundle } = deviceBundle();
  const requestId = crypto.randomUUID();
  const nonce = crypto.randomBytes(18).toString("base64url");
  const issuedAt = 1_700_000_654_321;
  const actual = buildProbeTranscript({
    requestId,
    publicBundle: bundle,
    nonce,
    issuedAt,
  });
  const expected = Buffer.concat([
    Buffer.from("ai-agent-workspace/device-pairing-probe/v1\0", "utf8"),
    u32(7),
    field(1, Buffer.from("device-pairing-probe", "utf8")),
    field(2, Buffer.from(requestId, "utf8")),
    field(3, Buffer.from(bundle.deviceId, "utf8")),
    field(4, Buffer.from(deviceKeyFingerprint(bundle), "utf8")),
    field(5, Buffer.from(canonicalPublicBundleJson(bundle), "utf8")),
    field(6, Buffer.from(nonce, "utf8")),
    field(7, u64(issuedAt)),
  ]);
  assert.deepEqual(actual, expected);
});
