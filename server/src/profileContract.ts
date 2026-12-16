import crypto from "node:crypto";

import { PROVIDER_IDS, type ProviderId } from "./contracts.js";

/**
 * ADR 0015 & ADR 0024: ProfileV1 entity contract, four-tier fail-closed field
 * classification, and domain-separated canonical JSON SHA-256 digest.
 */

export const PROFILE_SCHEMA_VERSION = "profile-v1" as const;
export const PROFILE_ID_PREFIX = "profile:v1:";
export const PROFILE_ID_PATTERN =
  /^profile:v1:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const PROFILE_DIGEST_DOMAIN = "ai-agent-workspace/profile-v1-digest/v1\0";
export const PROFILE_DIGEST_PATTERN = /^[0-9a-f]{64}$/;

export const PROFILE_FIELD_CLASSIFICATIONS = [
  "syncable",
  "reference",
  "local-only",
  "authorization",
  "unknown",
] as const;
export type ProfileFieldClassification = (typeof PROFILE_FIELD_CLASSIFICATIONS)[number];

export const PROFILE_PERMISSIONS = ["readonly", "workspace", "full"] as const;
export type ProfilePermission = (typeof PROFILE_PERMISSIONS)[number];

export const PROFILE_CODEX_SSH_TRANSPORTS = ["proxy", "managed-websocket"] as const;
export type ProfileCodexSshTransport = (typeof PROFILE_CODEX_SSH_TRANSPORTS)[number];

export const PROFILE_MODES = ["default", "plan", "accept-edits", "auto"] as const;
export type ProfileMode = (typeof PROFILE_MODES)[number];

export const PROFILE_SECRET_REF_KINDS = ["keychain", "env", "file"] as const;
export type ProfileSecretRefKind = (typeof PROFILE_SECRET_REF_KINDS)[number];

export const PROFILE_MCP_TRANSPORTS = [
  "stdio",
  "http",
  "sse",
  "streamable-http",
  "websocket",
] as const;
export type ProfileMcpTransport = (typeof PROFILE_MCP_TRANSPORTS)[number];

export type ProfileUnknownValueType =
  | "string"
  | "number"
  | "boolean"
  | "array"
  | "object"
  | "null";

export interface ProfileMcpServer {
  name: string;
  transport: ProfileMcpTransport;
  command?: string;
  url?: string;
}

export interface ProfileSyncableFields {
  defaultModel?: string;
  defaultMode?: ProfileMode;
  reasoningEffort?: string;
  endpointBaseUrl?: string;
  defaultPermission?: ProfilePermission;
  mcpServers?: ProfileMcpServer[];
  codexSshTransport?: ProfileCodexSshTransport;
  systemPrompt?: string;
}

export interface ProfileSecretRef {
  kind: ProfileSecretRefKind;
  name: string;
}

export interface ProfileReferenceFields {
  secretRefs?: ProfileSecretRef[];
  cliExecutable?: string;
  hostAliases?: string[];
  workspacePaths?: string[];
}

export interface ProfileUnknownField {
  field: string;
  valueType: ProfileUnknownValueType;
  classification: "unknown";
}

export interface ProfileCanonicalContent {
  schemaVersion: typeof PROFILE_SCHEMA_VERSION;
  providerId: ProviderId;
  displayName: string;
  syncable: ProfileSyncableFields;
  reference: ProfileReferenceFields;
  unknownFields: ProfileUnknownField[];
}

export interface ParsedProfileContent {
  content: ProfileCanonicalContent;
  canonicalJson: string;
  digest: string;
}

export interface ProfileContractFailure {
  ok: false;
  code: "profile_forbidden_field" | "profile_validation_failed";
  error: string;
  field?: string;
  classification?: "local-only" | "authorization";
}

export type ProfileContractResult<T> = ({ ok: true } & T) | ProfileContractFailure;

