import {
  createHash,
  createPublicKey,
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyObject,
} from "node:crypto";

export const P2P_ROLLOUT_POLICY_WIRE_VERSION = 1 as const;
export const P2P_ROLLOUT_POLICY_VERSION = "p2p-rollout-policy-v1" as const;
export const P2P_ROLLOUT_POLICY_DOMAIN = "sovrel-p2p-rollout-policy-v1\0" as const;
export const P2P_ROLLOUT_COHORT_DOMAIN = "sovrel-p2p-cohort-v1\0" as const;
export const P2P_ROLLOUT_SIGNATURE_ALGORITHM = "ed25519" as const;
export const P2P_ROLLOUT_POLICY_MAX_TTL_MS = 24 * 60 * 60 * 1_000;
export const P2P_ROLLOUT_MAX_PROTOCOL_VERSIONS = 8;
export const P2P_ROLLOUT_MAX_DISABLED_VERSIONS = 64;
export const P2P_ROLLOUT_MAX_COHORT_HASHES = 1_024;
export const P2P_ROLLOUT_DEFAULT_HISTORY_LIMIT = 32;
export const P2P_ROLLOUT_MAX_HISTORY_LIMIT = 128;

export const P2P_ROLLOUT_PLATFORMS = Object.freeze(["ios", "android"] as const);
export const P2P_ROLLOUT_NETWORK_CLASSES = Object.freeze(["wifi", "cellular", "ethernet", "other"] as const);
export const P2P_ROLLOUT_REASONS = Object.freeze([
  "allowed", "device_revoked", "lease_invalid", "protocol_incompatible",
  "policy_missing", "policy_malformed", "policy_version_unsupported",
  "signature_invalid", "signer_unknown", "policy_expired", "policy_future_dated",
  "kill_generation_stale", "policy_revision_stale", "policy_conflict",
  "remote_disabled", "policy_disabled", "platform_disabled", "platform_not_allowed",
  "app_version_below_min", "app_version_disabled", "network_class_disabled",
  "cohort_disabled", "outside_rollout_percent", "quality_policy_missing",
] as const);

export type P2pRolloutPlatform = (typeof P2P_ROLLOUT_PLATFORMS)[number];
export type P2pRolloutNetworkClass = (typeof P2P_ROLLOUT_NETWORK_CLASSES)[number];
export type P2pRolloutPolicyReason = (typeof P2P_ROLLOUT_REASONS)[number];

export interface P2pRolloutQualityPolicy {
  readonly v: 1;
  readonly policyVersion: "p2p-quality-policy-v1";
  readonly policyRevision: number;
  readonly killGeneration: number;
  readonly minRelayValidSamples: number;
  readonly minDirectValidSamples: number;
  readonly windowDurationMs: number;
  readonly minRttImprovementBps: number;
  readonly minThroughputGainBps: number;
  readonly maxP95RegressionBps: number;
  readonly maxFailureRatioBps: number;
  readonly consecutivePassWindows: number;
  readonly consecutiveDegradeWindows: number;
  readonly retryCooldownMs: number;
  readonly extensions?: Readonly<Record<string, string | number | boolean | null>>;
}

export interface P2pRolloutPolicyBody {
  readonly policyRevision: number;
  readonly killGeneration: number;
  readonly enabled: boolean;
  readonly remoteDisabled: boolean;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly supportedProtocolVersions: readonly string[];
  readonly rolloutPercent: number;
  readonly cohortSalt: string;
  readonly allowedPlatforms: readonly P2pRolloutPlatform[];
  readonly disabledPlatforms: readonly P2pRolloutPlatform[];
  readonly minAppVersion?: string;
  readonly disabledAppVersions: readonly string[];
  readonly disabledNetworkClasses: readonly P2pRolloutNetworkClass[];
  readonly allowedCohortHashes?: readonly string[];
  readonly disabledCohortHashes: readonly string[];
  readonly qualityPolicy?: P2pRolloutQualityPolicy;
}

export interface P2pRolloutAuthContext {
  readonly algorithm: typeof P2P_ROLLOUT_SIGNATURE_ALGORITHM;
  readonly signerKeyEpoch: number;
  /** 64-byte Ed25519 signature encoded as 128 lowercase hex characters. */
  readonly signature: string;
}

export interface P2pRolloutPolicyEnvelope {
  readonly v: typeof P2P_ROLLOUT_POLICY_WIRE_VERSION;
  readonly policyVersion: typeof P2P_ROLLOUT_POLICY_VERSION;
  readonly body: P2pRolloutPolicyBody;
  readonly authContext: P2pRolloutAuthContext;
}

