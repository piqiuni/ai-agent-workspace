import assert from 'node:assert/strict';
import test from 'node:test';
import {
  OfflineReadModelCache,
  ReadOnlyCacheReconnectCoordinator,
  type ReadOnlyCacheSnapshotSource,
} from '../src/features/cache';
import { decodeStrictJson, encodeUtf8 } from '../src/features/cache/strictJson';
import {
  encryptedPolicy,
  expectOfflineError,
  memoryPolicy,
  MemoryEncryptedStorage,
  scope,
  TestClock,
  assertOfflineThrow,
} from './offline-test-helpers';

const LIMITS = Object.freeze({
  maxEntries: 8,
  maxBytes: 16_384,
  maxAgeMs: 60_000,
});

test('offline cache partitions strictly by gateway and user and clears by scope', async () => {
  const storage = new MemoryEncryptedStorage();
  const cache = new OfflineReadModelCache({
    policy: encryptedPolicy(storage),
    clock: new TestClock(1_000),
    limits: LIMITS,
  });
  const gatewayAUserA = scope('gw:v1:gateway-a', 'user-a');
  const gatewayAUserB = scope('gw:v1:gateway-a', 'user-b');
  const gatewayBUserA = scope('gw:v1:gateway-b', 'user-a');

  await cache.putReadModel({
    scope: gatewayAUserA,
    namespace: 'work',
    key: 'summary',
    value: { owner: 'a-a', count: 1 },
  });
  await cache.putReadModel({
    scope: gatewayAUserB,
    namespace: 'work',
    key: 'summary',
    value: { owner: 'a-b', count: 2 },
  });
  await cache.putReadModel({
    scope: gatewayBUserA,
    namespace: 'work',
    key: 'summary',
    value: { owner: 'b-a', count: 3 },
  });

  assert.deepEqual(
    (
      await cache.getReadModel({
        scope: gatewayAUserA,
        namespace: 'work',
        key: 'summary',
      })
    )?.value,
    { owner: 'a-a', count: 1 },
  );
  assert.deepEqual(
    (
      await cache.getReadModel({
        scope: gatewayAUserB,
        namespace: 'work',
        key: 'summary',
      })
    )?.value,
    { owner: 'a-b', count: 2 },
  );
  assert.deepEqual(
    (
      await cache.getReadModel({
        scope: gatewayBUserA,
        namespace: 'work',
        key: 'summary',
      })
    )?.value,
    { owner: 'b-a', count: 3 },
  );
  assert.equal(
    await cache.getReadModel({
      scope: scope('gw:v1:gateway-a', 'unknown-user'),
      namespace: 'work',
      key: 'summary',
    }),
    null,
  );
  assert.equal((await cache.listReadModels({ scope: gatewayAUserA })).length, 1);
  assert.equal(storage.entries.size, 3);

  await cache.clearScope(gatewayAUserB);
  assert.equal(
    await cache.getReadModel({
      scope: gatewayAUserB,
      namespace: 'work',
      key: 'summary',
    }),
    null,
  );
  assert.ok(
    await cache.getReadModel({
      scope: gatewayAUserA,
      namespace: 'work',
      key: 'summary',
    }),
  );
  assert.ok(
    await cache.getReadModel({
      scope: gatewayBUserA,
      namespace: 'work',
      key: 'summary',
    }),
  );

  await cache.clearAll();
  assert.equal(storage.entries.size, 0);
  assert.deepEqual(await cache.listReadModels({ scope: gatewayAUserA }), []);
});

