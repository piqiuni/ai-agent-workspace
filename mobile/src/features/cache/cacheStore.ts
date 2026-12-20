import {
  CACHE_ENTRY_SCHEMA,
  CACHE_PARTITION_SCHEMA,
  OfflineFoundationError,
  type CachedReadModel,
  type OfflineCacheLimits,
  type OfflineClock,
  type OfflinePersistencePolicy,
  type OfflineScope,
} from './contracts';
import { OfflinePartitionBackend } from './nativeStorage';
import {
  decodeStrictJson,
  encodeJsonBytes,
} from './strictJson';
import {
  assertAllowedKeys,
  assertCacheKey,
  assertExactKeys,
  assertNamespace,
  assertOfflineCacheLimits,
  assertOfflineScope,
  cloneSafeJson,
  isRecord,
  isSafeTimestamp,
  readClock,
  sameOfflineScope,
} from './validation';

const CACHE_STORAGE_PREFIX = 'sovrel.mobile.cache.v1:';
const ENTRY_ID_SEPARATOR = '\u0000';

interface StoredEntry {
  readonly namespace: string;
  readonly key: string;
  readonly value: unknown;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly byteLength: number;
}

interface CachePartition {
  readonly gatewayId: string;
  readonly userId: string;
  readonly entries: Map<string, StoredEntry>;
}

interface LoadedPartitions {
  readonly partitions: Map<string, CachePartition>;
  readonly raw: ReadonlyMap<string, Uint8Array>;
}

export interface OfflineCacheOptions {
  readonly policy: OfflinePersistencePolicy;
  readonly clock: OfflineClock;
  readonly limits: OfflineCacheLimits;
}

export interface PutReadModelInput<T = unknown> {
  readonly scope: OfflineScope;
  readonly namespace: string;
  readonly key: string;
  readonly value: T;
}

export interface GetReadModelInput {
  readonly scope: OfflineScope;
  readonly namespace: string;
  readonly key: string;
}

export interface ListReadModelsInput {
  readonly scope: OfflineScope;
  readonly namespace?: string;
}

export interface ReadModelSnapshotEntry<T = unknown> {
  readonly namespace: string;
  readonly key: string;
  readonly value: T;
}