export interface P2pRolloutEvaluationTarget {
  readonly platform: P2pRolloutPlatform;
  readonly appVersion: string;
  readonly protocolVersion: string;
  readonly networkClass: P2pRolloutNetworkClass;
  readonly cohortHash: string;
  readonly deviceRevoked: boolean;
  readonly leaseValid: boolean;
  readonly protocolCompatible: boolean;
}

export interface P2pRolloutEvaluationResult {
  readonly enabled: boolean;
  readonly reason: P2pRolloutPolicyReason;
  readonly policyRevision: number | null;
  readonly killGeneration: number | null;
  readonly envelope?: P2pRolloutPolicyEnvelope;
}

export type P2pRolloutTrustedKey = KeyObject | string | Uint8Array;
export type P2pRolloutTrustedKeyMap = ReadonlyMap<number, P2pRolloutTrustedKey>;

export interface P2pRolloutSigner {
  readonly signerKeyEpoch: number;
  readonly privateKey: KeyObject | string;
}

export interface P2pRolloutEmergencyDisableInput {
  readonly nowMs?: number;
  readonly ttlMs?: number;
  readonly remoteDisabled?: boolean;
  readonly disabledPlatforms?: readonly P2pRolloutPlatform[];
  readonly disabledAppVersions?: readonly string[];
  readonly disabledNetworkClasses?: readonly P2pRolloutNetworkClass[];
  readonly disabledCohortHashes?: readonly string[];
  readonly supportedProtocolVersions?: readonly string[];
  readonly cohortSalt?: string;
}

export class P2pRolloutPolicyError extends Error {
  readonly code: P2pRolloutPolicyReason;
  constructor(code: P2pRolloutPolicyReason, message: string) {
    super(message);
    this.name = "P2pRolloutPolicyError";
    this.code = code;
  }
}

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const LOWERCASE_SHA256_RE = /^[0-9a-f]{64}$/;
const LOWERCASE_HEX_SIG_RE = /^[0-9a-f]{128}$/;
const COHORT_SALT_RE = /^[0-9a-f]{16,64}$/;
const PROTOCOL_VERSION_RE = /^[a-z][a-z0-9-]*-v[0-9]{1,3}$/;
const STRICT_SEMVER_RE = /^(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})$/;
const EXTENSION_KEY_RE = /^[a-z][a-z0-9-]{0,31}(?:\.[a-z][a-z0-9-]{0,31}){1,3}$/;
const ED25519_SPKI_PREFIX = Uint8Array.from([
  0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
]);

const PLATFORM_SET = new Set<string>(P2P_ROLLOUT_PLATFORMS);
const NETWORK_CLASS_SET = new Set<string>(P2P_ROLLOUT_NETWORK_CLASSES);
const ENVELOPE_REQUIRED_KEYS = ["v", "policyVersion", "body", "authContext"] as const;
const AUTH_REQUIRED_KEYS = ["algorithm", "signerKeyEpoch", "signature"] as const;
const BODY_REQUIRED_KEYS = [
  "policyRevision", "killGeneration", "enabled", "remoteDisabled",
  "issuedAt", "expiresAt", "supportedProtocolVersions", "rolloutPercent",
  "cohortSalt", "allowedPlatforms", "disabledPlatforms",
  "disabledAppVersions", "disabledNetworkClasses", "disabledCohortHashes",
] as const;
const BODY_OPTIONAL_KEYS = ["minAppVersion", "allowedCohortHashes", "qualityPolicy"] as const;
const QUALITY_REQUIRED_KEYS = [
  "v", "policyVersion", "policyRevision", "killGeneration",
  "minRelayValidSamples", "minDirectValidSamples", "windowDurationMs",
  "minRttImprovementBps", "minThroughputGainBps", "maxP95RegressionBps",
  "maxFailureRatioBps", "consecutivePassWindows", "consecutiveDegradeWindows",
  "retryCooldownMs",
] as const;
const utf8Encoder = new TextEncoder();

function fail(code: P2pRolloutPolicyReason, message: string): never {
  throw new P2pRolloutPolicyError(code, message);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function capturePlainRecord(
  input: unknown,
  required: readonly string[],
  optional: readonly string[],
): Record<string, unknown> {
  if (!isPlainRecord(input) || Object.getOwnPropertySymbols(input).length > 0) {
    fail("policy_malformed", "Expected a plain object without symbol keys");
  }
  const allowed = new Set([...required, ...optional]);
  const captured: Record<string, unknown> = Object.create(null);
  for (const key of Object.getOwnPropertyNames(input)) {
    if (FORBIDDEN_KEYS.has(key) || !allowed.has(key)) {
      fail("policy_malformed", `Disallowed or unknown field '${key}'`);
    }
    try {
      captured[key] = input[key];
    } catch {
      fail("policy_malformed", "Property getter threw");
    }
  }
  for (const key of required) {
    if (!Object.prototype.hasOwnProperty.call(captured, key)) {
      fail("policy_malformed", `Missing required field '${key}'`);
    }
  }
  return captured;
}

function readSafeInt(value: unknown, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isSafeInteger(value)) {
    fail("policy_malformed", "Expected safe integer");
  }
  if (value < min || value > max) fail("policy_malformed", "Integer out of range");
  return value === 0 ? 0 : value;
}