test('offline cache evicts deterministically by entries, bytes, and injected-clock age', async () => {
  const clock = new TestClock(100);
  const cache = new OfflineReadModelCache({
    policy: memoryPolicy(),
    clock,
    limits: { maxEntries: 2, maxBytes: 16_384, maxAgeMs: 1_000 },
  });
  const active = scope();

  await cache.putReadModel({
    scope: active,
    namespace: 'work',
    key: 'a',
    value: { id: 'a' },
  });
  clock.current = 200;
  await cache.putReadModel({
    scope: active,
    namespace: 'work',
    key: 'b',
    value: { id: 'b' },
  });
  clock.current = 300;
  await cache.putReadModel({
    scope: active,
    namespace: 'work',
    key: 'c',
    value: { id: 'c' },
  });
  assert.deepEqual(
    (await cache.listReadModels({ scope: active })).map((entry) => entry.key),
    ['b', 'c'],
  );

  clock.current = 1_299;
  assert.deepEqual(
    (await cache.listReadModels({ scope: active })).map((entry) => entry.key),
    ['c'],
  );
  clock.current = 1_300;
  assert.deepEqual(await cache.listReadModels({ scope: active }), []);

  const byteClock = new TestClock(2_000);
  const byteCache = new OfflineReadModelCache({
    policy: memoryPolicy(),
    clock: byteClock,
    limits: { maxEntries: 10, maxBytes: 500, maxAgeMs: 60_000 },
  });
  const first = await byteCache.putReadModel({
    scope: active,
    namespace: 'models',
    key: 'first',
    value: { text: 'x'.repeat(180) },
  });
  assert.ok(first.byteLength > 200 && first.byteLength < 500);
  byteClock.current = 2_100;
  const second = await byteCache.putReadModel({
    scope: active,
    namespace: 'models',
    key: 'second',
    value: { text: 'y'.repeat(180) },
  });
  const remaining = await byteCache.listReadModels({ scope: active });
  assert.deepEqual(remaining.map((entry) => entry.key), ['second']);
  assert.equal(
    remaining.reduce((sum, entry) => sum + entry.byteLength, 0),
    second.byteLength,
  );

  await expectOfflineError(
    byteCache.putReadModel({
      scope: active,
      namespace: 'models',
      key: 'oversized',
      value: { text: 'z'.repeat(800) },
    }),
    'entry_too_large',
  );
  assert.ok(
    await byteCache.getReadModel({
      scope: active,
      namespace: 'models',
      key: 'second',
    }),
  );
});

test('offline cache rejects secrets, model keys, cookies, SSH keys, raw paths, and unknown schemas', async () => {
  const storage = new MemoryEncryptedStorage();
  const cache = new OfflineReadModelCache({
    policy: encryptedPolicy(storage),
    clock: new TestClock(5_000),
    limits: LIMITS,
  });
  const active = scope();
  const rejected: Array<{ value: unknown; code: 'sensitive_field' | 'secret_value' | 'absolute_path'; sentinel: string }> = [
    {
      value: { apiKey: 'sk-proj-0123456789abcdef' },
      code: 'sensitive_field',
      sentinel: 'sk-proj-0123456789abcdef',
    },
    {
      value: { modelApiKey: 'value-is-not-logged' },
      code: 'sensitive_field',
      sentinel: 'value-is-not-logged',
    },
    {
      value: { label: 'sk-ant-0123456789abcdef' },
      code: 'secret_value',
      sentinel: 'sk-ant-0123456789abcdef',
    },
    {
      value: { detail: 'Cookie: session=abcdefgh12345678' },
      code: 'secret_value',
      sentinel: 'abcdefgh12345678',
    },
    {
      value: { note: '-----BEGIN OPENSSH PRIVATE KEY-----\nprivate-material' },
      code: 'secret_value',
      sentinel: 'private-material',
    },
    {
      value: { summary: 'opened /home/alice/project/file.txt' },
      code: 'absolute_path',
      sentinel: '/home/alice/project/file.txt',
    },
    {
      value: { summary: 'C:\\Users\\alice\\repo\\file.txt' },
      code: 'absolute_path',
      sentinel: 'C:\\Users\\alice\\repo\\file.txt',
    },
    {
      value: { summary: String.raw`\\server\share\repo` },
      code: 'absolute_path',
      sentinel: String.raw`\\server\share\repo`,
    },
    {
      value: { summary: 'Read ~/.ssh/id_ed25519 before sending' },
      code: 'absolute_path',
      sentinel: '~/.ssh/id_ed25519',
    },
    {
      value: { summary: 'file:///home/alice/private.txt' },
      code: 'absolute_path',
      sentinel: 'file:///home/alice/private.txt',
    },
  ];

  for (const { value, code, sentinel } of rejected) {
    const error = await expectOfflineError(
      cache.putReadModel({
        scope: active,
        namespace: 'inbox',
        key: 'blocked',
        value,
      }),
      code,
    );
    assert.equal(error.message.includes(sentinel), false);
  }
  assert.equal(storage.entries.size, 0);

  await cache.putReadModel({
    scope: active,
    namespace: 'work',
    key: 'valid',
    value: { summary: 'Safe read model', link: 'https://example.com/docs/page' },
  });
  const storageKey = storage.keyList()[0]!;
  const partition = storage.readJson(storageKey);
  const originalPartition = JSON.parse(
    JSON.stringify(partition),
  ) as Record<string, unknown>;
  storage.writeJson(storageKey, { ...originalPartition, schema: 'unknown-cache-schema-v99' });
  await expectOfflineError(
    cache.getReadModel({ scope: active, namespace: 'work', key: 'valid' }),
    'unknown_schema',
  );

  const entrySchemaTamper = JSON.parse(JSON.stringify(originalPartition)) as {
    entries: Array<Record<string, unknown>>;
  };
  entrySchemaTamper.entries[0]!.schema = 'unknown-entry-schema-v99';
  storage.writeJson(storageKey, entrySchemaTamper);
  await expectOfflineError(
    cache.listReadModels({ scope: active }),
    'unknown_schema',
  );
  storage.writeJson(storageKey, originalPartition);
});

