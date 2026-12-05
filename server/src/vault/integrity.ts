import crypto from "node:crypto";
import { VAULT_MAX_BYTES, VaultError, type VaultPayload } from "./types.js";

const MAX_JSON_DEPTH = 32;
export const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const FORBIDDEN_PROTO_KEYS = new Set<string>(["__proto__", "constructor", "prototype"]);

const SENSITIVE_KEY_EXACT = new Set<string>([
  "password",
  "passwd",
  "passphrase",
  "passwordhash",
  "secret",
  "secretkey",
  "secretbundle",
  "secretbundles",
  "apikey",
  "privatekey",
  "sshprivatekey",
  "sshkey",
  "sshkeypath",
  "cookie",
  "cookies",
  "sessioncookie",
  "sessiontoken",
  "accesstoken",
  "refreshtoken",
  "authtoken",
  "idtoken",
  "bearertoken",
  "apitoken",
  "csrftoken",
  "token",
  "tokenhash",
  "authorization",
  "credential",
  "credentials",
  "pem",
  "clientsecret",
  "accesskey",
  "accesskeyid",
  "secretaccesskey",
  "env",
  "envvars",
  "chsession",
  "chcsrf",
]);

const SENSITIVE_KEY_SUBSTRING_RE =
  /(?:password|passwd|passphrase|secret|apikey|privatekey|sshkey|cookie|credential|authorization)/i;
const SENSITIVE_TOKEN_KEY_RE =
  /(?:^token$|tokenhash$|(?:access|refresh|auth|session|bearer|api|csrf|agent|service|oauth|bot|pat)token$)/i;

const PEM_PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i;
const SESSION_COOKIE_RE = /(?:^|[;\s])(?:ch_session|ch_csrf)=/i;
const URL_EMBEDDED_CREDS_RE = /^(?:https?|wss?):\/\/[^/\s@]+:[^/\s@]+@/i;
const LIVE_SECRET_PREFIX_RE =
  /\b(?:sk-ant-[A-Za-z0-9_-]{16,}|sk-proj-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,})\b/;

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function canonicalJsonStringify(value: unknown, depth = 0): string {
  if (depth > MAX_JSON_DEPTH) {
    throw new VaultError(400, "invalid_schema", "Vault JSON nesting exceeds maximum allowed depth");
  }
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new VaultError(400, "invalid_schema", "Vault JSON contains non-finite numbers");
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const items = value.map((item) =>
      item === undefined ? "null" : canonicalJsonStringify(item, depth + 1),
    );
    return `[${items.join(",")}]`;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    const pairs: string[] = [];
    for (const key of keys) {
      const entry = record[key];
      if (entry === undefined) continue;
      pairs.push(`${JSON.stringify(key)}:${canonicalJsonStringify(entry, depth + 1)}`);
    }
    return `{${pairs.join(",")}}`;
  }
  throw new VaultError(400, "invalid_schema", "Vault JSON contains an unsupported value type");
}

export function computePayloadSha256(payload: VaultPayload): string {
  return crypto.createHash("sha256").update(canonicalJsonStringify(payload), "utf8").digest("hex");
}

export function verifyPayloadSha256(payload: VaultPayload, expectedHex: unknown): boolean {
  if (typeof expectedHex !== "string" || !SHA256_HEX_RE.test(expectedHex)) {
    return false;
  }
  const actual = computePayloadSha256(payload);
  return crypto.timingSafeEqual(
    Buffer.from(actual, "hex"),
    Buffer.from(expectedHex.toLowerCase(), "hex"),
  );
}

export function isSensitiveKeyName(rawKey: string): boolean {
  const normalized = rawKey.replace(/[-_.\s]/g, "").toLowerCase();
  if (!normalized) return false;
  if (SENSITIVE_KEY_EXACT.has(normalized)) return true;
  if (SENSITIVE_KEY_SUBSTRING_RE.test(normalized)) return true;
  if (SENSITIVE_TOKEN_KEY_RE.test(normalized)) return true;
  return false;
}

export function hasSensitiveStringValue(value: string): boolean {
  return (
    PEM_PRIVATE_KEY_RE.test(value) ||
    SESSION_COOKIE_RE.test(value) ||
    URL_EMBEDDED_CREDS_RE.test(value) ||
    LIVE_SECRET_PREFIX_RE.test(value)
  );
}

export function findSensitiveDataPath(
  value: unknown,
  currentPath = "$",
  depth = 0,
): { path: string; reason: "sensitive_key" | "sensitive_value" | "forbidden_key" } | null {
  if (depth > MAX_JSON_DEPTH) {
    throw new VaultError(400, "invalid_schema", "Vault JSON nesting exceeds maximum allowed depth");
  }
  if (typeof value === "string") {
    return hasSensitiveStringValue(value)
      ? { path: currentPath, reason: "sensitive_value" }
      : null;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const found = findSensitiveDataPath(value[i], `${currentPath}[${i}]`, depth + 1);
      if (found) return found;
    }
    return null;
  }
  if (value && typeof value === "object") {
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      const childPath = `${currentPath}.${key}`;
      if (FORBIDDEN_PROTO_KEYS.has(key)) {
        return { path: childPath, reason: "forbidden_key" };
      }
      if (isSensitiveKeyName(key)) {
        return { path: childPath, reason: "sensitive_key" };
      }
      const found = findSensitiveDataPath(entry, childPath, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

export function assertNoSensitiveData(value: unknown): void {
  const found = findSensitiveDataPath(value);
  if (!found) return;
  const detail =
    found.reason === "sensitive_value"
      ? `Sensitive credential material is not permitted at ${found.path}`
      : `Sensitive or forbidden field is not permitted at ${found.path}`;
  throw new VaultError(400, "sensitive_data_rejected", detail, { path: found.path });
}

export function assertVaultByteLimit(raw: unknown): void {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(raw);
  } catch {
    throw new VaultError(400, "invalid_schema", "Vault bundle must be valid JSON");
  }
  if (serialized === undefined) {
    throw new VaultError(400, "invalid_schema", "Vault bundle must be a JSON object");
  }
  if (Buffer.byteLength(serialized, "utf8") > VAULT_MAX_BYTES) {
    throw new VaultError(
      413,
      "payload_too_large",
      `Vault bundle exceeds maximum size of ${VAULT_MAX_BYTES} bytes (2 MiB)`,
    );
  }
}
