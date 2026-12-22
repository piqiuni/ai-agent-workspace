import assert from 'node:assert/strict';
import test from 'node:test';
import { validateStreamCursor } from '@sovrel/mobile-contracts';
import type { GatewayIdentity, WorkCursor } from '../src/features/work/gatewayIdentity';
import { gatewayIdentityKey } from '../src/features/work/gatewayIdentity';
import { WorkController } from '../src/features/work/workController';
import type {
  WorkGatewayClient,
  WorkGatewaySubscription,
  WorkGatewayWireHost,
  WorkGatewayWireSession,
  WorkGatewayWireSnapshot,
} from '../src/features/work/types';

const IDENTITY: GatewayIdentity = Object.freeze({
  mode: 'real',
  gatewayId: 'gw:work:test',
  connectionEpoch: 'connection-1',
  capabilityDigest: 'capabilities-1',
});

async function settle(): Promise<void> {
  for (let index = 0; index < 10; index += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function session(id: string): WorkGatewayWireSession {
  return {
    id,
    title: `Task ${id}`,
    provider: 'codex',
    providerLabel: 'Codex',
    modelLabel: 'gpt-test',
    status: 'running',
    updatedLabel: 'now',
    unread: false,
    workspaceId: 'workspace-1',
    workspaceName: 'Main',
    hostName: 'Studio PC',
  };
}

function hosts(sessions: readonly WorkGatewayWireSession[]): WorkGatewayWireHost[] {
  return [{
    id: 'host-1',
    name: 'Studio PC',
    health: 'online',
    workspaces: [{
      id: 'workspace-1',
      name: 'Main',
      kind: 'workspace',
      runningCount: 0,
      pendingCount: 0,
      sessions,
    }],
  }];
}

function snapshot(
  seq: number,
  value: WorkGatewayWireHost[],
  streamId = 'work.overview',
  epoch = 'epoch-1',
): WorkGatewayWireSnapshot {
  return { streamId, epoch, seq, hosts: value, attention: [] };
}

class FakeWorkClient implements WorkGatewayClient {
  readonly snapshots: Array<unknown | Error> = [];
  readonly fetchCalls: Array<WorkCursor | null> = [];
  readonly subscribeCursors: WorkCursor[] = [];
  readonly acks: WorkCursor[] = [];
  subscriptionCloseCalls = 0;
  subscriptionError: Error | null = null;
  ackError: Error | null = null;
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
      ack: (cursor) => {
        this.acks.push(cursor);
        if (this.ackError) return Promise.reject(this.ackError);
        return undefined;
      },
      close: () => {
        this.subscriptionCloseCalls += 1;
      },
    };
  }
}

function event(
  seq: number,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    type: 'session.upsert',
    streamId: 'work.overview',
    epoch: 'epoch-1',
    seq,
    hostId: 'host-1',
    workspaceId: 'workspace-1',
    session: session(`session-${seq}`),
    ...overrides,
  };
}