test('cache policy is explicit: memory-only loses data, encrypted boundary persists, invalid protection fails', async () => {
  const active = scope();
  const memoryOne = new OfflineReadModelCache({
    policy: memoryPolicy(),
    clock: new TestClock(10),
    limits: LIMITS,
  });
  await memoryOne.putReadModel({
    scope: active,
    namespace: 'work',
    key: 'ephemeral',
    value: { id: 'ephemeral' },
  });
  const memoryTwo = new OfflineReadModelCache({
    policy: memoryPolicy(),
    clock: new TestClock(10),
    limits: LIMITS,
  });
  assert.equal(
    await memoryTwo.getReadModel({
      scope: active,
      namespace: 'work',
      key: 'ephemeral',
    }),
    null,
  );

  const storage = new MemoryEncryptedStorage();
  const encryptedOne = new OfflineReadModelCache({
    policy: encryptedPolicy(storage),
    clock: new TestClock(10),
    limits: LIMITS,
  });
  await encryptedOne.putReadModel({
    scope: active,
    namespace: 'work',
    key: 'persisted',
    value: { id: 'persisted' },
  });
  const persistedKey = storage.keyList()[0]!;
  assert.equal(storage.rawContainsText(persistedKey, '"persisted"'), false);
  assert.deepEqual(
    (
      storage.readJson(persistedKey).entries as Array<{ value: { id: string } }>
    )[0]?.value,
    { id: 'persisted' },
  );
  const encryptedTwo = new OfflineReadModelCache({
    policy: encryptedPolicy(storage),
    clock: new TestClock(11),
    limits: LIMITS,
  });
  assert.deepEqual(
    (
      await encryptedTwo.getReadModel({
        scope: active,
        namespace: 'work',
        key: 'persisted',
      })
    )?.value,
    { id: 'persisted' },
  );
  assert.ok(storage.calls.write.length > 0);

  assertOfflineThrow(
    () =>
      new OfflineReadModelCache({
        policy: {
          mode: 'encrypted-at-rest',
          storage: {
            protection: 'unprotected',
            read: async () => null,
            write: async () => undefined,
            remove: async () => undefined,
            listKeys: async () => [],
          },
        } as never,
        clock: new TestClock(10),
        limits: LIMITS,
      }),
    'encryption_required',
  );

  storage.failNextOperation = 'write';
  await expectOfflineError(
    encryptedTwo.putReadModel({
      scope: active,
      namespace: 'work',
      key: 'write-fails',
      value: { id: 'write-fails' },
    }),
    'storage_write_failed',
  );

  storage.failNextOperation = 'read';
  await expectOfflineError(
    encryptedTwo.getReadModel({
      scope: active,
      namespace: 'work',
      key: 'persisted',
    }),
    'storage_read_failed',
  );
  storage.failNextOperation = 'list';
  await expectOfflineError(encryptedTwo.clearAll(), 'storage_list_failed');
  storage.failNextOperation = 'remove';
  await expectOfflineError(encryptedTwo.clearScope(active), 'storage_remove_failed');
});