function readBoolean(value: unknown): boolean {
  if (typeof value !== "boolean") fail("policy_malformed", "Expected boolean");
  return value;
}

function readUniqueStringList<T extends string>(
  value: unknown,
  minLen: number,
  maxLen: number,
  predicate: (item: string) => item is T,
): readonly T[] {
  if (!Array.isArray(value) || value.length < minLen || value.length > maxLen) {
    fail("policy_malformed", "Invalid list length");
  }
  if (Object.getOwnPropertySymbols(value).length > 0) fail("policy_malformed", "Symbol keys forbidden");
  const out: T[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < value.length; i += 1) {
    if (!Object.prototype.hasOwnProperty.call(value, i)) fail("policy_malformed", "Sparse array");
    const item = value[i];
    if (typeof item !== "string" || !predicate(item) || seen.has(item)) {
      fail("policy_malformed", "Invalid or duplicate list entry");
    }
    seen.add(item);
    out.push(item);
  }
  return Object.freeze(out);
}

function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function serializeCanonicalJson(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "string") {
    if (hasLoneSurrogate(value)) fail("policy_malformed", "Invalid UTF-16 surrogate");
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value) || !Number.isSafeInteger(value)) {
      fail("policy_malformed", "Canonical JSON only accepts safe integers");
    }
    return String(value === 0 ? 0 : value);
  }
  if (Array.isArray(value)) {
    if (Object.getOwnPropertySymbols(value).length > 0) fail("policy_malformed", "Symbol keys forbidden");
    const items: string[] = [];
    for (let i = 0; i < value.length; i += 1) {
      if (!Object.prototype.hasOwnProperty.call(value, i)) fail("policy_malformed", "Sparse array");
      items.push(serializeCanonicalJson(value[i]));
    }
    return `[${items.join(",")}]`;
  }
  if (isPlainRecord(value) && Object.getOwnPropertySymbols(value).length === 0) {
    const keys = Object.keys(value).sort(compareLex);
    const parts: string[] = [];
    for (const key of keys) {
      if (FORBIDDEN_KEYS.has(key) || hasLoneSurrogate(key)) fail("policy_malformed", "Invalid key");
      const child = value[key];
      if (child === undefined) fail("policy_malformed", "Undefined values are forbidden");
      parts.push(`${JSON.stringify(key)}:${serializeCanonicalJson(child)}`);
    }
    return `{${parts.join(",")}}`;
  }
  fail("policy_malformed", "Unsupported value in canonical JSON");
}