export const SYNCABLE_FIELD_NAMES = new Set<string>([
  "providerId", "displayName", "defaultModel", "defaultMode", "reasoningEffort",
  "endpointBaseUrl", "defaultPermission", "mcpServers", "codexSshTransport",
  "systemPrompt",
]);

export const REFERENCE_FIELD_NAMES = new Set<string>([
  "secretRefs", "cliExecutable", "hostAliases", "workspacePaths",
]);

export const LOCAL_ONLY_FIELD_NAMES = new Set<string>([
  "authJson", "auth_json", "codexHomeContents", "claudeHomeContents",
  "sessions", "rollouts", "history", "logs", "shellHistory", "ptyState",
  "sshPrivateKey", "sshPassphrase", "localEnvValues", "homePath",
  "platform", "caseSensitivity", "agentId", "agentAlias",
]);

export const AUTHORIZATION_FIELD_NAMES = new Set<string>([
  "apiKey", "api_key", "accessToken", "access_token", "refreshToken", "refresh_token",
  "oauthToken", "bearerToken", "token", "cookie", "cookies", "password", "passphrase",
  "privateKey", "private_key", "secret", "secrets", "secretValue", "seed", "cek", "kek",
  "deviceGrant", "deviceGrants", "secretBundlePlaintext",
]);

const LOCAL_ONLY_LOWER = new Set(Array.from(LOCAL_ONLY_FIELD_NAMES, (n) => n.toLowerCase()));
const AUTHORIZATION_LOWER = new Set(Array.from(AUTHORIZATION_FIELD_NAMES, (n) => n.toLowerCase()));

/** ADR 0024 §1.2 sensitive key regex (`secretRefs` is explicitly whitelisted as reference). */
const SENSITIVE_KEY_PATTERN =
  /(api[_-]?key|access[_-]?token|refresh[_-]?token|private[_-]?key|passphrase|password|secret|cookie|bearer|auth[_-]?json)/i;

