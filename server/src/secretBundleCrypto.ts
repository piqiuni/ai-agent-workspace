import crypto from "node:crypto";

import {
  deviceKeyFingerprint,
  verifyEd25519Signature,
  type DevicePublicBundle,
  type PairingScopeType,
} from "./deviceTranscript.js";

/**
 * ADR 0024 SecretBundle v1 binary framing, AEAD, X25519/HKDF wrap helpers,
 * canonical digests, and Ed25519 transcript verification.
 *
 * Every binary frame reuses the ADR 0016 big-endian length-prefixed encoding:
 *   utf8(domain) || u32BE(fieldCount) || repeated(u8(id) || u32BE(len) || bytes)
 * so Node (`node:crypto`) and Rust (`x25519-dalek`/`hkdf`/`aes-gcm`/`ed25519-dalek`)
 * match byte-for-byte.
 */

export const SECRET_BUNDLE_PAYLOAD_VERSION = "secret-bundle-payload-v1";
export const SECRET_BUNDLE_PAYLOAD_ALG = "AES-256-GCM";
export const SECRET_BUNDLE_WRAP_ALG = "X25519-HKDF-SHA256-AES-256-GCM";

export const SECRET_BUNDLE_PAYLOAD_AAD_DOMAIN = "ai-agent-workspace/secret-bundle-payload/v1\0";
export const SECRET_BUNDLE_WRAP_INFO_DOMAIN = "ai-agent-workspace/secret-bundle-wrap/v1\0";
export const SECRET_BUNDLE_WRAP_AAD_DOMAIN = "ai-agent-workspace/secret-bundle-wrap-aad/v1\0";
export const SECRET_BUNDLE_RECIPIENTS_DOMAIN = "ai-agent-workspace/secret-bundle-recipients/v1\0";
export const SECRET_BUNDLE_MANIFEST_DOMAIN = "ai-agent-workspace/secret-bundle-manifest/v1\0";
export const SECRET_BUNDLE_FETCH_DOMAIN = "ai-agent-workspace/secret-bundle-fetch/v1\0";
export const SECRET_BUNDLE_FETCH_KIND = "secret-bundle-fetch";

export const DEVICE_ED25519_SEED_INFO = "ai-agent-workspace/device-identity/ed25519-seed/v1\0";
export const DEVICE_X25519_STATIC_SECRET_INFO =
  "ai-agent-workspace/device-identity/x25519-static-secret/v1\0";

export const SECRET_BUNDLE_CEK_BYTES = 32;
export const SECRET_BUNDLE_KEK_BYTES = 32;
export const SECRET_BUNDLE_GCM_NONCE_BYTES = 12;
export const SECRET_BUNDLE_GCM_TAG_BYTES = 16;
export const SECRET_BUNDLE_X25519_KEY_BYTES = 32;
export const SECRET_BUNDLE_MAX_RECIPIENTS = 64;
export const SECRET_BUNDLE_MAX_PAYLOAD_BYTES = 262_144;
export const SECRET_BUNDLE_MAX_PAYLOAD_ENTRIES = 64;

export const SECRET_BUNDLE_ID_PATTERN =
  /^sb:v1:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const SECRET_BUNDLE_DEVICE_ID_PATTERN =
  /^dev:v1:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const SECRET_BUNDLE_OBJECT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
export const SECRET_BUNDLE_HEX64_PATTERN = /^[0-9a-f]{64}$/;
export const SECRET_BUNDLE_NONCE_PATTERN = /^[A-Za-z0-9._:-]{16,128}$/;

const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

// RFC 8410 ASN.1 DER prefixes for raw 32-byte Ed25519 / X25519 keys.
const X25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");
const X25519_SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

export interface SecretBundlePayloadAadInput {
  bundleId: string;
  scopeType: PairingScopeType;
  scopeId: string;
  keyEpoch: number;
  revision: number;
}

export interface SecretBundleWrapContext {
  bundleId: string;
  recipientDeviceId: string;
  keyEpoch: number;
  recipientKeyEpoch: number;
}

export interface SecretBundleRecipientWrap {
  recipientDeviceId: string;
  recipientKeyEpoch: number;
  wrapAlg: typeof SECRET_BUNDLE_WRAP_ALG;
  ephemeralPublicKey: string;
  wrapNonce: string;
  wrappedCek: string;
  wrapAuthTag: string;
}

