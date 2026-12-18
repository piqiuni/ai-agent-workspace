import crypto from "node:crypto";
import { loadSecret } from "../env.js";
import { ImageStudioError } from "./types.js";

const HKDF_SALT = Buffer.from("sovrel:image-studio:salt:v1", "utf8");
const HKDF_INFO = Buffer.from("sovrel-image-studio-key-v1", "utf8");
const KEY_LENGTH = 32;
const IV_LENGTH = 12;
const TAG_LENGTH = 16;
const ENVELOPE_PREFIX = "v1";

function deriveKey(masterSecret: Buffer): Buffer {
  const derived = crypto.hkdfSync("sha256", masterSecret, HKDF_SALT, HKDF_INFO, KEY_LENGTH);
  return Buffer.from(derived);
}

/**
 * Encrypts an Image Studio provider API key at rest using AES-256-GCM
 * with a key derived via HKDF-SHA256 from the Gateway master secret.
 */
export function encryptImageStudioApiKey(
  plaintext: string,
  masterSecret: Buffer = loadSecret(),
): string {
  const trimmed = plaintext.trim();
  if (!trimmed) {
    throw new ImageStudioError(400, "invalid_api_key", "API key cannot be empty");
  }
  const key = deriveKey(masterSecret);
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(trimmed, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [
    ENVELOPE_PREFIX,
    iv.toString("base64url"),
    tag.toString("base64url"),
    ciphertext.toString("base64url"),
  ].join(".");
}

/**
 * Decrypts a stored Image Studio API key envelope. Fails closed if malformed
 * or tampered with so corrupted ciphertext is never sent upstream.
 */
export function decryptImageStudioApiKey(
  envelope: string | null | undefined,
  masterSecret: Buffer = loadSecret(),
): string {
  if (!envelope) return "";
  const parts = envelope.split(".");
  if (parts.length !== 4 || parts[0] !== ENVELOPE_PREFIX) {
    throw new ImageStudioError(
      500,
      "api_key_decrypt_failed",
      "Stored API key envelope is invalid; please re-enter the API key",
    );
  }
  try {
    const iv = Buffer.from(parts[1]!, "base64url");
    const tag = Buffer.from(parts[2]!, "base64url");
    const ciphertext = Buffer.from(parts[3]!, "base64url");
    if (iv.byteLength !== IV_LENGTH || tag.byteLength !== TAG_LENGTH) {
      throw new Error("Invalid envelope dimensions");
    }
    const key = deriveKey(masterSecret);
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return plaintext.toString("utf8");
  } catch {
    throw new ImageStudioError(
      500,
      "api_key_decrypt_failed",
      "Stored API key could not be decrypted; please re-enter the API key",
    );
  }
}

/** Returns a short redacted hint (last 4 chars) without exposing the key. */
export function apiKeyHintOf(plaintext: string): string | null {
  const trimmed = plaintext.trim();
  if (!trimmed) return null;
  if (trimmed.length <= 6) return "••••";
  return `••••${trimmed.slice(-4)}`;
}

/** Strips known secret material from error text before logging or returning. */
export function redactSecret(text: string, secret?: string | null): string {
  let out = String(text ?? "");
  const needle = secret?.trim();
  if (needle && needle.length >= 4) {
    out = out.split(needle).join("[REDACTED]");
  }
  return out
    .replace(/Bearer\s+[A-Za-z0-9._\-+=]+/gi, "Bearer [REDACTED]")
    .replace(/(x-goog-api-key["']?\s*[:=]\s*["']?)[A-Za-z0-9._\-+=]+/gi, "$1[REDACTED]")
    .replace(/((?:^|[\s?&])(?:key|api_key|token)=)[^&\s"']+/gi, "$1[REDACTED]");
}
