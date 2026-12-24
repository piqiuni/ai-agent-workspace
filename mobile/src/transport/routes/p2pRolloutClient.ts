import { parseQualityPolicy, type QualityPolicy } from '@sovrel/p2p-transport';
import type { P2pFallbackReason } from './p2pHandoffTypes';
import type { P2pAttemptPolicyInput, P2pPathStatusSnapshot } from './p2pPathTypes';

export const P2P_ROLLOUT_POLICY_WIRE_VERSION = 1 as const;
export const P2P_ROLLOUT_POLICY_VERSION = 'p2p-rollout-policy-v1' as const;
export const P2P_ROLLOUT_POLICY_DOMAIN = 'sovrel-p2p-rollout-policy-v1\0' as const;
export const P2P_ROLLOUT_SIGNATURE_ALGORITHM = 'ed25519' as const;
export const P2P_ROLLOUT_POLICY_MAX_TTL_MS = 24 * 60 * 60 * 1_000;
export const P2P_ROLLOUT_PLATFORMS = Object.freeze(['ios', 'android'] as const);
export const P2P_ROLLOUT_NETWORK_CLASSES = Object.freeze([
  'wifi',
  'cellular',
  'ethernet',
  'other',
] as const);

export type P2pRolloutPlatform = (typeof P2P_ROLLOUT_PLATFORMS)[number];
export type P2pRolloutNetworkClass = (typeof P2P_ROLLOUT_NETWORK_CLASSES)[number];
export type P2pRolloutPolicyReason =
  | 'allowed'
  | 'device_revoked'
  | 'lease_invalid'
  | 'protocol_incompatible'
  | 'policy_missing'
  | 'policy_malformed'
  | 'policy_version_unsupported'
  | 'signature_invalid'
  | 'signer_unknown'
  | 'policy_expired'
  | 'policy_future_dated'
  | 'kill_generation_stale'
  | 'policy_revision_stale'
  | 'policy_conflict'
  | 'remote_disabled'
  | 'policy_disabled'
  | 'platform_disabled'
  | 'platform_not_allowed'
  | 'app_version_below_min'
  | 'app_version_disabled'
  | 'network_class_disabled'
  | 'cohort_disabled'
  | 'outside_rollout_percent'
  | 'quality_policy_missing';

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
  readonly qualityPolicy?: QualityPolicy;
}

export interface P2pRolloutAuthContext {
  readonly algorithm: typeof P2P_ROLLOUT_SIGNATURE_ALGORITHM;
  readonly signerKeyEpoch: number;
  readonly signature: string;
}

export interface P2pRolloutPolicyEnvelope {
  readonly v: typeof P2P_ROLLOUT_POLICY_WIRE_VERSION;
  readonly policyVersion: typeof P2P_ROLLOUT_POLICY_VERSION;
  readonly body: P2pRolloutPolicyBody;
  readonly authContext: P2pRolloutAuthContext;
}

export interface P2pRolloutClientTarget {
  readonly platform: P2pRolloutPlatform;
  readonly appVersion: string;
  readonly protocolVersion: string;
  readonly networkClass: P2pRolloutNetworkClass;
  readonly cohortSeed: string;
  readonly deviceRevoked: boolean;
  readonly leaseValid: boolean;
  readonly protocolCompatible: boolean;
}

export interface P2pRolloutApplyResult {
  readonly enabled: boolean;
  readonly applied: boolean;
  readonly reason: P2pRolloutPolicyReason;
  readonly policyRevision: number | null;
  readonly killGeneration: number | null;
  readonly qualityPolicy?: QualityPolicy;
}

export interface P2pRolloutPathControllerTarget {
  getSnapshot(): Pick<P2pPathStatusSnapshot, 'effectivePath'>;
  setPolicy(policy: P2pAttemptPolicyInput | null): void;
}

export interface P2pRolloutHandoffTarget {
  triggerFallback(reason: P2pFallbackReason): Promise<void>;
}

