import {
  createExpoSecureKeyValueStore,
  type SecureKeyValueStore,
} from '../../security/secureKeyValueStore';
import { bytesToHex, ComposerSha256 } from './composerSha256';
import { isMobileOperationId } from '../../shared/mobileOperationIds';

const SAFE_SCOPE_PART = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,255}$/;
const SAFE_WRITE_ID = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,159}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const UNKNOWN_KEY_PREFIX = 'sovrel.composer.unknown-writes.v1.';
const PENDING_KEY_PREFIX = 'sovrel.composer.pending-writes.v1.';
const PENDING_METHODS = new Set(['sessions.send', 'sessions.interrupt']);
const PENDING_KEYS = ['operationId', 'method', 'target', 'fingerprint'];
const unknownCache = new Map<string, Set<string>>();
const pendingCache = new Map<string, Map<string, ComposerPendingOperation>>();

export interface UnknownWriteGuardScope {
  readonly gatewayId: string;
  readonly deviceId: string;
  readonly userScope: string;
  readonly sessionId: string;
}

export interface ComposerPendingOperation {
  readonly operationId: string;
  readonly method: 'sessions.send' | 'sessions.interrupt';
  readonly target: string;
  readonly fingerprint: string;
}

export interface LoadedUnknownWriteState {
  readonly unknownOperationIds: readonly string[];
  readonly pendingOperations: readonly ComposerPendingOperation[];
}

export interface ComposerUnknownWriteGuard {
  load(): Promise<LoadedUnknownWriteState>;
  record(operationId: string): Promise<void>;
  beginPending(operation: ComposerPendingOperation): Promise<void>;
  settlePending(operationId: string): Promise<void>;
}

export interface UnknownWriteGuardOptions {
  readonly storage?: SecureKeyValueStore;
}

export function createPersistentUnknownWriteGuard(
  scope: UnknownWriteGuardScope,
  options: UnknownWriteGuardOptions = {},
): ComposerUnknownWriteGuard {
  if (
    !SAFE_SCOPE_PART.test(scope.gatewayId) ||
    !SAFE_SCOPE_PART.test(scope.deviceId) ||
    !SAFE_SCOPE_PART.test(scope.userScope) ||
    !SAFE_SCOPE_PART.test(scope.sessionId)
  ) {
    throw new TypeError('invalid_unknown_write_guard_scope');
  }
  const digest = scopeDigest(scope);
  const unknownKey = `${UNKNOWN_KEY_PREFIX}${digest}`;
  const pendingKey = `${PENDING_KEY_PREFIX}${digest}`;
  const storage = options.storage ?? createExpoSecureKeyValueStore();
  return {
    async load() {
      const unknown = unknownCache.get(unknownKey) ?? new Set<string>();
      unknownCache.set(unknownKey, unknown);
      const pending = pendingCache.get(pendingKey) ?? new Map<string, ComposerPendingOperation>();
      pendingCache.set(pendingKey, pending);
      let unknownRaw: string | null;
      let pendingRaw: string | null;
      try {
        [unknownRaw, pendingRaw] = await Promise.all([
          storage.getItem(unknownKey),
          storage.getItem(pendingKey),
        ]);
      } catch {
        throw new Error('unknown_write_guard_unreadable');
      }
      if (unknownRaw !== null) {
        const parsed = parseUnknownEntries(unknownRaw);
        for (const id of parsed) unknown.add(id);
      }
      if (pendingRaw !== null) {
        for (const entry of parsePendingEntries(pendingRaw)) {
          pending.set(entry.operationId, entry);
        }
      }
      return Object.freeze({
        unknownOperationIds: Object.freeze([...unknown].sort()),
        pendingOperations: Object.freeze(
          [...pending.values()].sort((left, right) =>
            left.operationId.localeCompare(right.operationId),
          ),
        ),
      });
    },
    async record(operationId) {
      if (!isStoredWriteId(operationId)) {
        throw new Error('unknown_write_guard_invalid_id');
      }
      const cached = unknownCache.get(unknownKey) ?? new Set<string>();
      unknownCache.set(unknownKey, cached);
      cached.add(operationId);
      try {
        await storage.setItem(unknownKey, JSON.stringify([...cached].sort()));
      } catch {
        throw new Error('unknown_write_guard_unreadable');
      }
    },
    async beginPending(operation) {
      assertPendingOperation(operation);
      const pending = pendingCache.get(pendingKey) ?? new Map<string, ComposerPendingOperation>();
      pendingCache.set(pendingKey, pending);
      pending.set(operation.operationId, Object.freeze({ ...operation }));
      try {
        await storage.setItem(pendingKey, serializePending(pending));
      } catch {
        throw new Error('unknown_write_guard_unreadable');
      }
    },
    async settlePending(operationId) {
      if (!isMobileOperationId(operationId)) {
        throw new Error('unknown_write_guard_invalid_id');
      }
      const pending = pendingCache.get(pendingKey) ?? new Map<string, ComposerPendingOperation>();
      pendingCache.set(pendingKey, pending);
      const unknown = unknownCache.get(unknownKey) ?? new Set<string>();
      unknownCache.set(unknownKey, unknown);
      pending.delete(operationId);
      unknown.delete(operationId);
      try {
        await Promise.all([
          storage.setItem(pendingKey, serializePending(pending)),
          storage.setItem(unknownKey, JSON.stringify([...unknown].sort())),
        ]);
      } catch {
        throw new Error('unknown_write_guard_unreadable');
      }
    },
  };
}

