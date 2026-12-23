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
const CONNECTION_UNKNOWN_KEY_PREFIX = 'sovrel.composer.connection-unknown-writes.v1.';
const CONNECTION_AGGREGATE_SCHEMA = 'sovrel-composer-connection-unknown-v1';
const CONNECTION_SESSION_DIGEST = /^[0-9a-f]{64}$/;
const MAX_CONNECTION_SESSIONS = 256;
const MAX_CONNECTION_OPERATION_IDS = 4096;
const MAX_CONNECTION_AGGREGATE_BYTES = 512 * 1024;
const PENDING_METHODS = new Set(['sessions.send', 'sessions.interrupt']);
const PENDING_KEYS = ['operationId', 'method', 'target', 'fingerprint'];
const unknownCache = new Map<string, Set<string>>();
const pendingCache = new Map<string, Map<string, ComposerPendingOperation>>();
const connectionWriteQueues = new Map<string, Promise<void>>();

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

export type ConnectionUnknownWriteScope = Pick<
  UnknownWriteGuardScope,
  'gatewayId' | 'deviceId' | 'userScope'
>;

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
  const connectionScope: ConnectionUnknownWriteScope = {
    gatewayId: scope.gatewayId,
    deviceId: scope.deviceId,
    userScope: scope.userScope,
  };
  const storage = options.storage ?? createExpoSecureKeyValueStore();
  const connectionIds = (
    unknown: ReadonlySet<string>,
    pending: ReadonlyMap<string, ComposerPendingOperation>,
  ): readonly string[] =>
    Object.freeze([...new Set([...unknown, ...pending.keys()])].sort());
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
      if (unknownRaw !== null || pendingRaw !== null) {
        try {
          await updateConnectionUnknownAggregate(
            connectionScope,
            storage,
            { mode: 'replace', operationIds: connectionIds(unknown, pending) },
          );
        } catch {
          throw new Error('unknown_write_guard_unreadable');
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
        await updateConnectionUnknownAggregate(
          connectionScope,
          storage,
          { mode: 'add', operationId },
        );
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
        await updateConnectionUnknownAggregate(
          connectionScope,
          storage,
          { mode: 'add', operationId: operation.operationId },
        );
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
        await updateConnectionUnknownAggregate(
          connectionScope,
          storage,
          { mode: 'remove', operationId },
        );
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

export function composerConnectionUnknownWriteKey(
  scope: ConnectionUnknownWriteScope,
): string {
  if (
    !SAFE_SCOPE_PART.test(scope.gatewayId) ||
    !SAFE_SCOPE_PART.test(scope.deviceId) ||
    !SAFE_SCOPE_PART.test(scope.userScope)
  ) {
    throw new TypeError('invalid_unknown_write_guard_scope');
  }
  return `${CONNECTION_UNKNOWN_KEY_PREFIX}${connectionScopeDigest(scope)}`;
}

export async function loadComposerConnectionUnknownOperationIds(
  scope: ConnectionUnknownWriteScope,
  storage: SecureKeyValueStore = createExpoSecureKeyValueStore(),
): Promise<readonly string[]> {
  const key = composerConnectionUnknownWriteKey(scope);
  const pendingWrite = connectionWriteQueues.get(key);
  if (pendingWrite) await pendingWrite;
  let raw: string | null;
  try {
    raw = await storage.getItem(key);
  } catch {
    throw new Error('unknown_write_guard_unreadable');
  }
  if (raw === null) return Object.freeze([]);
  const sessions = parseConnectionUnknownAggregate(raw);
  return Object.freeze([...new Set([...sessions.values()].flat())].sort());
}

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

function parseConnectionUnknownAggregate(raw: string): Map<string, readonly string[]> {
  if (typeof raw !== 'string' || raw.length > MAX_CONNECTION_AGGREGATE_BYTES) {
    throw new Error('unknown_write_guard_unreadable');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('unknown_write_guard_unreadable');
  }
  if (
    !isPlainRecord(parsed) ||
    Object.keys(parsed).sort().join(',') !== 'schema,sessions' ||
    parsed.schema !== CONNECTION_AGGREGATE_SCHEMA ||
    !isPlainRecord(parsed.sessions)
  ) {
    throw new Error('unknown_write_guard_unreadable');
  }
  const sessionKeys = Object.keys(parsed.sessions);
  if (sessionKeys.length > MAX_CONNECTION_SESSIONS) {
    throw new Error('unknown_write_guard_unreadable');
  }
  const sessions = new Map<string, readonly string[]>();
  let total = 0;
  for (const sessionDigest of sessionKeys) {
    const values = parsed.sessions[sessionDigest];
    if (
      !CONNECTION_SESSION_DIGEST.test(sessionDigest) ||
      !Array.isArray(values) ||
      values.length > MAX_CONNECTION_OPERATION_IDS
    ) {
      throw new Error('unknown_write_guard_unreadable');
    }
    const ids = new Set<string>();
    for (const value of values) {
      if (!isStoredWriteId(value) || ids.has(value)) {
        throw new Error('unknown_write_guard_unreadable');
      }
      ids.add(value);
    }
    total += ids.size;
    if (total > MAX_CONNECTION_OPERATION_IDS) {
      throw new Error('unknown_write_guard_unreadable');
    }
    sessions.set(sessionDigest, Object.freeze([...ids].sort()));
  }
  return sessions;
}

function serializeConnectionUnknownAggregate(
  sessions: ReadonlyMap<string, readonly string[]>,
): string {
  return JSON.stringify({
    schema: CONNECTION_AGGREGATE_SCHEMA,
    sessions: Object.fromEntries(
      [...sessions.entries()]
        .filter(([, ids]) => ids.length > 0)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([sessionDigest, ids]) => [sessionDigest, [...ids].sort()]),
    ),
  });
}

async function updateConnectionUnknownAggregate(
  scope: ConnectionUnknownWriteScope,
  storage: SecureKeyValueStore,
  change:
    | { readonly mode: 'replace'; readonly operationIds: readonly string[] }
    | { readonly mode: 'add' | 'remove'; readonly operationId: string },
): Promise<void> {
  const key = composerConnectionUnknownWriteKey(scope);
  const sessionDigest = connectionScopeDigest(scope);
  if (change.mode === 'replace') {
    if (
      change.operationIds.length > MAX_CONNECTION_OPERATION_IDS ||
      change.operationIds.some((operationId) => !isStoredWriteId(operationId))
    ) {
      throw new Error('unknown_write_guard_unreadable');
    }
  } else if (!isStoredWriteId(change.operationId)) {
    throw new Error('unknown_write_guard_unreadable');
  }
  await connectionWriteExclusive(key, async () => {
    let raw: string | null;
    try {
      raw = await storage.getItem(key);
    } catch {
      throw new Error('unknown_write_guard_unreadable');
    }
    const sessions =
      raw === null ? new Map<string, readonly string[]>() : parseConnectionUnknownAggregate(raw);
    const current = sessions.get(sessionDigest) ?? [];
    const next =
      change.mode === 'replace'
        ? [...new Set(change.operationIds)].sort()
        : change.mode === 'add'
          ? [...new Set([...current, change.operationId])].sort()
          : current.filter((operationId) => operationId !== change.operationId);
    if (next.length > MAX_CONNECTION_OPERATION_IDS) {
      throw new Error('unknown_write_guard_unreadable');
    }
    if (next.length === 0) {
      sessions.delete(sessionDigest);
    } else {
      if (!sessions.has(sessionDigest) && sessions.size >= MAX_CONNECTION_SESSIONS) {
        throw new Error('unknown_write_guard_unreadable');
      }
      sessions.set(sessionDigest, Object.freeze(next));
    }
    try {
      await storage.setItem(key, serializeConnectionUnknownAggregate(sessions));
    } catch {
      throw new Error('unknown_write_guard_unreadable');
    }
  });
}

function connectionWriteExclusive<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = connectionWriteQueues.get(key) ?? Promise.resolve();
  const run = previous.then(task, task);
  const settled = run.then(
    () => undefined,
    () => undefined,
  );
  connectionWriteQueues.set(key, settled);
  void settled.then(() => {
    if (connectionWriteQueues.get(key) === settled) connectionWriteQueues.delete(key);
  });
  return run;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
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

function connectionScopeDigest(scope: ConnectionUnknownWriteScope): string {
  const canonical = JSON.stringify([scope.gatewayId, scope.deviceId, scope.userScope]);
  return bytesToHex(
    new ComposerSha256().update(new TextEncoder().encode(canonical)).digest(),
  );
}