export interface SecretBundleManifestTranscriptInput {
  bundleId: string;
  senderDeviceId: string;
  senderKeyFingerprint: string;
  scopeType: PairingScopeType;
  scopeId: string;
  revision: number;
  ciphertextSha256: string;
  aadSha256: string;
  recipientsDigest: string;
  nonce: string;
  issuedAt: number;
}

export interface SecretBundleFetchTranscriptInput {
  bundleId: string;
  revision: number;
  deviceId: string;
  nonce: string;
  issuedAt: number;
}

export interface SecretBundlePayloadEntry {
  name: string;
  kind: string;
  value: string;
}

export interface SecretBundlePayloadV1 {
  version: typeof SECRET_BUNDLE_PAYLOAD_VERSION;
  entries: SecretBundlePayloadEntry[];
}

export interface DerivedDeviceIdentityKeys {
  bundle: DevicePublicBundle;
  keyFingerprint: string;
  ed25519PrivateKey: crypto.KeyObject;
  x25519PrivateKey: crypto.KeyObject;
  x25519PublicKeyRaw: Buffer;
  ed25519PublicKeyRaw: Buffer;
}

export function isValidScopeType(value: unknown): value is PairingScopeType {
  return value === "profile" || value === "provider" || value === "host";
}

export function isValidBundleId(value: unknown): value is string {
  return typeof value === "string" && SECRET_BUNDLE_ID_PATTERN.test(value);
}

export function isValidDeviceId(value: unknown): value is string {
  return typeof value === "string" && SECRET_BUNDLE_DEVICE_ID_PATTERN.test(value);
}

export function isValidScopeId(value: unknown): value is string {
  if (typeof value !== "string" || !SECRET_BUNDLE_OBJECT_ID_PATTERN.test(value)) return false;
  const lowered = value.toLowerCase();
  return lowered !== "*" && lowered !== "global" && lowered !== "secret_bundle";
}

export function isValidHex64(value: unknown): value is string {
  return typeof value === "string" && SECRET_BUNDLE_HEX64_PATTERN.test(value);
}

export function isValidSecretBundleNonce(value: unknown): value is string {
  return typeof value === "string" && SECRET_BUNDLE_NONCE_PATTERN.test(value);
}

export function isSafePositiveInt(value: unknown, min = 1): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min;
}

export function encodeBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

/**
 * Decodes unpadded RFC 4648 §5 base64url and verifies canonical round-trip so
 * non-canonical trailing bits or padding are rejected.
 */
export function decodeCanonicalBase64Url(value: unknown, expectedBytes?: number): Buffer | null {
  if (typeof value !== "string" || value.length === 0 || !BASE64URL_PATTERN.test(value)) {
    return null;
  }
  const decoded = Buffer.from(value, "base64url");
  if (decoded.toString("base64url") !== value) return null;
  if (expectedBytes !== undefined && decoded.length !== expectedBytes) return null;
  return decoded;
}

export function sha256Hex(bytes: Uint8Array): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function u8(value: number): Buffer {
  const buf = Buffer.alloc(1);
  buf.writeUInt8(value, 0);
  return buf;
}

function u32BE(value: number): Buffer {
  if (!Number.isSafeInteger(value) || value < 0 || value > 0xffffffff) {
    throw new RangeError("u32BE value out of range");
  }
  const buf = Buffer.alloc(4);
  buf.writeUInt32BE(value, 0);
  return buf;
}

function u64BE(value: number): Buffer {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError("u64BE value out of range");
  }
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(value), 0);
  return buf;
}

function encodeField(id: number, bytes: Uint8Array): Buffer {
  return Buffer.concat([u8(id), u32BE(bytes.length), Buffer.from(bytes)]);
}

function encodeFrame(domain: string, fields: readonly Buffer[]): Buffer {
  return Buffer.concat([Buffer.from(domain, "utf8"), u32BE(fields.length), ...fields]);
}

function isAllZero(bytes: Uint8Array): boolean {
  let acc = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    acc |= bytes[i]!;
  }
  return acc === 0;
}