function rejectDuplicateJsonKeys(text: string): void {
  let i = 0;
  const n = text.length;
  const skipWs = (): void => {
    while (i < n && (text[i] === " " || text[i] === "\t" || text[i] === "\r" || text[i] === "\n")) i += 1;
  };
  const readString = (): string => {
    if (text[i] !== '"') fail("policy_malformed", "Malformed JSON string");
    const start = i;
    i += 1;
    while (i < n) {
      if (text[i] === "\\") { i += 2; continue; }
      if (text[i] === '"') { i += 1; return JSON.parse(text.slice(start, i)) as string; }
      i += 1;
    }
    fail("policy_malformed", "Unterminated JSON string");
  };
  const walk = (depth: number): void => {
    if (depth > 32) fail("policy_malformed", "JSON nesting too deep");
    skipWs();
    if (text[i] === "{") {
      i += 1;
      const seen = new Set<string>();
      skipWs();
      if (text[i] === "}") { i += 1; return; }
      while (i < n) {
        skipWs();
        const key = readString();
        if (FORBIDDEN_KEYS.has(key) || seen.has(key)) fail("policy_malformed", `Duplicate/forbidden key '${key}'`);
        seen.add(key);
        skipWs();
        if (text[i] !== ":") fail("policy_malformed", "Expected ':'");
        i += 1;
        walk(depth + 1);
        skipWs();
        if (text[i] === ",") { i += 1; continue; }
        if (text[i] === "}") { i += 1; return; }
        fail("policy_malformed", "Expected ',' or '}'");
      }
      fail("policy_malformed", "Unterminated JSON object");
    }
    if (text[i] === "[") {
      i += 1;
      skipWs();
      if (text[i] === "]") { i += 1; return; }
      while (i < n) {
        walk(depth + 1);
        skipWs();
        if (text[i] === ",") { i += 1; continue; }
        if (text[i] === "]") { i += 1; return; }
        fail("policy_malformed", "Expected ',' or ']'");
      }
      fail("policy_malformed", "Unterminated JSON array");
    }
    if (text[i] === '"') { readString(); return; }
    while (i < n && !",]} \t\r\n".includes(text[i]!)) i += 1;
  };
  walk(0);
  skipWs();
  if (i !== n) fail("policy_malformed", "Trailing data in JSON");
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function parseExtensions(raw: unknown): Readonly<Record<string, string | number | boolean | null>> {
  if (!isPlainRecord(raw) || Object.getOwnPropertySymbols(raw).length > 0) {
    fail("policy_malformed", "Invalid qualityPolicy.extensions");
  }
  const keys = Object.getOwnPropertyNames(raw);
  if (keys.length > 16) fail("policy_malformed", "Too many extension fields");
  const out: Record<string, string | number | boolean | null> = Object.create(null);
  for (const key of keys) {
    if (FORBIDDEN_KEYS.has(key) || !EXTENSION_KEY_RE.test(key)) fail("policy_malformed", "Invalid extension key");
    let val: unknown;
    try { val = raw[key]; } catch { fail("policy_malformed", "Property getter threw"); }
    if (
      val === null || typeof val === "boolean" ||
      (typeof val === "number" && Number.isFinite(val) && Number.isSafeInteger(val)) ||
      (typeof val === "string" && val.length <= 256 && !hasLoneSurrogate(val) && !hasControlChar(val))
    ) {
      out[key] = typeof val === "number" && val === 0 ? 0 : val;
    } else {
      fail("policy_malformed", "Invalid extension value");
    }
  }
  return Object.freeze(out);
}

function parseQualityPolicyStrict(
  raw: unknown,
  expectedRevision: number,
  expectedKillGeneration: number,
): P2pRolloutQualityPolicy {
  const r = capturePlainRecord(raw, QUALITY_REQUIRED_KEYS, ["extensions"]);
  if (r.v !== 1 || r.policyVersion !== "p2p-quality-policy-v1") {
    fail("policy_version_unsupported", "Unsupported embedded quality policy version");
  }
  const policyRevision = readSafeInt(r.policyRevision, 0, Number.MAX_SAFE_INTEGER);
  const killGeneration = readSafeInt(r.killGeneration, 0, Number.MAX_SAFE_INTEGER);
  if (policyRevision !== expectedRevision || killGeneration !== expectedKillGeneration) {
    fail("policy_malformed", "qualityPolicy revision/killGeneration must match body");
  }
  const minRttImprovementBps = readSafeInt(r.minRttImprovementBps, 0, 10_000);
  const minThroughputGainBps = readSafeInt(r.minThroughputGainBps, 0, 10_000);
  if (minRttImprovementBps === 0 && minThroughputGainBps === 0) {
    fail("policy_malformed", "At least one quality threshold must be positive");
  }
  const extensions = r.extensions === undefined ? undefined : parseExtensions(r.extensions);
  return Object.freeze({
    v: 1, policyVersion: "p2p-quality-policy-v1", policyRevision, killGeneration,
    minRelayValidSamples: readSafeInt(r.minRelayValidSamples, 1, 100_000),
    minDirectValidSamples: readSafeInt(r.minDirectValidSamples, 1, 100_000),
    windowDurationMs: readSafeInt(r.windowDurationMs, 1_000, 3_600_000),
    minRttImprovementBps, minThroughputGainBps,
    maxP95RegressionBps: readSafeInt(r.maxP95RegressionBps, 0, 10_000),
    maxFailureRatioBps: readSafeInt(r.maxFailureRatioBps, 0, 10_000),
    consecutivePassWindows: readSafeInt(r.consecutivePassWindows, 3, 100),
    consecutiveDegradeWindows: readSafeInt(r.consecutiveDegradeWindows, 3, 100),
    retryCooldownMs: readSafeInt(r.retryCooldownMs, 30_000, P2P_ROLLOUT_POLICY_MAX_TTL_MS),
    ...(extensions === undefined ? {} : { extensions }),
  });
}

export function isValidSemver(value: string): boolean {
  return STRICT_SEMVER_RE.test(value);
}

export function compareSemver(a: string, b: string): number {
  const pa = a.split(".").map((n) => Number.parseInt(n, 10));
  const pb = b.split(".").map((n) => Number.parseInt(n, 10));
  for (let i = 0; i < 3; i += 1) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff < 0 ? -1 : 1;
  }
  return 0;
}

export function computeCohortHashHex(cohortSalt: string, cohortSeed: string): string {
  if (!COHORT_SALT_RE.test(cohortSalt)) fail("policy_malformed", "Invalid cohortSalt format");
  return createHash("sha256")
    .update(P2P_ROLLOUT_COHORT_DOMAIN, "utf8")
    .update(cohortSalt, "utf8")
    .update("\0", "utf8")
    .update(cohortSeed, "utf8")
    .digest("hex");
}

