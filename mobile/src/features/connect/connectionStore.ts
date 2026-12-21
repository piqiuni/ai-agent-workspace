import type { SecureKeyValueStore } from '../../security/secureKeyValueStore';
import { assertSafeApprovedGatewayRecord } from './connectionSchema';
import type { ApprovedGatewayRecord } from './types';

export interface ConnectionMetadataStore {
  list(): Promise<readonly ApprovedGatewayRecord[]>;
  get(recordId: string): Promise<ApprovedGatewayRecord | null>;
  save(record: ApprovedGatewayRecord): Promise<void>;
  updateLastConnectedAt(recordId: string, at: number): Promise<ApprovedGatewayRecord | null>;
  remove(recordId: string): Promise<void>;
  retry(): Promise<void>;
}

function cloneRecord(record: ApprovedGatewayRecord): ApprovedGatewayRecord {
  return JSON.parse(JSON.stringify(record)) as ApprovedGatewayRecord;
}

const STORE_KEY_PREFIX = 'sovrel.mobile.connection.v1.generation';
const MANIFEST_KEY = 'sovrel.mobile.connection.v1.manifest';
const CHUNK_BYTES = 1_400;
const MAX_SNAPSHOT_CHARS = 64_000;
const MAX_RECORDS = 16;
const MAX_CHUNKS = 128;

interface StoredSnapshotManifest {
  readonly v: 1;
  readonly generation: number;
  readonly chunks: number;
  readonly length: number;
  readonly staleGenerations: readonly StaleGeneration[];
}

interface StaleGeneration {
  readonly generation: number;
  readonly chunks: number;
}

export class ConnectionStoreCleanupError extends Error {
  readonly code = 'connection_store_cleanup_pending';
  readonly retryable = true;

  constructor() {
    super('connection_store_cleanup_pending');
    this.name = 'ConnectionStoreCleanupError';
  }
}

function corruptStore(): never {
  throw new Error('connection_store_corrupt');
}