export interface P2pRolloutClientOptions {
  readonly trustedPublicKeys:
    | ReadonlyMap<number, Uint8Array>
    | ((signerKeyEpoch: number) => Uint8Array | null | undefined);
  readonly verifyEd25519Signature: (
    publicKey: Uint8Array,
    preimage: Uint8Array,
    signature: Uint8Array,
  ) => boolean | Promise<boolean>;
  readonly sha256Cohort: (salt: string, cohortSeed: string) => string | Promise<string>;
  readonly now?: () => number;
  readonly pathController?: P2pRolloutPathControllerTarget;
  readonly handoffCoordinator?: P2pRolloutHandoffTarget;
}

class RolloutParseError extends Error {
  readonly code: P2pRolloutPolicyReason;
  constructor(code: P2pRolloutPolicyReason, message: string) {
    super(message);
    this.code = code;
  }
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const LOWERCASE_SHA256_RE = /^[0-9a-f]{64}$/;
const LOWERCASE_HEX_SIG_RE = /^[0-9a-f]{128}$/;
const COHORT_SALT_RE = /^[0-9a-f]{16,64}$/;
const PROTOCOL_VERSION_RE = /^[a-z][a-z0-9-]*-v[0-9]{1,3}$/;
const STRICT_SEMVER_RE = /^(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})$/;
const EXTENSION_KEY_RE = /^[a-z][a-z0-9-]{0,31}(?:\.[a-z][a-z0-9-]{0,31}){1,3}$/;
const PLATFORM_SET = new Set<string>(P2P_ROLLOUT_PLATFORMS);
const NETWORK_SET = new Set<string>(P2P_ROLLOUT_NETWORK_CLASSES);
const BODY_REQUIRED_KEYS = [
  'policyRevision', 'killGeneration', 'enabled', 'remoteDisabled',
  'issuedAt', 'expiresAt', 'supportedProtocolVersions', 'rolloutPercent',
  'cohortSalt', 'allowedPlatforms', 'disabledPlatforms',
  'disabledAppVersions', 'disabledNetworkClasses', 'disabledCohortHashes',
] as const;
const BODY_OPTIONAL_KEYS = ['minAppVersion', 'allowedCohortHashes', 'qualityPolicy'] as const;
const QUALITY_REQUIRED_KEYS = [
  'v', 'policyVersion', 'policyRevision', 'killGeneration',
  'minRelayValidSamples', 'minDirectValidSamples', 'windowDurationMs',
  'minRttImprovementBps', 'minThroughputGainBps', 'maxP95RegressionBps',
  'maxFailureRatioBps', 'consecutivePassWindows', 'consecutiveDegradeWindows',
  'retryCooldownMs',
] as const;
const utf8Encoder = new TextEncoder();

function fail(code: P2pRolloutPolicyReason, msg: string): never {
  throw new RolloutParseError(code, msg);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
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

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function capturePlainRecord(
  input: unknown,
  required: readonly string[],
  optional: readonly string[],
): Record<string, unknown> {
  if (!isPlainRecord(input) || Object.getOwnPropertySymbols(input).length > 0) {
    fail('policy_malformed', 'Expected plain object');
  }
  const ownKeys = Object.getOwnPropertyNames(input);
  const allowed = new Set([...required, ...optional]);
  const captured: Record<string, unknown> = Object.create(null);
  for (const key of ownKeys) {
    if (FORBIDDEN_KEYS.has(key) || !allowed.has(key)) {
      fail('policy_malformed', `Disallowed field '${key}'`);
    }
    try {
      captured[key] = input[key];
    } catch {
      fail('policy_malformed', 'Property getter threw');
    }
  }
  for (const key of required) {
    if (!Object.prototype.hasOwnProperty.call(captured, key)) {
      fail('policy_malformed', `Missing field '${key}'`);
    }
  }
  return captured;
}

function readSafeInt(value: unknown, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isSafeInteger(value)) {
    fail('policy_malformed', 'Expected safe integer');
  }
  if (value < min || value > max) fail('policy_malformed', 'Integer out of range');
  return value === 0 ? 0 : value;
}