export function cohortBucketFromHash(cohortHash: string): number {
  if (!LOWERCASE_SHA256_RE.test(cohortHash)) fail("policy_malformed", "Invalid cohortHash");
  return Number.parseInt(cohortHash.slice(0, 8), 16) % 100;
}

export function canonicalRolloutJsonBytes(value: unknown): Uint8Array {
  return utf8Encoder.encode(serializeCanonicalJson(value));
}

export function encodeP2pRolloutPolicyPreimage(body: P2pRolloutPolicyBody): Uint8Array {
  const prefix = utf8Encoder.encode(P2P_ROLLOUT_POLICY_DOMAIN);
  const canonical = canonicalRolloutJsonBytes(body);
  const out = new Uint8Array(prefix.length + canonical.length);
  out.set(prefix, 0);
  out.set(canonical, prefix.length);
  return out;
}

export function parseP2pRolloutPolicyBody(raw: unknown): P2pRolloutPolicyBody {
  const r = capturePlainRecord(raw, BODY_REQUIRED_KEYS, BODY_OPTIONAL_KEYS);
  const policyRevision = readSafeInt(r.policyRevision, 0, Number.MAX_SAFE_INTEGER);
  const killGeneration = readSafeInt(r.killGeneration, 0, Number.MAX_SAFE_INTEGER);
  const enabled = readBoolean(r.enabled);
  const remoteDisabled = readBoolean(r.remoteDisabled);
  const issuedAt = readSafeInt(r.issuedAt, 0, Number.MAX_SAFE_INTEGER);
  const expiresAt = readSafeInt(r.expiresAt, 1, Number.MAX_SAFE_INTEGER);
  if (expiresAt <= issuedAt || expiresAt - issuedAt > P2P_ROLLOUT_POLICY_MAX_TTL_MS) {
    fail("policy_malformed", "Policy TTL must be positive and at most 24 hours");
  }
  const supportedProtocolVersions = readUniqueStringList(
    r.supportedProtocolVersions, 1, P2P_ROLLOUT_MAX_PROTOCOL_VERSIONS, (v): v is string => PROTOCOL_VERSION_RE.test(v),
  );
  const rolloutPercent = readSafeInt(r.rolloutPercent, 0, 100);
  if (typeof r.cohortSalt !== "string" || !COHORT_SALT_RE.test(r.cohortSalt)) fail("policy_malformed", "Invalid cohortSalt");
  const allowedPlatforms = readUniqueStringList(
    r.allowedPlatforms, 0, P2P_ROLLOUT_PLATFORMS.length, (v): v is P2pRolloutPlatform => PLATFORM_SET.has(v),
  );
  const disabledPlatforms = readUniqueStringList(
    r.disabledPlatforms, 0, P2P_ROLLOUT_PLATFORMS.length, (v): v is P2pRolloutPlatform => PLATFORM_SET.has(v),
  );
  const minAppVersion = r.minAppVersion === undefined
    ? undefined
    : (typeof r.minAppVersion === "string" && isValidSemver(r.minAppVersion) ? r.minAppVersion : fail("policy_malformed", "Invalid minAppVersion"));
  const disabledAppVersions = readUniqueStringList(
    r.disabledAppVersions, 0, P2P_ROLLOUT_MAX_DISABLED_VERSIONS, (v): v is string => isValidSemver(v),
  );
  const disabledNetworkClasses = readUniqueStringList(
    r.disabledNetworkClasses, 0, P2P_ROLLOUT_NETWORK_CLASSES.length, (v): v is P2pRolloutNetworkClass => NETWORK_CLASS_SET.has(v),
  );
  const allowedCohortHashes = r.allowedCohortHashes === undefined
    ? undefined
    : readUniqueStringList(r.allowedCohortHashes, 0, P2P_ROLLOUT_MAX_COHORT_HASHES, (v): v is string => LOWERCASE_SHA256_RE.test(v));
  const disabledCohortHashes = readUniqueStringList(
    r.disabledCohortHashes, 0, P2P_ROLLOUT_MAX_COHORT_HASHES, (v): v is string => LOWERCASE_SHA256_RE.test(v),
  );
  const qualityPolicy = r.qualityPolicy === undefined
    ? undefined
    : parseQualityPolicyStrict(r.qualityPolicy, policyRevision, killGeneration);
  return Object.freeze({
    policyRevision, killGeneration, enabled, remoteDisabled, issuedAt, expiresAt,
    supportedProtocolVersions, rolloutPercent, cohortSalt: r.cohortSalt,
    allowedPlatforms, disabledPlatforms,
    ...(minAppVersion === undefined ? {} : { minAppVersion }),
    disabledAppVersions, disabledNetworkClasses,
    ...(allowedCohortHashes === undefined ? {} : { allowedCohortHashes }),
    disabledCohortHashes,
    ...(qualityPolicy === undefined ? {} : { qualityPolicy }),
  });
}

