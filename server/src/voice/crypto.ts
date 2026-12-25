import crypto from "node:crypto";
import { loadSecret } from "../env.js";
import { VoiceError } from "./types.js";

const HKDF_SALT = Buffer.from("sovrel:voice:salt:v1", "utf8");
const HKDF_INFO = Buffer.from("sovrel-voice-api-key-v1", "utf8");
const KEY_LENGTH = 32;
const IV_LENGTH = 12;
const TAG_LENGTH = 16;
const ENVELOPE_PREFIX = "v1";
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

function deriveKey(masterSecret: Buffer): Buffer {
  const derived = crypto.hkdfSync("sha256", masterSecret, HKDF_SALT, HKDF_INFO, KEY_LENGTH);
  return Buffer.from(derived);
}

/**
 * Checks whether a string has the strict `v1.<iv>.<tag>.<ciphertext>` envelope
 * structure produced by `encryptVoiceApiKey`.
 */
export function isEncryptedVoiceApiKey(value: string | null | undefined): boolean {
  if (typeof value !== "string") return false;
  const parts = value.trim().split(".");
  if (parts.length !== 4 || parts[0] !== ENVELOPE_PREFIX) return false;
  if (!parts[1] || !parts[2] || !parts[3]) return false;
  if (!BASE64URL_RE.test(parts[1]) || !BASE64URL_RE.test(parts[2]) || !BASE64URL_RE.test(parts[3])) {
    return false;
  }
  const iv = Buffer.from(parts[1], "base64url");
  const tag = Buffer.from(parts[2], "base64url");
  return iv.byteLength === IV_LENGTH && tag.byteLength === TAG_LENGTH;
}

/**
 * Encrypts a Voice (STT or TTS) provider API key at rest using AES-256-GCM
 * with a key derived via HKDF-SHA256 from the Gateway master secret.
 */
export function encryptVoiceApiKey(
  plaintext: string,
  masterSecret: Buffer = loadSecret(),
): string {
  const trimmed = plaintext.trim();
  if (!trimmed) {
    throw new VoiceError(400, "invalid_api_key", "API key cannot be empty");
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
 * Decrypts a stored Voice API key envelope. Fails closed if malformed or
 * tampered with so corrupted ciphertext is never sent upstream.
 */
export function decryptVoiceApiKey(
  envelope: string | null | undefined,
  masterSecret: Buffer = loadSecret(),
): string {
  if (!envelope) return "";
  const trimmed = envelope.trim();
  if (!trimmed) return "";
  const parts = trimmed.split(".");
  if (parts.length !== 4 || parts[0] !== ENVELOPE_PREFIX) {
    throw new VoiceError(
      500,
      "api_key_decrypt_failed",
      "Stored voice API key envelope is invalid; please re-enter the API key",
    );
  }
  try {
    const iv = Buffer.from(parts[1]!, "base64url");
    const tag = Buffer.from(parts[2]!, "base64url");
    const ciphertext = Buffer.from(parts[3]!, "base64url");
    if (iv.byteLength !== IV_LENGTH || tag.byteLength !== TAG_LENGTH || ciphertext.byteLength === 0) {
      throw new Error("Invalid envelope dimensions");
    }
    const key = deriveKey(masterSecret);
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return plaintext.toString("utf8");
  } catch {
    throw new VoiceError(
      500,
      "api_key_decrypt_failed",
      "Stored voice API key could not be decrypted; please re-enter the API key",
    );
  }
}

export interface MigratedVoiceApiKey {
  plaintext: string;
  apiKeyEnc: string | null;
  apiKeyHint: string | null;
  migrated: boolean;
}

/**
 * Reads an encrypted voice API key envelope, seamlessly migrating any legacy
 * plaintext `apiKey` field into AES-256-GCM ciphertext. When `apiKeyEnc` is
 * present, tampered envelopes fail closed without falling back to plaintext.
 */
export function readVoiceApiKeyWithMigration(
  stored: { apiKeyEnc?: string | null; apiKey?: string | null },
  masterSecret: Buffer = loadSecret(),
): MigratedVoiceApiKey {
  const hasEnc = typeof stored.apiKeyEnc === "string" && stored.apiKeyEnc.trim().length > 0;
  const hasLegacyField = stored.apiKey !== undefined;
  const legacyRaw = typeof stored.apiKey === "string" ? stored.apiKey.trim() : "";

  if (hasEnc) {
    const enc = stored.apiKeyEnc!.trim();
    const plaintext = decryptVoiceApiKey(enc, masterSecret);
    return {
      plaintext,
      apiKeyEnc: enc,
      apiKeyHint: voiceApiKeyHintOf(plaintext),
      migrated: hasLegacyField,
    };
  }

  if (legacyRaw) {
    if (isEncryptedVoiceApiKey(legacyRaw)) {
      const plaintext = decryptVoiceApiKey(legacyRaw, masterSecret);
      return {
        plaintext,
        apiKeyEnc: legacyRaw,
        apiKeyHint: voiceApiKeyHintOf(plaintext),
        migrated: true,
      };
    }
    const apiKeyEnc = encryptVoiceApiKey(legacyRaw, masterSecret);
    return {
      plaintext: legacyRaw,
      apiKeyEnc,
      apiKeyHint: voiceApiKeyHintOf(legacyRaw),
      migrated: true,
    };
  }

  return {
    plaintext: "",
    apiKeyEnc: null,
    apiKeyHint: null,
    migrated: hasLegacyField,
  };
}

/** Returns a short redacted hint (last 4 chars) without exposing the key. */
export function voiceApiKeyHintOf(plaintext: string): string | null {
  const trimmed = plaintext.trim();
  if (!trimmed) return null;
  if (trimmed.length <= 6) return "••••";
  return `••••${trimmed.slice(-4)}`;
}

/** Strips known secret material from error text before logging or returning. */
export function redactVoiceSecret(text: string, secret?: string | null): string {
  let out = String(text ?? "");
  const needle = secret?.trim();
  if (needle && needle.length >= 4) {
    out = out.split(needle).join("[REDACTED]");
  }
  return out
    .replace(/Bearer\s+[A-Za-z0-9._\-+=]+/gi, "Bearer [REDACTED]")
    .replace(/(x-api-key["']?\s*[:=]\s*["']?)[A-Za-z0-9._\-+=]+/gi, "$1[REDACTED]")
    .replace(/((?:^|[\s?&])(?:key|api_key|token)=)[^&\s"']+/gi, "$1[REDACTED]");
}