export function buildSecretBundlePayloadAad(input: SecretBundlePayloadAadInput): Buffer {
  if (!isValidBundleId(input.bundleId)) throw new Error("invalid bundleId");
  if (!isValidScopeType(input.scopeType)) throw new Error("invalid scopeType");
  if (!isValidScopeId(input.scopeId)) throw new Error("invalid scopeId");
  if (!isSafePositiveInt(input.keyEpoch, 1)) throw new Error("invalid keyEpoch");
  if (!isSafePositiveInt(input.revision, 1)) throw new Error("invalid revision");

  return encodeFrame(SECRET_BUNDLE_PAYLOAD_AAD_DOMAIN, [
    encodeField(1, Buffer.from(input.bundleId, "utf8")),
    encodeField(2, Buffer.from(input.scopeType, "utf8")),
    encodeField(3, Buffer.from(input.scopeId, "utf8")),
    encodeField(4, u64BE(input.keyEpoch)),
    encodeField(5, u64BE(input.revision)),
  ]);
}

export function computePayloadAadSha256(input: SecretBundlePayloadAadInput): string {
  return sha256Hex(buildSecretBundlePayloadAad(input));
}

export function computeCiphertextSha256(
  payloadNonce: Uint8Array,
  ciphertext: Uint8Array,
  payloadAuthTag: Uint8Array,
): string {
  if (payloadNonce.length !== SECRET_BUNDLE_GCM_NONCE_BYTES) {
    throw new Error("payloadNonce must be 12 bytes");
  }
  if (ciphertext.length < 1 || ciphertext.length > SECRET_BUNDLE_MAX_PAYLOAD_BYTES) {
    throw new Error("ciphertext length out of bounds");
  }
  if (payloadAuthTag.length !== SECRET_BUNDLE_GCM_TAG_BYTES) {
    throw new Error("payloadAuthTag must be 16 bytes");
  }
  return crypto
    .createHash("sha256")
    .update(payloadNonce)
    .update(ciphertext)
    .update(payloadAuthTag)
    .digest("hex");
}

function validateWrapContext(input: SecretBundleWrapContext): void {
  if (!isValidBundleId(input.bundleId)) throw new Error("invalid bundleId");
  if (!isValidDeviceId(input.recipientDeviceId)) throw new Error("invalid recipientDeviceId");
  if (!isSafePositiveInt(input.keyEpoch, 1)) throw new Error("invalid keyEpoch");
  if (!isSafePositiveInt(input.recipientKeyEpoch, 1)) throw new Error("invalid recipientKeyEpoch");
}

export function buildSecretBundleWrapInfo(input: SecretBundleWrapContext): Buffer {
  validateWrapContext(input);
  return encodeFrame(SECRET_BUNDLE_WRAP_INFO_DOMAIN, [
    encodeField(1, Buffer.from(input.bundleId, "utf8")),
    encodeField(2, Buffer.from(input.recipientDeviceId, "utf8")),
    encodeField(3, u64BE(input.keyEpoch)),
    encodeField(4, u64BE(input.recipientKeyEpoch)),
  ]);
}

export function buildSecretBundleWrapAad(input: SecretBundleWrapContext): Buffer {
  validateWrapContext(input);
  return encodeFrame(SECRET_BUNDLE_WRAP_AAD_DOMAIN, [
    encodeField(1, Buffer.from(input.bundleId, "utf8")),
    encodeField(2, Buffer.from(input.recipientDeviceId, "utf8")),
    encodeField(3, u64BE(input.keyEpoch)),
    encodeField(4, u64BE(input.recipientKeyEpoch)),
  ]);
}

export function x25519PrivateKeyFromRaw(raw32: Uint8Array): crypto.KeyObject {
  if (raw32.length !== SECRET_BUNDLE_X25519_KEY_BYTES) {
    throw new Error("X25519 private scalar must be 32 bytes");
  }
  return crypto.createPrivateKey({
    key: Buffer.concat([X25519_PKCS8_PREFIX, Buffer.from(raw32)]),
    format: "der",
    type: "pkcs8",
  });
}

export function x25519PublicKeyFromRaw(raw32: Uint8Array): crypto.KeyObject {
  if (raw32.length !== SECRET_BUNDLE_X25519_KEY_BYTES) {
    throw new Error("X25519 public key must be 32 bytes");
  }
  return crypto.createPublicKey({
    key: Buffer.concat([X25519_SPKI_PREFIX, Buffer.from(raw32)]),
    format: "der",
    type: "spki",
  });
}

export function x25519PublicKeyRawFromPrivate(privateKey: crypto.KeyObject): Buffer {
  const pub = crypto.createPublicKey(privateKey);
  const jwk = pub.export({ format: "jwk" }) as { x?: string };
  const raw = decodeCanonicalBase64Url(jwk.x, SECRET_BUNDLE_X25519_KEY_BYTES);
  if (!raw) throw new Error("failed to derive X25519 raw public key");
  return raw;
}