export const unavailableUnknownWriteGuard: ComposerUnknownWriteGuard =
  Object.freeze({
    async load(): Promise<LoadedUnknownWriteState> {
      throw new Error('unknown_write_guard_unavailable');
    },
    async record(): Promise<void> {
      throw new Error('unknown_write_guard_unavailable');
    },
    async beginPending(): Promise<void> {
      throw new Error('unknown_write_guard_unavailable');
    },
    async settlePending(): Promise<void> {
      throw new Error('unknown_write_guard_unavailable');
    },
  });

function parseUnknownEntries(raw: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('unknown_write_guard_unreadable');
  }
  if (!Array.isArray(parsed) || parsed.some((value) => !isStoredWriteId(value))) {
    throw new Error('unknown_write_guard_unreadable');
  }
  return parsed;
}

function parsePendingEntries(raw: string): ComposerPendingOperation[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('unknown_write_guard_unreadable');
  }
  if (!Array.isArray(parsed)) throw new Error('unknown_write_guard_unreadable');
  const operations: ComposerPendingOperation[] = [];
  const ids = new Set<string>();
  for (const value of parsed) {
    try {
      const operation = assertPendingOperation(value);
      if (ids.has(operation.operationId)) throw new Error('duplicate');
      ids.add(operation.operationId);
      operations.push(operation);
    } catch {
      throw new Error('unknown_write_guard_unreadable');
    }
  }
  return operations;
}

function assertPendingOperation(value: unknown): ComposerPendingOperation {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('unknown_write_guard_invalid_pending');
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (
    keys.length !== PENDING_KEYS.length ||
    keys.some((key) => !PENDING_KEYS.includes(key)) ||
    !isMobileOperationId(record.operationId) ||
    typeof record.method !== 'string' ||
    !PENDING_METHODS.has(record.method) ||
    typeof record.target !== 'string' ||
    !SAFE_SCOPE_PART.test(record.target) ||
    typeof record.fingerprint !== 'string' ||
    !SHA256_HEX.test(record.fingerprint)
  ) {
    throw new Error('unknown_write_guard_invalid_pending');
  }
  return Object.freeze({
    operationId: record.operationId,
    method: record.method as ComposerPendingOperation['method'],
    target: record.target,
    fingerprint: record.fingerprint,
  });
}

function serializePending(
  pending: ReadonlyMap<string, ComposerPendingOperation>,
): string {
  return JSON.stringify(
    [...pending.values()].sort((left, right) =>
      left.operationId.localeCompare(right.operationId),
    ),
  );
}

function isStoredWriteId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    SAFE_WRITE_ID.test(value) &&
    (isMobileOperationId(value) ||
      value === 'upload-outcome-unknown' ||
      value === 'persistent-guard-unreadable')
  );
}

function scopeDigest(scope: UnknownWriteGuardScope): string {
  const canonical = JSON.stringify([
    scope.gatewayId,
    scope.deviceId,
    scope.userScope,
    scope.sessionId,
  ]);
  const digest = bytesToHex(
    new ComposerSha256()
      .update(new TextEncoder().encode(canonical))
      .digest(),
  );
  return digest;
}
