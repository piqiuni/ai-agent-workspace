import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ConnectionStoreCleanupError,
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
  failDeletes = false;

  async getItem(key: string): Promise<string | null> {
    return this.values.get(key) ?? null;
  }

  async setItem(key: string, value: string): Promise<void> {
    this.values.set(key, value);
  }

  async deleteItem(key: string): Promise<void> {
    if (this.failDeletes) throw new Error('delete_failed');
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
  const deviceId = `dev:v1:00000000-0000-4000-8000-00000000000${suffix}`;
  return Object.freeze({
    ...record,
    recordId: `mgw:v1:${record.gateway.id}:${deviceId}`,
    deviceId,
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

test('removing the last record commits an empty snapshot and deletes old chunks', async () => {
  const backend = new MemorySecureStore();
  const store = new SecureConnectionMetadataStore(backend);
  const record = await safeRecord();
  await store.save(record);
  await store.remove(record.recordId);
  assert.deepEqual(await new SecureConnectionMetadataStore(backend).list(), []);
  assert.equal([...backend.values.keys()].filter((key) => key.includes('.chunk.')).length, 1);
  assert.match([...backend.values.values()][0]!, /^\{|^\[/);
});

test('stale generation deletion failure is visible and retry completes cleanup', async () => {
  const backend = new MemorySecureStore();
  const store = new SecureConnectionMetadataStore(backend);
  const record = await safeRecord();
  await store.save(record);
  const oldGeneration = (
    JSON.parse(
      backend.values.get(
        [...backend.values.keys()].find((key) => key.endsWith('.manifest'))!,
      )!,
    ) as { generation: number }
  ).generation;

  backend.failDeletes = true;
  await assert.rejects(
    store.updateLastConnectedAt(record.recordId, 1_800_000_300),
    ConnectionStoreCleanupError,
  );
  await assert.rejects(store.list(), ConnectionStoreCleanupError);
  assert.ok(
    [...backend.values.keys()].some((key) =>
      key.includes(`generation.${oldGeneration}.chunk.`)),
  );

  backend.failDeletes = false;
  await new SecureConnectionMetadataStore(backend).retry();
  const records = await new SecureConnectionMetadataStore(backend).list();
  assert.equal(records[0]?.lastConnectedAt, 1_800_000_300);
  assert.equal(
    [...backend.values.keys()].some((key) =>
      key.includes(`generation.${oldGeneration}.chunk.`)),
    false,
  );
});

test('remove never reports success while old chunks cannot be deleted', async () => {
  const backend = new MemorySecureStore();
  const store = new SecureConnectionMetadataStore(backend);
  const record = await safeRecord();
  await store.save(record);
  const oldGeneration = (
    JSON.parse(
      backend.values.get(
        [...backend.values.keys()].find((key) => key.endsWith('.manifest'))!,
      )!,
    ) as { generation: number }
  ).generation;

  backend.failDeletes = true;
  await assert.rejects(store.remove(record.recordId), ConnectionStoreCleanupError);
  backend.failDeletes = false;
  await store.retry();
  assert.deepEqual(await store.list(), []);
  assert.equal(
    [...backend.values.keys()].some((key) =>
      key.includes(`generation.${oldGeneration}.chunk.`)),
    false,
  );
});

test('recursive exact schemas reject secret-bearing fields at every connection layer', async () => {
  const store = new SecureConnectionMetadataStore(new MemorySecureStore());
  const record = await safeRecord();
  const forbidden = [
    'token',
    'joinToken',
    'cookie',
    'passphrase',
    'bearer',
    'session',
    'authorization',
    'apiKey',
    'privateKey',
    'secret',
  ];
  for (const key of forbidden) {
    await assert.rejects(
      store.save({ ...record, [key]: 'must-not-persist' } as ApprovedGatewayRecord),
      /unsafe_connection_record/,
    );
  }
  await assert.rejects(
    store.save({
      ...record,
      gateway: {
        ...record.gateway,
        session: 'must-not-persist',
      } as unknown as ApprovedGatewayRecord['gateway'],
    }),
    /unsafe_connection_record/,
  );
  await assert.rejects(
    store.save({
      ...record,
      routes: [
        {
          ...record.routes[0]!,
          joinToken: 'must-not-persist',
        } as never,
      ],
    }),
    /unsafe_connection_record/,
  );
  await assert.rejects(
    store.save({
      ...record,
      grants: [
        {
          ...record.grants[0]!,
          cookie: 'must-not-persist',
        } as never,
        ...record.grants.slice(1),
      ],
    }),
    /unsafe_connection_record/,
  );
  await assert.rejects(
    store.save({
      ...record,
      grants: [
        {
          ...record.grants[0]!,
          constraints: {
            ...record.grants[0]!.constraints,
            bearer: 'must-not-persist',
          },
        } as never,
        ...record.grants.slice(1),
      ],
    }),
    /unsafe_connection_record/,
  );
});
