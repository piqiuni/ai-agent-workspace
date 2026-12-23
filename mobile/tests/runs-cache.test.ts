import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createOfflineDataController,
  type OfflineDataController,
} from '../src/features/drafts';
import { offlinePartitionForGatewaySource } from '../src/features/connect/gatewaySource';
import { buildRunsScreenModel } from '../src/features/runs/runsScreenModel';
import {
  parseRunsCacheValue,
  RUNS_CACHE_NAMESPACE,
  runsCacheKey,
  runsCacheTombstone,
  runsStateFromCachedSnapshot,
  serializeRunsCache,
} from '../src/features/runs/runsCache';
import { INITIAL_RUNS_STATE } from '../src/features/runs/types';
import { parseRunsSnapshot } from '../src/features/runs/validation';
import {
  encryptedPolicy,
  memoryPolicy,
  MemoryEncryptedStorage,
  scope,
  TestClock,
} from './offline-test-helpers';
import { snapshot, task } from './runs-test-fixtures';

const CACHE_LIMITS = Object.freeze({
  maxEntries: 20,
  maxBytes: 200_000,
  maxAgeMs: 60_000,
});

function controller(
  storage: MemoryEncryptedStorage,
  clock: TestClock,
): OfflineDataController {
  return createOfflineDataController({
    policy: encryptedPolicy(storage),
    clock,
    cacheLimits: CACHE_LIMITS,
  });
}

test('with injected encrypted storage, runs cache stays scoped and restores same-process read-only state', async () => {
  const storage = new MemoryEncryptedStorage();
  const clock = new TestClock(1_000);
  const active = scope();
  const other = scope('gw:v1:gateway-b', 'user-a');
  const activeKey = runsCacheKey(active, 'dev:v1:device-a');
  const otherKey = runsCacheKey(other, 'dev:v1:device-a');
  const original = controller(storage, clock);
  const parsed = parseRunsSnapshot(snapshot({ tasks: [task({ title: 'Cached route task' })] }));
  assert.ok(parsed);
  await original.putReadModel(active, {
    namespace: RUNS_CACHE_NAMESPACE,
    key: activeKey,
    value: serializeRunsCache(parsed),
  });

  const restarted = controller(storage, clock);
  const cached = await restarted.getReadModel(active, {
    namespace: RUNS_CACHE_NAMESPACE,
    key: activeKey,
  });
  assert.ok(cached);
  const restored = parseRunsCacheValue(cached.value);
  assert.ok(restored);
  assert.equal(restored.tasks[0]?.title, 'Cached route task');
  assert.equal(
    await restarted.getReadModel(other, {
      namespace: RUNS_CACHE_NAMESPACE,
      key: otherKey,
    }),
    null,
    'another Gateway/user partition cannot read the cached runs',
  );

  const state = runsStateFromCachedSnapshot(restored, null, cached.updatedAt);
  assert.equal(state.cached, true);
  assert.equal(state.phase, 'offline');
  const model = buildRunsScreenModel(
    {
      state: 'not-ready',
      reason: 'suspended',
      errorCode: 'not-ready',
      previousIdentity: null,
    },
    state,
  );
  assert.equal(model.phase, 'ready');
  assert.equal(model.cached, true);
  assert.equal(model.sourceReason, 'suspended');

  const noCache = buildRunsScreenModel(
    {
      state: 'not-ready',
      reason: 'suspended',
      errorCode: 'not-ready',
      previousIdentity: null,
    },
    INITIAL_RUNS_STATE,
  );
  assert.equal(noCache.phase, 'offline');
});

test('production default memory policy does not claim cross-process recovery', async () => {
  const clock = new TestClock(1_500);
  const active = scope();
  const key = runsCacheKey(active, 'dev:v1:device-a');
  const parsed = parseRunsSnapshot(snapshot());
  assert.ok(parsed);
  const first = createOfflineDataController({
    policy: memoryPolicy(),
    clock,
    cacheLimits: CACHE_LIMITS,
  });
  await first.putReadModel(active, {
    namespace: RUNS_CACHE_NAMESPACE,
    key,
    value: serializeRunsCache(parsed),
  });
  const afterProcessRestart = createOfflineDataController({
    policy: memoryPolicy(),
    clock,
    cacheLimits: CACHE_LIMITS,
  });
  assert.equal(
    await afterProcessRestart.getReadModel(active, {
      namespace: RUNS_CACHE_NAMESPACE,
      key,
    }),
    null,
  );
});

test('a revocation tombstone replaces cached runs without touching drafts', async () => {
  const storage = new MemoryEncryptedStorage();
  const clock = new TestClock(2_000);
  const active = scope();
  const activeKey = runsCacheKey(active, 'dev:v1:device-a');
  const shared = controller(storage, clock);
  const parsed = parseRunsSnapshot(snapshot());
  assert.ok(parsed);
  await shared.saveDraft({
    scope: active,
    draftId: 'draft-1',
    target: { kind: 'compose.draft', id: 'target-1' },
    body: 'Keep the manual draft',
    attachmentIds: [],
  });
  await shared.putReadModel(active, {
    namespace: RUNS_CACHE_NAMESPACE,
    key: activeKey,
    value: serializeRunsCache(parsed),
  });
  clock.current = 2_100;
  await shared.putReadModel(active, {
    namespace: RUNS_CACHE_NAMESPACE,
    key: activeKey,
    value: runsCacheTombstone(),
  });

  const restarted = controller(storage, clock);
  const entry = await restarted.getReadModel(active, {
    namespace: RUNS_CACHE_NAMESPACE,
    key: activeKey,
  });
  assert.ok(entry);
  assert.equal(parseRunsCacheValue(entry.value), null);
  const draft = await restarted.getDraft({ scope: active, draftId: 'draft-1' });
  assert.equal(draft?.body, 'Keep the manual draft');
});