const PLAINTEXT_CREDENTIAL_PATTERNS: readonly RegExp[] = [
  /^\s*sk-/i,
  /(?:^|[\s=:"'])sk-[A-Za-z0-9_-]{6,}/i,
  /^\s*bearer\s+\S+/i,
  /(?:^|[\s=:"'])bearer\s+[A-Za-z0-9._~+/=-]{6,}/i,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i,
  /^\s*(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}/,
  /^\s*github_pat_[A-Za-z0-9_]{20,}/,
  /^\s*xox[baprs]-[A-Za-z0-9-]{10,}/,
  /^\s*eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
  /^\s*Basic\s+[A-Za-z0-9+/=]{12,}/,
];

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const REASONING_EFFORT_PATTERN = /^[A-Za-z0-9._-]{1,40}$/;
const SYSTEM_PROMPT_LIMIT = 8_000;
const UNKNOWN_VALUE_TYPES = new Set<ProfileUnknownValueType>([
  "string", "number", "boolean", "array", "object", "null",
]);
const ROOT_ENVELOPE_KEYS = new Set([
  "schemaVersion", "providerId", "displayName", "syncable", "reference", "unknownFields",
]);
const UPDATE_ONLY_ENVELOPE_KEYS = new Set(["expectedRevision", "expectedDigest"]);

const LIMITS = {
  displayName: 120,
  model: 120,
  url: 512,
  executable: 256,
  hostAlias: 120,
  workspacePath: 1024,
  secretRefName: 200,
  mcpName: 80,
  mcpCommand: 256,
  unknownFieldName: 80,
  mcpServers: 32,
  secretRefs: 64,
  hostAliases: 64,
  workspacePaths: 64,
  unknownFields: 64,
  scanDepth: 16,
} as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function generateProfileId(): string {
  return `${PROFILE_ID_PREFIX}${crypto.randomUUID().toLowerCase()}`;
}

export function isValidProfileId(value: unknown): value is string {
  return typeof value === "string" && PROFILE_ID_PATTERN.test(value);
}

export function classifyProfileField(fieldName: string): ProfileFieldClassification {
  if (SYNCABLE_FIELD_NAMES.has(fieldName)) return "syncable";
  if (REFERENCE_FIELD_NAMES.has(fieldName)) return "reference";
  const lower = fieldName.toLowerCase();
  if (LOCAL_ONLY_FIELD_NAMES.has(fieldName) || LOCAL_ONLY_LOWER.has(lower)) return "local-only";
  if (
    AUTHORIZATION_FIELD_NAMES.has(fieldName) ||
    AUTHORIZATION_LOWER.has(lower) ||
    SENSITIVE_KEY_PATTERN.test(fieldName)
  ) {
    return "authorization";
  }
  return "unknown";
}

export function containsPlaintextCredentialValue(value: string): boolean {
  return PLAINTEXT_CREDENTIAL_PATTERNS.some((pattern) => pattern.test(value));
}

function valueTypeOf(value: unknown): ProfileUnknownValueType {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "string") return "string";
  if (typeof value === "number") return "number";
  if (typeof value === "boolean") return "boolean";
  return "object";
}

function forbiddenField(
  field: string,
  classification: "local-only" | "authorization",
  reason?: string,
): ProfileContractFailure {
  return {
    ok: false,
    code: "profile_forbidden_field",
    field,
    classification,
    error: reason ?? `field "${field}" is classified as ${classification} and cannot be stored in ProfileV1`,
  };
}

function validationFailed(error: string, field?: string): ProfileContractFailure {
  return {
    ok: false,
    code: "profile_validation_failed",
    ...(field ? { field } : {}),
    error,
  };
}

/** Recursively scans the full request for forbidden keys and plaintext credentials. */
function scanForbiddenPayload(
  value: unknown,
  pathPrefix: string,
  depth: number,
): ProfileContractFailure | null {
  if (depth > LIMITS.scanDepth) {
    return validationFailed("profile payload exceeds maximum nesting depth");
  }
  if (typeof value === "string") {
    return containsPlaintextCredentialValue(value)
      ? forbiddenField(pathPrefix || "value", "authorization", `plaintext credential value is forbidden in "${pathPrefix || "profile"}"`)
      : null;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const failure = scanForbiddenPayload(value[i], `${pathPrefix}[${i}]`, depth + 1);
      if (failure) return failure;
    }
    return null;
  }
  if (!isRecord(value)) return null;

  for (const [key, entry] of Object.entries(value)) {
    const isAllowedSecretRefsPath = pathPrefix === "reference" && key === "secretRefs";
    if (!isAllowedSecretRefsPath) {
      const classification = classifyProfileField(key);
      if (classification === "local-only" || classification === "authorization") {
        return forbiddenField(pathPrefix ? `${pathPrefix}.${key}` : key, classification);
      }
    }
    const failure = scanForbiddenPayload(entry, pathPrefix ? `${pathPrefix}.${key}` : key, depth + 1);
    if (failure) return failure;
  }
  return null;
}

function validateSafeUrl(raw: unknown, field: string): ProfileContractResult<{ value: string }> {
  if (typeof raw !== "string") return validationFailed(`${field} must be a string`, field);
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > LIMITS.url || CONTROL_CHAR_PATTERN.test(trimmed)) {
    return validationFailed(`${field} must be a valid URL without control characters`, field);
  }
  if (containsPlaintextCredentialValue(trimmed)) {
    return forbiddenField(field, "authorization", `plaintext credential value is forbidden in "${field}"`);
  }
  if (trimmed.includes("?") || trimmed.includes("#")) {
    return validationFailed(`${field} must not include query parameters or fragments`, field);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return validationFailed(`${field} must be a valid URL`, field);
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return forbiddenField(field, "authorization", `${field} must not contain userinfo credentials`);
  }
  if (parsed.search !== "" || parsed.hash !== "") {
    return validationFailed(`${field} must not include query parameters or fragments`, field);
  }
  const isHttps = parsed.protocol === "https:";
  const isLoopbackHttp =
    parsed.protocol === "http:" &&
    (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost");
  if (!isHttps && !isLoopbackHttp) {
    return validationFailed(
      `${field} must use https:// or loopback http://127.0.0.1 / http://localhost`,
      field,
    );
  }
  return { ok: true, value: trimmed };
}

function validateBoundedString(
  raw: unknown,
  field: string,
  maxLength: number,
): ProfileContractResult<{ value: string }> {
  if (typeof raw !== "string") return validationFailed(`${field} must be a string`, field);
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > maxLength || CONTROL_CHAR_PATTERN.test(trimmed)) {
    return validationFailed(
      `${field} must be a non-empty string up to ${maxLength} visible characters`,
      field,
    );
  }
  if (containsPlaintextCredentialValue(trimmed)) {
    return forbiddenField(field, "authorization", `plaintext credential value is forbidden in "${field}"`);
  }
  return { ok: true, value: trimmed };
}

function parseMcpServers(raw: unknown): ProfileContractResult<{ value: ProfileMcpServer[] }> {
  if (!Array.isArray(raw) || raw.length > LIMITS.mcpServers) {
    return validationFailed(
      `syncable.mcpServers must be an array of at most ${LIMITS.mcpServers} entries`,
      "syncable.mcpServers",
    );
  }
  const allowedKeys = new Set(["name", "transport", "command", "url"]);
  const byName = new Map<string, ProfileMcpServer>();
  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i];
    const prefix = `syncable.mcpServers[${i}]`;
    if (!isRecord(entry)) return validationFailed(`${prefix} must be an object`, prefix);
    for (const key of Object.keys(entry)) {
      if (allowedKeys.has(key)) continue;
      const cls = classifyProfileField(key);
      if (cls === "local-only" || cls === "authorization") {
        return forbiddenField(`${prefix}.${key}`, cls);
      }
      return validationFailed(`${prefix}.${key} is not an allowed non-secret MCP server property`, `${prefix}.${key}`);
    }
    const nameRes = validateBoundedString(entry.name, `${prefix}.name`, LIMITS.mcpName);
    if (!nameRes.ok) return nameRes;
    if (typeof entry.transport !== "string" || !(PROFILE_MCP_TRANSPORTS as readonly string[]).includes(entry.transport)) {
      return validationFailed(`${prefix}.transport must be one of ${PROFILE_MCP_TRANSPORTS.join(", ")}`, `${prefix}.transport`);
    }
    const server: ProfileMcpServer = { name: nameRes.value, transport: entry.transport as ProfileMcpTransport };
    if (entry.command !== undefined) {
      const cmd = validateBoundedString(entry.command, `${prefix}.command`, LIMITS.mcpCommand);
      if (!cmd.ok) return cmd;
      server.command = cmd.value;
    }
    if (entry.url !== undefined) {
      const url = validateSafeUrl(entry.url, `${prefix}.url`);
      if (!url.ok) return url;
      server.url = url.value;
    }
    if (server.command === undefined && server.url === undefined) {
      return validationFailed(`${prefix} must declare either command or url`, prefix);
    }
    byName.set(server.name, server);
  }
  return { ok: true, value: Array.from(byName.values()).sort((a, b) => compareCodeUnits(a.name, b.name)) };
}

