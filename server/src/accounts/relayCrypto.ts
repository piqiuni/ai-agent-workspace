import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { loadSecret } from "../env.js";
import { parseJsonStripBom } from "../jsonBom.js";
import { atomicWritePrivateFile } from "./agyAccounts.js";
import { ProviderAccountError } from "./types.js";

export type RelaySecretKeyRole = "api_key" | "management_token";

export interface RelaySecretBinding {
  ownerScope: string;
  accountId: string;
  keyRole: RelaySecretKeyRole;
  credentialRevision: number;
}

export interface RelaySecretFileV2 {
  version: 2;
  ownerScope: string;
  keyRole: RelaySecretKeyRole;
  revision: number;
  apiKeyEnc: string;
}

export interface AgyRelayActiveRecord {
  enabled: boolean;
  stationId: string | null;
  label: string;
  baseUrl: string;
  apiKey: string;
  defaultModel: string | null;
  updatedAt: number;
  revision: number;
}

export interface RelayCryptoOptions {
  masterSecret?: Buffer;
}

export const AGY_RELAY_OWNER_SCOPE = "local-owner";
export const AGY_RELAY_ACCOUNT_ID = "agy-relay-active";

const HKDF_SALT = Buffer.from("sovrel:provider-accounts:salt:v1", "utf8");
const HKDF_INFO = Buffer.from("sovrel-provider-account-secret-v1", "utf8");
const AAD_DOMAIN = Buffer.from("sovrel/provider-accounts/secret-aad/v1\0", "utf8");
const ALGORITHM_ID = "HKDF-SHA256-AES-256-GCM";
const KEY_LENGTH = 32;
const IV_LENGTH = 12;
const TAG_LENGTH = 16;
const ENVELOPE_VERSION = "v1";
const MAX_SECRET_BYTES = 4_096;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

function unavailable(): never {
  throw new ProviderAccountError(
    503,
    "credential_unavailable",
    "Provider account credential storage is unavailable",
  );
}

function corrupt(detail = "Stored provider credential is corrupt; re-enter the API key"): never {
  throw new ProviderAccountError(500, "credential_corrupt", detail);
}

function resolveMasterSecret(opts: RelayCryptoOptions = {}): Buffer {
  try {
    const secret = opts.masterSecret ?? loadSecret();
    if (!Buffer.isBuffer(secret) || secret.byteLength < 32) unavailable();
    return secret;
  } catch (error) {
    if (error instanceof ProviderAccountError) throw error;
    unavailable();
  }
}

function u64be(value: number): Buffer {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new ProviderAccountError(400, "invalid_credential", "Invalid credential revision");
  }
  const out = Buffer.alloc(8);
  out.writeBigUInt64BE(BigInt(value), 0);
  return out;
}

function aadField(id: number, value: Buffer): Buffer {
  const header = Buffer.alloc(5);
  header[0] = id;
  header.writeUInt32BE(value.byteLength, 1);
  return Buffer.concat([header, value]);
}

function assertBindingText(value: string, label: string): Buffer {
  if (!value || CONTROL_CHAR_RE.test(value)) {
    throw new ProviderAccountError(400, "invalid_credential_binding", `Invalid ${label}`);
  }
  const buf = Buffer.from(value, "utf8");
  if (buf.byteLength > 256) {
    throw new ProviderAccountError(400, "invalid_credential_binding", `${label} is too long`);
  }
  return buf;
}

export function buildRelaySecretAad(binding: RelaySecretBinding): Buffer {
  const ownerScope = assertBindingText(binding.ownerScope, "ownerScope");
  const accountId = assertBindingText(binding.accountId, "accountId");
  if (binding.keyRole !== "api_key" && binding.keyRole !== "management_token") {
    throw new ProviderAccountError(400, "invalid_credential_binding", "Invalid keyRole");
  }
  const fieldCount = Buffer.alloc(4);
  fieldCount.writeUInt32BE(5, 0);
  return Buffer.concat([
    AAD_DOMAIN,
    fieldCount,
    aadField(1, ownerScope),
    aadField(2, accountId),
    aadField(3, Buffer.from(binding.keyRole, "utf8")),
    aadField(4, u64be(binding.credentialRevision)),
    aadField(5, Buffer.from(ALGORITHM_ID, "utf8")),
  ]);
}

export function deriveRelaySecretKey(masterSecret: Buffer): Buffer {
  if (!Buffer.isBuffer(masterSecret) || masterSecret.byteLength < 32) unavailable();
  try {
    return Buffer.from(
      crypto.hkdfSync("sha256", masterSecret, HKDF_SALT, HKDF_INFO, KEY_LENGTH),
    );
  } catch {
    unavailable();
  }
}