function parseManifest(raw: string): StoredSnapshotManifest {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    corruptStore();
  }
  if (
    !isRecord(value) ||
    Object.keys(value).sort().join(',') !==
      'chunks,generation,length,staleGenerations,v' ||
    value.v !== 1 ||
    typeof value.generation !== 'number' ||
    !Number.isSafeInteger(value.generation) ||
    value.generation <= 0 ||
    typeof value.chunks !== 'number' ||
    !Number.isSafeInteger(value.chunks) ||
    value.chunks < 1 ||
    value.chunks > MAX_CHUNKS ||
    typeof value.length !== 'number' ||
    !Number.isSafeInteger(value.length) ||
    value.length < 2 ||
    value.length > MAX_SNAPSHOT_CHARS ||
    !Array.isArray(value.staleGenerations) ||
    value.staleGenerations.length > 16 ||
    value.staleGenerations.some((entry) => {
      if (
        !isRecord(entry) ||
        Object.keys(entry).sort().join(',') !== 'chunks,generation'
      ) {
        return true;
      }
      return (
        typeof entry.generation !== 'number' ||
        !Number.isSafeInteger(entry.generation) ||
        entry.generation <= 0 ||
        entry.generation === value.generation ||
        typeof entry.chunks !== 'number' ||
        !Number.isSafeInteger(entry.chunks) ||
        entry.chunks < 1 ||
        entry.chunks > MAX_CHUNKS
      );
    }) ||
    new Set(
      value.staleGenerations.map(
        (entry) => (entry as { generation: number }).generation,
      ),
    ).size !== value.staleGenerations.length
  ) {
    corruptStore();
  }
  return Object.freeze({
    v: 1,
    generation: value.generation,
    chunks: value.chunks,
    length: value.length,
    staleGenerations: Object.freeze(
      value.staleGenerations.map((entry) => {
        const stale = entry as { generation: number; chunks: number };
        return Object.freeze({
          generation: stale.generation,
          chunks: stale.chunks,
        });
      }),
    ),
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function chunkKey(generation: number, chunk: number): string {
  return `${STORE_KEY_PREFIX}.${generation}.chunk.${chunk}`;
}

function splitSecureChunks(value: string): string[] {
  if (value.length > MAX_SNAPSHOT_CHARS) throw new RangeError('connection_store_too_large');
  const encoder = new TextEncoder();
  const chunks: string[] = [];
  let chunk = '';
  let bytes = 0;
  for (const character of value) {
    const characterBytes = encoder.encode(character).byteLength;
    if (characterBytes > CHUNK_BYTES) throw new RangeError('connection_store_too_large');
    if (bytes + characterBytes > CHUNK_BYTES && chunk.length > 0) {
      chunks.push(chunk);
      chunk = '';
      bytes = 0;
    }
    chunk += character;
    bytes += characterBytes;
  }
  if (chunk.length > 0) chunks.push(chunk);
  return chunks;
}

function decodeSnapshot(raw: string): ApprovedGatewayRecord[] {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    corruptStore();
  }
  if (!Array.isArray(value) || value.length > MAX_RECORDS) corruptStore();
  const ids = new Set<string>();
  const records = value.map((candidate) => {
    if (!isRecord(candidate) || typeof candidate.recordId !== 'string') corruptStore();
    const record = candidate as unknown as ApprovedGatewayRecord;
    try {
      assertSafeApprovedGatewayRecord(record);
    } catch {
      corruptStore();
    }
    if (ids.has(record.recordId)) corruptStore();
    ids.add(record.recordId);
    return record;
  });
  return records.sort((left, right) => left.recordId.localeCompare(right.recordId));
}

/**
 * Durable metadata store for approved Gateway connections. SecureStore has
 * platform value-size limits, so a generation is split into bounded chunks;
 * the manifest is replaced last so a process death cannot expose half a JSON
 * document as a valid connection.
 */
export class SecureConnectionMetadataStore implements ConnectionMetadataStore {
  readonly #backend: SecureKeyValueStore;
  #tail: Promise<void> = Promise.resolve();

  constructor(backend: SecureKeyValueStore) {
    this.#backend = backend;
  }

  list(): Promise<readonly ApprovedGatewayRecord[]> {
    return this.#serialized(async () => {
      const state = await this.#readState();
      return state.records.map((record) => cloneRecord(record));
    });
  }

  get(recordId: string): Promise<ApprovedGatewayRecord | null> {
    return this.#serialized(async () => {
      const state = await this.#readState();
      const record = state.records.find((item) => item.recordId === recordId);
      return record ? cloneRecord(record) : null;
    });
  }

  save(record: ApprovedGatewayRecord): Promise<void> {
    return this.#serialized(async () => {
      assertSafeApprovedGatewayRecord(record);
      const state = await this.#readState();
      const next = state.records.filter((item) => item.recordId !== record.recordId);
      next.push(cloneRecord(record));
      await this.#writeSnapshot(next, state.manifest);
    });
  }

  updateLastConnectedAt(
    recordId: string,
    at: number,
  ): Promise<ApprovedGatewayRecord | null> {
    return this.#serialized(async () => {
      if (!Number.isSafeInteger(at) || at <= 0) {
        throw new TypeError('invalid_connection_timestamp');
      }
      const state = await this.#readState();
      const current = state.records;
      const index = current.findIndex((item) => item.recordId === recordId);
      if (index < 0) return null;
      const updated = Object.freeze({ ...current[index]!, lastConnectedAt: at });
      current[index] = updated;
      await this.#writeSnapshot(current, state.manifest);
      return cloneRecord(updated);
    });
  }

  remove(recordId: string): Promise<void> {
    return this.#serialized(async () => {
      const state = await this.#readState();
      const current = state.records;
      const next = current.filter((item) => item.recordId !== recordId);
      if (next.length === current.length) return;
      await this.#writeSnapshot(next, state.manifest);
    });
  }

  retry(): Promise<void> {
    return this.#serialized(async () => {
      await this.#readState();
    });
  }

  #serialized<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.#tail.then(operation, operation);
    this.#tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async #readState(): Promise<{
    readonly manifest: StoredSnapshotManifest | null;
    readonly records: ApprovedGatewayRecord[];
  }> {
    const rawManifest = await this.#backend.getItem(MANIFEST_KEY);
    if (rawManifest === null) return { manifest: null, records: [] };
    const manifest = await this.#cleanupPending(parseManifest(rawManifest));
    const values = await Promise.all(
      Array.from(
        { length: manifest.chunks },
        (_, index) => this.#backend.getItem(chunkKey(manifest.generation, index)),
      ),
    );
    if (values.some((value) => value === null)) corruptStore();
    const encoder = new TextEncoder();
    if (
      values.some(
        (value) => encoder.encode(value ?? '').byteLength > CHUNK_BYTES,
      )
    ) {
      corruptStore();
    }
    const serialized = values.join('');
    if (serialized.length !== manifest.length) corruptStore();
    return { manifest, records: decodeSnapshot(serialized) };
  }

  async #writeSnapshot(
    records: ApprovedGatewayRecord[],
    previous: StoredSnapshotManifest | null,
  ): Promise<void> {
    if (records.length > MAX_RECORDS) throw new RangeError('connection_store_full');
    for (const record of records) assertSafeApprovedGatewayRecord(record);
    const sorted = [...records].sort((left, right) =>
      left.recordId.localeCompare(right.recordId));
    const serialized = JSON.stringify(sorted);
    const values = splitSecureChunks(serialized);
    const chunks = values.length;
    if (chunks < 1 || chunks > MAX_CHUNKS) {
      throw new RangeError('connection_store_too_large');
    }
    const generation = (previous?.generation ?? 0) + 1;
    if (!Number.isSafeInteger(generation) || generation <= 0) corruptStore();
    for (let index = 0; index < chunks; index += 1) {
      await this.#backend.setItem(
        chunkKey(generation, index),
        values[index]!,
      );
    }
    const manifest: StoredSnapshotManifest = Object.freeze({
      v: 1,
      generation,
      chunks,
      length: serialized.length,
      staleGenerations: Object.freeze([
        ...(previous?.staleGenerations ?? []),
        ...(previous
          ? [Object.freeze({
              generation: previous.generation,
              chunks: previous.chunks,
            })]
          : []),
      ]),
    });
    await this.#backend.setItem(MANIFEST_KEY, JSON.stringify(manifest));
    await this.#cleanupPending(manifest);
  }

  async #cleanupPending(
    manifest: StoredSnapshotManifest,
  ): Promise<StoredSnapshotManifest> {
    if (manifest.staleGenerations.length === 0) return manifest;
    const deletions = manifest.staleGenerations.flatMap((stale) =>
      Array.from(
        { length: stale.chunks },
        (_, index) => this.#backend.deleteItem(chunkKey(stale.generation, index)),
      ),
    );
    const results = await Promise.allSettled(deletions);
    if (results.some((result) => result.status === 'rejected')) {
      throw new ConnectionStoreCleanupError();
    }
    const cleaned: StoredSnapshotManifest = Object.freeze({
      ...manifest,
      staleGenerations: Object.freeze([]),
    });
    try {
      await this.#backend.setItem(MANIFEST_KEY, JSON.stringify(cleaned));
    } catch {
      throw new ConnectionStoreCleanupError();
    }
    return cleaned;
  }
}

export class InMemoryConnectionMetadataStore implements ConnectionMetadataStore {
  readonly #records = new Map<string, ApprovedGatewayRecord>();

  async list(): Promise<readonly ApprovedGatewayRecord[]> {
    return [...this.#records.values()].map(cloneRecord);
  }

  async get(recordId: string): Promise<ApprovedGatewayRecord | null> {
    const record = this.#records.get(recordId);
    return record ? cloneRecord(record) : null;
  }

  async save(record: ApprovedGatewayRecord): Promise<void> {
    assertSafeApprovedGatewayRecord(record);
    this.#records.set(record.recordId, cloneRecord(record));
  }

  async updateLastConnectedAt(
    recordId: string,
    at: number,
  ): Promise<ApprovedGatewayRecord | null> {
    const current = this.#records.get(recordId);
    if (!current) return null;
    if (!Number.isSafeInteger(at) || at <= 0) {
      throw new TypeError('invalid_connection_timestamp');
    }
    const updated = Object.freeze({ ...current, lastConnectedAt: at });
    this.#records.set(recordId, cloneRecord(updated));
    return cloneRecord(updated);
  }

  async remove(recordId: string): Promise<void> {
    this.#records.delete(recordId);
  }

  async retry(): Promise<void> {}
}