function parseSecretRefs(raw: unknown): ProfileContractResult<{ value: ProfileSecretRef[] }> {
  if (!Array.isArray(raw) || raw.length > LIMITS.secretRefs) {
    return validationFailed(
      `reference.secretRefs must be an array of at most ${LIMITS.secretRefs} entries`,
      "reference.secretRefs",
    );
  }
  const byKey = new Map<string, ProfileSecretRef>();
  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i];
    const prefix = `reference.secretRefs[${i}]`;
    if (!isRecord(entry)) return validationFailed(`${prefix} must be an object`, prefix);
    for (const key of Object.keys(entry)) {
      if (key === "kind" || key === "name") continue;
      const cls = classifyProfileField(key);
      if (cls === "local-only" || cls === "authorization") {
        return forbiddenField(`${prefix}.${key}`, cls);
      }
      return validationFailed(`${prefix}.${key} is not allowed; secretRefs may only declare kind and name`, `${prefix}.${key}`);
    }
    if (typeof entry.kind !== "string" || !(PROFILE_SECRET_REF_KINDS as readonly string[]).includes(entry.kind)) {
      return validationFailed(`${prefix}.kind must be one of ${PROFILE_SECRET_REF_KINDS.join(", ")}`, `${prefix}.kind`);
    }
    const nameRes = validateBoundedString(entry.name, `${prefix}.name`, LIMITS.secretRefName);
    if (!nameRes.ok) return nameRes;
    const ref: ProfileSecretRef = { kind: entry.kind as ProfileSecretRefKind, name: nameRes.value };
    byKey.set(`${ref.kind}\0${ref.name}`, ref);
  }
  return {
    ok: true,
    value: Array.from(byKey.values()).sort(
      (a, b) => compareCodeUnits(a.kind, b.kind) || compareCodeUnits(a.name, b.name),
    ),
  };
}