test('WorkController carries full stream cursor and identity, ACKs accepted events, and resyncs gaps', async () => {
  const client = new FakeWorkClient();
  client.snapshots.push(
    snapshot(1, hosts([session('session-1')])),
    snapshot(8, hosts([session('session-1'), session('session-8')])),
  );
  const controller = new WorkController(client, IDENTITY);
  await controller.start();
  assert.deepEqual(controller.getState().cursor, {
    streamId: 'work.overview',
    epoch: 'epoch-1',
    seq: 1,
  });
  assert.equal(validateStreamCursor(controller.getState().cursor).ok, true);
  assert.deepEqual(controller.getState().identity, IDENTITY);
  assert.equal(controller.getState().scopeKey, gatewayIdentityKey(IDENTITY));
  assert.deepEqual(client.acks, []);

  client.onEvent?.(event(2));
  assert.deepEqual(client.acks, [{ streamId: 'work.overview', epoch: 'epoch-1', seq: 2 }]);
  assert.equal(controller.getState().cursor?.seq, 2);

  client.onEvent?.(event(2, { session: session('session-stale') }));
  assert.deepEqual(client.acks, [{ streamId: 'work.overview', epoch: 'epoch-1', seq: 2 }]);
  assert.equal(
    controller.getState().hosts[0]?.workspaces[0]?.sessions.some(
      (item) => item.id === 'session-stale',
    ),
    false,
  );

  const beforeGap = controller.getState();
  client.onEvent?.(event(4));
  assert.equal(controller.getState().phase, 'resyncing');
  assert.equal(controller.getState().errorCode, 'event_gap');
  assert.equal(controller.getState().revision, beforeGap.revision);
  assert.strictEqual(controller.getState().hosts, beforeGap.hosts);
  assert.deepEqual(client.acks, [{ streamId: 'work.overview', epoch: 'epoch-1', seq: 2 }]);
  await settle();
  assert.equal(controller.getState().phase, 'ready');
  assert.deepEqual(controller.getState().cursor, {
    streamId: 'work.overview',
    epoch: 'epoch-1',
    seq: 8,
  });
  assert.deepEqual(client.fetchCalls.at(-1), {
    streamId: 'work.overview',
    epoch: 'epoch-1',
    seq: 2,
  });
  await controller.dispose();
});

test('WorkController rejects stream identity mismatch and ACK failures atomically', async () => {
  const client = new FakeWorkClient();
  client.snapshots.push(
    snapshot(1, hosts([session('session-1')])),
    snapshot(5, hosts([session('session-5')])),
    snapshot(9, hosts([session('session-9')])),
  );
  const controller = new WorkController(client, IDENTITY);
  await controller.start();
  const before = controller.getState();
  client.onEvent?.(event(2, { streamId: 'different.stream' }));
  assert.equal(controller.getState().phase, 'resyncing');
  assert.equal(controller.getState().errorCode, 'event_stream_mismatch');
  assert.strictEqual(controller.getState().hosts, before.hosts);
  assert.deepEqual(client.acks, []);
  await settle();
  assert.equal(controller.getState().phase, 'ready');
  assert.equal(controller.getState().cursor?.seq, 5);

  client.ackError = new Error('ack failed');
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    client.onEvent?.(event(6));
    await settle();
    assert.equal(controller.getState().phase, 'ready');
    assert.equal(controller.getState().cursor?.seq, 9);
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
    await controller.dispose();
  }
});

test('WorkController preserves cached state on disconnect and clears it on revocation', async () => {
  const client = new FakeWorkClient();
  client.snapshots.push(snapshot(1, hosts([session('session-1')])));
  const controller = new WorkController(client, IDENTITY);
  await controller.start();
  controller.disconnect();
  assert.equal(controller.getState().phase, 'offline');
  assert.equal(controller.getState().cached, true);
  assert.equal(controller.getState().hosts[0]?.workspaces[0]?.sessions.length, 1);
  assert.equal(controller.getState().identity?.gatewayId, IDENTITY.gatewayId);

  controller.revoke();
  assert.equal(controller.getState().phase, 'revoked');
  assert.equal(controller.getState().errorCode, 'authorization_revoked');
  assert.equal(controller.getState().cached, false);
  assert.deepEqual(controller.getState().hosts, []);
  assert.deepEqual(controller.getState().attention, []);
  assert.equal(controller.getState().cursor, null);
  client.onEvent?.(event(2));
  assert.deepEqual(controller.getState().hosts, []);
  await controller.dispose();
});

