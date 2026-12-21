import assert from 'node:assert/strict';
import test from 'node:test';
import {
  InMemoryConnectionMetadataStore,
  SecureConnectionMetadataStore,
} from '../src/features/connect/connectionStore';
import type { ApprovedGatewayRecord } from '../src/features/connect/types';
import type { SecureKeyValueStore } from '../src/security/secureKeyValueStore';
import {
  approvedRecord,
  FakeClock,
  FakeNativeSecurityAdapter,
} from './connect-test-helpers';

class MemorySecureStore implements SecureKeyValueStore {
  readonly values = new Map<string, string>();

  async getItem(key: string): Promise<string | null> {
    return this.values.get(key) ?? null;
  }

  async setItem(key: string, value: string): Promise<void> {
    this.values.set(key, value);
  }

  async deleteItem(key: string): Promise<void> {
    this.values.delete(key);
  }
}

async function safeRecord(): Promise<ApprovedGatewayRecord> {
  const clock = new FakeClock();
  const security = new FakeNativeSecurityAdapter(clock.now);
  const seed = new InMemoryConnectionMetadataStore();
  return approvedRecord(security, seed, clock.now);
}

function variantRecord(
  record: ApprovedGatewayRecord,
  suffix: string,
): ApprovedGatewayRecord {
  return Object.freeze({
    ...record,
    recordId: `${record.recordId}:${suffix}`,
    deviceId: `dev:v1:00000000-0000-4000-8000-00000000000${suffix}`,
    deviceKeyFingerprint: suffix.repeat(64),
    bootstrapDigest: (suffix === '1' ? 'a' : 'b').repeat(64),
    capabilitySetDigest: (suffix === '1' ? 'c' : 'd').repeat(64),
  });
}

test('approved metadata survives recreation and is split into bounded secure chunks', async () => {
  const backend = new MemorySecureStore();
  const record = await safeRecord();
  const firstProcess = new SecureConnectionMetadataStore(backend);
  await firstProcess.save(record);
  await firstProcess.updateLastConnectedAt(record.recordId, 1_800_000_123);

  const keys = [...backend.values.keys()];
  assert.ok(keys.some((key) => key.endsWith('.manifest')));
  assert.ok(keys.filter((key) => key.includes('.chunk.')).length > 1);
  assert.ok(
    [...backend.values.values()].every(
      (value) => new TextEncoder().encode(value).byteLength <= 1_400,
    ),
    'SecureStore values must remain within the platform-friendly chunk bound',
  );

  const secondProcess = new SecureConnectionMetadataStore(backend);
  const restored = await secondProcess.list();
  assert.deepEqual(restored, [
    { ...record, lastConnectedAt: 1_800_000_123 },
  ]);
  assert.equal(JSON.stringify(restored).includes('pairingCode'), false);
  assert.equal(JSON.stringify(restored).includes('keyHandle'), false);
});

test('concurrent writers serialize updates without losing records or newer timestamps', async () => {
  const backend = new MemorySecureStore();
  const store = new SecureConnectionMetadataStore(backend);
  const first = await safeRecord();
  const second = variantRecord(first, '1');
  await Promise.all([
    store.save(first),
    store.save(second),
    store.updateLastConnectedAt(first.recordId, 1_800_000_200),
    store.save(second),
  ]);

  const reopened = new SecureConnectionMetadataStore(backend);
  const records = await reopened.list();
  assert.equal(records.length, 2);
  assert.equal(
    records.find((record) => record.recordId === first.recordId)?.lastConnectedAt,
    1_800_000_200,
  );
  assert.ok(records.some((record) => record.recordId === second.recordId));
});

test('corrupt or unsafe persisted metadata fails closed instead of showing no gateways', async () => {
  const backend = new MemorySecureStore();
  const store = new SecureConnectionMetadataStore(backend);
  const record = await safeRecord();
  await store.save(record);
  const manifestKey = [...backend.values.keys()].find((key) => key.endsWith('.manifest'))!;
  const manifest = JSON.parse(backend.values.get(manifestKey)!) as {
    generation: number;
  };
  const firstChunk = `sovrel.mobile.connection.v1.generation.${manifest.generation}.chunk.0`;
  backend.values.set(firstChunk, '{"privateKey":"not-allowed"}');

  await assert.rejects(
    new SecureConnectionMetadataStore(backend).list(),
    /connection_store_corrupt/,
  );
  assert.equal(backend.values.has(manifestKey), true);
});

test('removing the last record clears the committed manifest', async () => {
  const backend = new MemorySecureStore();
  const store = new SecureConnectionMetadataStore(backend);
  const record = await safeRecord();
  await store.save(record);
  await store.remove(record.recordId);
  assert.deepEqual(await new SecureConnectionMetadataStore(backend).list(), []);
  assert.equal(
    [...backend.values.keys()].some((key) => key.endsWith('.manifest')),
    false,
  );
});