function parseStringSet(
  raw: unknown,
  field: string,
  maxItems: number,
  maxLength: number,
): ProfileContractResult<{ value: string[] }> {
  if (!Array.isArray(raw) || raw.length > maxItems) {
    return validationFailed(`${field} must be an array of at most ${maxItems} strings`, field);
  }
  const unique = new Set<string>();
  for (let i = 0; i < raw.length; i += 1) {
    const item = validateBoundedString(raw[i], `${field}[${i}]`, maxLength);
    if (!item.ok) return item;
    unique.add(item.value);
  }
  return { ok: true, value: Array.from(unique).sort(compareCodeUnits) };
}

function recordUnknownField(
  unknownMap: Map<string, ProfileUnknownField>,
  fieldName: string,
  valueType: ProfileUnknownValueType,
): ProfileContractFailure | null {
  const trimmed = fieldName.trim().slice(0, LIMITS.unknownFieldName);
  if (trimmed.length === 0 || CONTROL_CHAR_PATTERN.test(trimmed)) {
    return validationFailed("unknown field name must be a non-empty visible string", "unknownFields");
  }
  const classification = classifyProfileField(trimmed);
  if (classification === "local-only" || classification === "authorization") {
    return forbiddenField(trimmed, classification);
  }
  if (!unknownMap.has(trimmed) && unknownMap.size >= LIMITS.unknownFields) {
    return validationFailed(`unknownFields cannot exceed ${LIMITS.unknownFields} entries`, "unknownFields");
  }
  unknownMap.set(trimmed, { field: trimmed, valueType, classification: "unknown" });
  return null;
}

function parseExplicitUnknownFields(
  raw: unknown,
  unknownMap: Map<string, ProfileUnknownField>,
): ProfileContractFailure | null {
  if (raw === undefined) return null;
  if (!Array.isArray(raw) || raw.length > LIMITS.unknownFields) {
    return validationFailed(`unknownFields must be an array of at most ${LIMITS.unknownFields} descriptors`, "unknownFields");
  }
  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i];
    const prefix = `unknownFields[${i}]`;
    if (!isRecord(entry)) return validationFailed(`${prefix} must be an object`, prefix);
    for (const key of Object.keys(entry)) {
      if (key !== "field" && key !== "valueType" && key !== "classification") {
        return validationFailed(`${prefix}.${key} is not allowed on unknown field metadata`, prefix);
      }
    }
    if (typeof entry.field !== "string") return validationFailed(`${prefix}.field must be a string`, `${prefix}.field`);
    if (typeof entry.valueType !== "string" || !UNKNOWN_VALUE_TYPES.has(entry.valueType as ProfileUnknownValueType)) {
      return validationFailed(`${prefix}.valueType is invalid`, `${prefix}.valueType`);
    }
    if (entry.classification !== undefined && entry.classification !== "unknown") {
      return validationFailed(`${prefix}.classification must be "unknown"`, `${prefix}.classification`);
    }
    const err = recordUnknownField(unknownMap, entry.field, entry.valueType as ProfileUnknownValueType);
    if (err) return err;
  }
  return null;
}

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeValue);
  if (isRecord(value)) {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort(compareCodeUnits)) {
      if (value[key] !== undefined) sorted[key] = canonicalizeValue(value[key]);
    }
    return sorted;
  }
  return value;
}