export function parseP2pRolloutPolicyEnvelope(raw: unknown): P2pRolloutPolicyEnvelope {
  const r = capturePlainRecord(raw, ENVELOPE_REQUIRED_KEYS, []);
  if (r.v !== P2P_ROLLOUT_POLICY_WIRE_VERSION || r.policyVersion !== P2P_ROLLOUT_POLICY_VERSION) {
    fail("policy_version_unsupported", "Unsupported rollout policy version");
  }
  const auth = capturePlainRecord(r.authContext, AUTH_REQUIRED_KEYS, []);
  if (auth.algorithm !== P2P_ROLLOUT_SIGNATURE_ALGORITHM) fail("policy_version_unsupported", "Unsupported signature algorithm");
  const signerKeyEpoch = readSafeInt(auth.signerKeyEpoch, 0, Number.MAX_SAFE_INTEGER);
  if (typeof auth.signature !== "string" || !LOWERCASE_HEX_SIG_RE.test(auth.signature)) {
    fail("policy_malformed", "Signature must be 128 lowercase hex characters");
  }
  return Object.freeze({
    v: P2P_ROLLOUT_POLICY_WIRE_VERSION,
    policyVersion: P2P_ROLLOUT_POLICY_VERSION,
    body: parseP2pRolloutPolicyBody(r.body),
    authContext: Object.freeze({ algorithm: P2P_ROLLOUT_SIGNATURE_ALGORITHM, signerKeyEpoch, signature: auth.signature }),
  });
}

export function parseP2pRolloutPolicyJson(text: string): P2pRolloutPolicyEnvelope {
  if (typeof text !== "string" || text.length === 0 || text.length > 256 * 1024) {
    fail("policy_malformed", "Invalid policy JSON size");
  }
  try {
    rejectDuplicateJsonKeys(text);
  } catch (error) {
    if (error instanceof P2pRolloutPolicyError) throw error;
    fail("policy_malformed", "Invalid policy JSON syntax");
  }
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { fail("policy_malformed", "Invalid policy JSON syntax"); }
  return parseP2pRolloutPolicyEnvelope(parsed);
}

function toPublicKeyObject(key: P2pRolloutTrustedKey): KeyObject {
  if (key instanceof Uint8Array) {
    if (key.byteLength !== 32) fail("signer_unknown", "Raw Ed25519 key must be 32 bytes");
    const spki = new Uint8Array(ED25519_SPKI_PREFIX.length + key.byteLength);
    spki.set(ED25519_SPKI_PREFIX, 0);
    spki.set(key, ED25519_SPKI_PREFIX.length);
    return createPublicKey({ key: Buffer.from(spki), format: "der", type: "spki" });
  }
  return typeof key === "string" ? createPublicKey(key) : key;
}

export function signP2pRolloutPolicy(bodyInput: P2pRolloutPolicyBody, signer: P2pRolloutSigner): P2pRolloutPolicyEnvelope {
  const body = parseP2pRolloutPolicyBody(bodyInput);
  const signerKeyEpoch = readSafeInt(signer.signerKeyEpoch, 0, Number.MAX_SAFE_INTEGER);
  const sig = cryptoSign(null, encodeP2pRolloutPolicyPreimage(body), signer.privateKey);
  return Object.freeze({
    v: P2P_ROLLOUT_POLICY_WIRE_VERSION,
    policyVersion: P2P_ROLLOUT_POLICY_VERSION,
    body,
    authContext: Object.freeze({ algorithm: P2P_ROLLOUT_SIGNATURE_ALGORITHM, signerKeyEpoch, signature: sig.toString("hex") }),
  });
}

export function verifyP2pRolloutPolicy(
  rawEnvelope: unknown,
  trustedPublicKeys: P2pRolloutTrustedKeyMap,
): Readonly<{ ok: true; envelope: P2pRolloutPolicyEnvelope }> | Readonly<{ ok: false; reason: P2pRolloutPolicyReason }> {
  let envelope: P2pRolloutPolicyEnvelope;
  try {
    envelope = parseP2pRolloutPolicyEnvelope(rawEnvelope);
  } catch (error) {
    return Object.freeze({ ok: false, reason: error instanceof P2pRolloutPolicyError ? error.code : "policy_malformed" });
  }
  const keyEntry = trustedPublicKeys.get(envelope.authContext.signerKeyEpoch);
  if (keyEntry === undefined) return Object.freeze({ ok: false, reason: "signer_unknown" });
  try {
    const ok = cryptoVerify(
      null,
      encodeP2pRolloutPolicyPreimage(envelope.body),
      toPublicKeyObject(keyEntry),
      Buffer.from(envelope.authContext.signature, "hex"),
    );
    return ok ? Object.freeze({ ok: true, envelope }) : Object.freeze({ ok: false, reason: "signature_invalid" });
  } catch {
    return Object.freeze({ ok: false, reason: "signature_invalid" });
  }
}