test('trusted-scope cleanup targets the prior scope and never the post-transition partition', async () => {
  const storage = new MemoryEncryptedStorage();
  const clock = new TestClock(3_000);
  const previous = scope('gw:v1:previous', 'user-previous');
  const current = scope('gw:v1:current', 'user-current');
  const previousKey = runsCacheKey(previous, 'dev:v1:device-previous');
  const currentKey = runsCacheKey(current, 'dev:v1:device-current');
  const parsed = parseRunsSnapshot(snapshot());
  assert.ok(parsed);
  const shared = controller(storage, clock);
  await shared.putReadModel(previous, {
    namespace: RUNS_CACHE_NAMESPACE,
    key: previousKey,
    value: serializeRunsCache(parsed),
  });
  await shared.putReadModel(current, {
    namespace: RUNS_CACHE_NAMESPACE,
    key: currentKey,
    value: serializeRunsCache(parsed),
  });

  // The provider is already on the new partition when revocation completes.
  clock.current = 3_100;
  await shared.putReadModel(previous, {
    namespace: RUNS_CACHE_NAMESPACE,
    key: previousKey,
    value: runsCacheTombstone(),
  });

  const restarted = controller(storage, clock);
  const oldEntry = await restarted.getReadModel(previous, {
    namespace: RUNS_CACHE_NAMESPACE,
    key: previousKey,
  });
  assert.ok(oldEntry);
  assert.equal(parseRunsCacheValue(oldEntry.value), null);
  const currentEntry = await restarted.getReadModel(current, {
    namespace: RUNS_CACHE_NAMESPACE,
    key: currentKey,
  });
  assert.ok(currentEntry);
  assert.ok(parseRunsCacheValue(currentEntry.value));
});

test('cache keys and do-not-persist partitions isolate gateway, user and device trust contexts', async () => {
  const gatewayAUserA = scope('gw:v1:gateway-a', 'user-a');
  const gatewayBUserA = scope('gw:v1:gateway-b', 'user-a');
  const gatewayAUserB = scope('gw:v1:gateway-a', 'user-b');
  assert.notEqual(
    runsCacheKey(gatewayAUserA, 'dev:v1:device-a'),
    runsCacheKey(gatewayAUserA, 'dev:v1:device-b'),
  );
  assert.notEqual(
    runsCacheKey(gatewayAUserA, 'dev:v1:device-a'),
    runsCacheKey(gatewayBUserA, 'dev:v1:device-a'),
  );
  assert.notEqual(
    runsCacheKey(gatewayAUserA, 'dev:v1:device-a'),
    runsCacheKey(gatewayAUserB, 'dev:v1:device-a'),
  );

  const sourceA = offlinePartitionForGatewaySource({
    mode: 'real-not-ready',
    reason: 'offline',
    error: null,
    gateway: {
      id: 'gw:v1:gateway-a',
      displayName: 'Gateway A',
      keyFingerprint: 'a'.repeat(64),
    },
    deviceId: 'dev:v1:device-a',
    capabilities: [],
    cacheScope: { kind: 'do-not-persist', readOnly: true },
    instanceMarker: 'gw-gatewaya/dev-devicea',
    subscribeInvalidation: () => () => undefined,
  });
  const sourceB = offlinePartitionForGatewaySource({
    mode: 'real-not-ready',
    reason: 'offline',
    error: null,
    gateway: {
      id: 'gw:v1:gateway-b',
      displayName: 'Gateway B',
      keyFingerprint: 'b'.repeat(64),
    },
    deviceId: 'dev:v1:device-b',
    capabilities: [],
    cacheScope: { kind: 'do-not-persist', readOnly: true },
    instanceMarker: 'gw-gatewayb/dev-deviceb',
    subscribeInvalidation: () => () => undefined,
  });
  assert.notDeepEqual(sourceA, sourceB);

  const clock = new TestClock(4_000);
  const memory = createOfflineDataController({
    policy: memoryPolicy(),
    clock,
    cacheLimits: CACHE_LIMITS,
  });
  const parsed = parseRunsSnapshot(snapshot({ tasks: [task({ title: 'Gateway A only' })] }));
  assert.ok(parsed);
  const keyA = runsCacheKey(sourceA, 'dev:v1:device-a');
  const keyB = runsCacheKey(sourceB, 'dev:v1:device-b');
  await memory.putReadModel(sourceA, {
    namespace: RUNS_CACHE_NAMESPACE,
    key: keyA,
    value: serializeRunsCache(parsed),
  });
  assert.equal(
    await memory.getReadModel(sourceB, {
      namespace: RUNS_CACHE_NAMESPACE,
      key: keyB,
    }),
    null,
  );
  assert.equal(
    await memory.getReadModel(sourceA, {
      namespace: RUNS_CACHE_NAMESPACE,
      key: keyB,
    }),
    null,
  );
});