/** Deterministic key-sorted canonical JSON matching ADR 0024 §1.1 & §4.1. */
export function canonicalProfileContentJson(content: ProfileCanonicalContent): string {
  const syncable: ProfileSyncableFields = {};
  if (content.syncable.codexSshTransport !== undefined) syncable.codexSshTransport = content.syncable.codexSshTransport;
  if (content.syncable.defaultModel !== undefined) syncable.defaultModel = content.syncable.defaultModel;
  if (content.syncable.defaultMode !== undefined) syncable.defaultMode = content.syncable.defaultMode;
  if (content.syncable.defaultPermission !== undefined) syncable.defaultPermission = content.syncable.defaultPermission;
  if (content.syncable.endpointBaseUrl !== undefined) syncable.endpointBaseUrl = content.syncable.endpointBaseUrl;
  if (content.syncable.mcpServers !== undefined) {
    const byName = new Map(content.syncable.mcpServers.map((s) => [s.name, s]));
    syncable.mcpServers = Array.from(byName.values()).sort((a, b) => compareCodeUnits(a.name, b.name));
  }
  if (content.syncable.reasoningEffort !== undefined) syncable.reasoningEffort = content.syncable.reasoningEffort;
  if (content.syncable.systemPrompt !== undefined) syncable.systemPrompt = content.syncable.systemPrompt;

  const reference: ProfileReferenceFields = {};
  if (content.reference.cliExecutable !== undefined) reference.cliExecutable = content.reference.cliExecutable;
  if (content.reference.hostAliases !== undefined) {
    reference.hostAliases = Array.from(new Set(content.reference.hostAliases)).sort(compareCodeUnits);
  }
  if (content.reference.secretRefs !== undefined) {
    const byKey = new Map(content.reference.secretRefs.map((r) => [`${r.kind}\0${r.name}`, r]));
    reference.secretRefs = Array.from(byKey.values()).sort(
      (a, b) => compareCodeUnits(a.kind, b.kind) || compareCodeUnits(a.name, b.name),
    );
  }
  if (content.reference.workspacePaths !== undefined) {
    reference.workspacePaths = Array.from(new Set(content.reference.workspacePaths)).sort(compareCodeUnits);
  }

  const unknownMap = new Map<string, ProfileUnknownField>();
  for (const item of content.unknownFields) {
    unknownMap.set(item.field, { classification: "unknown", field: item.field, valueType: item.valueType });
  }
  const unknownFields = Array.from(unknownMap.values()).sort((a, b) => compareCodeUnits(a.field, b.field));

  return JSON.stringify(
    canonicalizeValue({
      displayName: content.displayName,
      providerId: content.providerId,
      reference,
      schemaVersion: PROFILE_SCHEMA_VERSION,
      syncable,
      unknownFields,
    }),
  );
}

/** Domain-separated SHA-256 digest over canonical ProfileV1 content JSON. */
export function computeProfileDigest(content: ProfileCanonicalContent): {
  canonicalJson: string;
  digest: string;
} {
  const canonicalJson = canonicalProfileContentJson(content);
  const digest = crypto
    .createHash("sha256")
    .update(Buffer.from(PROFILE_DIGEST_DOMAIN, "utf8"))
    .update(Buffer.from(canonicalJson, "utf8"))
    .digest("hex");
  return { canonicalJson, digest };
}