test('reconnect and resync require authentication and expose only read-only cache operations', async () => {
  const storage = new MemoryEncryptedStorage();
  const cache = new OfflineReadModelCache({
    policy: encryptedPolicy(storage),
    clock: new TestClock(2_000),
    limits: LIMITS,
  });
  const active = scope();
  await cache.putReadModel({
    scope: active,
    namespace: 'work',
    key: 'snapshot',
    value: { revision: 1 },
  });
  const coordinator = new ReadOnlyCacheReconnectCoordinator(cache);
  const prepared = await coordinator.prepare(active);
  assert.equal(prepared.state, 'stale-cache');
  assert.equal(prepared.readOnly, true);
  assert.equal(prepared.writeAuthority, 'none');
  assert.equal(prepared.cache[0]?.value && (prepared.cache[0].value as { revision: number }).revision, 1);

  let readCalls = 0;
  let forbiddenSendCalls = 0;
  const source = {
    async readSnapshot(input: { readonly scope: typeof active }) {
      readCalls += 1;
      assert.deepEqual(input.scope, active);
      return {
        scope: input.scope,
        entries: [
          {
            namespace: 'work',
            key: 'snapshot',
            value: { revision: 2 },
          },
        ],
      };
    },
    send: () => {
      forbiddenSendCalls += 1;
    },
  } as unknown as ReadOnlyCacheSnapshotSource & { send: () => void };

  await expectOfflineError(
    coordinator.resync({
      scope: active,
      authentication: {
        authenticated: false as never,
        gatewayId: active.gatewayId,
        userId: active.userId,
      },
      source,
    }),
    'authentication_required',
  );
  assert.equal(readCalls, 0);

  const resynced = await coordinator.resync({
    scope: active,
    authentication: {
      authenticated: true,
      gatewayId: active.gatewayId,
      userId: active.userId,
    },
    source,
  });
  assert.equal(readCalls, 1);
  assert.equal(forbiddenSendCalls, 0);
  assert.equal(resynced.state, 'ready');
  assert.equal(resynced.readOnly, true);
  assert.equal(resynced.writeAuthority, 'none');
  assert.deepEqual(resynced.cache[0]?.value, { revision: 2 });
  assert.equal('send' in coordinator, false);
  assert.equal('queueWrite' in coordinator, false);
});

test('resync validates cross-scope and sensitive snapshots atomically and rejects clock regression', async () => {
  const storage = new MemoryEncryptedStorage();
  const clock = new TestClock(3_000);
  const cache = new OfflineReadModelCache({
    policy: encryptedPolicy(storage),
    clock,
    limits: LIMITS,
  });
  const active = scope('gw:v1:gateway-a', 'user-a');
  const other = scope('gw:v1:gateway-b', 'user-a');
  await cache.putReadModel({
    scope: active,
    namespace: 'work',
    key: 'stable',
    value: { revision: 1 },
  });
  const coordinator = new ReadOnlyCacheReconnectCoordinator(cache);
  const auth = {
    authenticated: true as const,
    gatewayId: active.gatewayId,
    userId: active.userId,
  };

  await expectOfflineError(
    coordinator.resync({
      scope: active,
      authentication: auth,
      source: {
        async readSnapshot() {
          return {
            scope: other,
            entries: [{ namespace: 'work', key: 'stable', value: { revision: 99 } }],
          };
        },
      },
    }),
    'scope_mismatch',
  );

  await expectOfflineError(
    coordinator.resync({
      scope: active,
      authentication: auth,
      source: {
        async readSnapshot() {
          return {
            scope: active,
            entries: [
              {
                namespace: 'work',
                key: 'stable',
                value: { apiKey: 'sk-proj-0123456789abcdef' },
              },
            ],
          };
        },
      },
    }),
    'sensitive_field',
  );
  const unchanged = await cache.getReadModel({
    scope: active,
    namespace: 'work',
    key: 'stable',
  });
  assert.deepEqual(unchanged?.value, { revision: 1 });

  clock.current = 2_999;
  await expectOfflineError(
    cache.putReadModel({
      scope: active,
      namespace: 'work',
      key: 'stable',
      value: { revision: 2 },
    }),
    'clock_regression',
  );
});

test('cache survives process restart, serializes concurrent writes, and bounds entries across scopes', async () => {
  const storage = new MemoryEncryptedStorage();
  const clock = new TestClock(100);
  const limits = { maxEntries: 3, maxBytes: 16_384, maxAgeMs: 60_000 };
  const cache = new OfflineReadModelCache({
    policy: encryptedPolicy(storage),
    clock,
    limits,
  });
  const first = scope('gw:v1:gateway-a', 'user-a');
  const second = scope('gw:v1:gateway-a', 'user-b');
  const third = scope('gw:v1:gateway-b', 'user-a');

  await cache.putReadModel({
    scope: first,
    namespace: 'work',
    key: 'oldest',
    value: { marker: 'value-a' },
  });
  clock.current = 200;
  await Promise.all([
    cache.putReadModel({
      scope: second,
      namespace: 'work',
      key: 'b1',
      value: { marker: 'value-b1' },
    }),
    cache.putReadModel({
      scope: second,
      namespace: 'work',
      key: 'b2',
      value: { marker: 'value-b2' },
    }),
  ]);
  clock.current = 300;
  await cache.putReadModel({
    scope: third,
    namespace: 'work',
    key: 'c1',
    value: { marker: 'value-c1' },
  });

  assert.equal(
    await cache.getReadModel({ scope: first, namespace: 'work', key: 'oldest' }),
    null,
  );
  assert.deepEqual(
    (await cache.listReadModels({ scope: second })).map((entry) => entry.key),
    ['b1', 'b2'],
  );
  assert.equal((await cache.listReadModels({ scope: third })).length, 1);

  const restarted = new OfflineReadModelCache({
    policy: encryptedPolicy(storage),
    clock: new TestClock(301),
    limits,
  });
  assert.deepEqual(
    (await restarted.listReadModels({ scope: second })).map((entry) => entry.key),
    ['b1', 'b2'],
  );
  assert.deepEqual(
    (await restarted.getReadModel({ scope: third, namespace: 'work', key: 'c1' }))?.value,
    { marker: 'value-c1' },
  );
  for (const storageKey of storage.keyList()) {
    assert.equal(storage.rawContainsText(storageKey, 'value-c1'), false);
    assert.equal(storage.rawContainsText(storageKey, 'value-b1'), false);
  }
});

