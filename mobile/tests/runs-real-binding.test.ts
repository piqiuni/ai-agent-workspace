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

test('real-not-ready never falls back to fixtures and offline cache remains read-only', async () => {
  for (const [reason, errorCode, expected] of [
    ['offline', 'offline', 'offline'],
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
  assert.match(screen, /useRunsController\(ready\?\.runs \?\? null, identity\)/);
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

  const route = fs.readFileSync(
    path.join(mobileRoot, 'app/(tabs)/runs.tsx'),
    'utf8',
  );
  assert.match(route, /RunsScreen/);
});
