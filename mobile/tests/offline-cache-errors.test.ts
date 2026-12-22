import assert from 'node:assert/strict';
import test from 'node:test';
import { OfflineReadModelCache } from '../src/features/cache';
import {
  encryptedPolicy,
  expectOfflineError,
  MemoryEncryptedStorage,
  scope,
  TestClock,
} from './offline-test-helpers';

const LIMITS = Object.freeze({
  maxEntries: 8,
  maxBytes: 16_384,
  maxAgeMs: 60_000,
});

test('failed cache replacement preserves the prior encrypted snapshot', async () => {
  const storage = new MemoryEncryptedStorage();
  const cache = new OfflineReadModelCache({
    policy: encryptedPolicy(storage),
    clock: new TestClock(100),
    limits: LIMITS,
  });
  const active = scope();
  await cache.putReadModel({
    scope: active,
    namespace: 'work',
    key: 'snapshot',
    value: { revision: 1 },
  });
  storage.failNextOperation = 'write';
  await expectOfflineError(
    cache.putReadModel({
      scope: active,
      namespace: 'work',
      key: 'snapshot',
      value: { revision: 2 },
    }),
    'storage_write_failed',
  );
  assert.deepEqual(
    (await cache.getReadModel({ scope: active, namespace: 'work', key: 'snapshot' }))
      ?.value,
    { revision: 1 },
  );
});

test('cache clearAll continues across partitions after one removal fails and is retryable', async () => {
  const storage = new MemoryEncryptedStorage();
  const cache = new OfflineReadModelCache({
    policy: encryptedPolicy(storage),
    clock: new TestClock(200),
    limits: LIMITS,
  });
  await cache.putReadModel({
    scope: scope('gw:v1:gateway-a', 'user-a'),
    namespace: 'work',
    key: 'a',
    value: { id: 'a' },
  });
  await cache.putReadModel({
    scope: scope('gw:v1:gateway-b', 'user-b'),
    namespace: 'work',
    key: 'b',
    value: { id: 'b' },
  });
  assert.equal(storage.entries.size, 2);

  storage.failNextOperation = 'remove';
  await expectOfflineError(cache.clearAll(), 'storage_remove_failed');
  assert.equal(storage.entries.size, 1);
  await cache.clearAll();
  assert.equal(storage.entries.size, 0);
});