function readUniqueList<T extends string>(
  value: unknown,
  minLen: number,
  maxLen: number,
  predicate: (v: string) => v is T,
): readonly T[] {
  if (!Array.isArray(value) || value.length < minLen || value.length > maxLen) {
    fail('policy_malformed', 'Invalid list length');
  }
  if (Object.getOwnPropertySymbols(value).length > 0) {
    fail('policy_malformed', 'Symbol keys forbidden');
  }
  const out: T[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < value.length; i += 1) {
    if (!Object.prototype.hasOwnProperty.call(value, i)) fail('policy_malformed', 'Sparse array');
    const item = value[i];
    if (typeof item !== 'string' || !predicate(item) || seen.has(item)) {
      fail('policy_malformed', 'Invalid list entry');
    }
    seen.add(item);
    out.push(item);
  }
  return Object.freeze(out);
}

function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareSemver(a: string, b: string): number {
  const pa = a.split('.').map((n) => Number.parseInt(n, 10));
  const pb = b.split('.').map((n) => Number.parseInt(n, 10));
  for (let i = 0; i < 3; i += 1) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff < 0 ? -1 : 1;
  }
  return 0;
}

function serializeCanonicalJson(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'string') {
    if (hasLoneSurrogate(value)) fail('policy_malformed', 'Invalid UTF-16 surrogate');
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || !Number.isSafeInteger(value)) {
      fail('policy_malformed', 'Expected safe integer');
    }
    return String(value === 0 ? 0 : value);
  }
  if (Array.isArray(value)) {
    if (Object.getOwnPropertySymbols(value).length > 0) fail('policy_malformed', 'Symbol key');
    const items: string[] = [];
    for (let i = 0; i < value.length; i += 1) {
      if (!Object.prototype.hasOwnProperty.call(value, i)) fail('policy_malformed', 'Sparse array');
      items.push(serializeCanonicalJson(value[i]));
    }
    return `[${items.join(',')}]`;
  }
  if (isPlainRecord(value)) {
    if (Object.getOwnPropertySymbols(value).length > 0) fail('policy_malformed', 'Symbol key');
    const keys = Object.keys(value).sort(compareLex);
    const parts: string[] = [];
    for (const key of keys) {
      if (FORBIDDEN_KEYS.has(key) || hasLoneSurrogate(key)) fail('policy_malformed', 'Bad key');
      const child = value[key];
      if (child === undefined) fail('policy_malformed', 'Undefined value');
      parts.push(`${JSON.stringify(key)}:${serializeCanonicalJson(child)}`);
    }
    return `{${parts.join(',')}}`;
  }
  fail('policy_malformed', 'Unsupported canonical JSON value');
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