test('WorkController fails closed when a legacy subscription omits ACK', async () => {
  const snapshots: Array<unknown> = [
    snapshot(1, hosts([session('session-1')])),
    snapshot(7, hosts([session('session-1'), session('session-7')])),
  ];
  let emit: (event: unknown) => void = () => undefined;
  let closeCalls = 0;
  const client: WorkGatewayClient = {
    async fetchSnapshot() {
      const next = snapshots.shift();
      if (!next) throw new Error('missing fake snapshot');
      return next;
    },
    async subscribe(input) {
      emit = input.onEvent;
      const incomplete = {
        close() {
          closeCalls += 1;
        },
      };
      return incomplete as unknown as WorkGatewaySubscription;
    },
  };
  const controller = new WorkController(client, IDENTITY);
  await controller.start();
  assert.equal(controller.getState().phase, 'ready');
  emit(event(2));
  assert.equal(controller.getState().phase, 'resyncing');
  assert.equal(controller.getState().errorCode, 'ack_failed');
  assert.equal(controller.getState().cached, true);
  await settle();
  assert.equal(controller.getState().phase, 'ready');
  assert.equal(controller.getState().cursor?.seq, 7);
  assert.equal(closeCalls, 1);
  await controller.dispose();
});

test('WorkController empty and error phase semantics stay authoritative', async () => {
  const emptyClient = new FakeWorkClient();
  emptyClient.snapshots.push(snapshot(1, []));
  const empty = new WorkController(emptyClient, IDENTITY);
  await empty.start();
  assert.equal(empty.getState().phase, 'empty');
  assert.equal(empty.getState().cached, false);
  emptyClient.onDisconnect?.();
  assert.equal(empty.getState().phase, 'offline');
  assert.equal(empty.getState().cached, true);
  assert.notEqual(empty.getState().phase, 'empty');
  await empty.dispose();

  const errorClient = new FakeWorkClient();
  errorClient.snapshots.push(new Error('snapshot failed'));
  const error = new WorkController(errorClient, IDENTITY);
  await error.start();
  assert.equal(error.getState().phase, 'error');
  assert.equal(error.getState().errorCode, 'snapshot_failed');
  assert.equal(error.getState().cached, false);
  await error.dispose();
});

test('Work snapshots reject seq 0 and accept contiguous seq 1+ cursors', async () => {
  const client = new FakeWorkClient();
  client.snapshots.push(snapshot(0, hosts([session('session-zero')])));
  const controller = new WorkController(client, IDENTITY);
  await controller.start();
  assert.equal(controller.getState().phase, 'error');
  assert.equal(controller.getState().errorCode, 'malformed_snapshot');
  await controller.dispose();

  const validClient = new FakeWorkClient();
  validClient.snapshots.push(snapshot(1, hosts([session('session-one')])));
  const valid = new WorkController(validClient, IDENTITY);
  await valid.start();
  assert.equal(valid.getState().phase, 'ready');
  assert.equal(validateStreamCursor(valid.getState().cursor).ok, true);
  validClient.onEvent?.(event(2));
  assert.equal(valid.getState().cursor?.seq, 2);
  await valid.dispose();
});

test('WorkController subscription offline state requires explicit reconnect and keeps identity', async () => {
  const client = new FakeWorkClient();
  client.subscriptionError = new Error('offline');
  client.snapshots.push(
    snapshot(1, hosts([session('session-1')])),
    snapshot(4, hosts([session('session-1'), session('session-4')])),
  );
  const controller = new WorkController(client, IDENTITY);
  await controller.start();
  assert.equal(controller.getState().phase, 'offline');
  assert.equal(controller.getState().cached, true);
  assert.equal(controller.getState().errorCode, 'subscription_failed');
  assert.equal(controller.getState().hosts[0]?.workspaces[0]?.sessions.length, 1);
  client.subscriptionError = null;
  await controller.refresh();
  assert.equal(controller.getState().phase, 'ready');
  assert.deepEqual(controller.getState().cursor, {
    streamId: 'work.overview',
    epoch: 'epoch-1',
    seq: 4,
  });
  assert.equal(controller.getState().identity?.connectionEpoch, IDENTITY.connectionEpoch);
  await controller.dispose();
});
