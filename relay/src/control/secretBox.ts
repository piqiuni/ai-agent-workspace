import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { EncryptedSecret } from "./types.js";

export class SecretBoxError extends Error {
  constructor() {
    super("encrypted secret could not be opened");
    this.name = "SecretBoxError";
  }
}

function decodeBase64Url(value: string, field: string): Buffer {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new SecretBoxError();
  const decoded = Buffer.from(value, "base64url");
  if (decoded.toString("base64url") !== value) {
    throw new SecretBoxError();
  }
  return decoded;
}

/**
 * AES-256-GCM storage envelope for small provider tokens. The associated data
 * binds ciphertext to its account/device/route record so records cannot be
 * swapped between tenants.
 */
export class SecretBox {
  readonly #key: Buffer;

  constructor(key: Uint8Array) {
    const copied = Buffer.from(key);
    if (copied.byteLength !== 32) {
      throw new RangeError("secret box key must contain exactly 32 bytes");
    }
    this.#key = copied;
  }

  encrypt(plaintext: string, associatedData: string): EncryptedSecret {
    const iv = randomBytes(12);
    try {
      const cipher = createCipheriv("aes-256-gcm", this.#key, iv, { authTagLength: 16 });
      cipher.setAAD(Buffer.from(associatedData, "utf8"));
      const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
      return Object.freeze({
        iv: iv.toString("base64url"),
        ciphertext: ciphertext.toString("base64url"),
        tag: cipher.getAuthTag().toString("base64url"),
      });
    } catch {
      throw new SecretBoxError();
    }
  }

  decrypt(secret: EncryptedSecret, associatedData: string): string {
    try {
      const iv = decodeBase64Url(secret.iv, "iv");
      const ciphertext = decodeBase64Url(secret.ciphertext, "ciphertext");
      const tag = decodeBase64Url(secret.tag, "tag");
      if (iv.byteLength !== 12 || tag.byteLength !== 16 || ciphertext.byteLength > 8192) {
        throw new SecretBoxError();
      }
      const decipher = createDecipheriv("aes-256-gcm", this.#key, iv, { authTagLength: 16 });
      decipher.setAAD(Buffer.from(associatedData, "utf8"));
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
    } catch {
      throw new SecretBoxError();
    }
  }
}

export function validateEncryptedSecret(value: unknown): value is EncryptedSecret {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).length !== 3) return false;
  if (
    typeof record.iv !== "string" ||
    typeof record.ciphertext !== "string" ||
    typeof record.tag !== "string"
  ) {
    return false;
  }
  try {
    const iv = decodeBase64Url(record.iv, "iv");
    const ciphertext = decodeBase64Url(record.ciphertext, "ciphertext");
    const tag = decodeBase64Url(record.tag, "tag");
    return iv.byteLength === 12 && tag.byteLength === 16 && ciphertext.byteLength <= 8192;
  } catch {
    return false;
  }
}