export function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || !/^[0-9a-f]*$/.test(hex)) {
    fail('policy_malformed', 'Invalid lowercase hex string');
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function cohortBucketFromHash(cohortHash: string): number {
  if (!LOWERCASE_SHA256_RE.test(cohortHash)) fail('policy_malformed', 'Invalid cohortHash');
  return Number.parseInt(cohortHash.slice(0, 8), 16) % 100;
}

function captureQualityPolicy(
  raw: unknown,
  expectedRevision: number,
  expectedKillGeneration: number,
): QualityPolicy {
  const r = capturePlainRecord(raw, QUALITY_REQUIRED_KEYS, ['extensions']);
  let extensions: Record<string, string | number | boolean | null> | undefined;
  if (r.extensions !== undefined) {
    if (!isPlainRecord(r.extensions) || Object.getOwnPropertySymbols(r.extensions).length > 0) {
      fail('policy_malformed', 'Invalid qualityPolicy.extensions');
    }
    const keys = Object.keys(r.extensions);
    if (keys.length > 16) fail('policy_malformed', 'Too many extensions');
    extensions = Object.create(null) as Record<string, string | number | boolean | null>;
    for (const key of keys) {
      if (FORBIDDEN_KEYS.has(key) || !EXTENSION_KEY_RE.test(key)) {
        fail('policy_malformed', 'Invalid extension key');
      }
      let val: unknown;
      try { val = r.extensions[key]; } catch { fail('policy_malformed', 'Property getter threw'); }
      if (
        val === null || typeof val === 'boolean' ||
        (typeof val === 'number' && Number.isFinite(val) && Number.isSafeInteger(val)) ||
        (typeof val === 'string' && val.length <= 256 && !hasLoneSurrogate(val) && !hasControlChar(val))
      ) {
        extensions[key] = typeof val === 'number' && val === 0 ? 0 : val;
      } else {
        fail('policy_malformed', 'Invalid extension value');
      }
    }
  }
  const cloned = {
    v: r.v, policyVersion: r.policyVersion, policyRevision: r.policyRevision,
    killGeneration: r.killGeneration, minRelayValidSamples: r.minRelayValidSamples,
    minDirectValidSamples: r.minDirectValidSamples, windowDurationMs: r.windowDurationMs,
    minRttImprovementBps: r.minRttImprovementBps, minThroughputGainBps: r.minThroughputGainBps,
    maxP95RegressionBps: r.maxP95RegressionBps, maxFailureRatioBps: r.maxFailureRatioBps,
    consecutivePassWindows: r.consecutivePassWindows,
    consecutiveDegradeWindows: r.consecutiveDegradeWindows,
    retryCooldownMs: r.retryCooldownMs,
    ...(extensions === undefined ? {} : { extensions }),
  };
  let parsed: QualityPolicy;
  try {
    parsed = parseQualityPolicy(cloned);
  } catch {
    fail('policy_malformed', 'Invalid embedded qualityPolicy');
  }
  if (parsed.policyRevision !== expectedRevision || parsed.killGeneration !== expectedKillGeneration) {
    fail('policy_malformed', 'qualityPolicy revision/killGeneration mismatch');
  }
  return parsed;
}

export function parseP2pRolloutPolicyEnvelope(raw: unknown): P2pRolloutPolicyEnvelope {
  const r = capturePlainRecord(raw, ['v', 'policyVersion', 'body', 'authContext'], []);
  if (r.v !== P2P_ROLLOUT_POLICY_WIRE_VERSION || r.policyVersion !== P2P_ROLLOUT_POLICY_VERSION) {
    fail('policy_version_unsupported', 'Unsupported rollout policy version');
  }
  const auth = capturePlainRecord(r.authContext, ['algorithm', 'signerKeyEpoch', 'signature'], []);
  if (auth.algorithm !== P2P_ROLLOUT_SIGNATURE_ALGORITHM) {
    fail('policy_version_unsupported', 'Unsupported signature algorithm');
  }
  const signerKeyEpoch = readSafeInt(auth.signerKeyEpoch, 0, Number.MAX_SAFE_INTEGER);
  if (typeof auth.signature !== 'string' || !LOWERCASE_HEX_SIG_RE.test(auth.signature)) {
    fail('policy_malformed', 'Invalid signature hex');
  }
  const b = capturePlainRecord(r.body, BODY_REQUIRED_KEYS, BODY_OPTIONAL_KEYS);
  const policyRevision = readSafeInt(b.policyRevision, 0, Number.MAX_SAFE_INTEGER);
  const killGeneration = readSafeInt(b.killGeneration, 0, Number.MAX_SAFE_INTEGER);
  if (typeof b.enabled !== 'boolean' || typeof b.remoteDisabled !== 'boolean') {
    fail('policy_malformed', 'Expected boolean flags');
  }
  const issuedAt = readSafeInt(b.issuedAt, 0, Number.MAX_SAFE_INTEGER);
  const expiresAt = readSafeInt(b.expiresAt, 1, Number.MAX_SAFE_INTEGER);
  if (expiresAt <= issuedAt || expiresAt - issuedAt > P2P_ROLLOUT_POLICY_MAX_TTL_MS) {
    fail('policy_malformed', 'Invalid policy TTL');
  }
  const supportedProtocolVersions = readUniqueList(
    b.supportedProtocolVersions, 1, 8, (v): v is string => PROTOCOL_VERSION_RE.test(v),
  );
  const rolloutPercent = readSafeInt(b.rolloutPercent, 0, 100);
  if (typeof b.cohortSalt !== 'string' || !COHORT_SALT_RE.test(b.cohortSalt)) {
    fail('policy_malformed', 'Invalid cohortSalt');
  }
  const allowedPlatforms = readUniqueList(
    b.allowedPlatforms, 0, 2, (v): v is P2pRolloutPlatform => PLATFORM_SET.has(v),
  );
  const disabledPlatforms = readUniqueList(
    b.disabledPlatforms, 0, 2, (v): v is P2pRolloutPlatform => PLATFORM_SET.has(v),
  );
  const minAppVersion = b.minAppVersion === undefined
    ? undefined
    : (typeof b.minAppVersion === 'string' && STRICT_SEMVER_RE.test(b.minAppVersion)
      ? b.minAppVersion
      : fail('policy_malformed', 'Invalid minAppVersion'));
  const disabledAppVersions = readUniqueList(
    b.disabledAppVersions, 0, 64, (v): v is string => STRICT_SEMVER_RE.test(v),
  );
  const disabledNetworkClasses = readUniqueList(
    b.disabledNetworkClasses, 0, 4, (v): v is P2pRolloutNetworkClass => NETWORK_SET.has(v),
  );
  const allowedCohortHashes = b.allowedCohortHashes === undefined
    ? undefined
    : readUniqueList(b.allowedCohortHashes, 0, 1_024, (v): v is string => LOWERCASE_SHA256_RE.test(v));
  const disabledCohortHashes = readUniqueList(
    b.disabledCohortHashes, 0, 1_024, (v): v is string => LOWERCASE_SHA256_RE.test(v),
  );
  const qualityPolicy = b.qualityPolicy === undefined
    ? undefined
    : captureQualityPolicy(b.qualityPolicy, policyRevision, killGeneration);
  return Object.freeze({
    v: P2P_ROLLOUT_POLICY_WIRE_VERSION,
    policyVersion: P2P_ROLLOUT_POLICY_VERSION,
    body: Object.freeze({
      policyRevision, killGeneration, enabled: b.enabled, remoteDisabled: b.remoteDisabled,
      issuedAt, expiresAt, supportedProtocolVersions, rolloutPercent, cohortSalt: b.cohortSalt,
      allowedPlatforms, disabledPlatforms,
      ...(minAppVersion === undefined ? {} : { minAppVersion }),
      disabledAppVersions, disabledNetworkClasses,
      ...(allowedCohortHashes === undefined ? {} : { allowedCohortHashes }),
      disabledCohortHashes,
      ...(qualityPolicy === undefined ? {} : { qualityPolicy }),
    }),
    authContext: Object.freeze({
      algorithm: P2P_ROLLOUT_SIGNATURE_ALGORITHM,
      signerKeyEpoch,
      signature: auth.signature,
    }),
  });
}

function makeDisabledPathPolicy(
  body: P2pRolloutPolicyBody,
  disableScope: 'policy' | 'local_scope',
): P2pAttemptPolicyInput {
  return Object.freeze({
    enabled: false,
    disableScope,
    policyRevision: body.policyRevision,
    killGeneration: body.killGeneration,
    issuedAt: body.issuedAt,
    expiresAt: body.expiresAt,
    qualityPolicy: body.qualityPolicy ?? null,
  });
}

function captureRolloutTarget(target: P2pRolloutClientTarget): P2pRolloutClientTarget {
  const closed: P2pRolloutClientTarget = Object.freeze({
    platform: 'android', appVersion: '', protocolVersion: '', networkClass: 'other',
    cohortSeed: '', deviceRevoked: true, leaseValid: false, protocolCompatible: false,
  });
  if (typeof target !== 'object' || target === null) return closed;
  try {
    return Object.freeze({
      platform: target.platform, appVersion: target.appVersion, protocolVersion: target.protocolVersion,
      networkClass: target.networkClass, cohortSeed: target.cohortSeed,
      deviceRevoked: target.deviceRevoked, leaseValid: target.leaseValid,
      protocolCompatible: target.protocolCompatible,
    });
  } catch {
    return closed;
  }
}

/**
 * Hermes/RN-safe signed P2P rollout policy client. Enforces non-bypass security
 * checks first, strict monotonic `(killGeneration, policyRevision)` tracking
 * with conflict rejection, fail-closed defaults, and serialized drain-first
 * remote disable across both attempting and active Direct states.
 */
export class P2pRolloutClient {
  readonly #options: P2pRolloutClientOptions;
  readonly #now: () => number;
  #highestKillGeneration: number | null = null;
  #lastRevisionAtHighestKill: number | null = null;
  #lastAcceptedCanonicalBody: string | null = null;
  #lastAcceptedBody: P2pRolloutPolicyBody | null = null;
  #applyQueue: Promise<void> = Promise.resolve();

  constructor(options: P2pRolloutClientOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
  }

  getState(): Readonly<{
    highestKillGeneration: number | null;
    lastRevisionAtHighestKill: number | null;
    hasAcceptedPolicy: boolean;
  }> {
    return Object.freeze({
      highestKillGeneration: this.#highestKillGeneration,
      lastRevisionAtHighestKill: this.#lastRevisionAtHighestKill,
      hasAcceptedPolicy: this.#lastAcceptedBody !== null,
    });
  }

  applyEnvelope(
    rawEnvelope: unknown,
    target: P2pRolloutClientTarget,
  ): Promise<P2pRolloutApplyResult> {
    const capturedTarget = captureRolloutTarget(target);
    // Urgent non-bypass escalations fire immediately OUTSIDE #applyQueue so an active
    // planned drain is escalated at once and revocation never waits behind queued calls.
    if (capturedTarget.deviceRevoked !== false) {
      this.#escalateUrgentFallback('revoked');
    } else if (capturedTarget.leaseValid !== true) {
      this.#escalateUrgentFallback('lease_expired');
    } else if (capturedTarget.protocolCompatible !== true) {
      this.#escalateUrgentFallback('protocol_error');
    }
    let result!: P2pRolloutApplyResult;
    const task = this.#applyQueue.then(async () => {
      result = await this.#applyEnvelopeSerialized(rawEnvelope, capturedTarget);
    });
    this.#applyQueue = task.then(() => undefined, () => undefined);
    return task.then(() => result);
  }

  #lookupKey(epoch: number): Uint8Array | null {
    const keys = this.#options.trustedPublicKeys;
    const found = typeof keys === 'function' ? keys(epoch) : keys.get(epoch);
    return found instanceof Uint8Array && found.byteLength === 32 ? found : null;
  }

  #escalateUrgentFallback(reason: P2pFallbackReason): void {
    const coordinator = this.#options.handoffCoordinator;
    if (!coordinator) return;
    try {
      Promise.resolve(coordinator.triggerFallback(reason)).catch(() => undefined);
    } catch {
      // Isolate synchronous coordinator errors from rollout callers.
    }
  }

  async #disableSafely(
    reason: P2pFallbackReason,
    pathPolicy: P2pAttemptPolicyInput | null,
  ): Promise<void> {
    try {
      if (this.#options.handoffCoordinator) {
        // Always delegate unconditionally to avoid getSnapshot/commit races;
        // P2pSafeHandoffCoordinator safely drains active Direct and no-ops otherwise.
        await this.#options.handoffCoordinator.triggerFallback(reason);
      }
    } catch {
      // Isolate sync throws and async rejections so pathController.setPolicy always runs.
    } finally {
      this.#options.pathController?.setPolicy(pathPolicy);
    }
  }

  async #applyEnvelopeSerialized(
    rawEnvelope: unknown,
    target: P2pRolloutClientTarget,
  ): Promise<P2pRolloutApplyResult> {
    const nowMs = this.#now();
    // Non-bypass invariant: NEVER allow rollout scope to override revocation, lease, or protocol.
    if (target.deviceRevoked !== false) {
      await this.#disableSafely('revoked', null);
      return Object.freeze({
        enabled: false, applied: true, reason: 'device_revoked',
        policyRevision: this.#lastRevisionAtHighestKill, killGeneration: this.#highestKillGeneration,
      });
    }
    if (target.leaseValid !== true) {
      await this.#disableSafely('lease_expired', null);
      return Object.freeze({
        enabled: false, applied: true, reason: 'lease_invalid',
        policyRevision: this.#lastRevisionAtHighestKill, killGeneration: this.#highestKillGeneration,
      });
    }
    if (target.protocolCompatible !== true) {
      await this.#disableSafely('protocol_error', null);
      return Object.freeze({
        enabled: false, applied: true, reason: 'protocol_incompatible',
        policyRevision: this.#lastRevisionAtHighestKill, killGeneration: this.#highestKillGeneration,
      });
    }
    if (!Number.isSafeInteger(nowMs) || nowMs < 0) {
      await this.#disableSafely('kill_generation', null);
      return Object.freeze({
        enabled: false, applied: true, reason: 'policy_malformed',
        policyRevision: this.#lastRevisionAtHighestKill, killGeneration: this.#highestKillGeneration,
      });
    }

    // Expire previously accepted policy fail-closed if its TTL elapsed.
    if (this.#lastAcceptedBody !== null && nowMs >= this.#lastAcceptedBody.expiresAt) {
      await this.#disableSafely('kill_generation', null);
      this.#lastAcceptedBody = null;
    }

    if (rawEnvelope === null || rawEnvelope === undefined) {
      await this.#disableSafely('kill_generation', null);
      return Object.freeze({
        enabled: false, applied: true, reason: 'policy_missing',
        policyRevision: this.#lastRevisionAtHighestKill, killGeneration: this.#highestKillGeneration,
      });
    }

    let envelope: P2pRolloutPolicyEnvelope;
    try {
      envelope = parseP2pRolloutPolicyEnvelope(rawEnvelope);
    } catch (error) {
      const code: P2pRolloutPolicyReason =
        error instanceof RolloutParseError ? error.code : 'policy_malformed';
      if (this.#lastAcceptedBody === null) this.#options.pathController?.setPolicy(null);
      return Object.freeze({
        enabled: false, applied: false, reason: code,
        policyRevision: this.#lastRevisionAtHighestKill, killGeneration: this.#highestKillGeneration,
      });
    }

    const publicKey = this.#lookupKey(envelope.authContext.signerKeyEpoch);
    if (publicKey === null) {
      if (this.#lastAcceptedBody === null) this.#options.pathController?.setPolicy(null);
      return Object.freeze({
        enabled: false, applied: false, reason: 'signer_unknown',
        policyRevision: this.#lastRevisionAtHighestKill, killGeneration: this.#highestKillGeneration,
      });
    }

    let sigOk = false;
    try {
      const preimage = encodeP2pRolloutPolicyPreimage(envelope.body);
      const sigBytes = hexToBytes(envelope.authContext.signature);
      sigOk = (await this.#options.verifyEd25519Signature(publicKey, preimage, sigBytes)) === true;
    } catch {
      sigOk = false;
    }
    if (!sigOk) {
      if (this.#lastAcceptedBody === null) this.#options.pathController?.setPolicy(null);
      return Object.freeze({
        enabled: false, applied: false, reason: 'signature_invalid',
        policyRevision: this.#lastRevisionAtHighestKill, killGeneration: this.#highestKillGeneration,
      });
    }

    const { body } = envelope;
    if (nowMs < body.issuedAt) {
      if (this.#lastAcceptedBody === null) this.#options.pathController?.setPolicy(null);
      return Object.freeze({
        enabled: false, applied: false, reason: 'policy_future_dated',
        policyRevision: body.policyRevision, killGeneration: body.killGeneration,
      });
    }
    if (nowMs >= body.expiresAt) {
      if (this.#lastAcceptedBody === null) this.#options.pathController?.setPolicy(null);
      return Object.freeze({
        enabled: false, applied: false, reason: 'policy_expired',
        policyRevision: body.policyRevision, killGeneration: body.killGeneration,
      });
    }

    const canonicalBody = serializeCanonicalJson(body);
    if (this.#highestKillGeneration !== null && body.killGeneration < this.#highestKillGeneration) {
      return Object.freeze({
        enabled: false, applied: false, reason: 'kill_generation_stale',
        policyRevision: body.policyRevision, killGeneration: body.killGeneration,
      });
    }
    if (
      this.#highestKillGeneration !== null &&
      body.killGeneration === this.#highestKillGeneration &&
      this.#lastRevisionAtHighestKill !== null
    ) {
      if (body.policyRevision < this.#lastRevisionAtHighestKill) {
        return Object.freeze({
          enabled: false, applied: false, reason: 'policy_revision_stale',
          policyRevision: body.policyRevision, killGeneration: body.killGeneration,
        });
      }
      if (
        body.policyRevision === this.#lastRevisionAtHighestKill &&
        canonicalBody !== this.#lastAcceptedCanonicalBody
      ) {
        return Object.freeze({
          enabled: false, applied: false, reason: 'policy_conflict',
          policyRevision: body.policyRevision, killGeneration: body.killGeneration,
        });
      }
    }

    // Record accepted monotonic state ONLY after full verification and freshness checks.
    this.#highestKillGeneration = body.killGeneration;
    this.#lastRevisionAtHighestKill = body.policyRevision;
    this.#lastAcceptedCanonicalBody = canonicalBody;
    this.#lastAcceptedBody = body;

    const disableReason = await this.#evaluateScope(body, target);
    if (disableReason !== null) {
      const scope = disableReason === 'remote_disabled' || disableReason === 'policy_disabled' ? 'policy' : 'local_scope';
      await this.#disableSafely('kill_generation', makeDisabledPathPolicy(body, scope));
      return Object.freeze({
        enabled: false, applied: true, reason: disableReason,
        policyRevision: body.policyRevision, killGeneration: body.killGeneration,
      });
    }
    if (body.qualityPolicy === undefined) {
      await this.#disableSafely('kill_generation', makeDisabledPathPolicy(body, 'policy'));
      return Object.freeze({
        enabled: false, applied: true, reason: 'quality_policy_missing',
        policyRevision: body.policyRevision, killGeneration: body.killGeneration,
      });
    }

    const allowedPlatforms = body.allowedPlatforms.filter(
      (p) => !body.disabledPlatforms.includes(p),
    );
    this.#options.pathController?.setPolicy(Object.freeze({
      enabled: true,
      policyRevision: body.policyRevision,
      killGeneration: body.killGeneration,
      issuedAt: body.issuedAt,
      expiresAt: body.expiresAt,
      qualityPolicy: body.qualityPolicy,
      allowedPlatforms,
    }));
    return Object.freeze({
      enabled: true, applied: true, reason: 'allowed',
      policyRevision: body.policyRevision, killGeneration: body.killGeneration,
      qualityPolicy: body.qualityPolicy,
    });
  }

  async #evaluateScope(
    body: P2pRolloutPolicyBody,
    target: P2pRolloutClientTarget,
  ): Promise<P2pRolloutPolicyReason | null> {
    if (body.remoteDisabled) return 'remote_disabled';
    if (!body.enabled) return 'policy_disabled';
    if (!body.supportedProtocolVersions.includes(target.protocolVersion)) {
      return 'protocol_incompatible';
    }
    if (body.disabledPlatforms.includes(target.platform)) return 'platform_disabled';
    if (!body.allowedPlatforms.includes(target.platform)) return 'platform_not_allowed';
    if (!STRICT_SEMVER_RE.test(target.appVersion)) return 'policy_malformed';
    if (body.disabledAppVersions.includes(target.appVersion)) return 'app_version_disabled';
    if (body.minAppVersion !== undefined && compareSemver(target.appVersion, body.minAppVersion) < 0) {
      return 'app_version_below_min';
    }
    if (body.disabledNetworkClasses.includes(target.networkClass)) return 'network_class_disabled';
    let cohortHash: string;
    try {
      cohortHash = await this.#options.sha256Cohort(body.cohortSalt, target.cohortSeed);
    } catch {
      return 'policy_malformed';
    }
    if (!LOWERCASE_SHA256_RE.test(cohortHash)) return 'policy_malformed';
    if (body.disabledCohortHashes.includes(cohortHash)) return 'cohort_disabled';
    const allowlisted = body.allowedCohortHashes?.includes(cohortHash) === true;
    if (!allowlisted && cohortBucketFromHash(cohortHash) >= body.rolloutPercent) {
      return 'outside_rollout_percent';
    }
    return null;
  }
}
