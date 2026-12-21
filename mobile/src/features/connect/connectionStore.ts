import {
  isCanonicalHexDigest,
  isRecordWithoutSecrets,
} from '../../security/contracts';
import type { SecureKeyValueStore } from '../../security/secureKeyValueStore';
import type { ApprovedGatewayRecord } from './types';

export interface ConnectionMetadataStore {
  list(): Promise<readonly ApprovedGatewayRecord[]>;
  get(recordId: string): Promise<ApprovedGatewayRecord | null>;
  save(record: ApprovedGatewayRecord): Promise<void>;
  updateLastConnectedAt(recordId: string, at: number): Promise<ApprovedGatewayRecord | null>;
  remove(recordId: string): Promise<void>;
}

function cloneRecord(record: ApprovedGatewayRecord): ApprovedGatewayRecord {
  return JSON.parse(JSON.stringify(record)) as ApprovedGatewayRecord;
}

function assertSafeRecord(record: ApprovedGatewayRecord): void {
  if (record.schemaVersion !== 'sovrel-mobile-gateway-v1') {
    throw new TypeError('invalid_connection_record');
  }
  if (
    !record.recordId.startsWith('mgw:v1:') ||
    !isCanonicalHexDigest(record.deviceKeyFingerprint) ||
    !isCanonicalHexDigest(record.bootstrapDigest) ||
    !isCanonicalHexDigest(record.capabilitySetDigest) ||
    !Number.isSafeInteger(record.deviceKeyEpoch) ||
    record.deviceKeyEpoch <= 0 ||
    !Number.isSafeInteger(record.grantRevision) ||
    record.grantRevision <= 0 ||
    !Number.isSafeInteger(record.approvedAt) ||
    record.approvedAt <= 0 ||
    !isRecordWithoutSecrets(record)
  ) {
    throw new TypeError('unsafe_connection_record');
  }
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
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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
    Object.keys(value).length !== 4 ||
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
    value.length > MAX_SNAPSHOT_CHARS
  ) {
    corruptStore();
  }
  return Object.freeze({
    v: 1,
    generation: value.generation,
    chunks: value.chunks,
    length: value.length,
  });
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
      assertSafeRecord(record);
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
    return this.#serialized(async () =>
      (await this.#readSnapshot()).map((record) => cloneRecord(record)),
    );
  }

  get(recordId: string): Promise<ApprovedGatewayRecord | null> {
    return this.#serialized(async () => {
      const record = (await this.#readSnapshot()).find((item) => item.recordId === recordId);
      return record ? cloneRecord(record) : null;
    });
  }

  save(record: ApprovedGatewayRecord): Promise<void> {
    return this.#serialized(async () => {
      assertSafeRecord(record);
      const current = await this.#readSnapshot();
      const next = current.filter((item) => item.recordId !== record.recordId);
      next.push(cloneRecord(record));
      await this.#writeSnapshot(next);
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
      const current = await this.#readSnapshot();
      const index = current.findIndex((item) => item.recordId === recordId);
      if (index < 0) return null;
      const updated = Object.freeze({ ...current[index]!, lastConnectedAt: at });
      current[index] = updated;
      await this.#writeSnapshot(current);
      return cloneRecord(updated);
    });
  }

  remove(recordId: string): Promise<void> {
    return this.#serialized(async () => {
      const current = await this.#readSnapshot();
      const next = current.filter((item) => item.recordId !== recordId);
      if (next.length === current.length) return;
      await this.#writeSnapshot(next);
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

  async #readSnapshot(): Promise<ApprovedGatewayRecord[]> {
    const rawManifest = await this.#backend.getItem(MANIFEST_KEY);
    if (rawManifest === null) return [];
    const manifest = parseManifest(rawManifest);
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
    return decodeSnapshot(serialized);
  }

  async #writeSnapshot(records: ApprovedGatewayRecord[]): Promise<void> {
    if (records.length > MAX_RECORDS) throw new RangeError('connection_store_full');
    const previousRaw = await this.#backend.getItem(MANIFEST_KEY);
    const previous = previousRaw === null ? null : parseManifest(previousRaw);
    if (records.length === 0) {
      await this.#backend.deleteItem(MANIFEST_KEY);
      if (previous) await this.#removeGeneration(previous);
      return;
    }

    records.forEach(assertSafeRecord);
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
    });
    await this.#backend.setItem(MANIFEST_KEY, JSON.stringify(manifest));
    if (previous) await this.#removeGeneration(previous);
  }

  async #removeGeneration(manifest: StoredSnapshotManifest): Promise<void> {
    await Promise.allSettled(
      Array.from(
        { length: manifest.chunks },
        (_, index) => this.#backend.deleteItem(chunkKey(manifest.generation, index)),
      ),
    );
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
    assertSafeRecord(record);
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
}