export function ed25519PrivateKeyFromSeed(seed32: Uint8Array): crypto.KeyObject {
  if (seed32.length !== 32) {
    throw new Error("Ed25519 seed must be 32 bytes");
  }
  return crypto.createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, Buffer.from(seed32)]),
    format: "der",
    type: "pkcs8",
  });
}

/**
 * Deterministic device identity derivation matching `src-tauri/src/device_identity.rs`.
 * Used for ADR 0024 golden test vectors and Node-side E2EE test harnesses.
 */
export function deriveDeviceIdentityFromSeed(input: {
  seed: Uint8Array;
  deviceId: string;
  keyEpoch: number;
  createdAt: number;
}): DerivedDeviceIdentityKeys {
  if (input.seed.length !== 32) throw new Error("device seed must be 32 bytes");
  if (!isValidDeviceId(input.deviceId)) throw new Error("invalid deviceId");
  if (!isSafePositiveInt(input.keyEpoch, 1)) throw new Error("invalid keyEpoch");
  if (!isSafePositiveInt(input.createdAt, 1)) throw new Error("invalid createdAt");

  const edSeed = Buffer.from(
    crypto.hkdfSync("sha256", input.seed, Buffer.alloc(0), DEVICE_ED25519_SEED_INFO, 32),
  );
  const xScalar = Buffer.from(
    crypto.hkdfSync("sha256", input.seed, Buffer.alloc(0), DEVICE_X25519_STATIC_SECRET_INFO, 32),
  );
  try {
    const ed25519PrivateKey = ed25519PrivateKeyFromSeed(edSeed);
    const edJwk = crypto.createPublicKey(ed25519PrivateKey).export({ format: "jwk" }) as {
      x: string;
    };
    const ed25519PublicKeyRaw = decodeCanonicalBase64Url(edJwk.x, 32);
    if (!ed25519PublicKeyRaw) throw new Error("failed to derive Ed25519 public key");

    const x25519PrivateKey = x25519PrivateKeyFromRaw(xScalar);
    const x25519PublicKeyRaw = x25519PublicKeyRawFromPrivate(x25519PrivateKey);

    const bundle: DevicePublicBundle = {
      version: "device-public-bundle-v1",
      deviceId: input.deviceId,
      ed25519PublicKey: encodeBase64Url(ed25519PublicKeyRaw),
      x25519PublicKey: encodeBase64Url(x25519PublicKeyRaw),
      signingAlgorithm: "Ed25519",
      encryptionAlgorithm: "X25519",
      keyEpoch: input.keyEpoch,
      createdAt: input.createdAt,
    };
    return {
      bundle,
      keyFingerprint: deviceKeyFingerprint(bundle),
      ed25519PrivateKey,
      x25519PrivateKey,
      x25519PublicKeyRaw,
      ed25519PublicKeyRaw,
    };
  } finally {
    edSeed.fill(0);
    xScalar.fill(0);
  }
}

export function computeX25519SharedSecret(
  privateKey: crypto.KeyObject,
  peerPublicKeyRaw: Uint8Array,
): Buffer {
  if (peerPublicKeyRaw.length !== SECRET_BUNDLE_X25519_KEY_BYTES) {
    throw new Error("peer X25519 public key must be 32 bytes");
  }
  if (isAllZero(peerPublicKeyRaw)) {
    throw new Error("non-contributory X25519 peer public key");
  }
  const peerKey = x25519PublicKeyFromRaw(peerPublicKeyRaw);
  let shared: Buffer;
  try {
    shared = crypto.diffieHellman({ privateKey, publicKey: peerKey });
  } catch {
    throw new Error("non-contributory X25519 shared secret");
  }
  if (shared.length !== 32 || isAllZero(shared)) {
    shared.fill(0);
    throw new Error("non-contributory X25519 shared secret");
  }
  return shared;
}