export function encryptRelaySecret(
  plaintextBytes: Buffer,
  binding: RelaySecretBinding,
  masterSecret: Buffer,
): string {
  if (
    !Buffer.isBuffer(plaintextBytes) ||
    plaintextBytes.byteLength < 1 ||
    plaintextBytes.byteLength > MAX_SECRET_BYTES
  ) {
    throw new ProviderAccountError(400, "invalid_api_key", "Please provide a valid relay API key");
  }
  const aad = buildRelaySecretAad(binding);
  const key = deriveRelaySecretKey(masterSecret);
  const nonce = crypto.randomBytes(IV_LENGTH);
  try {
    const cipher = crypto.createCipheriv("aes-256-gcm", key, nonce, {
      authTagLength: TAG_LENGTH,
    });
    cipher.setAAD(aad, { plaintextLength: plaintextBytes.byteLength });
    const ciphertext = Buffer.concat([cipher.update(plaintextBytes), cipher.final()]);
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
  if (!value || !/^[A-Za-z0-9_-]+$/.test(value)) corrupt();
  const decoded = Buffer.from(value, "base64url");
  if (decoded.toString("base64url") !== value) corrupt();
  return decoded;
}

/** Decrypts a v1 envelope into a temporary buffer; callers must zero it in `finally`. */
export function decryptRelaySecret(
  envelope: string,
  binding: RelaySecretBinding,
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
    ciphertext.byteLength > MAX_SECRET_BYTES
  ) {
    corrupt();
  }
  const aad = buildRelaySecretAad(binding);
  const key = deriveRelaySecretKey(masterSecret);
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

export function withDecryptedRelaySecret<T>(
  envelope: string,
  binding: RelaySecretBinding,
  masterSecret: Buffer,
  operation: (secretBytes: Buffer) => T,
): T {
  const plaintext = decryptRelaySecret(envelope, binding, masterSecret);
  try {
    return operation(plaintext);
  } finally {
    plaintext.fill(0);
  }
}

function readRawJsonRecord(filePath: string): Record<string, unknown> | null {
  if (!fs.existsSync(filePath)) return null;
  let parsed: unknown;
  try {
    parsed = parseJsonStripBom(fs.readFileSync(filePath, "utf8"));
  } catch {
    corrupt();
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) corrupt();
  return parsed as Record<string, unknown>;
}

export function writeRelaySecretFileV2(
  secretPath: string,
  apiKey: string,
  binding: RelaySecretBinding,
  opts: RelayCryptoOptions = {},
): RelaySecretFileV2 {
  const masterSecret = resolveMasterSecret(opts);
  const trimmed = apiKey.trim();
  const plaintext = Buffer.from(trimmed, "utf8");
  let apiKeyEnc: string;
  try {
    apiKeyEnc = encryptRelaySecret(plaintext, binding, masterSecret);
  } finally {
    plaintext.fill(0);
  }
  const record: RelaySecretFileV2 = {
    version: 2,
    ownerScope: binding.ownerScope,
    keyRole: binding.keyRole,
    revision: binding.credentialRevision,
    apiKeyEnc,
  };
  fs.mkdirSync(path.dirname(secretPath), { recursive: true, mode: 0o700 });
  atomicWritePrivateFile(secretPath, JSON.stringify(record, null, 2), 0o600);
  return record;
}

export function readRelaySecretFileWithMigration(
  secretPath: string,
  expectedBinding: RelaySecretBinding,
  opts: RelayCryptoOptions = {},
): { apiKey: string; revision: number; migrated: boolean } | null {
  const raw = readRawJsonRecord(secretPath);
  if (!raw) return null;

  const hasEncryptedField = Object.prototype.hasOwnProperty.call(raw, "apiKeyEnc");
  if (raw.version === 2 || hasEncryptedField) {
    if (typeof raw.apiKeyEnc !== "string") corrupt();
    if (typeof raw.ownerScope === "string" && raw.ownerScope !== expectedBinding.ownerScope) {
      corrupt();
    }
    if (typeof raw.keyRole === "string" && raw.keyRole !== expectedBinding.keyRole) {
      corrupt();
    }
    if (
      typeof raw.revision === "number" &&
      raw.revision !== expectedBinding.credentialRevision
    ) {
      corrupt();
    }
    const masterSecret = resolveMasterSecret(opts);
    const apiKey = withDecryptedRelaySecret(raw.apiKeyEnc, expectedBinding, masterSecret, (buf) =>
      buf.toString("utf8").trim(),
    );
    if (!apiKey) corrupt();
    return { apiKey, revision: expectedBinding.credentialRevision, migrated: false };
  }

  // Legacy plaintext v1 file: migrate atomically to v2 stripping raw apiKey.
  const legacyKey = typeof raw.apiKey === "string" ? raw.apiKey.trim() : "";
  if (!legacyKey) return null;
  writeRelaySecretFileV2(secretPath, legacyKey, expectedBinding, opts);
  return {
    apiKey: legacyKey,
    revision: expectedBinding.credentialRevision,
    migrated: true,
  };
}

export function writeAgyRelayActiveV2(
  filePath: string,
  record: AgyRelayActiveRecord,
  opts: RelayCryptoOptions = {},
): void {
  const masterSecret = resolveMasterSecret(opts);
  const revision = Number.isSafeInteger(record.revision) && record.revision >= 1 ? record.revision : 1;
  const binding: RelaySecretBinding = {
    ownerScope: AGY_RELAY_OWNER_SCOPE,
    accountId: AGY_RELAY_ACCOUNT_ID,
    keyRole: "api_key",
    credentialRevision: revision,
  };
  let apiKeyEnc = "";
  const trimmed = record.apiKey.trim();
  if (trimmed) {
    const plaintext = Buffer.from(trimmed, "utf8");
    try {
      apiKeyEnc = encryptRelaySecret(plaintext, binding, masterSecret);
    } finally {
      plaintext.fill(0);
    }
  }
  const payload = {
    version: 2,
    enabled: record.enabled,
    stationId: record.stationId,
    label: record.label,
    baseUrl: record.baseUrl,
    defaultModel: record.defaultModel,
    updatedAt: record.updatedAt,
    ownerScope: AGY_RELAY_OWNER_SCOPE,
    keyRole: "api_key" as const,
    revision,
    ...(apiKeyEnc ? { apiKeyEnc } : {}),
  };
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  atomicWritePrivateFile(filePath, JSON.stringify(payload, null, 2), 0o600);
}

export function readAgyRelayActiveWithMigration(
  filePath: string,
  opts: RelayCryptoOptions = {},
): AgyRelayActiveRecord | null {
  if (!fs.existsSync(filePath)) return null;
  const raw = readRawJsonRecord(filePath);
  if (!raw || typeof raw.enabled !== "boolean") return null;

  const baseUrl = typeof raw.baseUrl === "string" ? raw.baseUrl.trim() : "";
  const stationId = typeof raw.stationId === "string" ? raw.stationId : null;
  const label = typeof raw.label === "string" ? raw.label : "";
  const defaultModel =
    typeof raw.defaultModel === "string" && raw.defaultModel.trim()
      ? raw.defaultModel.trim()
      : null;
  const updatedAt = Number(raw.updatedAt) || 0;
  const revision =
    typeof raw.revision === "number" && Number.isSafeInteger(raw.revision) && raw.revision >= 1
      ? raw.revision
      : 1;

  const hasEncryptedField = Object.prototype.hasOwnProperty.call(raw, "apiKeyEnc");
  if (raw.version === 2 || hasEncryptedField) {
    let apiKey = "";
    if (hasEncryptedField) {
      if (typeof raw.apiKeyEnc !== "string") corrupt();
      const binding: RelaySecretBinding = {
        ownerScope: AGY_RELAY_OWNER_SCOPE,
        accountId: AGY_RELAY_ACCOUNT_ID,
        keyRole: "api_key",
        credentialRevision: revision,
      };
      if (typeof raw.ownerScope === "string" && raw.ownerScope !== AGY_RELAY_OWNER_SCOPE) {
        corrupt();
      }
      const masterSecret = resolveMasterSecret(opts);
      apiKey = withDecryptedRelaySecret(raw.apiKeyEnc, binding, masterSecret, (buf) =>
        buf.toString("utf8").trim(),
      );
    }
    return {
      enabled: raw.enabled,
      stationId,
      label,
      baseUrl,
      apiKey,
      defaultModel,
      updatedAt,
      revision,
    };
  }

  // Legacy plaintext AGY active file -> migrate transparently to v2 stripping raw apiKey.
  const legacyKey = typeof raw.apiKey === "string" ? raw.apiKey.trim() : "";
  const migrated: AgyRelayActiveRecord = {
    enabled: raw.enabled,
    stationId,
    label,
    baseUrl,
    apiKey: legacyKey,
    defaultModel,
    updatedAt,
    revision: 1,
  };
  writeAgyRelayActiveV2(filePath, migrated, opts);
  return migrated;
}