export interface ReplaceReadSnapshotResult {
  readonly entries: readonly CachedReadModel[];
  readonly evictedCount: number;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function entryId(namespace: string, key: string): string {
  return `${namespace}${ENTRY_ID_SEPARATOR}${key}`;
}

function protectedId(partitionKey: string, namespace: string, key: string): string {
  return `${partitionKey}${ENTRY_ID_SEPARATOR}${namespace}${ENTRY_ID_SEPARATOR}${key}`;
}

function serializeEntry(entry: StoredEntry): Record<string, unknown> {
  return {
    schema: CACHE_ENTRY_SCHEMA,
    namespace: entry.namespace,
    key: entry.key,
    value: entry.value,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
  };
}

function measureEntry(entry: Omit<StoredEntry, 'byteLength'>): number {
  return encodeJsonBytes(serializeEntry({ ...entry, byteLength: 0 })).byteLength;
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  for (let index = 0; index < left.byteLength; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function compareStoredEntries(left: StoredEntry, right: StoredEntry): number {
  return (
    left.updatedAt - right.updatedAt ||
    left.createdAt - right.createdAt ||
    compareText(left.namespace, right.namespace) ||
    compareText(left.key, right.key)
  );
}

function serializePartition(partition: CachePartition): Uint8Array {
  const entries = [...partition.entries.values()]
    .sort(compareStoredEntries)
    .map(serializeEntry);
  return encodeJsonBytes({
    schema: CACHE_PARTITION_SCHEMA,
    gatewayId: partition.gatewayId,
    userId: partition.userId,
    entries,
  });
}

function parseEntry(value: unknown, limits: OfflineCacheLimits): StoredEntry {
  if (!isRecord(value)) throw new OfflineFoundationError('invalid_record');
  if (typeof value.schema !== 'string') throw new OfflineFoundationError('invalid_record');
  if (value.schema !== CACHE_ENTRY_SCHEMA) {
    throw new OfflineFoundationError('unknown_schema');
  }
  assertExactKeys(
    value,
    ['schema', 'namespace', 'key', 'value', 'createdAt', 'updatedAt'],
    'invalid_record',
  );
  const namespace = assertNamespace(value.namespace);
  const key = assertCacheKey(value.key);
  if (
    !isSafeTimestamp(value.createdAt) ||
    !isSafeTimestamp(value.updatedAt) ||
    value.updatedAt < value.createdAt
  ) {
    throw new OfflineFoundationError('invalid_record');
  }
  const clonedValue = cloneSafeJson(value.value);
  const withoutLength = {
    namespace,
    key,
    value: clonedValue,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
  };
  const byteLength = measureEntry(withoutLength);
  if (byteLength > limits.maxBytes) {
    throw new OfflineFoundationError('entry_too_large');
  }
  return Object.freeze({ ...withoutLength, byteLength });
}

function parsePartition(
  bytes: Uint8Array,
  limits: OfflineCacheLimits,
  expectedScope?: OfflineScope,
): CachePartition {
  const value = decodeStrictJson(bytes);
  if (!isRecord(value)) throw new OfflineFoundationError('invalid_record');
  if (typeof value.schema !== 'string') throw new OfflineFoundationError('invalid_record');
  if (value.schema !== CACHE_PARTITION_SCHEMA) {
    throw new OfflineFoundationError('unknown_schema');
  }
  assertExactKeys(
    value,
    ['schema', 'gatewayId', 'userId', 'entries'],
    'invalid_record',
  );
  const scope = assertOfflineScope({
    gatewayId: value.gatewayId,
    userId: value.userId,
  });
  if (expectedScope && !sameOfflineScope(scope, expectedScope)) {
    throw new OfflineFoundationError('scope_mismatch');
  }
  if (!Array.isArray(value.entries)) {
    throw new OfflineFoundationError('invalid_record');
  }
  const entries = new Map<string, StoredEntry>();
  for (const rawEntry of value.entries) {
    const entry = parseEntry(rawEntry, limits);
    const id = entryId(entry.namespace, entry.key);
    if (entries.has(id)) throw new OfflineFoundationError('invalid_record');
    entries.set(id, entry);
  }
  return { gatewayId: scope.gatewayId, userId: scope.userId, entries };
}

function isExpired(entry: StoredEntry, limits: OfflineCacheLimits, now: number): boolean {
  return now >= entry.updatedAt && now - entry.updatedAt >= limits.maxAgeMs;
}

function purgeExpired(
  partitions: Map<string, CachePartition>,
  limits: OfflineCacheLimits,
  now: number,
): number {
  let expiredCount = 0;
  for (const [partitionKey, partition] of partitions) {
    for (const [id, entry] of partition.entries) {
      if (isExpired(entry, limits, now)) {
        partition.entries.delete(id);
        expiredCount += 1;
      }
    }
    if (partition.entries.size === 0) partitions.delete(partitionKey);
  }
  return expiredCount;
}

function trimPartition(
  partition: CachePartition,
  limits: OfflineCacheLimits,
): void {
  const entries = [...partition.entries.entries()].sort((left, right) =>
    compareStoredEntries(left[1], right[1]),
  );
  let totalBytes = entries.reduce((sum, [, entry]) => sum + entry.byteLength, 0);
  let totalEntries = entries.length;
  for (const [id, entry] of entries) {
    if (totalEntries <= limits.maxEntries && totalBytes <= limits.maxBytes) break;
    partition.entries.delete(id);
    totalEntries -= 1;
    totalBytes -= entry.byteLength;
  }
}

interface BudgetCandidate {
  readonly partitionKey: string;
  readonly id: string;
  readonly namespace: string;
  readonly key: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly byteLength: number;
  readonly protected: boolean;
}

function applyBudget(
  partitions: Map<string, CachePartition>,
  limits: OfflineCacheLimits,
  protectedIds: ReadonlySet<string>,
): number {
  const candidates: BudgetCandidate[] = [];
  let totalEntries = 0;
  let totalBytes = 0;
  for (const [partitionKey, partition] of partitions) {
    for (const [id, entry] of partition.entries) {
      totalEntries += 1;
      totalBytes += entry.byteLength;
      candidates.push({
        partitionKey,
        id,
        namespace: entry.namespace,
        key: entry.key,
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt,
        byteLength: entry.byteLength,
        protected: protectedIds.has(protectedId(partitionKey, entry.namespace, entry.key)),
      });
    }
  }
  if (totalEntries <= limits.maxEntries && totalBytes <= limits.maxBytes) return 0;
  candidates.sort(
    (left, right) =>
      Number(left.protected) - Number(right.protected) ||
      left.updatedAt - right.updatedAt ||
      left.createdAt - right.createdAt ||
      compareText(left.partitionKey, right.partitionKey) ||
      compareText(left.namespace, right.namespace) ||
      compareText(left.key, right.key),
  );
  let evicted = 0;
  for (const candidate of candidates) {
    if (totalEntries <= limits.maxEntries && totalBytes <= limits.maxBytes) break;
    const partition = partitions.get(candidate.partitionKey);
    if (!partition?.entries.delete(candidate.id)) continue;
    totalEntries -= 1;
    totalBytes -= candidate.byteLength;
    evicted += 1;
    if (partition.entries.size === 0) partitions.delete(candidate.partitionKey);
  }
  return evicted;
}

function removeEmptyPartitions(partitions: Map<string, CachePartition>): void {
  for (const [key, partition] of partitions) {
    if (partition.entries.size === 0) partitions.delete(key);
  }
}

function viewFor<T>(
  entry: StoredEntry,
  scope: OfflineScope,
  limits: OfflineCacheLimits,
): CachedReadModel<T> {
  const remaining = Number.MAX_SAFE_INTEGER - entry.updatedAt;
  const expiresAt = entry.updatedAt + Math.min(limits.maxAgeMs, remaining);
  return Object.freeze({
    schema: CACHE_ENTRY_SCHEMA,
    scope,
    namespace: entry.namespace,
    key: entry.key,
    value: entry.value as T,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
    expiresAt,
    byteLength: entry.byteLength,
    readOnly: true,
    fromCache: true,
  });
}

function validateScopeInput<T extends { readonly scope: OfflineScope }>(
  input: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
): T {
  if (!isRecord(input)) throw new OfflineFoundationError('invalid_value');
  assertAllowedKeys(input, required, optional, 'invalid_value');
  assertOfflineScope(input.scope);
  return input as unknown as T;
}

export class OfflineReadModelCache {
  readonly #clock: OfflineClock;
  readonly #limits: OfflineCacheLimits;
  readonly #backend: OfflinePartitionBackend;
  #writeQueue: Promise<void> = Promise.resolve();

  constructor(options: OfflineCacheOptions) {
    if (!isRecord(options)) throw new OfflineFoundationError('invalid_value');
    assertExactKeys(options, ['policy', 'clock', 'limits'], 'invalid_value');
    if (
      !options.clock ||
      typeof (options.clock as OfflineClock).now !== 'function'
    ) {
      throw new OfflineFoundationError('invalid_clock');
    }
    this.#clock = options.clock as OfflineClock;
    this.#limits = assertOfflineCacheLimits(options.limits);
    this.#backend = new OfflinePartitionBackend(
      options.policy as OfflinePersistencePolicy,
      CACHE_STORAGE_PREFIX,
    );
  }

  get limits(): OfflineCacheLimits {
    return this.#limits;
  }

  async putReadModel<T>(input: PutReadModelInput<T>): Promise<CachedReadModel<T>> {
    return this.#exclusive(() => this.#putReadModel(input));
  }

  async #putReadModel<T>(input: PutReadModelInput<T>): Promise<CachedReadModel<T>> {
    const validated = validateScopeInput<PutReadModelInput<T>>(
      input,
      ['scope', 'namespace', 'key', 'value'],
    );
    const scope = assertOfflineScope(validated.scope);
    const namespace = assertNamespace(validated.namespace);
    const key = assertCacheKey(validated.key);
    const value = cloneSafeJson(validated.value, {
      maxStringChars: Math.max(this.#limits.maxBytes, 2_000_000),
    });
    const now = readClock(this.#clock);
    const loaded = await this.#loadAll();
    const partitions = loaded.partitions;
    purgeExpired(partitions, this.#limits, now);
    const partitionKey = this.#backend.storageKeyForScope(scope);
    const partition = partitions.get(partitionKey) ?? {
      gatewayId: scope.gatewayId,
      userId: scope.userId,
      entries: new Map<string, StoredEntry>(),
    };
    partitions.set(partitionKey, partition);
    const id = entryId(namespace, key);
    const existing = partition.entries.get(id);
    if (existing && now < existing.updatedAt) {
      throw new OfflineFoundationError('clock_regression');
    }
    const createdAt = existing?.createdAt ?? now;
    const withoutLength = {
      namespace,
      key,
      value,
      createdAt,
      updatedAt: now,
    };
    const byteLength = measureEntry(withoutLength);
    if (byteLength > this.#limits.maxBytes) {
      throw new OfflineFoundationError('entry_too_large');
    }
    const candidate: StoredEntry = Object.freeze({ ...withoutLength, byteLength });
    partition.entries.set(id, candidate);
    const protectedIds = new Set([
      protectedId(partitionKey, namespace, key),
    ]);
    applyBudget(partitions, this.#limits, protectedIds);
    removeEmptyPartitions(partitions);
    if (partitions.get(partitionKey)?.entries.get(id) !== candidate) {
      throw new OfflineFoundationError('entry_too_large');
    }
    await this.#commitDiff(loaded.raw, partitions);
    return viewFor<T>(candidate, scope, this.#limits);
  }

  async getReadModel<T = unknown>(
    input: GetReadModelInput,
  ): Promise<CachedReadModel<T> | null> {
    return this.#exclusive(() => this.#getReadModel<T>(input));
  }

  async #getReadModel<T = unknown>(
    input: GetReadModelInput,
  ): Promise<CachedReadModel<T> | null> {
    const validated = validateScopeInput<GetReadModelInput>(
      input,
      ['scope', 'namespace', 'key'],
    );
    const scope = assertOfflineScope(validated.scope);
    const namespace = assertNamespace(validated.namespace);
    const key = assertCacheKey(validated.key);
    const now = readClock(this.#clock);
    const partition = await this.#loadOne(scope);
    if (!partition) return null;
    for (const [id, entry] of partition.entries) {
      if (isExpired(entry, this.#limits, now)) partition.entries.delete(id);
    }
    trimPartition(partition, this.#limits);
    const entry = partition.entries.get(entryId(namespace, key));
    return entry ? viewFor<T>(entry, scope, this.#limits) : null;
  }

  async listReadModels<T = unknown>(
    input: ListReadModelsInput,
  ): Promise<readonly CachedReadModel<T>[]> {
    return this.#exclusive(() => this.#listReadModels<T>(input));
  }

  async #listReadModels<T = unknown>(
    input: ListReadModelsInput,
  ): Promise<readonly CachedReadModel<T>[]> {
    const validated = validateScopeInput<ListReadModelsInput>(
      input,
      ['scope'],
      ['namespace'],
    );
    const scope = assertOfflineScope(validated.scope);
    const namespace =
      validated.namespace === undefined ? undefined : assertNamespace(validated.namespace);
    const now = readClock(this.#clock);
    const partition = await this.#loadOne(scope);
    if (!partition) return Object.freeze([]);
    for (const [id, entry] of partition.entries) {
      if (isExpired(entry, this.#limits, now)) partition.entries.delete(id);
    }
    trimPartition(partition, this.#limits);
    const entries = [...partition.entries.values()]
      .filter((entry) => namespace === undefined || entry.namespace === namespace)
      .sort(
        (left, right) =>
          compareText(left.namespace, right.namespace) || compareText(left.key, right.key),
      )
      .map((entry) => viewFor<T>(entry, scope, this.#limits));
    return Object.freeze(entries);
  }

  async replaceReadSnapshot(
    scopeInput: OfflineScope,
    entriesInput: readonly ReadModelSnapshotEntry[],
  ): Promise<ReplaceReadSnapshotResult> {
    return this.#exclusive(() => this.#replaceReadSnapshot(scopeInput, entriesInput));
  }

  async #replaceReadSnapshot(
    scopeInput: OfflineScope,
    entriesInput: readonly ReadModelSnapshotEntry[],
  ): Promise<ReplaceReadSnapshotResult> {
    const scope = assertOfflineScope(scopeInput);
    if (!Array.isArray(entriesInput)) {
      throw new OfflineFoundationError('invalid_resync_snapshot');
    }
    const now = readClock(this.#clock);
    const newEntries = new Map<string, StoredEntry>();
    let totalBytes = 0;
    for (const item of entriesInput) {
      if (!isRecord(item)) throw new OfflineFoundationError('invalid_resync_snapshot');
      assertAllowedKeys(
        item,
        ['namespace', 'key', 'value'],
        [],
        'invalid_resync_snapshot',
      );
      const namespace = assertNamespace(item.namespace);
      const key = assertCacheKey(item.key);
      const value = cloneSafeJson(item.value, {
        maxStringChars: Math.max(this.#limits.maxBytes, 2_000_000),
      });
      const id = entryId(namespace, key);
      if (newEntries.has(id)) {
        throw new OfflineFoundationError('invalid_resync_snapshot');
      }
      const withoutLength = { namespace, key, value, createdAt: now, updatedAt: now };
      const byteLength = measureEntry(withoutLength);
      if (byteLength > this.#limits.maxBytes) {
        throw new OfflineFoundationError('entry_too_large');
      }
      totalBytes += byteLength;
      newEntries.set(id, Object.freeze({ ...withoutLength, byteLength }));
    }
    if (newEntries.size > this.#limits.maxEntries || totalBytes > this.#limits.maxBytes) {
      throw new OfflineFoundationError('value_too_large');
    }

    const loaded = await this.#loadAll();
    const partitions = loaded.partitions;
    purgeExpired(partitions, this.#limits, now);
    const partitionKey = this.#backend.storageKeyForScope(scope);
    const existingPartition = partitions.get(partitionKey);
    if (existingPartition) {
      for (const entry of existingPartition.entries.values()) {
        if (now < entry.updatedAt) {
          throw new OfflineFoundationError('clock_regression');
        }
      }
    }
    partitions.delete(partitionKey);
    if (newEntries.size > 0) {
      partitions.set(partitionKey, {
        gatewayId: scope.gatewayId,
        userId: scope.userId,
        entries: newEntries,
      });
    }
    const protectedIds = new Set(
      [...newEntries.values()].map((entry) =>
        protectedId(partitionKey, entry.namespace, entry.key),
      ),
    );
    const evictedCount = applyBudget(partitions, this.#limits, protectedIds);
    removeEmptyPartitions(partitions);
    await this.#commitDiff(loaded.raw, partitions);
    const entries = [...newEntries.values()]
      .sort(
        (left, right) =>
          compareText(left.namespace, right.namespace) || compareText(left.key, right.key),
      )
      .map((entry) => viewFor(entry, scope, this.#limits));
    return Object.freeze({
      entries: Object.freeze(entries),
      evictedCount,
    });
  }

  async clearScope(scopeInput: OfflineScope): Promise<void> {
    return this.#exclusive(async () => {
      const scope = assertOfflineScope(scopeInput);
      await this.#backend.remove(this.#backend.storageKeyForScope(scope));
    });
  }

  async clearAll(): Promise<void> {
    return this.#exclusive(async () => {
      const keys = await this.#backend.listKeys();
      await this.#backend.applyBatch(new Map(), keys);
    });
  }

  async #exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.#writeQueue.then(operation, operation);
    this.#writeQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async #loadAll(): Promise<LoadedPartitions> {
    const raw = await this.#backend.readAll();
    const partitions = new Map<string, CachePartition>();
    for (const [storageKey, bytes] of raw) {
      const partition = parsePartition(bytes, this.#limits);
      const expectedKey = this.#backend.storageKey(
        partition.gatewayId,
        partition.userId,
      );
      if (storageKey !== expectedKey) {
        throw new OfflineFoundationError('scope_mismatch');
      }
      if (partition.entries.size > 0) partitions.set(storageKey, partition);
    }
    return { partitions, raw };
  }

  async #loadOne(scope: OfflineScope): Promise<CachePartition | null> {
    const storageKey = this.#backend.storageKeyForScope(scope);
    const bytes = await this.#backend.read(storageKey);
    if (!bytes) return null;
    const partition = parsePartition(bytes, this.#limits, scope);
    if (
      this.#backend.storageKey(partition.gatewayId, partition.userId) !== storageKey
    ) {
      throw new OfflineFoundationError('scope_mismatch');
    }
    return partition;
  }

  async #commitDiff(
    original: ReadonlyMap<string, Uint8Array>,
    next: Map<string, CachePartition>,
  ): Promise<void> {
    const writes = new Map<string, Uint8Array>();
    const removes: string[] = [];
    for (const key of original.keys()) {
      if (!next.has(key)) removes.push(key);
    }
    for (const [key, partition] of next) {
      const encoded = serializePartition(partition);
      const previous = original.get(key);
      if (!previous || !sameBytes(previous, encoded)) {
        writes.set(key, encoded);
      }
    }
    if (writes.size === 0 && removes.length === 0) return;
    await this.#backend.applyBatch(writes, removes);
  }
}
