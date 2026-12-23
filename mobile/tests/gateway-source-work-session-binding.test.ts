import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  GatewayIdentity,
  WorkCursor,
  WorkGatewayWireSnapshot,
} from '../src/features/work/types';
import { WorkController } from '../src/features/work/workController';
import { buildWorkScreenModel } from '../src/features/work/workScreenModel';
import { SessionController } from '../src/features/session/sessionController';
import { createMobileGatewaySource } from '../src/features/session/connectGatewaySource';
import { FIXTURE_GATEWAY_IDENTITY } from '../src/demo/fixtureIdentity';
import { createFixtureSessionGateway } from '../src/features/session/fixtureGateway';
import { createFixtureWorkGateway } from '../src/features/work/fixtureGateway';
import type { GatewaySource } from '../src/features/session/gatewaySource';
import type {
  SessionStageGatewayClient,
  SessionTranscriptItem,
} from '../src/features/session/types';
import type { WorkGatewayClient } from '../src/features/work/types';

const IDENTITY: GatewayIdentity = Object.freeze({
  mode: 'real',
  gatewayId: 'gw:v1:test',
  connectionEpoch: 'epoch-1',
  capabilityDigest: 'digest-1',
});

const REAL_CAPABILITIES = [
  {
    id: 'core.sessions',
    revision: 1,
    support: 'supported',
    methods: [
      { name: 'sessions.work.snapshot', revision: 1, safety: 'read' },
      { name: 'sessions.work.follow', revision: 1, safety: 'stream' },
      { name: 'sessions.snapshot', revision: 1, safety: 'read' },
      { name: 'sessions.history', revision: 1, safety: 'read' },
      { name: 'sessions.follow', revision: 1, safety: 'stream' },
    ],
  },
] as const;

const SESSION_ID = 'sess:v1:0123456789abcdef0123456789abcdef';
const SUBSCRIPTION_ID = '11111111-1111-4111-8111-111111111111';