function denied(reason: P2pRolloutPolicyReason, policyRevision: number | null = null, killGeneration: number | null = null): P2pRolloutEvaluationResult {
  return Object.freeze({ enabled: false, reason, policyRevision, killGeneration });
}

export function evaluateP2pRolloutPolicy(input: Readonly<{
  envelope: unknown;
  target: P2pRolloutEvaluationTarget;
  nowMs: number;
  trustedPublicKeys: P2pRolloutTrustedKeyMap;
  expectedPolicyRevision?: number;
  highestKillGeneration?: number;
}>): P2pRolloutEvaluationResult {
  const { target, nowMs } = input;
  // Non-bypass invariant: revocation, lease, and protocol checks ALWAYS come first.
  if (target.deviceRevoked !== false) return denied("device_revoked");
  if (target.leaseValid !== true) return denied("lease_invalid");
  if (target.protocolCompatible !== true) return denied("protocol_incompatible");
  if (input.envelope === null || input.envelope === undefined) return denied("policy_missing");

  const verified = verifyP2pRolloutPolicy(input.envelope, input.trustedPublicKeys);
  if (!verified.ok) return denied(verified.reason);
  const { envelope } = verified;
  const { body } = envelope;
  const rev = body.policyRevision;
  const kill = body.killGeneration;

  if (input.highestKillGeneration !== undefined && kill < input.highestKillGeneration) return denied("kill_generation_stale", rev, kill);
  if (
    input.highestKillGeneration !== undefined && kill === input.highestKillGeneration &&
    input.expectedPolicyRevision !== undefined && rev < input.expectedPolicyRevision
  ) return denied("policy_revision_stale", rev, kill);
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) return denied("policy_malformed", rev, kill);
  if (nowMs < body.issuedAt) return denied("policy_future_dated", rev, kill);
  if (nowMs >= body.expiresAt) return denied("policy_expired", rev, kill);
  if (body.remoteDisabled) return denied("remote_disabled", rev, kill);
  if (!body.enabled) return denied("policy_disabled", rev, kill);
  if (!body.supportedProtocolVersions.includes(target.protocolVersion)) return denied("protocol_incompatible", rev, kill);
  if (body.disabledPlatforms.includes(target.platform)) return denied("platform_disabled", rev, kill);
  if (!body.allowedPlatforms.includes(target.platform)) return denied("platform_not_allowed", rev, kill);
  if (!isValidSemver(target.appVersion)) return denied("policy_malformed", rev, kill);
  if (body.disabledAppVersions.includes(target.appVersion)) return denied("app_version_disabled", rev, kill);
  if (body.minAppVersion !== undefined && compareSemver(target.appVersion, body.minAppVersion) < 0) return denied("app_version_below_min", rev, kill);
  if (body.disabledNetworkClasses.includes(target.networkClass)) return denied("network_class_disabled", rev, kill);
  if (!LOWERCASE_SHA256_RE.test(target.cohortHash)) return denied("policy_malformed", rev, kill);
  if (body.disabledCohortHashes.includes(target.cohortHash)) return denied("cohort_disabled", rev, kill);
  const allowlisted = body.allowedCohortHashes?.includes(target.cohortHash) === true;
  if (!allowlisted && cohortBucketFromHash(target.cohortHash) >= body.rolloutPercent) return denied("outside_rollout_percent", rev, kill);
  return Object.freeze({ enabled: true, reason: "allowed", policyRevision: rev, killGeneration: kill, envelope });
}

function mergeUnique<T extends string>(a: readonly T[], b: readonly T[] | undefined): readonly T[] {
  return !b || b.length === 0 ? a : Object.freeze([...new Set([...a, ...b])]);
}

function restampQualityPolicy(
  qualityPolicy: P2pRolloutQualityPolicy | undefined,
  policyRevision: number,
  killGeneration: number,
): P2pRolloutQualityPolicy | undefined {
  return qualityPolicy ? Object.freeze({ ...qualityPolicy, policyRevision, killGeneration }) : undefined;
}

export class P2pRolloutPolicyStore {
  readonly #maxHistory: number;
  readonly #history: P2pRolloutPolicyEnvelope[] = [];
  #current: P2pRolloutPolicyEnvelope | null = null;

  constructor(options: Readonly<{ maxHistory?: number }> = {}) {
    this.#maxHistory = readSafeInt(options.maxHistory ?? P2P_ROLLOUT_DEFAULT_HISTORY_LIMIT, 1, P2P_ROLLOUT_MAX_HISTORY_LIMIT);
  }