test('failed or malformed resync keeps the previous snapshot and strict JSON rejects unsafe input', async () => {
  const storage = new MemoryEncryptedStorage();
  const clock = new TestClock(4_000);
  const cache = new OfflineReadModelCache({
    policy: encryptedPolicy(storage),
    clock,
    limits: LIMITS,
  });
  const active = scope();
  const auth = {
    authenticated: true as const,
    gatewayId: active.gatewayId,
    userId: active.userId,
  };
  await cache.putReadModel({
    scope: active,
    namespace: 'work',
    key: 'stable',
    value: { revision: 1 },
  });
  const coordinator = new ReadOnlyCacheReconnectCoordinator(cache);

  const failed = await expectOfflineError(
    coordinator.resync({
      scope: active,
      authentication: auth,
      source: {
        async readSnapshot() {
          throw new Error('private_upstream_stack_material');
        },
      },
    }),
    'resync_failed',
  );
  assert.equal(failed.message.includes('private_upstream_stack_material'), false);

  const poisoned: Record<string, unknown> = { revision: 2 };
  Object.defineProperty(poisoned, 'toJSON', {
    enumerable: false,
    value: () => ({ apiKey: 'sk-proj-0123456789abcdef' }),
  });
  await expectOfflineError(
    coordinator.resync({
      scope: active,
      authentication: auth,
      source: {
        async readSnapshot() {
          return {
            scope: active,
            entries: [{ namespace: 'work', key: 'stable', value: poisoned }],
          };
        },
      },
    }),
    'invalid_value',
  );

  const hiddenField: Record<string, unknown> = { revision: 2 };
  Object.defineProperty(hiddenField, 'secret', {
    enumerable: false,
    value: 'sk-proj-0123456789abcdef',
  });
  await expectOfflineError(
    coordinator.resync({
      scope: active,
      authentication: {
        ...auth,
        userId: 'someone-else',
      },
      source: {
        async readSnapshot() {
          return {
            scope: active,
            entries: [{ namespace: 'work', key: 'stable', value: { revision: 2 } }],
          };
        },
      },
    }),
    'authentication_required',
  );
  await expectOfflineError(
    coordinator.resync({
      scope: active,
      authentication: auth,
      source: {
        async readSnapshot() {
          return {
            scope: active,
            entries: [{ namespace: 'work', key: 'stable', value: hiddenField }],
          };
        },
      },
    }),
    'invalid_value',
  );
  assert.deepEqual(
    (
      await cache.getReadModel({
        scope: active,
        namespace: 'work',
        key: 'stable',
      })
    )?.value,
    { revision: 1 },
  );

  clock.current = 4_100;
  const resynced = await coordinator.resync({
    scope: active,
    authentication: auth,
    source: {
      async readSnapshot() {
        return {
          scope: active,
          entries: [{ namespace: 'work', key: 'stable', value: { revision: 3 } }],
        };
      },
    },
  });
  assert.deepEqual(resynced.cache[0]?.value, { revision: 3 });
  clock.current = 4_099;
  await expectOfflineError(
    coordinator.resync({
      scope: active,
      authentication: auth,
      source: {
        async readSnapshot() {
          return {
            scope: active,
            entries: [{ namespace: 'work', key: 'stable', value: { revision: 4 } }],
          };
        },
      },
    }),
    'clock_regression',
  );

  assertOfflineThrow(
    () => decodeStrictJson(encodeUtf8('{"a":1,"a":2}')),
    'invalid_json',
  );
  assertOfflineThrow(() => decodeStrictJson(encodeUtf8('\ufeff{}')), 'invalid_json');
  assertOfflineThrow(() => decodeStrictJson(new Uint8Array([0xff])), 'invalid_json');
});