async function settle(): Promise<void> {
  for (let index = 0; index < 12; index += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

async function tick(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

function connection(overrides: Record<string, unknown> = {}) {
  return {
    gatewayId: IDENTITY.gatewayId,
    deviceId: 'dev:v1:test',
    connectionId: 'connection-1',
    connectionEpoch: IDENTITY.connectionEpoch,
    capabilitySetDigest: IDENTITY.capabilityDigest,
    protocolVersion: 1,
    gatewayVersion: '0.1.73',
    routeKind: 'relay',
    authenticatedAt: 100,
    ...overrides,
  };
}

function workSnapshot(seq: number, title = 'Real session'): WorkGatewayWireSnapshot {
  return {
    streamId: 'work.overview',
    epoch: 'work-epoch-1',
    seq,
    hosts: [{
      id: 'host-1',
      name: 'Studio PC',
      health: 'online',
      workspaces: [{
        id: 'workspace-1',
        name: 'sovrel',
        kind: 'workspace',
        runningCount: 1,
        pendingCount: 0,
        sessions: [{
          id: SESSION_ID,
          title,
          provider: 'codex',
          providerLabel: 'Codex',
          modelLabel: 'gpt-test',
          status: 'running',
          updatedLabel: 'now',
          unread: false,
          workspaceId: 'workspace-1',
          workspaceName: 'sovrel',
          hostName: 'Studio PC',
        }],
      }],
    }],
    attention: [],
  };
}

function transcriptItem(id: string, text: string): SessionTranscriptItem {
  return {
    id,
    kind: 'message',
    role: 'assistant',
    authorLabel: 'Assistant',
    timeLabel: 'now',
    blocks: [{ kind: 'text', text }],
  };
}

test('real-ready binding routes Work and Session clients through negotiated protocol methods', async () => {
  const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
  const streams: Array<{ method: string; params: Record<string, unknown> }> = [];
  const emitters: {
    work: ((event: unknown) => void) | null;
    session: ((event: unknown) => void) | null;
  } = { work: null, session: null };
  const emitWork = (event: unknown) => {
    const emit = emitters.work;
    assert.ok(emit, 'work stream was not opened');
    emit(event);
  };
  const emitSession = (event: unknown) => {
    const emit = emitters.session;
    assert.ok(emit, 'session stream was not opened');
    emit(event);
  };
  let workAck: WorkCursor | null = null;
  let sessionAck: unknown = null;
  const connectSource = {
    mode: 'real-ready',
    connection: connection(),
    capabilities: REAL_CAPABILITIES,
    request: async (method: string, params: Record<string, unknown>) => {
      requests.push({ method, params });
      if (method === 'sessions.work.snapshot') return workSnapshot(1);
      if (method === 'sessions.snapshot') {
        return {
          sessionId: SESSION_ID,
          cursor: { streamId: `session.transcript:${SESSION_ID}`, epoch: 'session-epoch-1', seq: 1 },
          items: [transcriptItem('item-1', 'Initial')],
          olderPageToken: null,
        };
      }
      if (method === 'sessions.history') {
        return {
          sessionId: SESSION_ID,
          items: [transcriptItem('older-1', 'Older')],
          olderPageToken: null,
        };
      }
      throw new Error(`unexpected request ${method}`);
    },
    openStream: async (input: {
      method: string;
      params: Record<string, unknown>;
      onEvent: (event: unknown) => void;
    }) => {
      streams.push({ method: input.method, params: input.params });
      if (input.method === 'sessions.work.follow') emitters.work = input.onEvent;
      if (input.method === 'sessions.follow') emitters.session = input.onEvent;
      return {
        subscriptionId: SUBSCRIPTION_ID,
        topic: String(input.params.topic),
        mode: 'replay_then_live',
        initialCursor: input.params.fromCursor,
        closed: false,
        ack: async (cursor: WorkCursor) => {
          if (input.method === 'sessions.work.follow') workAck = cursor;
          else sessionAck = cursor;
        },
        close: async () => undefined,
      };
    },
    subscribeInvalidation: () => () => undefined,
  };

  const source = createMobileGatewaySource(connectSource, 'ready');
  assert.equal(source.state, 'ready');
  if (source.state !== 'ready') return;
  assert.equal(source.fixtureControls, false);
  assert.equal(source.identity.mode, 'real');

  const workSnapshotResult = await source.work.fetchSnapshot({ cursor: null });
  assert.equal((workSnapshotResult as WorkGatewayWireSnapshot).hosts[0]?.id, 'host-1');
  const workEvents: unknown[] = [];
  let workDisconnects = 0;
  let workResync: string | null = null;
  const workSubscription = await source.work.subscribe({
    cursor: { streamId: 'work.overview', epoch: 'work-epoch-1', seq: 1 },
    onEvent: (event) => workEvents.push(event),
    onDisconnect: () => {
      workDisconnects += 1;
    },
    onResync: (reason) => {
      workResync = reason;
    },
  });
  emitWork({
    kind: 'delta',
    cursor: { streamId: 'work.overview', epoch: 'work-epoch-1', seq: 2 },
    delta: { type: 'session.remove', sessionId: SESSION_ID },
  });
  await tick();
  assert.deepEqual(workEvents[0], {
    type: 'session.remove',
    sessionId: SESSION_ID,
    streamId: 'work.overview',
    epoch: 'work-epoch-1',
    seq: 2,
  });
  await workSubscription.ack({
    streamId: 'work.overview',
    epoch: 'work-epoch-1',
    seq: 2,
  });
  assert.equal((workAck as WorkCursor | null)?.seq, 2);
  emitWork({
    kind: 'resync-required',
    reason: 'buffer_overrun',
    nextCursor: { streamId: 'work.overview', epoch: 'work-epoch-1', seq: 2 },
  });
  assert.equal(workResync, 'buffer_overrun');
  emitWork({ kind: 'closed', reason: 'server_closed' });
  await tick();
  assert.equal(workDisconnects, 1);

  const sessionSnapshot = await source.session.fetchSnapshot({
    sessionId: SESSION_ID,
    cursor: null,
  });
  assert.equal(
    (sessionSnapshot as { sessionId: string }).sessionId,
    SESSION_ID,
  );
  const history = await source.session.loadOlder({
    sessionId: SESSION_ID,
    pageToken: 'page-1',
  });
  assert.equal((history as { items: unknown[] }).items.length, 1);
  const sessionEvents: Array<Record<string, unknown>> = [];
  let sessionDisconnects = 0;
  const sessionSubscription = await source.session.subscribe({
    sessionId: SESSION_ID,
    cursor: { streamId: `session.transcript:${SESSION_ID}`, epoch: 'session-epoch-1', seq: 1 },
    onEvent: (event) => sessionEvents.push(event as Record<string, unknown>),
    onDisconnect: () => {
      sessionDisconnects += 1;
    },
  });
  emitSession({
    kind: 'delta',
    cursor: { streamId: `session.transcript:${SESSION_ID}`, epoch: 'session-epoch-1', seq: 2 },
    delta: { kind: 'item.upsert', beforeItemId: null, item: transcriptItem('item-2', 'Live') },
  });
  emitSession({
    kind: 'resync-required',
    reason: 'epoch_changed',
    nextCursor: { streamId: `session.transcript:${SESSION_ID}`, epoch: 'session-epoch-2', seq: 1 },
  });
  emitSession({ kind: 'closed', reason: 'server_closed' });
  await tick();
  await sessionSubscription.ack({
    streamId: `session.transcript:${SESSION_ID}`,
    epoch: 'session-epoch-1',
    seq: 2,
  });
  assert.equal((sessionAck as { seq?: number }).seq, 2);
  assert.equal(sessionEvents[0]?.topic, 'session.transcript');
  assert.equal((sessionEvents[0]?.event as { kind?: string }).kind, 'delta');
  assert.equal((sessionEvents[1]?.event as { kind?: string }).kind, 'resync_required');
  assert.equal((sessionEvents[2]?.event as { kind?: string }).kind, 'closed');
  assert.equal(sessionDisconnects, 0);
  assert.deepEqual(requests.map((entry) => entry.method), [
    'sessions.work.snapshot',
    'sessions.snapshot',
    'sessions.history',
  ]);
  assert.deepEqual(streams.map((entry) => entry.method), [
    'sessions.work.follow',
    'sessions.follow',
  ]);
  assert.equal(streams[0]?.params.topic, 'work.overview');
  assert.equal(streams[1]?.params.topic, 'session.transcript');
});

test('real-not-ready sources never substitute demo data and preserve explicit reasons', () => {
  for (const [reason, errorCode, expected] of [
    ['offline', 'offline', 'offline'],
    ['revoked', 'revoked', 'revoked'],
    ['auth-rejected', 'auth-rejected', 'auth-rejected'],
    ['permission-denied', 'permission-denied', 'permission-denied'],
    ['incompatible', 'incompatible', 'incompatible'],
    ['no-gateway', 'not-ready', 'no-gateway'],
  ] as const) {
    const source = createMobileGatewaySource(
      {
        mode: 'real-not-ready',
        reason,
        error: { code: errorCode },
      },
      'ready',
    );
    assert.equal(source.state, 'not-ready');
    if (source.state === 'not-ready') assert.equal(source.reason, expected);
  }
  const demo = createMobileGatewaySource({ mode: 'demo' }, 'ready');
  assert.equal(demo.state, 'ready');
  if (demo.state === 'ready') assert.equal(demo.fixtureControls, true);
  const malformed = createMobileGatewaySource(null, 'ready');
  assert.equal(malformed.state, 'not-ready');
});

test('WorkController consumes real binding deltas and performs controlled resync on server events', async () => {
  const snapshots: WorkGatewayWireSnapshot[] = [workSnapshot(1), workSnapshot(4, 'Recovered')];
  const subscriptions: Array<{ emit: (event: unknown) => void; ack: (cursor: WorkCursor) => void }> = [];
  const connectSource = {
    mode: 'real-ready',
    connection: connection(),
    capabilities: REAL_CAPABILITIES,
    request: async () => {
      const snapshot = snapshots.shift();
      if (!snapshot) throw new Error('missing snapshot');
      return snapshot;
    },
    openStream: async (input: { onEvent: (event: unknown) => void }) => {
      let ack: (cursor: WorkCursor) => void = () => undefined;
      const subscription = {
        emit: input.onEvent,
        ack: (cursor: WorkCursor) => ack(cursor),
      };
      subscriptions.push(subscription);
      return {
        subscriptionId: SUBSCRIPTION_ID,
        topic: 'work.overview',
        mode: 'replay_then_live',
        closed: false,
        ack: async (cursor: WorkCursor) => ack(cursor),
        close: async () => undefined,
      };
    },
    subscribeInvalidation: () => () => undefined,
  };
  const source = createMobileGatewaySource(connectSource, 'ready');
  assert.equal(source.state, 'ready');
  if (source.state !== 'ready') return;
  const controller = new WorkController(source.work, source.identity);
  await controller.start();
  assert.equal(controller.getState().cursor?.seq, 1);
  subscriptions[0]?.emit({
    kind: 'delta',
    cursor: { streamId: 'work.overview', epoch: 'work-epoch-1', seq: 2 },
    delta: {
      type: 'session.upsert',
      hostId: 'host-1',
      workspaceId: 'workspace-1',
      session: workSnapshot(2).hosts[0]!.workspaces[0]!.sessions[0],
    },
  });
  await tick();
  assert.equal(controller.getState().cursor?.seq, 2);
  subscriptions[0]?.emit({
    kind: 'resync-required',
    reason: 'buffer_overrun',
    nextCursor: { streamId: 'work.overview', epoch: 'work-epoch-1', seq: 2 },
  });
  await settle();
  assert.equal(controller.getState().phase, 'ready');
  assert.equal(controller.getState().cursor?.seq, 4);
  assert.equal(controller.getState().hosts[0]?.workspaces[0]?.sessions[0]?.title, 'Recovered');
  await controller.dispose();
});

test('SessionController consumes real binding transcript deltas and epoch resync', async () => {
  const snapshots = [
    {
      sessionId: SESSION_ID,
      cursor: { streamId: `session.transcript:${SESSION_ID}`, epoch: 'session-epoch-1', seq: 1 },
      items: [transcriptItem('item-1', 'Initial')],
      olderPageToken: null,
    },
    {
      sessionId: SESSION_ID,
      cursor: { streamId: `session.transcript:${SESSION_ID}`, epoch: 'session-epoch-2', seq: 1 },
      items: [transcriptItem('item-3', 'Recovered')],
      olderPageToken: null,
    },
  ];
  const streams: Array<{ emit: (event: unknown) => void }> = [];
  const acks: unknown[] = [];
  const connectSource = {
    mode: 'real-ready',
    connection: connection(),
    capabilities: REAL_CAPABILITIES,
    request: async () => snapshots.shift(),
    openStream: async (input: { onEvent: (event: unknown) => void }) => {
      streams.push({ emit: input.onEvent });
      return {
        subscriptionId: SUBSCRIPTION_ID,
        topic: 'session.transcript',
        mode: 'replay_then_live',
        closed: false,
        ack: async (cursor: unknown) => {
          acks.push(cursor);
        },
        close: async () => undefined,
      };
    },
    subscribeInvalidation: () => () => undefined,
  };
  const source = createMobileGatewaySource(connectSource, 'ready');
  assert.equal(source.state, 'ready');
  if (source.state !== 'ready') return;
  const controller = new SessionController(source.session, SESSION_ID, source.identity);
  await controller.start();
  assert.equal(controller.getState().cursor?.epoch, 'session-epoch-1');
  streams[0]?.emit({
    kind: 'delta',
    cursor: { streamId: `session.transcript:${SESSION_ID}`, epoch: 'session-epoch-1', seq: 2 },
    delta: { kind: 'item.upsert', beforeItemId: null, item: transcriptItem('item-2', 'Live') },
  });
  await tick();
  assert.equal(controller.getState().items.at(-1)?.id, 'item-2');
  assert.equal((acks.at(-1) as { seq?: number })?.seq, 2);
  streams[0]?.emit({
    kind: 'resync-required',
    reason: 'epoch_changed',
    nextCursor: { streamId: `session.transcript:${SESSION_ID}`, epoch: 'session-epoch-2', seq: 1 },
  });
  await settle();
  assert.equal(controller.getState().phase, 'ready');
  assert.equal(controller.getState().cursor?.epoch, 'session-epoch-2');
  assert.equal(controller.getState().items[0]?.id, 'item-3');
  await controller.dispose();
});

test('Work screen state model distinguishes loading, empty, offline cache, revoked and capability failures', () => {
  const fixtureReady = createFixtureWorkGateway('ready');
  const fixtureSession = createFixtureSessionGateway('ready');
  const readySource: GatewaySource = {
    state: 'ready',
    identity: FIXTURE_GATEWAY_IDENTITY,
    work: fixtureReady,
    session: fixtureSession,
    fixtureControls: true,
  };
  const controller = new WorkController(fixtureReady, FIXTURE_GATEWAY_IDENTITY);
  const readyState = controller.getState();
  assert.equal(buildWorkScreenModel(readySource, readyState).phase, 'loading');

  const cachedState = {
    ...readyState,
    phase: 'offline' as const,
    cached: true,
    hosts: workSnapshot(1).hosts as unknown as typeof readyState.hosts,
    revision: 1,
  };
  const offlineSource: GatewaySource = {
    state: 'not-ready',
    reason: 'offline',
    errorCode: 'offline',
    previousIdentity: FIXTURE_GATEWAY_IDENTITY,
  };
  const offline = buildWorkScreenModel(offlineSource, cachedState);
  assert.equal(offline.phase, 'ready');
  assert.equal(offline.cached, true);

  const revoked = buildWorkScreenModel(
    {
      state: 'not-ready',
      reason: 'revoked',
      errorCode: 'revoked',
      previousIdentity: FIXTURE_GATEWAY_IDENTITY,
    },
    cachedState,
  );
  assert.equal(revoked.phase, 'revoked');
  assert.equal(revoked.cached, false);

  const empty = buildWorkScreenModel(readySource, {
    ...readyState,
    phase: 'empty',
    hosts: [],
  });
  assert.equal(empty.phase, 'empty');
  const noGateway = buildWorkScreenModel(
    {
      state: 'not-ready',
      reason: 'no-gateway',
      errorCode: 'not-ready',
      previousIdentity: null,
    },
    readyState,
  );
  assert.equal(noGateway.phase, 'no-gateway');
  for (const [reason, phase] of [
    ['initializing', 'loading'],
    ['permission-denied', 'permission-denied'],
    ['unsupported', 'unsupported'],
    ['incompatible', 'incompatible'],
  ] as const) {
    assert.equal(
      buildWorkScreenModel(
        {
          state: 'not-ready',
          reason,
          errorCode: 'not-ready',
          previousIdentity: null,
        },
        readyState,
      ).phase,
      phase,
    );
  }
});