  publish(bodyInput: P2pRolloutPolicyBody, signer: P2pRolloutSigner): P2pRolloutPolicyEnvelope {
    const body = parseP2pRolloutPolicyBody(bodyInput);
    const current = this.#current;
    if (current !== null) {
      if (body.killGeneration < current.body.killGeneration) fail("kill_generation_stale", "killGeneration must not decrease");
      if (body.policyRevision <= current.body.policyRevision) fail("policy_revision_stale", "policyRevision must strictly increase");
    }
    const envelope = signP2pRolloutPolicy(body, signer);
    this.#current = envelope;
    this.#history.push(envelope);
    if (this.#history.length > this.#maxHistory) this.#history.splice(0, this.#history.length - this.#maxHistory);
    return envelope;
  }

  emergencyDisable(options: P2pRolloutEmergencyDisableInput, signer: P2pRolloutSigner): P2pRolloutPolicyEnvelope {
    const current = this.#current?.body ?? null;
    const nowMs = options.nowMs ?? current?.issuedAt ?? Date.now();
    const ttlMs = options.ttlMs === undefined
      ? (current ? current.expiresAt - current.issuedAt : 3_600_000)
      : readSafeInt(options.ttlMs, 1, P2P_ROLLOUT_POLICY_MAX_TTL_MS);
    const killGeneration = current ? current.killGeneration + 1 : 1;
    const policyRevision = current ? current.policyRevision + 1 : 1;
    const remoteDisabled = options.remoteDisabled ?? true;
    const qualityPolicy = remoteDisabled ? undefined : restampQualityPolicy(current?.qualityPolicy, policyRevision, killGeneration);
    return this.publish({
      policyRevision, killGeneration,
      enabled: remoteDisabled ? false : (current?.enabled ?? false),
      remoteDisabled, issuedAt: nowMs,
      expiresAt: nowMs + ttlMs,
      supportedProtocolVersions: options.supportedProtocolVersions ?? current?.supportedProtocolVersions ?? ["mobile-protocol-v1"],
      rolloutPercent: remoteDisabled ? 0 : (current?.rolloutPercent ?? 0),
      cohortSalt: options.cohortSalt ?? current?.cohortSalt ?? "0".repeat(32),
      allowedPlatforms: current?.allowedPlatforms ?? [],
      disabledPlatforms: mergeUnique(current?.disabledPlatforms ?? [], options.disabledPlatforms),
      ...(current?.minAppVersion === undefined ? {} : { minAppVersion: current.minAppVersion }),
      disabledAppVersions: mergeUnique(current?.disabledAppVersions ?? [], options.disabledAppVersions),
      disabledNetworkClasses: mergeUnique(current?.disabledNetworkClasses ?? [], options.disabledNetworkClasses),
      ...(remoteDisabled || current?.allowedCohortHashes === undefined ? {} : { allowedCohortHashes: current.allowedCohortHashes }),
      disabledCohortHashes: mergeUnique(current?.disabledCohortHashes ?? [], options.disabledCohortHashes),
      ...(qualityPolicy === undefined ? {} : { qualityPolicy }),
    }, signer);
  }

  rollbackToBody(bodyInput: P2pRolloutPolicyBody, signer: P2pRolloutSigner, nowMs?: number): P2pRolloutPolicyEnvelope {
    const current = this.#current?.body ?? null;
    const validated = parseP2pRolloutPolicyBody(bodyInput);
    const nextRevision = current ? current.policyRevision + 1 : validated.policyRevision;
    const nextKillGeneration = current ? Math.max(current.killGeneration, validated.killGeneration) : validated.killGeneration;
    const issuedAt = nowMs ?? validated.issuedAt;
    const qualityPolicy = restampQualityPolicy(validated.qualityPolicy, nextRevision, nextKillGeneration);
    return this.publish({
      ...validated,
      policyRevision: nextRevision,
      killGeneration: nextKillGeneration,
      issuedAt,
      expiresAt: issuedAt + (validated.expiresAt - validated.issuedAt),
      ...(qualityPolicy === undefined ? {} : { qualityPolicy }),
    }, signer);
  }

  rollbackToPrevious(signer: P2pRolloutSigner, nowMs?: number, stepsBack = 1): P2pRolloutPolicyEnvelope {
    if (this.#history.length === 0) fail("policy_missing", "No previous rollout policy available");
    const steps = readSafeInt(stepsBack, 1, this.#history.length);
    const target = this.#history[this.#history.length - 1 - steps];
    if (target === undefined) fail("policy_missing", "No previous rollout policy available");
    return this.rollbackToBody(target.body, signer, nowMs);
  }

  getCurrent(): P2pRolloutPolicyEnvelope | null { return this.#current; }
  getHistory(): readonly P2pRolloutPolicyEnvelope[] { return Object.freeze([...this.#history]); }
}