function parseSyncableSection(
  raw: unknown,
  unknownMap: Map<string, ProfileUnknownField>,
): ProfileContractResult<{ value: ProfileSyncableFields }> {
  const syncable: ProfileSyncableFields = {};
  if (raw === undefined) return { ok: true, value: syncable };
  if (!isRecord(raw)) return validationFailed("syncable must be an object", "syncable");

  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    if (key === "defaultModel") {
      const res = validateBoundedString(value, "syncable.defaultModel", LIMITS.model);
      if (!res.ok) return res;
      syncable.defaultModel = res.value;
    } else if (key === "defaultMode") {
      if (typeof value !== "string" || !(PROFILE_MODES as readonly string[]).includes(value)) {
        return validationFailed(
          `syncable.defaultMode must be one of ${PROFILE_MODES.join(", ")}`,
          "syncable.defaultMode",
        );
      }
      syncable.defaultMode = value as ProfileMode;
    } else if (key === "reasoningEffort") {
      if (typeof value !== "string" || !REASONING_EFFORT_PATTERN.test(value.trim())) {
        return validationFailed("syncable.reasoningEffort must be an alphanumeric identifier (1..40 chars)", "syncable.reasoningEffort");
      }
      syncable.reasoningEffort = value.trim();
    } else if (key === "endpointBaseUrl") {
      const res = validateSafeUrl(value, "syncable.endpointBaseUrl");
      if (!res.ok) return res;
      syncable.endpointBaseUrl = res.value;
    } else if (key === "defaultPermission") {
      if (typeof value !== "string" || !(PROFILE_PERMISSIONS as readonly string[]).includes(value)) {
        return validationFailed(`syncable.defaultPermission must be one of ${PROFILE_PERMISSIONS.join(", ")}`, "syncable.defaultPermission");
      }
      syncable.defaultPermission = value as ProfilePermission;
    } else if (key === "mcpServers") {
      const res = parseMcpServers(value);
      if (!res.ok) return res;
      syncable.mcpServers = res.value;
    } else if (key === "codexSshTransport") {
      if (typeof value !== "string" || !(PROFILE_CODEX_SSH_TRANSPORTS as readonly string[]).includes(value)) {
        return validationFailed(`syncable.codexSshTransport must be one of ${PROFILE_CODEX_SSH_TRANSPORTS.join(", ")}`, "syncable.codexSshTransport");
      }
      syncable.codexSshTransport = value as ProfileCodexSshTransport;
    } else if (key === "systemPrompt") {
      if (typeof value !== "string") {
        return validationFailed("syncable.systemPrompt must be a string", "syncable.systemPrompt");
      }
      const trimmed = value.trim();
      if (!trimmed || trimmed.length > SYSTEM_PROMPT_LIMIT || CONTROL_CHAR_PATTERN.test(trimmed)) {
        return validationFailed(
          `syncable.systemPrompt must be a non-empty string up to ${SYSTEM_PROMPT_LIMIT} visible characters`,
          "syncable.systemPrompt",
        );
      }
      if (containsPlaintextCredentialValue(trimmed)) {
        return forbiddenField(
          "syncable.systemPrompt",
          "authorization",
          "plaintext credential value is forbidden in \"syncable.systemPrompt\"",
        );
      }
      syncable.systemPrompt = trimmed;
    } else if (REFERENCE_FIELD_NAMES.has(key)) {
      return validationFailed(`field "${key}" belongs under reference, not syncable`, `syncable.${key}`);
    } else {
      const err = recordUnknownField(unknownMap, key, valueTypeOf(value));
      if (err) return err;
    }
  }
  return { ok: true, value: syncable };
}