export function deriveWrapKek(input: {
  sharedSecret: Uint8Array;
  ephemeralPublicKey: Uint8Array;
  recipientX25519PublicKey: Uint8Array;
  bundleId: string;
  recipientDeviceId: string;
  keyEpoch: number;
  recipientKeyEpoch: number;
}): Buffer {
  if (input.sharedSecret.length !== 32 || isAllZero(input.sharedSecret)) {
    throw new Error("sharedSecret must be a 32-byte non-zero secret");
  }
  if (input.ephemeralPublicKey.length !== 32 || input.recipientX25519PublicKey.length !== 32) {
    throw new Error("X25519 public keys must be 32 bytes");
  }
  const salt = Buffer.concat([
    Buffer.from(input.ephemeralPublicKey),
    Buffer.from(input.recipientX25519PublicKey),
  ]);
  const info = buildSecretBundleWrapInfo({
    bundleId: input.bundleId,
    recipientDeviceId: input.recipientDeviceId,
    keyEpoch: input.keyEpoch,
    recipientKeyEpoch: input.recipientKeyEpoch,
  });
  return Buffer.from(
    crypto.hkdfSync("sha256", input.sharedSecret, salt, info, SECRET_BUNDLE_KEK_BYTES),
  );
}

export function sealSecretBundlePayload(input: {
  cek: Uint8Array;
  payloadNonce: Uint8Array;
  plaintext: Uint8Array;
  aadInput: SecretBundlePayloadAadInput;
}): {
  payloadAad: Buffer;
  aadSha256: string;
  ciphertext: Buffer;
  payloadAuthTag: Buffer;
  ciphertextSha256: string;
} {
  if (input.cek.length !== SECRET_BUNDLE_CEK_BYTES) {
    throw new Error("CEK must be 32 bytes");
  }
  if (input.payloadNonce.length !== SECRET_BUNDLE_GCM_NONCE_BYTES) {
    throw new Error("payloadNonce must be 12 bytes");
  }
  if (input.plaintext.length < 1 || input.plaintext.length > SECRET_BUNDLE_MAX_PAYLOAD_BYTES) {
    throw new Error("plaintext length out of bounds");
  }
  const payloadAad = buildSecretBundlePayloadAad(input.aadInput);
  const cipher = crypto.createCipheriv("aes-256-gcm", input.cek, input.payloadNonce);
  cipher.setAAD(payloadAad);
  const ciphertext = Buffer.concat([cipher.update(input.plaintext), cipher.final()]);
  const payloadAuthTag = cipher.getAuthTag();
  return {
    payloadAad,
    aadSha256: sha256Hex(payloadAad),
    ciphertext,
    payloadAuthTag,
    ciphertextSha256: computeCiphertextSha256(input.payloadNonce, ciphertext, payloadAuthTag),
  };
}

export function openSecretBundlePayload(input: {
  cek: Uint8Array;
  payloadNonce: Uint8Array;
  ciphertext: Uint8Array;
  payloadAuthTag: Uint8Array;
  aadInput: SecretBundlePayloadAadInput;
}): Buffer {
  if (input.cek.length !== SECRET_BUNDLE_CEK_BYTES) throw new Error("CEK must be 32 bytes");
  if (input.payloadNonce.length !== SECRET_BUNDLE_GCM_NONCE_BYTES) {
    throw new Error("payloadNonce must be 12 bytes");
  }
  if (input.payloadAuthTag.length !== SECRET_BUNDLE_GCM_TAG_BYTES) {
    throw new Error("payloadAuthTag must be 16 bytes");
  }
  const payloadAad = buildSecretBundlePayloadAad(input.aadInput);
  const decipher = crypto.createDecipheriv("aes-256-gcm", input.cek, input.payloadNonce);
  decipher.setAAD(payloadAad);
  decipher.setAuthTag(input.payloadAuthTag);
  return Buffer.concat([decipher.update(input.ciphertext), decipher.final()]);
}

