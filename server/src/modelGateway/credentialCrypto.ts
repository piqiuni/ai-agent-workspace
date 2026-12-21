import crypto from "node:crypto";
import { ModelGatewayError } from "./errors.js";

const HKDF_SALT = Buffer.from("sovrel:model-gateway:salt:v1", "utf8");
const HKDF_INFO = Buffer.from("sovrel-direct-model-credential-v1", "utf8");
const AAD_DOMAIN = Buffer.from("sovrel/model-gateway/credential-aad/v1\0", "utf8");
const ALGORITHM_ID = "HKDF-SHA256-AES-256-GCM";
const KEY_LENGTH = 32;
const IV_LENGTH = 12;
const TAG_LENGTH = 16;
const ENVELOPE_VERSION = "v1";
const MAX_CREDENTIAL_BYTES = 4_096;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

export interface ModelCredentialBinding {
  userId: string;
  endpointId: string;
  credentialRevision: number;
}

function unavailable(): never {
  throw new ModelGatewayError(
    503,
    "credential_unavailable",
    "Model credential storage is unavailable",
  );
}

function corrupt(): never {
  throw new ModelGatewayError(
    500,
    "credential_corrupt",
    "Stored model credential is corrupt; re-enter the credential",
  );
}

function u64be(value: number): Buffer {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new ModelGatewayError(400, "invalid_credential", "Invalid credential revision");
  }
  const result = Buffer.alloc(8);
  result.writeBigUInt64BE(BigInt(value), 0);
  return result;
}

function aadField(id: number, value: Buffer): Buffer {
  if (!Number.isInteger(id) || id < 1 || id > 255) corrupt();
  if (value.byteLength > 0xffff_ffff) corrupt();
  const header = Buffer.alloc(5);
  header[0] = id;
  header.writeUInt32BE(value.byteLength, 1);
  return Buffer.concat([header, value]);
}

/**
 * ADR 0016-style length-prefixed big-endian framing with a fixed model-gateway
 * domain and the four fields required by ADR 0040.
 */
export function buildModelCredentialAad(binding: ModelCredentialBinding): Buffer {
  const userId = Buffer.from(binding.userId, "utf8");
  const endpointId = Buffer.from(binding.endpointId, "utf8");
  if (
    !binding.userId ||
    !binding.endpointId ||
    userId.byteLength > 256 ||
    endpointId.byteLength > 256 ||
    CONTROL_CHAR_RE.test(binding.userId) ||
    CONTROL_CHAR_RE.test(binding.endpointId)
  ) {
    throw new ModelGatewayError(400, "invalid_request", "Invalid credential binding");
  }
  const fieldCount = Buffer.alloc(4);
  fieldCount.writeUInt32BE(4, 0);
  return Buffer.concat([
    AAD_DOMAIN,
    fieldCount,
    aadField(1, userId),
    aadField(2, endpointId),
    aadField(3, u64be(binding.credentialRevision)),
    aadField(4, Buffer.from(ALGORITHM_ID, "utf8")),
  ]);
}

export function deriveModelCredentialKey(masterSecret: Buffer): Buffer {
  if (!Buffer.isBuffer(masterSecret) || masterSecret.byteLength < 32) unavailable();
  try {
    return Buffer.from(
      crypto.hkdfSync("sha256", masterSecret, HKDF_SALT, HKDF_INFO, KEY_LENGTH),
    );
  } catch {
    unavailable();
  }
}

export function normalizeModelCredential(plaintext: string): {
  bytes: Buffer;
  hint: string;
} {
  if (typeof plaintext !== "string") {
    throw new ModelGatewayError(400, "invalid_credential", "Credential must be text");
  }
  const normalized = plaintext.trim();
  if (!normalized || CONTROL_CHAR_RE.test(normalized)) {
    throw new ModelGatewayError(400, "invalid_credential", "Credential is invalid");
  }
  const bytes = Buffer.from(normalized, "utf8");
  if (bytes.byteLength > MAX_CREDENTIAL_BYTES) {
    bytes.fill(0);
    throw new ModelGatewayError(400, "invalid_credential", "Credential is too large");
  }
  return {
    bytes,
    hint: normalized.length <= 6 ? "••••" : `••••${normalized.slice(-4)}`,
  };
}

/** Encrypts an already-normalized credential buffer. The caller retains ownership. */
export function encryptModelCredential(
  credentialBytes: Buffer,
  binding: ModelCredentialBinding,
  masterSecret: Buffer,
): string {
  if (
    !Buffer.isBuffer(credentialBytes) ||
    credentialBytes.byteLength < 1 ||
    credentialBytes.byteLength > MAX_CREDENTIAL_BYTES
  ) {
    throw new ModelGatewayError(400, "invalid_credential", "Credential is invalid");
  }
  const aad = buildModelCredentialAad(binding);
  const key = deriveModelCredentialKey(masterSecret);
  const nonce = crypto.randomBytes(IV_LENGTH);
  try {
    const cipher = crypto.createCipheriv("aes-256-gcm", key, nonce, {
      authTagLength: TAG_LENGTH,
    });
    cipher.setAAD(aad, { plaintextLength: credentialBytes.byteLength });
    const ciphertext = Buffer.concat([cipher.update(credentialBytes), cipher.final()]);
    const tag = cipher.getAuthTag();
    return [
      ENVELOPE_VERSION,
      nonce.toString("base64url"),
      tag.toString("base64url"),
      ciphertext.toString("base64url"),
    ].join(".");
  } finally {
    key.fill(0);
  }
}

function decodeCanonicalBase64Url(value: string): Buffer {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) corrupt();
  const decoded = Buffer.from(value, "base64url");
  if (decoded.toString("base64url") !== value) corrupt();
  return decoded;
}

/** Returns a temporary plaintext buffer. Callers must zero it in a finally block. */
export function decryptModelCredential(
  envelope: string,
  binding: ModelCredentialBinding,
  masterSecret: Buffer,
): Buffer {
  if (typeof envelope !== "string") corrupt();
  const parts = envelope.split(".");
  if (parts.length !== 4 || parts[0] !== ENVELOPE_VERSION) corrupt();
  const nonce = decodeCanonicalBase64Url(parts[1]!);
  const tag = decodeCanonicalBase64Url(parts[2]!);
  const ciphertext = decodeCanonicalBase64Url(parts[3]!);
  if (
    nonce.byteLength !== IV_LENGTH ||
    tag.byteLength !== TAG_LENGTH ||
    ciphertext.byteLength < 1 ||
    ciphertext.byteLength > MAX_CREDENTIAL_BYTES
  ) {
    corrupt();
  }
  const aad = buildModelCredentialAad(binding);
  const key = deriveModelCredentialKey(masterSecret);
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, nonce, {
      authTagLength: TAG_LENGTH,
    });
    decipher.setAAD(aad, { plaintextLength: ciphertext.byteLength });
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    corrupt();
  } finally {
    key.fill(0);
  }
}

export function withDecryptedModelCredential<T>(
  envelope: string,
  binding: ModelCredentialBinding,
  masterSecret: Buffer,
  operation: (credentialBytes: Buffer) => T,
): T {
  const plaintext = decryptModelCredential(envelope, binding, masterSecret);
  try {
    return operation(plaintext);
  } finally {
    plaintext.fill(0);
  }
}
