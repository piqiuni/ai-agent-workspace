import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  AttentionItem,
  SessionSummary,
} from '../src/domain/types';
import { WorkController } from '../src/features/work/workController';
import { snapshotToState } from '../src/features/work/workState';
import {
  MAX_ATTENTION,
  MAX_SESSIONS,
  MAX_TEXT_LENGTH,
} from '../src/features/work/validation';
import type {
  WorkCursor,
  WorkGatewayClient,
  WorkGatewaySubscription,
  WorkGatewayWireHost,
  WorkGatewayWireSession,
  WorkGatewayWireSnapshot,
} from '../src/features/work/types';

async function settle(): Promise<void> {
  for (let index = 0; index < 10; index += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function session(
  id: string,
  status: SessionSummary['status'] = 'running',
  unread = false,
): WorkGatewayWireSession {
  return {
    id,
    title: `Task ${id}`,
    provider: 'codex',
    providerLabel: 'Codex',
    modelLabel: 'gpt-test',
    status,
    updatedLabel: 'now',
    unread,
    workspaceId: 'workspace-1',
    workspaceName: 'Main',
    hostName: 'Studio PC',
  };
}

function snapshot(
  seq: number,
  hosts: WorkGatewayWireHost[],
  attention: AttentionItem[] = [],
  epoch = 'epoch-1',
  streamId = 'work.overview',
): WorkGatewayWireSnapshot {
  return { streamId, epoch, seq, hosts, attention };
}

function hosts(sessions: readonly WorkGatewayWireSession[]): WorkGatewayWireHost[] {
  return [
    {
      id: 'host-1',
      name: 'Studio PC',
      health: 'online',
      workspaces: [
        {
          id: 'workspace-1',
          name: 'Main',
          kind: 'workspace',
          runningCount: 0,
          pendingCount: 0,
          sessions,
        },
      ],
    },
  ];
}

class FakeWorkClient implements WorkGatewayClient {
  readonly snapshots: Array<unknown | Error> = [];
  readonly fetchCalls: Array<WorkCursor | null> = [];
  readonly subscribeCursors: WorkCursor[] = [];
  subscriptionCloseCalls = 0;
  readonly subscriptionCloseErrors: Error[] = [];
  subscriptionError: Error | null = null;
  onEvent: ((event: unknown) => void) | null = null;
  onDisconnect: (() => void) | null = null;

  async fetchSnapshot(input: { cursor: WorkCursor | null }): Promise<unknown> {
    this.fetchCalls.push(input.cursor);
    const next = this.snapshots.shift();
    if (!next) throw new Error('missing fake snapshot');
    if (next instanceof Error) throw next;
    return next;
  }

  async subscribe(input: {
    cursor: WorkCursor;
    onEvent: (event: unknown) => void;
    onDisconnect: () => void;
  }): Promise<WorkGatewaySubscription> {
    this.subscribeCursors.push(input.cursor);
    if (this.subscriptionError) throw this.subscriptionError;
    this.onEvent = input.onEvent;
    this.onDisconnect = input.onDisconnect;
    return {
      ack() {},
      close: () => {
        this.subscriptionCloseCalls += 1;
        const error = this.subscriptionCloseErrors.shift();
        if (error) throw error;
      },
    };
  }
}

test('WorkController applies ordered upserts, moves sessions and ignores duplicate cursors', async () => {
  const client = new FakeWorkClient();
  const initialHosts = hosts([session('session-1')]);
  client.snapshots.push(snapshot(10, initialHosts));
  const controller = new WorkController(client);
  await controller.start();
  assert.equal(controller.getState().phase, 'ready');
  assert.deepEqual(controller.getState().cursor, { streamId: 'work.overview', epoch: 'epoch-1', seq: 10 });
  assert.deepEqual(client.subscribeCursors, [{ streamId: 'work.overview', epoch: 'epoch-1', seq: 10 }]);
  assert.equal(
    controller.getState().hosts[0]?.workspaces[0]?.sessions[0]?.id,
    'session-1',
  );

  const added = session('session-2', 'running', true);
  client.onEvent?.({
    type: 'session.upsert',
    streamId: 'work.overview',
    epoch: 'epoch-1',
    seq: 11,
    hostId: 'host-1',
    workspaceId: 'workspace-1',
    session: added,
  });
  assert.equal(controller.getState().cursor?.seq, 11);
  assert.deepEqual(
    controller.getState().hosts[0]?.workspaces[0]?.sessions.map((item) => item.id),
    ['session-1', 'session-2'],
  );

  client.onEvent?.({
    type: 'session.upsert',
    streamId: 'work.overview',
    epoch: 'epoch-1',
    seq: 12,
    hostId: 'host-1',
    workspaceId: 'workspace-1',
    session: session('session-1', 'waiting', false),
  });
  assert.equal(controller.getState().hosts[0]?.workspaces[0]?.runningCount, 1);
  assert.equal(controller.getState().hosts[0]?.workspaces[0]?.pendingCount, 1);
  const revision = controller.getState().revision;

  client.onEvent?.({
    type: 'session.upsert',
    streamId: 'work.overview',
    epoch: 'epoch-1',
    seq: 12,
    hostId: 'host-1',
    workspaceId: 'workspace-1',
    session: session('session-1', 'failed', false),
  });
  assert.equal(controller.getState().revision, revision);
  assert.equal(controller.getState().hosts[0]?.workspaces[0]?.sessions[0]?.status, 'waiting');
  await controller.dispose();
});

test('WorkController updates attention and performs one controlled resync on a cursor gap', async () => {
  const client = new FakeWorkClient();
  client.snapshots.push(
    snapshot(1, hosts([session('session-1')])),
    snapshot(20, hosts([session('session-1'), session('session-20')]), [], 'epoch-1'),
  );
  const controller = new WorkController(client);
  await controller.start();
  const attention: AttentionItem = {
    id: 'attention-1',
    kind: 'approval',
    sessionId: 'session-1',
    title: 'Approve write',
    summary: 'Needs confirmation',
    workspaceLabel: 'Studio PC · Main',
    hostLabel: 'Studio PC',
    createdLabel: 'now',
    severity: 'warning',
    allowedActions: ['approve', 'deny'],
  };
  client.onEvent?.({
    type: 'attention.upsert',
    streamId: 'work.overview',
    epoch: 'epoch-1',
    seq: 2,
    item: attention,
  });
  assert.equal(controller.getState().attention.length, 1);
  client.onEvent?.({
    type: 'attention.remove',
    streamId: 'work.overview',
    epoch: 'epoch-1',
    seq: 3,
    attentionId: 'attention-1',
  });
  assert.equal(controller.getState().attention.length, 0);

  client.onEvent?.({
    type: 'session.upsert',
    streamId: 'work.overview',
    epoch: 'epoch-1',
    seq: 5,
    hostId: 'host-1',
    workspaceId: 'workspace-1',
    session: session('session-5'),
  });
  assert.equal(controller.getState().phase, 'resyncing');
  assert.equal(controller.getState().errorCode, 'event_gap');
  assert.equal(controller.getState().hosts.length, 1);
  await settle();
  assert.equal(controller.getState().phase, 'ready');
  assert.deepEqual(controller.getState().cursor, { streamId: 'work.overview', epoch: 'epoch-1', seq: 20 });
  assert.deepEqual(
    controller.getState().hosts[0]?.workspaces[0]?.sessions.map((item) => item.id),
    ['session-1', 'session-20'],
  );
  assert.deepEqual(client.fetchCalls, [
    null,
    { streamId: 'work.overview', epoch: 'epoch-1', seq: 3 },
  ]);
  assert.equal(client.subscriptionCloseCalls, 1);
  assert.deepEqual(client.subscribeCursors.at(-1), { streamId: 'work.overview', epoch: 'epoch-1', seq: 20 });
  await controller.dispose();
});

test('WorkController preserves cached data offline and resyncs explicitly on reconnect', async () => {
  const client = new FakeWorkClient();
  client.snapshots.push(
    snapshot(4, hosts([session('session-1')])),
    snapshot(9, hosts([session('session-1', 'completed'), session('session-9')])),
  );
  const controller = new WorkController(client);
  await controller.start();
  client.onDisconnect?.();
  assert.equal(controller.getState().phase, 'offline');
  assert.equal(controller.getState().cached, true);
  assert.equal(controller.getState().hosts[0]?.workspaces[0]?.sessions.length, 1);
  await controller.reconnect();
  assert.equal(controller.getState().phase, 'ready');
  assert.equal(controller.getState().cached, false);
  assert.deepEqual(controller.getState().cursor, { streamId: 'work.overview', epoch: 'epoch-1', seq: 9 });
  assert.deepEqual(client.fetchCalls.at(-1), { streamId: 'work.overview', epoch: 'epoch-1', seq: 4 });
  await controller.dispose();
});

test('WorkController handles empty snapshots, epoch replacement and malformed data fail closed', async () => {
  const emptyClient = new FakeWorkClient();
  emptyClient.snapshots.push(snapshot(1, []));
  const empty = new WorkController(emptyClient);
  await empty.start();
  assert.equal(empty.getState().phase, 'empty');
  await empty.dispose();

  const epochClient = new FakeWorkClient();
  epochClient.snapshots.push(
    snapshot(1, hosts([session('session-1')])),
    snapshot(7, hosts([session('session-7')]), [], 'epoch-2'),
  );
  const epoch = new WorkController(epochClient);
  await epoch.start();
  epochClient.onEvent?.({
    type: 'session.remove',
    streamId: 'work.overview',
    epoch: 'epoch-2',
    seq: 2,
    sessionId: 'session-1',
  });
  assert.equal(epoch.getState().phase, 'resyncing');
  assert.equal(epoch.getState().errorCode, 'event_epoch_mismatch');
  await settle();
  assert.equal(epoch.getState().cursor?.epoch, 'epoch-2');
  assert.deepEqual(
    epoch.getState().hosts[0]?.workspaces[0]?.sessions.map((item) => item.id),
    ['session-7'],
  );
  await epoch.dispose();

  const badClient = new FakeWorkClient();
  badClient.snapshots.push(snapshot(-1, []));
  const bad = new WorkController(badClient);
  await bad.start();
  assert.equal(bad.getState().phase, 'error');
  assert.equal(bad.getState().errorCode, 'malformed_snapshot');
  await bad.dispose();
});

test('WorkController keeps all sessions in a long workspace and recomputes bounded status counts', async () => {
  const client = new FakeWorkClient();
  const longSessions = Array.from({ length: 400 }, (_, index) =>
    session(
      `session-${index}`,
      index % 3 === 0 ? 'running' : index % 3 === 1 ? 'waiting' : 'completed',
      index % 7 === 0,
    ),
  );
  client.snapshots.push(snapshot(1, hosts(longSessions)));
  const controller = new WorkController(client);
  await controller.start();
  const workspace = controller.getState().hosts[0]?.workspaces[0];
  assert.equal(workspace?.sessions.length, 400);
  assert.equal(workspace?.runningCount, 134);
  assert.equal(workspace?.pendingCount, 133);
  assert.equal(controller.getState().hosts[0]?.workspaces[0]?.sessions.at(-1)?.id, 'session-399');
  await controller.dispose();
});

test('WorkController rejects malformed event payloads atomically and resyncs instead of throwing', async () => {
  const attention: AttentionItem = {
    id: 'attention-1',
    kind: 'approval',
    sessionId: 'session-1',
    title: 'Approve write',
    summary: 'Needs confirmation',
    workspaceLabel: 'Studio PC · Main',
    hostLabel: 'Studio PC',
    createdLabel: 'now',
    severity: 'warning',
    allowedActions: ['approve', 'deny'],
  };
  const validSession = session('session-2');
  const malformedEvents: unknown[] = [
    null,
    {
      type: 'attention.upsert',
      streamId: 'work.overview',
      epoch: 'epoch-1',
      seq: 2,
    },
    {
      type: 'attention.upsert',
      streamId: 'work.overview',
      epoch: 'epoch-1',
      seq: 2,
      item: null,
    },
    {
      type: 'attention.upsert',
      streamId: 'work.overview',
      epoch: 'epoch-1',
      seq: 2,
      item: { ...attention, title: '' },
    },
    {
      type: 'attention.upsert',
      streamId: 'work.overview',
      epoch: 'epoch-1',
      seq: 2,
      item: { ...attention, severity: 'critical' },
    },
    {
      type: 'attention.upsert',
      streamId: 'work.overview',
      epoch: 'epoch-1',
      seq: 2,
      item: { ...attention, token: 'must-not-cross-boundary' },
    },
    {
      type: 'attention.upsert',
      streamId: 'work.overview',
      epoch: 'epoch-1',
      seq: 2,
      item: { ...attention, title: 'x'.repeat(MAX_TEXT_LENGTH + 1) },
    },
    {
      type: 'attention.upsert',
      streamId: 'work.overview',
      epoch: 'epoch-1',
      seq: 2,
      item: {
        ...attention,
        allowedActions: Array.from({ length: 33 }, (_, index) => `action-${index}`),
      },
    },
    {
      type: 'session.upsert',
      streamId: 'work.overview',
      epoch: 'epoch-1',
      seq: 2,
      hostId: 'host-1',
      workspaceId: 'workspace-1',
      session: null,
    },
    {
      type: 'session.upsert',
      streamId: 'work.overview',
      epoch: 'epoch-1',
      seq: 2,
      hostId: 'host-1',
      workspaceId: 'workspace-1',
      session: { ...validSession, provider: 'unknown-provider' },
    },
    {
      type: 'session.upsert',
      streamId: 'work.overview',
      epoch: 'epoch-1',
      seq: 2,
      hostId: 'host-1',
      workspaceId: 'workspace-1',
      session: { ...validSession, provider: 'claude' },
    },
    {
      type: 'session.upsert',
      streamId: 'work.overview',
      epoch: 'epoch-1',
      seq: 2,
      hostId: 'host-1',
      workspaceId: 'workspace-1',
      session: { ...validSession, provider: 'direct' },
    },
    {
      type: 'session.upsert',
      streamId: 'work.overview',
      epoch: 'epoch-1',
      seq: 2,
      hostId: 'host-1',
      workspaceId: 'workspace-1',
      session: { ...validSession, status: 'mystery' },
    },
    {
      type: 'session.upsert',
      streamId: 'work.overview',
      epoch: 'epoch-1',
      seq: 2,
      hostId: 'host-1',
      workspaceId: 'workspace-1',
      session: { ...validSession, path: '/private/path' },
    },
    {
      type: 'session.upsert',
      streamId: 'work.overview',
      epoch: 'epoch-1',
      seq: 2,
      hostId: 'host-1',
      workspaceId: 'workspace-1',
      session: { ...validSession, workspaceId: 'workspace-other' },
    },
    {
      type: 'session.remove',
      streamId: 'work.overview',
      epoch: 'epoch-1',
      seq: 2,
      sessionId: '',
    },
    {
      type: 'attention.remove',
      streamId: 'work.overview',
      epoch: 'epoch-1',
      seq: 2,
      attentionId: 'attention-1',
      unexpected: true,
    },
  ];

  for (const malformed of malformedEvents) {
    const client = new FakeWorkClient();
    client.snapshots.push(
      snapshot(1, hosts([session('session-1')]), [attention]),
      snapshot(7, hosts([session('session-7')]), [], 'epoch-1'),
    );
    const controller = new WorkController(client);
    await controller.start();
    const before = controller.getState();

    assert.doesNotThrow(() => {
      client.onEvent?.(malformed);
    });
    const immediate = controller.getState();
    assert.equal(immediate.phase, 'resyncing');
    assert.equal(immediate.errorCode, 'event_invalid');
    assert.equal(immediate.cursor?.seq, 1);
    assert.equal(immediate.revision, before.revision);
    assert.strictEqual(immediate.hosts, before.hosts);
    assert.strictEqual(immediate.attention, before.attention);

    await settle();
    assert.equal(controller.getState().phase, 'ready');
    assert.equal(controller.getState().cursor?.seq, 7);
    assert.deepEqual(
      controller.getState().hosts[0]?.workspaces[0]?.sessions.map((item) => item.id),
      ['session-7'],
    );
    await controller.dispose();
  }
});

test('snapshotToState rejects malformed nested sessions, attention and unknown fields', () => {
  const valid = snapshot(1, hosts([session('session-1')]), [{
    id: 'attention-1',
    kind: 'completion',
    title: 'Done',
    summary: '',
    workspaceLabel: 'Studio PC · Main',
    hostLabel: 'Studio PC',
    createdLabel: 'now',
    severity: 'normal',
    allowedActions: [],
  }]);
  assert.ok(snapshotToState(valid));

  const validSession = session('session-1');
  const cases: unknown[] = [
    { ...valid, hosts: [{ ...hosts([])[0], extra: true }] },
    {
      ...valid,
      hosts: [{
        ...hosts([])[0],
        workspaces: [{ ...hosts([])[0]!.workspaces[0], sessions: [{ ...validSession, title: '' }] }],
      }],
    },
    {
      ...valid,
      hosts: [{
        ...hosts([])[0],
        workspaces: [{
          ...hosts([])[0]!.workspaces[0],
          sessions: [{ ...validSession, status: 'unknown-status' }],
        }],
      }],
    },
    {
      ...valid,
      hosts: [{
        ...hosts([])[0],
        workspaces: [{
          ...hosts([])[0]!.workspaces[0],
          sessions: [{ ...validSession, privatePath: '/secret' }],
        }],
      }],
    },
    { ...valid, attention: [{ ...valid.attention[0], allowedActions: [null] }] },
    { ...valid, attention: [{ ...valid.attention[0], severity: 'critical' }] },
    { ...valid, attention: [{ ...valid.attention[0] }, { ...valid.attention[0] }] },
    {
      ...valid,
      hosts: [{
        ...hosts([])[0],
        workspaces: [{
          ...hosts([])[0]!.workspaces[0],
          sessions: [validSession, validSession],
        }],
      }],
    },
  ];
  for (const value of cases) assert.equal(snapshotToState(value), null);
});

test('WorkController accepts exact session.remove and attention event schemas', async () => {
  const client = new FakeWorkClient();
  client.snapshots.push(snapshot(1, hosts([session('session-1'), session('session-2')])));
  const controller = new WorkController(client);
  await controller.start();
  client.onEvent?.({
    type: 'session.remove',
    streamId: 'work.overview',
    epoch: 'epoch-1',
    seq: 2,
    sessionId: 'session-1',
  });
  assert.deepEqual(
    controller.getState().hosts[0]?.workspaces[0]?.sessions.map((item) => item.id),
    ['session-2'],
  );
  client.onEvent?.({
    type: 'attention.upsert',
    streamId: 'work.overview',
    epoch: 'epoch-1',
    seq: 3,
    item: {
      id: 'attention-2',
      kind: 'failure',
      sessionId: 'session-2',
      title: 'Failed',
      summary: '',
      workspaceLabel: 'Studio PC · Main',
      hostLabel: 'Studio PC',
      createdLabel: 'now',
      severity: 'danger',
      allowedActions: [],
    },
  });
  client.onEvent?.({
    type: 'attention.remove',
    streamId: 'work.overview',
    epoch: 'epoch-1',
    seq: 4,
    attentionId: 'attention-2',
  });
  assert.equal(controller.getState().cursor?.seq, 4);
  assert.deepEqual(controller.getState().attention, []);
  await controller.dispose();
});

test('WorkController updates at the session cap but rejects a new session through resync', async () => {
  const atCap = Array.from(
    { length: MAX_SESSIONS },
    (_, index) => session(`session-${index}`, index === 0 ? 'running' : 'completed'),
  );
  const recovered = [
    { ...atCap[0]!, title: 'Recovered at cap' },
    ...atCap.slice(1),
  ];
  const client = new FakeWorkClient();
  client.snapshots.push(snapshot(1, hosts(atCap)), snapshot(10, hosts(recovered)));
  const controller = new WorkController(client);
  await controller.start();

  client.onEvent?.({
    type: 'session.upsert',
    streamId: 'work.overview',
    epoch: 'epoch-1',
    seq: 2,
    hostId: 'host-1',
    workspaceId: 'workspace-1',
    session: { ...atCap[0]!, title: 'Updated at cap' },
  });
  assert.equal(controller.getState().cursor?.seq, 2);
  assert.equal(controller.getState().hosts[0]?.workspaces[0]?.sessions.length, MAX_SESSIONS);
  assert.equal(controller.getState().hosts[0]?.workspaces[0]?.sessions[0]?.title, 'Updated at cap');

  const beforeRejected = controller.getState();
  client.onEvent?.({
    type: 'session.upsert',
    streamId: 'work.overview',
    epoch: 'epoch-1',
    seq: 3,
    hostId: 'host-1',
    workspaceId: 'workspace-1',
    session: session('session-over-cap'),
  });
  assert.equal(controller.getState().phase, 'resyncing');
  assert.equal(controller.getState().errorCode, 'event_invalid');
  assert.equal(controller.getState().cursor?.seq, 2);
  assert.equal(controller.getState().revision, beforeRejected.revision);
  assert.strictEqual(controller.getState().hosts, beforeRejected.hosts);
  assert.equal(controller.getState().hosts[0]?.workspaces[0]?.sessions.length, MAX_SESSIONS);
  assert.equal(
    controller.getState().hosts[0]?.workspaces[0]?.sessions.some(
      (item) => item.id === 'session-over-cap',
    ),
    false,
  );

  await settle();
  assert.equal(controller.getState().phase, 'ready');
  assert.equal(controller.getState().cursor?.seq, 10);
  assert.equal(controller.getState().hosts[0]?.workspaces[0]?.sessions[0]?.title, 'Recovered at cap');
  await controller.dispose();
});

test('WorkController updates at the attention cap but rejects a new item through resync', async () => {
  const attentionAtCap: AttentionItem[] = Array.from({ length: MAX_ATTENTION }, (_, index) => ({
    id: `attention-${index}`,
    kind: 'completion',
    title: `Done ${index}`,
    summary: '',
    workspaceLabel: 'Studio PC · Main',
    hostLabel: 'Studio PC',
    createdLabel: 'now',
    severity: 'normal',
    allowedActions: [],
  }));
  const recovered = [
    { ...attentionAtCap[0]!, title: 'Recovered at cap' },
    ...attentionAtCap.slice(1),
  ];
  const client = new FakeWorkClient();
  client.snapshots.push(snapshot(1, [], attentionAtCap), snapshot(10, [], recovered));
  const controller = new WorkController(client);
  await controller.start();

  client.onEvent?.({
    type: 'attention.upsert',
    streamId: 'work.overview',
    epoch: 'epoch-1',
    seq: 2,
    item: { ...attentionAtCap[0]!, title: 'Updated at cap' },
  });
  assert.equal(controller.getState().attention.length, MAX_ATTENTION);
  assert.equal(controller.getState().attention[0]?.title, 'Updated at cap');

  const beforeRejected = controller.getState();
  client.onEvent?.({
    type: 'attention.upsert',
    streamId: 'work.overview',
    epoch: 'epoch-1',
    seq: 3,
    item: { ...attentionAtCap[0]!, id: 'attention-over-cap' },
  });
  assert.equal(controller.getState().phase, 'resyncing');
  assert.equal(controller.getState().errorCode, 'event_invalid');
  assert.equal(controller.getState().revision, beforeRejected.revision);
  assert.strictEqual(controller.getState().attention, beforeRejected.attention);
  assert.equal(controller.getState().attention.length, MAX_ATTENTION);
  assert.equal(
    controller.getState().attention.some((item) => item.id === 'attention-over-cap'),
    false,
  );

  await settle();
  assert.equal(controller.getState().phase, 'empty');
  assert.equal(controller.getState().cursor?.seq, 10);
  assert.equal(controller.getState().attention[0]?.title, 'Recovered at cap');
  await controller.dispose();
});

test('WorkController turns resync close failure into a recoverable offline state', async () => {
  const client = new FakeWorkClient();
  client.snapshots.push(
    snapshot(1, hosts([session('session-1')])),
    snapshot(20, hosts([session('session-1'), session('session-20')])),
  );
  const controller = new WorkController(client);
  await controller.start();
  client.subscriptionCloseErrors.push(new Error('close failed'));
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  try {
    client.onEvent?.({
      type: 'session.upsert',
      streamId: 'work.overview',
      epoch: 'epoch-1',
      seq: 5,
      hostId: 'host-1',
      workspaceId: 'workspace-1',
      session: session('session-gap'),
    });
    assert.equal(controller.getState().phase, 'resyncing');
    await settle();
    assert.equal(controller.getState().phase, 'offline');
    assert.equal(controller.getState().cached, true);
    assert.equal(controller.getState().errorCode, 'subscription_failed');
    assert.equal(controller.getState().hosts[0]?.workspaces[0]?.sessions[0]?.id, 'session-1');
    assert.deepEqual(unhandled, []);

    await controller.refresh();
    assert.equal(controller.getState().phase, 'ready');
    assert.equal(controller.getState().cursor?.seq, 20);
    assert.deepEqual(
      controller.getState().hosts[0]?.workspaces[0]?.sessions.map((item) => item.id),
      ['session-1', 'session-20'],
    );
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
    await controller.dispose();
  }
});