export function wrapCekForRecipient(input: {
  cek: Uint8Array;
  recipientX25519PublicKey: string;
  bundleId: string;
  recipientDeviceId: string;
  keyEpoch: number;
  recipientKeyEpoch: number;
  ephemeralPrivateScalar?: Uint8Array;
  wrapNonce?: Uint8Array;
}): {
  recipient: SecretBundleRecipientWrap;
  sharedSecret: Buffer;
  kek: Buffer;
} {
  if (input.cek.length !== SECRET_BUNDLE_CEK_BYTES) throw new Error("CEK must be 32 bytes");
  const recipientPkRaw = decodeCanonicalBase64Url(
    input.recipientX25519PublicKey,
    SECRET_BUNDLE_X25519_KEY_BYTES,
  );
  if (!recipientPkRaw) throw new Error("invalid recipient X25519 public key");

  const ephScalar = input.ephemeralPrivateScalar
    ? Buffer.from(input.ephemeralPrivateScalar)
    : crypto.randomBytes(SECRET_BUNDLE_X25519_KEY_BYTES);
  const wrapNonce = input.wrapNonce
    ? Buffer.from(input.wrapNonce)
    : crypto.randomBytes(SECRET_BUNDLE_GCM_NONCE_BYTES);
  if (wrapNonce.length !== SECRET_BUNDLE_GCM_NONCE_BYTES) {
    throw new Error("wrapNonce must be 12 bytes");
  }

  try {
    const ephPrivate = x25519PrivateKeyFromRaw(ephScalar);
    const ephPublicRaw = x25519PublicKeyRawFromPrivate(ephPrivate);
    const sharedSecret = computeX25519SharedSecret(ephPrivate, recipientPkRaw);
    const kek = deriveWrapKek({
      sharedSecret,
      ephemeralPublicKey: ephPublicRaw,
      recipientX25519PublicKey: recipientPkRaw,
      bundleId: input.bundleId,
      recipientDeviceId: input.recipientDeviceId,
      keyEpoch: input.keyEpoch,
      recipientKeyEpoch: input.recipientKeyEpoch,
    });
    const wrapAad = buildSecretBundleWrapAad({
      bundleId: input.bundleId,
      recipientDeviceId: input.recipientDeviceId,
      keyEpoch: input.keyEpoch,
      recipientKeyEpoch: input.recipientKeyEpoch,
    });
    const cipher = crypto.createCipheriv("aes-256-gcm", kek, wrapNonce);
    cipher.setAAD(wrapAad);
    const wrappedCek = Buffer.concat([cipher.update(input.cek), cipher.final()]);
    const wrapAuthTag = cipher.getAuthTag();
    return {
      recipient: {
        recipientDeviceId: input.recipientDeviceId,
        recipientKeyEpoch: input.recipientKeyEpoch,
        wrapAlg: SECRET_BUNDLE_WRAP_ALG,
        ephemeralPublicKey: encodeBase64Url(ephPublicRaw),
        wrapNonce: encodeBase64Url(wrapNonce),
        wrappedCek: encodeBase64Url(wrappedCek),
        wrapAuthTag: encodeBase64Url(wrapAuthTag),
      },
      sharedSecret,
      kek,
    };
  } finally {
    ephScalar.fill(0);
  }
}

export function unwrapCekForRecipient(input: {
  recipientX25519PrivateKey: crypto.KeyObject;
  recipientX25519PublicKey: string;
  bundleId: string;
  keyEpoch: number;
  wrappedKey: SecretBundleRecipientWrap;
}): Buffer {
  const recipientPkRaw = decodeCanonicalBase64Url(
    input.recipientX25519PublicKey,
    SECRET_BUNDLE_X25519_KEY_BYTES,
  );
  const ephPkRaw = decodeCanonicalBase64Url(
    input.wrappedKey.ephemeralPublicKey,
    SECRET_BUNDLE_X25519_KEY_BYTES,
  );
  const wrapNonce = decodeCanonicalBase64Url(
    input.wrappedKey.wrapNonce,
    SECRET_BUNDLE_GCM_NONCE_BYTES,
  );
  const wrappedCek = decodeCanonicalBase64Url(
    input.wrappedKey.wrappedCek,
    SECRET_BUNDLE_CEK_BYTES,
  );
  const wrapAuthTag = decodeCanonicalBase64Url(
    input.wrappedKey.wrapAuthTag,
    SECRET_BUNDLE_GCM_TAG_BYTES,
  );
  if (!recipientPkRaw || !ephPkRaw || !wrapNonce || !wrappedCek || !wrapAuthTag) {
    throw new Error("invalid wrapped key encoding");
  }
  if (input.wrappedKey.wrapAlg !== SECRET_BUNDLE_WRAP_ALG) {
    throw new Error("unsupported wrap algorithm");
  }
  const sharedSecret = computeX25519SharedSecret(input.recipientX25519PrivateKey, ephPkRaw);
  const kek = deriveWrapKek({
    sharedSecret,
    ephemeralPublicKey: ephPkRaw,
    recipientX25519PublicKey: recipientPkRaw,
    bundleId: input.bundleId,
    recipientDeviceId: input.wrappedKey.recipientDeviceId,
    keyEpoch: input.keyEpoch,
    recipientKeyEpoch: input.wrappedKey.recipientKeyEpoch,
  });
  try {
    const wrapAad = buildSecretBundleWrapAad({
      bundleId: input.bundleId,
      recipientDeviceId: input.wrappedKey.recipientDeviceId,
      keyEpoch: input.keyEpoch,
      recipientKeyEpoch: input.wrappedKey.recipientKeyEpoch,
    });
    const decipher = crypto.createDecipheriv("aes-256-gcm", kek, wrapNonce);
    decipher.setAAD(wrapAad);
    decipher.setAuthTag(wrapAuthTag);
    const cek = Buffer.concat([decipher.update(wrappedCek), decipher.final()]);
    if (cek.length !== SECRET_BUNDLE_CEK_BYTES) throw new Error("unwrapped CEK has invalid length");
    return cek;
  } finally {
    sharedSecret.fill(0);
    kek.fill(0);
  }
}