function parseReferenceSection(
  raw: unknown,
  unknownMap: Map<string, ProfileUnknownField>,
): ProfileContractResult<{ value: ProfileReferenceFields }> {
  const reference: ProfileReferenceFields = {};
  if (raw === undefined) return { ok: true, value: reference };
  if (!isRecord(raw)) return validationFailed("reference must be an object", "reference");

  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    if (key === "secretRefs") {
      const res = parseSecretRefs(value);
      if (!res.ok) return res;
      reference.secretRefs = res.value;
    } else if (key === "cliExecutable") {
      const res = validateBoundedString(value, "reference.cliExecutable", LIMITS.executable);
      if (!res.ok) return res;
      reference.cliExecutable = res.value;
    } else if (key === "hostAliases") {
      const res = parseStringSet(value, "reference.hostAliases", LIMITS.hostAliases, LIMITS.hostAlias);
      if (!res.ok) return res;
      reference.hostAliases = res.value;
    } else if (key === "workspacePaths") {
      const res = parseStringSet(value, "reference.workspacePaths", LIMITS.workspacePaths, LIMITS.workspacePath);
      if (!res.ok) return res;
      reference.workspacePaths = res.value;
    } else if (SYNCABLE_FIELD_NAMES.has(key)) {
      return validationFailed(`field "${key}" belongs under syncable, not reference`, `reference.${key}`);
    } else {
      const err = recordUnknownField(unknownMap, key, valueTypeOf(value));
      if (err) return err;
    }
  }
  return { ok: true, value: reference };
}

export interface ParseProfileInputOptions {
  allowUpdateEnvelopeKeys?: boolean;
}

/** Validates and normalizes an untrusted ProfileV1 create/update request body. */
export function parseProfileInput(
  input: unknown,
  options: ParseProfileInputOptions = {},
): ProfileContractResult<ParsedProfileContent> {
  if (!isRecord(input)) return validationFailed("profile payload must be a JSON object");

  const forbidden = scanForbiddenPayload(input, "", 0);
  if (forbidden) return forbidden;

  if (input.schemaVersion !== undefined && input.schemaVersion !== PROFILE_SCHEMA_VERSION) {
    return validationFailed(`schemaVersion must be "${PROFILE_SCHEMA_VERSION}"`, "schemaVersion");
  }
  if (typeof input.providerId !== "string" || !(PROVIDER_IDS as readonly string[]).includes(input.providerId)) {
    return validationFailed(`providerId must be one of ${PROVIDER_IDS.join(", ")}`, "providerId");
  }
  const displayNameRes = validateBoundedString(input.displayName, "displayName", LIMITS.displayName);
  if (!displayNameRes.ok) return displayNameRes;

  const unknownMap = new Map<string, ProfileUnknownField>();
  const explicitUnknownErr = parseExplicitUnknownFields(input.unknownFields, unknownMap);
  if (explicitUnknownErr) return explicitUnknownErr;

  const syncableRes = parseSyncableSection(input.syncable, unknownMap);
  if (!syncableRes.ok) return syncableRes;

  const referenceRes = parseReferenceSection(input.reference, unknownMap);
  if (!referenceRes.ok) return referenceRes;

  for (const [key, value] of Object.entries(input)) {
    if (value === undefined || ROOT_ENVELOPE_KEYS.has(key)) continue;
    if (options.allowUpdateEnvelopeKeys && UPDATE_ONLY_ENVELOPE_KEYS.has(key)) continue;
    const err = recordUnknownField(unknownMap, key, valueTypeOf(value));
    if (err) return err;
  }

  const content: ProfileCanonicalContent = {
    schemaVersion: PROFILE_SCHEMA_VERSION,
    providerId: input.providerId as ProviderId,
    displayName: displayNameRes.value,
    syncable: syncableRes.value,
    reference: referenceRes.value,
    unknownFields: Array.from(unknownMap.values()).sort((a, b) => compareCodeUnits(a.field, b.field)),
  };
  const { canonicalJson, digest } = computeProfileDigest(content);
  return { ok: true, content, canonicalJson, digest };
}
