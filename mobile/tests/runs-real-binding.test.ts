import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ArtifactController } from '../src/features/artifacts/artifactController';
import { buildRunsScreenModel } from '../src/features/runs/runsScreenModel';
import { createRunsGatewaySource } from '../src/features/runs/connectGatewaySource';
import { RunsController } from '../src/features/runs/runsController';
import { runArtifactScopeId } from '../src/features/runs/useRunArtifacts';
import type {
  RunsGatewayClient,
  RunsGatewaySubscription,
  RunsTaskItem,
} from '../src/features/runs/types';
import {
  gatewayIdentityKey,
  type GatewayIdentity,
} from '../src/features/work/gatewayIdentity';
import {
  FakeRunsClient,
  NOW,
  snapshot,
  task,
} from './runs-test-fixtures';

const mobileRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SESSION_ID = `sess:v1:${'a'.repeat(64)}`;
const SUBSCRIPTION_ID = '11111111-1111-4111-8111-111111111111';
const IDENTITY: GatewayIdentity = Object.freeze({
  mode: 'real',
  gatewayId: 'gw:v1:runs',
  connectionEpoch: 'connection-epoch-1',
  capabilityDigest: 'b'.repeat(64),
});

async function settle(): Promise<void> {
  for (let index = 0; index < 12; index += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function realTask(overrides: Record<string, unknown> = {}): RunsTaskItem {
  return task({
    id: 'task:real-one',
    conversationId: SESSION_ID,
    title: 'Real task',
    ...overrides,
  }) as unknown as RunsTaskItem;
}

function runsSnapshot(sequence: number, tasks: RunsTaskItem[]) {
  return snapshot({
    epoch: 'runs-epoch-1',
    sequence,
    capturedAt: NOW,
    tasks,
    delegations: [],
    swarms: [],
    capabilities: {
      tasks: 'supported',
      delegations: 'supported',
      swarms: 'supported',
      cancelDelegation: 'unsupported',
    },
  });
}

function artifactSnapshot(sessionId: string) {
  return {
    sessionId,
    revision: 3,
    workspaceLabel: 'sovrel',
    changes: [{
      id: 'diff-real',
      path: 'src/example.ts',
      status: 'modified',
      additions: 1,
      deletions: 1,
      binary: false,
      truncated: false,
      patch: [
        'diff --git a/src/example.ts b/src/example.ts',
        '--- a/src/example.ts',
        '+++ b/src/example.ts',
        '@@ -1 +1 @@',
        '-old',
        '+new',
      ].join('\n'),
    }],
    artifacts: [{
      id: 'artifact-real',
      kind: 'document',
      title: 'report.txt',
      mimeType: 'text/plain',
      byteLength: 12,
      resource: 'artifact:v1:RealArtifactToken123',
      state: 'ready',
      text: 'report',
    }],
    services: [{
      id: 'service-real',
      label: 'Preview',
      hostLabel: 'Studio PC',
      resource: 'service:v1:RealServiceToken123',
      state: 'confirmation-required',
      modes: ['host-browser'],
      embedSecurity: 'unavailable',
    }],
    truncated: false,
    omitted: {
      changes: 0,
      artifacts: 0,
      services: 0,
    },
  };
}

test('real-ready Runs and artifacts use negotiated protocol methods, ACK, resync and bound task scope', async () => {
  const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
  const snapshots = [
    runsSnapshot(1, [realTask()]),
    runsSnapshot(6, [
      realTask({ title: 'Recovered task' }),
      realTask({ id: 'task:real-two', title: 'Second task' }),
    ]),
  ];
  const acks: unknown[] = [];
  const streams: Array<{
    method: string;
    params: Record<string, unknown>;
    onEvent: (event: unknown) => void | Promise<void>;
    closed: boolean;
  }> = [];
  const connectSource = {
    mode: 'real-ready',
    connection: {
      gatewayId: IDENTITY.gatewayId,
      deviceId: 'dev:v1:test',
      connectionId: 'connection-1',
      connectionEpoch: IDENTITY.connectionEpoch,
      capabilitySetDigest: IDENTITY.capabilityDigest,
      protocolVersion: 1,
      gatewayVersion: '0.1.73',
      routeKind: 'relay',
      authenticatedAt: 100,
    },
    capabilities: [{
      id: 'core.runs',
      revision: 1,
      support: 'supported',
      methods: [
        { name: 'runs.artifacts', revision: 1, safety: 'read' },
        { name: 'runs.follow', revision: 1, safety: 'stream' },
        { name: 'runs.snapshot', revision: 1, safety: 'read' },
      ],
    }],
    request: async (method: string, params: Record<string, unknown>) => {
      requests.push({ method, params });
      if (method === 'runs.snapshot') {
        const next = snapshots.shift();
        if (!next) throw new Error('missing snapshot');
        return next;
      }
      if (method === 'runs.artifacts') {
        return artifactSnapshot(String(params.sessionId));
      }
      throw new Error(`unexpected request ${method}`);
    },
    openStream: async (input: {
      method: string;
      params: Record<string, unknown>;
      onEvent: (event: unknown) => void | Promise<void>;
    }) => {
      const record = {
        method: input.method,
        params: input.params,
        onEvent: input.onEvent,
        closed: false,
      };
      streams.push(record);
      return {
        subscriptionId: SUBSCRIPTION_ID,
        topic: 'runs.overview',
        mode: 'replay_then_live',
        closed: false,
        ack: async (cursor: unknown) => {
          acks.push(cursor);
        },
        close: async () => {
          record.closed = true;
        },
      };
    },
    subscribeInvalidation: () => () => undefined,
  };

  const source = createRunsGatewaySource(connectSource, 'ready');
  assert.equal(source.state, 'ready');
  if (source.state !== 'ready') return;
  assert.equal(source.fixtureControls, false);
  assert.deepEqual(source.identity, IDENTITY);

  const controller = new RunsController(source.runs, source.identity);
  await controller.start();
  assert.equal(controller.getState().phase, 'ready');
  assert.deepEqual(controller.getState().cursor, {
    epoch: 'runs-epoch-1',
    sequence: 1,
  });
  assert.equal(streams[0]?.method, 'runs.follow');
  assert.deepEqual(streams[0]?.params, {
    topic: 'runs.overview',
    fromCursor: {
      streamId: 'runs.overview',
      epoch: 'runs-epoch-1',
      seq: 1,
    },
    pageLimit: 50,
  });

  await streams[0]?.onEvent({
    kind: 'delta',
    cursor: {
      streamId: 'runs.overview',
      epoch: 'runs-epoch-1',
      seq: 2,
    },
    delta: {
      type: 'runs.task.upsert',
      task: realTask({ title: 'Live task' }),
    },
  });
  await settle();
  assert.equal(
    controller.getState().projection?.tasks[0]?.title,
    'Live task',
  );
  assert.deepEqual(acks[0], {
    streamId: 'runs.overview',
    epoch: 'runs-epoch-1',
    seq: 2,
  });

  await streams[0]?.onEvent({
    kind: 'resync-required',
    reason: 'buffer_overrun',
    nextCursor: {
      streamId: 'runs.overview',
      epoch: 'runs-epoch-1',
      seq: 2,
    },
  });
  await settle();
  assert.equal(controller.getState().phase, 'ready');
  assert.equal(controller.getState().cursor?.sequence, 6);
  assert.equal(streams[0]?.closed, true);
  assert.equal(controller.getState().projection?.tasks.length, 2);

  const selected = controller.getState().projection!.tasks[0]!;
  const scopeId = runArtifactScopeId(selected);
  assert.equal(scopeId, SESSION_ID);
  assert.ok(source.artifactsForTask);
  const artifacts = new ArtifactController({
    client: source.artifactsForTask(selected),
  });
  await artifacts.load(scopeId);
  assert.equal(artifacts.getState().phase, 'ready');
  assert.equal(artifacts.getState().snapshot?.artifacts[0]?.id, 'artifact-real');
  assert.deepEqual(requests.at(-1), {
    method: 'runs.artifacts',
    params: { taskId: selected.id, sessionId: SESSION_ID },
  });
  assert.deepEqual(
    requests.map((entry) => entry.method),
    ['runs.snapshot', 'runs.snapshot', 'runs.artifacts'],
  );
  await artifacts.dispose();
  await controller.dispose();
});

test('real-ready source requires negotiated runs capability and method revision/safety before any call', async () => {
  const calls = { request: 0, openStream: 0 };
  const baseSource = (capabilities: unknown) => ({
    mode: 'real-ready',
    connection: {
      gatewayId: IDENTITY.gatewayId,
      deviceId: 'dev:v1:test',
      connectionId: 'connection-1',
      connectionEpoch: IDENTITY.connectionEpoch,
      capabilitySetDigest: IDENTITY.capabilityDigest,
      protocolVersion: 1,
      gatewayVersion: '0.1.73',
      routeKind: 'relay',
      authenticatedAt: 100,
    },
    capabilities,
    request: async (method: string) => {
      calls.request += 1;
      if (method === 'runs.snapshot') return runsSnapshot(1, [realTask()]);
      throw new Error(`unexpected request ${method}`);
    },
    openStream: async (input: {
      method: string;
      params: Record<string, unknown>;
      onEvent: (event: unknown) => void | Promise<void>;
    }) => {
      calls.openStream += 1;
      return {
        subscriptionId: SUBSCRIPTION_ID,
        topic: String(input.params.topic),
        mode: 'replay_then_live',
        closed: false,
        ack: async () => undefined,
        close: async () => undefined,
      };
    },
    subscribeInvalidation: () => () => undefined,
  });
  const methods = [
    { name: 'runs.artifacts', revision: 1, safety: 'read' },
    { name: 'runs.follow', revision: 1, safety: 'stream' },
    { name: 'runs.snapshot', revision: 1, safety: 'read' },
  ];
  const cases: Array<{
    readonly capabilities: unknown;
    readonly reason: string;
  }> = [
    { capabilities: [], reason: 'unsupported' },
    {
      capabilities: [{ id: 'core.runs', revision: 1, support: 'unknown', methods }],
      reason: 'unsupported',
    },
    {
      capabilities: [{ id: 'core.runs', revision: 2, support: 'supported', methods }],
      reason: 'incompatible',
    },
    {
      capabilities: [{
        id: 'core.runs',
        revision: 1,
        support: 'supported',
        methods: methods.filter((method) => method.name !== 'runs.follow'),
      }],
      reason: 'unsupported',
    },
    {
      capabilities: [{
        id: 'core.runs',
        revision: 1,
        support: 'supported',
        methods: methods.map((method) =>
          method.name === 'runs.snapshot' ? { ...method, revision: 2 } : method,
        ),
      }],
      reason: 'incompatible',
    },
    {
      capabilities: [{
        id: 'core.runs',
        revision: 1,
        support: 'supported',
        methods: methods.map((method) =>
          method.name === 'runs.follow' ? { ...method, safety: 'read' } : method,
        ),
      }],
      reason: 'incompatible',
    },
    {
      capabilities: [{
        id: 'core.runs',
        revision: 1,
        support: 'supported',
        methods: methods.map((method) =>
          method.name === 'runs.artifacts' ? { ...method, revision: 2 } : method,
        ),
      }],
      reason: 'incompatible',
    },
    {
      capabilities: [{
        id: 'core.runs',
        revision: 1,
        support: 'supported',
        methods: methods.map((method) =>
          method.name === 'runs.artifacts' ? { ...method, safety: 'stream' } : method,
        ),
      }],
      reason: 'incompatible',
    },
  ];
  for (const entry of cases) {
    const source = createRunsGatewaySource(baseSource(entry.capabilities), 'ready');
    assert.equal(source.state, 'not-ready');
    if (source.state === 'not-ready') {
      assert.equal(source.reason, entry.reason);
      assert.equal(source.previousIdentity?.gatewayId, IDENTITY.gatewayId);
    }
  }
  assert.deepEqual(calls, { request: 0, openStream: 0 });

  const taskScoped = createRunsGatewaySource(
    baseSource([{
      id: 'core.runs',
      revision: 1,
      support: 'supported',
      methods: methods.filter((method) => method.name !== 'runs.artifacts'),
    }]),
    'ready',
  );
  assert.equal(taskScoped.state, 'ready');
  if (taskScoped.state === 'ready') {
    assert.equal(taskScoped.artifactsForTask, null);
    const controller = new RunsController(taskScoped.runs, taskScoped.identity);
    await controller.start();
    assert.equal(controller.getState().phase, 'ready');
    assert.equal(controller.getState().projection?.tasks.length, 1);
    assert.equal(calls.request, 1);
    assert.equal(calls.openStream, 1);
    await controller.dispose();
  }
});

test('real stream invalidation and closed reasons reach controller permission and unsupported states', async () => {
  const hooks: {
    onInvalidated?: (error: unknown) => void;
    onEvent?: (event: unknown) => void | Promise<void>;
  } = {};
  const connectSource = {
    mode: 'real-ready',
    connection: {
      gatewayId: IDENTITY.gatewayId,
      deviceId: 'dev:v1:test',
      connectionId: 'connection-1',
      connectionEpoch: IDENTITY.connectionEpoch,
      capabilitySetDigest: IDENTITY.capabilityDigest,
      protocolVersion: 1,
      gatewayVersion: '0.1.73',
      routeKind: 'relay',
      authenticatedAt: 100,
    },
    capabilities: [{
      id: 'core.runs',
      revision: 1,
      support: 'supported',
      methods: [
        { name: 'runs.artifacts', revision: 1, safety: 'read' },
        { name: 'runs.follow', revision: 1, safety: 'stream' },
        { name: 'runs.snapshot', revision: 1, safety: 'read' },
      ],
    }],
    request: async () => runsSnapshot(1, [realTask()]),
    openStream: async (input: {
      onEvent: (event: unknown) => void | Promise<void>;
      onInvalidated?: (error: unknown) => void;
    }) => {
      hooks.onEvent = input.onEvent;
      hooks.onInvalidated = input.onInvalidated;
      return {
        subscriptionId: SUBSCRIPTION_ID,
        ack: async () => undefined,
        close: async () => undefined,
      };
    },
    subscribeInvalidation: () => () => undefined,
  };

  const source = createRunsGatewaySource(connectSource, 'ready');
  assert.equal(source.state, 'ready');
  if (source.state !== 'ready') return;
  const first = new RunsController(source.runs, source.identity);
  await first.start();
  assert.equal(first.getState().phase, 'ready');
  hooks.onInvalidated?.({ code: 'authorization_revoked' });
  assert.equal(first.getState().phase, 'permission-denied');
  assert.equal(first.getState().projection, null);
  await first.dispose();

  const second = new RunsController(source.runs, source.identity);
  await second.start();
  assert.equal(second.getState().phase, 'ready');
  await hooks.onEvent?.({ kind: 'closed', reason: 'unsupported-method' });
  assert.equal(second.getState().phase, 'unsupported');
  assert.equal(second.getState().projection, null);
  await second.dispose();
});

test('real-not-ready never falls back to fixtures and offline cache remains read-only', async () => {
  for (const [reason, errorCode, expected] of [
    ['offline', 'offline', 'offline'],
    ['suspended', 'not-ready', 'suspended'],
    ['revoked', 'revoked', 'revoked'],
    ['auth-rejected', 'auth-rejected', 'auth-rejected'],
    ['incompatible', 'incompatible', 'incompatible'],
    ['no-gateway', 'not-ready', 'no-gateway'],
  ] as const) {
    const source = createRunsGatewaySource(
      { mode: 'real-not-ready', reason, error: { code: errorCode } },
      'ready',
    );
    assert.equal(source.state, 'not-ready');
    if (source.state === 'not-ready') {
      assert.equal(source.reason, expected);
      assert.equal('runs' in source, false);
    }
  }
  const denied = createRunsGatewaySource(
    {
      mode: 'real-not-ready',
      reason: 'pairing-refused',
      error: { code: 'permission-denied' },
    },
    'ready',
  );
  assert.equal(denied.state, 'not-ready');
  if (denied.state === 'not-ready') assert.equal(denied.reason, 'permission-denied');
  const unsupported = createRunsGatewaySource(
    {
      mode: 'real-not-ready',
      reason: 'pairing-refused',
      error: { code: 'unsupported-capability' },
    },
    'ready',
  );
  assert.equal(unsupported.state, 'not-ready');
  if (unsupported.state === 'not-ready') assert.equal(unsupported.reason, 'unsupported');

  const demo = createRunsGatewaySource({ mode: 'demo' }, 'ready');
  assert.equal(demo.state, 'ready');
  if (demo.state === 'ready') assert.equal(demo.fixtureControls, true);
  const malformed = createRunsGatewaySource(null, 'ready');
  assert.equal(malformed.state, 'not-ready');

  const suspendedNoCache = buildRunsScreenModel(
    {
      state: 'not-ready',
      reason: 'suspended',
      errorCode: 'not-ready',
      previousIdentity: null,
    },
    {
      phase: 'idle',
      projection: null,
      cursor: null,
      identity: null,
      scopeKey: null,
      cached: false,
      cachedAt: null,
      errorCode: null,
      revision: 0,
    },
  );
  assert.equal(suspendedNoCache.phase, 'offline');

  const client = new FakeRunsClient();
  client.snapshots.push(runsSnapshot(4, [realTask()]));
  const controller = new RunsController(client);
  await controller.start();
  controller.disconnect();
  const cached = controller.getState();
  assert.equal(cached.phase, 'offline');
  assert.equal(cached.cached, true);
  const offlineModel = buildRunsScreenModel(
    {
      state: 'not-ready',
      reason: 'offline',
      errorCode: 'offline',
      previousIdentity: null,
    },
    cached,
  );
  assert.equal(offlineModel.phase, 'ready');
  assert.equal(offlineModel.cached, true);
  const revokedModel = buildRunsScreenModel(
    {
      state: 'not-ready',
      reason: 'revoked',
      errorCode: 'revoked',
      previousIdentity: null,
    },
    cached,
  );
  assert.equal(revokedModel.phase, 'revoked');
  assert.equal(revokedModel.cached, false);
  await controller.dispose();
});

test('RunsController fails closed on missing ACK and revocation clears cached state', async () => {
  const snapshots = [
    runsSnapshot(1, [realTask()]),
    runsSnapshot(7, [realTask({ title: 'Resynced' })]),
  ];
  let closeCalls = 0;
  const emitter: { current: ((event: unknown) => void) | null } = {
    current: null,
  };
  let query: RunsController | null = null;
  const noAckClient: RunsGatewayClient = {
    async fetchSnapshot() {
      const next = snapshots.shift();
      if (!next) throw new Error('missing snapshot');
      return next;
    },
    async subscribe(input): Promise<RunsGatewaySubscription> {
      emitter.current = input.onEvent;
      return {
        close() {
          closeCalls += 1;
        },
      };
    },
  };
  query = new RunsController(noAckClient, IDENTITY);
  await query.start();
  const firstState = query.getState();
  assert.equal(firstState.identity?.gatewayId, IDENTITY.gatewayId);
  assert.equal(firstState.scopeKey, gatewayIdentityKey(IDENTITY));
  emitter.current?.({
    type: 'runs.task.upsert',
    epoch: 'runs-epoch-1',
    sequence: 2,
    task: realTask({ title: 'Unacknowledged' }),
  });
  assert.equal(query.getState().phase, 'resyncing');
  assert.equal(query.getState().errorCode, 'ack_failed');
  await settle();
  assert.equal(query.getState().phase, 'ready');
  assert.equal(query.getState().cursor?.sequence, 7);
  assert.equal(closeCalls, 1);

  query.revoke();
  assert.equal(query.getState().phase, 'revoked');
  assert.equal(query.getState().projection, null);
  const before = query.getState();
  emitter.current?.({
    type: 'runs.task.upsert',
    epoch: 'runs-epoch-1',
    sequence: 8,
    task: realTask({ title: 'Late' }),
  });
  assert.strictEqual(query.getState(), before);
  await query.dispose();
});

test('Runs route and detail are wired through real sources and controlled artifact panels', () => {
  const screen = fs.readFileSync(
    path.join(mobileRoot, 'src/features/runs/RunsScreen.tsx'),
    'utf8',
  );
  assert.match(screen, /useGatewaySource\(\)/);
  assert.match(screen, /createRunsGatewaySource\(connectSource, scenarioId\)/);
  assert.match(
    screen,
    /useRunsController\(\s*ready\?\.runs \?\? null,\s*identity,\s*cacheMode,\s*trustedCacheScope,\s*connectSource\.deviceId,?\s*\)/s,
  );
  assert.match(screen, /'read-write'/);
  assert.match(screen, /'read-only'/);
  assert.match(screen, /copy\.runs\.truncated/);
  assert.match(screen, /SwarmSection[\s\S]*capability=\{projection\.capabilities\.swarms\}/);
  assert.match(screen, /artifactClientForTask=\{ready\?\.artifactsForTask \?\? null\}/);
  assert.doesNotMatch(screen, /useFixtureRuns/);

  const detail = fs.readFileSync(
    path.join(mobileRoot, 'src/features/runs/RunDetailModal.tsx'),
    'utf8',
  );
  assert.match(detail, /useRunArtifacts\(task, artifactClientForTask \?\? null\)/);
  assert.match(detail, /<ArtifactChangesPanel/);
  assert.match(detail, /<ArtifactPreviewPanel/);
  assert.match(detail, /onNotice=\{setNotice\}/);
  assert.doesNotMatch(detail, /allowedActions/);
  assert.doesNotMatch(detail, /retry/i);

  const hook = fs.readFileSync(
    path.join(mobileRoot, 'src/features/runs/useRunsController.ts'),
    'utf8',
  );
  assert.match(hook, /useOfflineData\(\)/);
  assert.match(hook, /getReadModelForScope\(/);
  assert.match(hook, /putReadModelForScope\(/);
  assert.match(hook, /lastTrustedCacheRef/);
  assert.match(hook, /runsCacheKey/);
  assert.match(hook, /runsStateFromCachedSnapshot/);
  assert.match(hook, /runsCacheTombstone/);

  const changesPanel = fs.readFileSync(
    path.join(mobileRoot, 'src/features/artifacts/ArtifactChangesPanel.tsx'),
    'utf8',
  );
  assert.match(changesPanel, /snapshot\.truncated/);
  assert.match(changesPanel, /copy\.artifacts\.truncated/);
  const previewPanel = fs.readFileSync(
    path.join(mobileRoot, 'src/features/artifacts/ArtifactPreviewPanel.tsx'),
    'utf8',
  );
  assert.match(previewPanel, /snapshot\.truncated/);
  assert.match(previewPanel, /copy\.artifacts\.truncated/);

  const route = fs.readFileSync(
    path.join(mobileRoot, 'app/(tabs)/runs.tsx'),
    'utf8',
  );
  assert.match(route, /RunsScreen/);
});