export interface DecodedRecipientWrap {
  recipient: SecretBundleRecipientWrap;
  ephemeralPublicKeyRaw: Buffer;
  wrapNonceRaw: Buffer;
  wrappedCekRaw: Buffer;
  wrapAuthTagRaw: Buffer;
}

export function validateAndSortRecipients(
  recipients: readonly SecretBundleRecipientWrap[],
): DecodedRecipientWrap[] {
  if (recipients.length === 0 || recipients.length > SECRET_BUNDLE_MAX_RECIPIENTS) {
    throw new Error("recipients count must be between 1 and 64");
  }
  const seen = new Set<string>();
  const decoded: DecodedRecipientWrap[] = [];
  for (const item of recipients) {
    if (!isValidDeviceId(item.recipientDeviceId)) {
      throw new Error("invalid recipientDeviceId");
    }
    if (seen.has(item.recipientDeviceId)) {
      throw new Error("duplicate recipientDeviceId");
    }
    seen.add(item.recipientDeviceId);
    if (!isSafePositiveInt(item.recipientKeyEpoch, 1)) {
      throw new Error("invalid recipientKeyEpoch");
    }
    if (item.wrapAlg !== SECRET_BUNDLE_WRAP_ALG) {
      throw new Error("unsupported wrapAlg");
    }
    const ephemeralPublicKeyRaw = decodeCanonicalBase64Url(
      item.ephemeralPublicKey,
      SECRET_BUNDLE_X25519_KEY_BYTES,
    );
    const wrapNonceRaw = decodeCanonicalBase64Url(item.wrapNonce, SECRET_BUNDLE_GCM_NONCE_BYTES);
    const wrappedCekRaw = decodeCanonicalBase64Url(item.wrappedCek, SECRET_BUNDLE_CEK_BYTES);
    const wrapAuthTagRaw = decodeCanonicalBase64Url(item.wrapAuthTag, SECRET_BUNDLE_GCM_TAG_BYTES);
    if (!ephemeralPublicKeyRaw || !wrapNonceRaw || !wrappedCekRaw || !wrapAuthTagRaw) {
      throw new Error("malformed recipient wrap binary field");
    }
    if (isAllZero(ephemeralPublicKeyRaw)) {
      throw new Error("non-contributory zero ephemeralPublicKey");
    }
    decoded.push({
      recipient: item,
      ephemeralPublicKeyRaw,
      wrapNonceRaw,
      wrappedCekRaw,
      wrapAuthTagRaw,
    });
  }
  decoded.sort((left, right) => {
    if (left.recipient.recipientDeviceId < right.recipient.recipientDeviceId) return -1;
    if (left.recipient.recipientDeviceId > right.recipient.recipientDeviceId) return 1;
    return 0;
  });
  return decoded;
}

export function computeRecipientsDigest(recipients: readonly SecretBundleRecipientWrap[]): string {
  const sorted = validateAndSortRecipients(recipients);
  const parts: Buffer[] = [
    Buffer.from(SECRET_BUNDLE_RECIPIENTS_DOMAIN, "utf8"),
    u32BE(sorted.length),
  ];
  for (const item of sorted) {
    parts.push(
      u32BE(7),
      encodeField(1, Buffer.from(item.recipient.recipientDeviceId, "utf8")),
      encodeField(2, u64BE(item.recipient.recipientKeyEpoch)),
      encodeField(3, Buffer.from(SECRET_BUNDLE_WRAP_ALG, "utf8")),
      encodeField(4, item.ephemeralPublicKeyRaw),
      encodeField(5, item.wrapNonceRaw),
      encodeField(6, item.wrappedCekRaw),
      encodeField(7, item.wrapAuthTagRaw),
    );
  }
  return sha256Hex(Buffer.concat(parts));
}

