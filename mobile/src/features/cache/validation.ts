import {
  OfflineFoundationError,
  type OfflineCacheLimits,
  type OfflineClock,
  type OfflineDraftTarget,
  type OfflineFoundationErrorCode,
  type OfflineScope,
  type OpaqueTargetRef,
} from './contracts';
import { containsLoneSurrogate } from './strictJson';

const SENSITIVE_KEY_PARTS = [
  'apikey',
  'modelkey',
  'secret',
  'password',
  'passwd',
  'passphrase',
  'privatekey',
  'keymaterial',
  'authorization',
  'cookie',
  'credential',
  'bearer',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'authtoken',
  'sessiontoken',
  'csrftoken',
  'pairingcode',
  'joincredential',
] as const;

const SECRET_TEXT_PATTERNS: readonly RegExp[] = [
  /-----BEGIN(?: [A-Z0-9]+)* PRIVATE KEY-----/,
  /-----BEGIN PGP PRIVATE KEY BLOCK-----/i,
  /PuTTY-User-Key-File-[23]:/i,
  /\b(?:set-cookie|cookie)\s*:/i,
  /\b(?:session|sessionid|session_id|sid|csrftoken|csrf_token|connect\.sid)=[A-Za-z0-9._~+/-]{8,}/i,
  /\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*/i,
  /\bBasic\s+[A-Za-z0-9+/]{16,}={0,2}/i,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/,
  /(?:^|[^A-Za-z0-9])sk-[A-Za-z0-9_-]{10,}/,
  /AIza[0-9A-Za-z_-]{20,}/,
  /\bgsk_[A-Za-z0-9]{20,}/,
  /\bxai-[A-Za-z0-9]{20,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\b(?:api[_-]?key|secret|password|passwd|passphrase|access[_-]?token|auth[_-]?token)\s*[:=]\s*["']?[A-Za-z0-9._~+/-]{12,}/i,
];

const ABSOLUTE_PATH_PATTERNS: readonly RegExp[] = [
  /(?:^|[^A-Za-z0-9])[A-Za-z]:[\\/](?:[^\s"'`<>|]*)/,
  /(?:^|[^\\])\\\\[A-Za-z0-9_.$-]+\\[A-Za-z0-9_.$-]+/,
  /(?:^|[\s"'([{=:,;])\/(?:Users|home|var|tmp|etc|opt|root|private|mnt|Volumes|workspace|workspaces|projects|app|usr|srv|bin|lib)(?:\/[^\s"'`)]*)?/,
  /(?:^|[\s"'([{=:,;])\/(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]*/,
  /(?:^|[\s"'([{=:,;])~[\\/][^\s"'`<>|]*/,
  /file:\/{2,3}[^\s"'`<>|]+/i,
];

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function assertExactKeys(
  value: Record<string, unknown>,
  expected: readonly string[],
  missingCode: OfflineFoundationErrorCode = 'invalid_record',
): void {
  const keys = Object.keys(value);
  for (const key of expected) {
    if (!keys.includes(key)) throw new OfflineFoundationError(missingCode);
  }
  if (keys.length !== expected.length) throw new OfflineFoundationError('unknown_field');
}

export function assertAllowedKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
  missingCode: OfflineFoundationErrorCode = 'invalid_value',
): void {
  const keys = Object.keys(value);
  for (const key of required) {
    if (!keys.includes(key)) throw new OfflineFoundationError(missingCode);
  }
  const allowed = new Set([...required, ...optional]);
  if (keys.some((key) => !allowed.has(key))) {
    throw new OfflineFoundationError('unknown_field');
  }
}

export function readClock(clock: OfflineClock): number {
  if (!clock || typeof clock.now !== 'function') {
    throw new OfflineFoundationError('invalid_clock');
  }
  let value: unknown;
  try {
    value = clock.now();
  } catch {
    throw new OfflineFoundationError('invalid_clock');
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new OfflineFoundationError('invalid_clock');
  }
  return value;
}

export function isSafeTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isSensitiveObjectKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (
    normalized === 'auth' ||
    normalized === 'token' ||
    normalized === 'header' ||
    normalized === 'headers' ||
    normalized === 'requestheaders' ||
    normalized === 'responseheaders'
  ) {
    return true;
  }
  return SENSITIVE_KEY_PARTS.some((part) => normalized.includes(part));
}

export function assertNoSecretText(value: string): void {
  if (SECRET_TEXT_PATTERNS.some((pattern) => pattern.test(value))) {
    throw new OfflineFoundationError('secret_value');
  }
}

export function assertNoRawAbsolutePath(value: string): void {
  if (ABSOLUTE_PATH_PATTERNS.some((pattern) => pattern.test(value))) {
    throw new OfflineFoundationError('absolute_path');
  }
}

function assertOpaqueIdentifier(
  value: unknown,
  code: 'invalid_scope' | 'invalid_id' | 'invalid_key',
  maxLength: number,
): string {
  if (
    typeof value !== 'string' ||
    value.length < 1 ||
    value.length > maxLength ||
    !/^[A-Za-z0-9][A-Za-z0-9._:@+_-]*$/.test(value)
  ) {
    throw new OfflineFoundationError(code);
  }
  assertNoSecretText(value);
  return value;
}

export function assertOfflineScope(value: unknown): OfflineScope {
  if (!isRecord(value)) throw new OfflineFoundationError('invalid_scope');
  assertExactKeys(value, ['gatewayId', 'userId'], 'invalid_scope');
  return Object.freeze({
    gatewayId: assertOpaqueIdentifier(value.gatewayId, 'invalid_scope', 128),
    userId: assertOpaqueIdentifier(value.userId, 'invalid_scope', 128),
  });
}

export function sameOfflineScope(left: OfflineScope, right: OfflineScope): boolean {
  return left.gatewayId === right.gatewayId && left.userId === right.userId;
}

export function assertNamespace(value: unknown): string {
  if (
    typeof value !== 'string' ||
    !/^[a-z][a-z0-9.-]{0,63}$/.test(value)
  ) {
    throw new OfflineFoundationError('invalid_namespace');
  }
  return value;
}

export function assertCacheKey(value: unknown): string {
  return assertOpaqueIdentifier(value, 'invalid_key', 192);
}

export function assertRecordId(value: unknown, maxLength = 192): string {
  return assertOpaqueIdentifier(value, 'invalid_id', maxLength);
}

export function assertMethodName(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value.length > 128 ||
    !/^[a-z][a-z0-9_-]*(?:\.[a-z][a-z0-9_-]*)+$/.test(value)
  ) {
    throw new OfflineFoundationError('invalid_method');
  }
  assertNoSecretText(value);
  return value;
}

export function assertDraftTarget(value: unknown): OfflineDraftTarget {
  if (!isRecord(value)) throw new OfflineFoundationError('invalid_target');
  assertAllowedKeys(value, ['kind'], ['id'], 'invalid_target');
  const kind = assertNamespace(value.kind);
  if (value.id === undefined) return Object.freeze({ kind });
  return Object.freeze({ kind, id: assertRecordId(value.id) });
}

export function assertOpaqueTargetRef(value: unknown): OpaqueTargetRef {
  if (!isRecord(value)) throw new OfflineFoundationError('invalid_target');
  assertExactKeys(value, ['kind', 'id'], 'invalid_target');
  return Object.freeze({
    kind: assertNamespace(value.kind),
    id: assertRecordId(value.id),
  });
}

export function assertOfflineCacheLimits(value: unknown): OfflineCacheLimits {
  if (!isRecord(value)) throw new OfflineFoundationError('invalid_limits');
  assertExactKeys(value, ['maxEntries', 'maxBytes', 'maxAgeMs'], 'invalid_limits');
  const { maxEntries, maxBytes, maxAgeMs } = value;
  if (
    typeof maxEntries !== 'number' ||
    !Number.isSafeInteger(maxEntries) ||
    maxEntries < 1 ||
    typeof maxBytes !== 'number' ||
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 1 ||
    typeof maxAgeMs !== 'number' ||
    !Number.isSafeInteger(maxAgeMs) ||
    maxAgeMs < 1
  ) {
    throw new OfflineFoundationError('invalid_limits');
  }
  return Object.freeze({ maxEntries, maxBytes, maxAgeMs });
}

export function assertSafeText(
  value: unknown,
  maxChars: number,
): string {
  if (typeof value !== 'string' || containsLoneSurrogate(value)) {
    throw new OfflineFoundationError('invalid_value');
  }
  if (value.length > maxChars) {
    throw new OfflineFoundationError('value_too_large');
  }
  assertNoSecretText(value);
  assertNoRawAbsolutePath(value);
  return value;
}

interface SafeJsonOptions {
  readonly maxDepth?: number;
  readonly maxNodes?: number;
  readonly maxStringChars?: number;
}

export function assertSafeJsonValue(
  value: unknown,
  options: SafeJsonOptions = {},
): void {
  const maxDepth = options.maxDepth ?? 16;
  const maxNodes = options.maxNodes ?? 50_000;
  const maxStringChars = options.maxStringChars ?? Number.MAX_SAFE_INTEGER;
  const active = new Set<object>();
  let nodeCount = 0;

  const visit = (entry: unknown, depth: number): void => {
    if (depth > maxDepth) throw new OfflineFoundationError('value_too_large');
    nodeCount += 1;
    if (nodeCount > maxNodes) throw new OfflineFoundationError('value_too_large');
    if (entry === null || typeof entry === 'boolean') return;
    if (typeof entry === 'number') {
      if (!Number.isFinite(entry)) throw new OfflineFoundationError('invalid_value');
      return;
    }
    if (typeof entry === 'string') {
      if (containsLoneSurrogate(entry)) throw new OfflineFoundationError('invalid_value');
      if (entry.length > maxStringChars) {
        throw new OfflineFoundationError('value_too_large');
      }
      assertNoSecretText(entry);
      assertNoRawAbsolutePath(entry);
      return;
    }
    if (Array.isArray(entry)) {
      if (active.has(entry)) throw new OfflineFoundationError('invalid_value');
      for (const key of Reflect.ownKeys(entry)) {
        if (typeof key !== 'string') throw new OfflineFoundationError('invalid_value');
        if (key === 'length') continue;
        if (!/^(?:0|[1-9]\d*)$/.test(key) || Number(key) >= entry.length) {
          throw new OfflineFoundationError('invalid_value');
        }
        const descriptor = Object.getOwnPropertyDescriptor(entry, key);
        if (!descriptor || !('value' in descriptor) || !descriptor.enumerable) {
          throw new OfflineFoundationError('invalid_value');
        }
      }
      active.add(entry);
      for (let index = 0; index < entry.length; index += 1) {
        if (!Object.prototype.hasOwnProperty.call(entry, index)) {
          throw new OfflineFoundationError('invalid_value');
        }
        visit(entry[index], depth + 1);
      }
      active.delete(entry);
      return;
    }
    if (!isRecord(entry)) throw new OfflineFoundationError('invalid_value');
    const prototype = Object.getPrototypeOf(entry);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new OfflineFoundationError('invalid_value');
    }
    if (active.has(entry)) throw new OfflineFoundationError('invalid_value');
    active.add(entry);
    for (const key of Reflect.ownKeys(entry)) {
      if (typeof key !== 'string') {
        throw new OfflineFoundationError('invalid_value');
      }
      if (
        key.length === 0 ||
        key.length > 256 ||
        /[\u0000-\u001f\u007f]/.test(key) ||
        key === '__proto__' ||
        key === 'prototype' ||
        key === 'constructor'
      ) {
        throw new OfflineFoundationError('invalid_value');
      }
      if (key === 'toJSON') {
        throw new OfflineFoundationError('invalid_value');
      }
      const descriptor = Object.getOwnPropertyDescriptor(entry, key);
      if (!descriptor || !('value' in descriptor) || !descriptor.enumerable) {
        throw new OfflineFoundationError('invalid_value');
      }
      if (isSensitiveObjectKey(key)) {
        throw new OfflineFoundationError('sensitive_field');
      }
      assertNoSecretText(key);
      assertNoRawAbsolutePath(key);
      visit(descriptor.value, depth + 1);
    }
    active.delete(entry);
  };

  visit(value, 0);
}

function deepFreeze<T>(value: T): T {
  if (!value || typeof value !== 'object') return value;
  for (const child of Object.values(value as Record<string, unknown>)) {
    deepFreeze(child);
  }
  return Object.freeze(value);
}

export function cloneSafeJson<T>(
  value: T,
  options: SafeJsonOptions = {},
): T {
  assertSafeJsonValue(value, options);
  return deepFreeze(cloneValidatedJson(value)) as T;
}

function cloneValidatedJson(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((entry) => cloneValidatedJson(entry));
  const output: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>)) {
    output[key] = cloneValidatedJson((value as Record<string, unknown>)[key]);
  }
  return output;
}