export function buildSecretBundleManifestTranscript(
  input: SecretBundleManifestTranscriptInput,
): Buffer {
  if (!isValidBundleId(input.bundleId)) throw new Error("invalid bundleId");
  if (!isValidDeviceId(input.senderDeviceId)) throw new Error("invalid senderDeviceId");
  if (!isValidHex64(input.senderKeyFingerprint)) throw new Error("invalid senderKeyFingerprint");
  if (!isValidScopeType(input.scopeType)) throw new Error("invalid scopeType");
  if (!isValidScopeId(input.scopeId)) throw new Error("invalid scopeId");
  if (!isSafePositiveInt(input.revision, 1)) throw new Error("invalid revision");
  if (!isValidHex64(input.ciphertextSha256)) throw new Error("invalid ciphertextSha256");
  if (!isValidHex64(input.aadSha256)) throw new Error("invalid aadSha256");
  if (!isValidHex64(input.recipientsDigest)) throw new Error("invalid recipientsDigest");
  if (!isValidSecretBundleNonce(input.nonce)) throw new Error("invalid nonce");
  if (!isSafePositiveInt(input.issuedAt, 1)) throw new Error("invalid issuedAt");

  return encodeFrame(SECRET_BUNDLE_MANIFEST_DOMAIN, [
    encodeField(1, Buffer.from(input.bundleId, "utf8")),
    encodeField(2, Buffer.from(input.senderDeviceId, "utf8")),
    encodeField(3, Buffer.from(input.senderKeyFingerprint, "utf8")),
    encodeField(4, Buffer.from(input.scopeType, "utf8")),
    encodeField(5, Buffer.from(input.scopeId, "utf8")),
    encodeField(6, u64BE(input.revision)),
    encodeField(7, Buffer.from(input.ciphertextSha256, "utf8")),
    encodeField(8, Buffer.from(input.aadSha256, "utf8")),
    encodeField(9, Buffer.from(input.recipientsDigest, "utf8")),
    encodeField(10, Buffer.from(input.nonce, "utf8")),
    encodeField(11, u64BE(input.issuedAt)),
  ]);
}

export function verifySecretBundleManifestSignature(
  ed25519PublicKeyBase64Url: string,
  input: SecretBundleManifestTranscriptInput,
  signatureBase64Url: string,
): { ok: boolean; transcriptHash: string } {
  const transcript = buildSecretBundleManifestTranscript(input);
  return {
    ok: verifyEd25519Signature(ed25519PublicKeyBase64Url, transcript, signatureBase64Url),
    transcriptHash: sha256Hex(transcript),
  };
}

export function buildSecretBundleFetchTranscript(
  input: SecretBundleFetchTranscriptInput,
): Buffer {
  if (!isValidBundleId(input.bundleId)) throw new Error("invalid bundleId");
  if (!isSafePositiveInt(input.revision, 0)) throw new Error("invalid revision");
  if (!isValidDeviceId(input.deviceId)) throw new Error("invalid deviceId");
  if (!isValidSecretBundleNonce(input.nonce)) throw new Error("invalid nonce");
  if (!isSafePositiveInt(input.issuedAt, 1)) throw new Error("invalid issuedAt");

  return encodeFrame(SECRET_BUNDLE_FETCH_DOMAIN, [
    encodeField(1, Buffer.from(SECRET_BUNDLE_FETCH_KIND, "utf8")),
    encodeField(2, Buffer.from(input.bundleId, "utf8")),
    encodeField(3, u64BE(input.revision)),
    encodeField(4, Buffer.from(input.deviceId, "utf8")),
    encodeField(5, Buffer.from(input.nonce, "utf8")),
    encodeField(6, u64BE(input.issuedAt)),
  ]);
}

export function verifySecretBundleFetchSignature(
  ed25519PublicKeyBase64Url: string,
  input: SecretBundleFetchTranscriptInput,
  signatureBase64Url: string,
): { ok: boolean; transcriptHash: string } {
  const transcript = buildSecretBundleFetchTranscript(input);
  return {
    ok: verifyEd25519Signature(ed25519PublicKeyBase64Url, transcript, signatureBase64Url),
    transcriptHash: sha256Hex(transcript),
  };
}

export function signTranscriptWithEd25519(
  privateKey: crypto.KeyObject,
  transcript: Uint8Array,
): string {
  return crypto.sign(null, transcript, privateKey).toString("base64url");
}
