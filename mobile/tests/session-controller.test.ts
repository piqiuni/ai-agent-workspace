import assert from 'node:assert/strict';
import test from 'node:test';
import type { StreamCursor } from '@sovrel/mobile-contracts';
import type { GatewayIdentity } from '../src/features/work/gatewayIdentity';
import { SessionController } from '../src/features/session/sessionController';
import { canLoadOlder } from '../src/features/session/sessionState';
import {
  MAX_SESSION_ITEMS,
  SESSION_TRANSCRIPT_TOPIC,
  type SessionGatewaySubscription,
  type SessionStageGatewayClient,
  type SessionTranscriptItem,
} from '../src/features/session/types';

const SUBSCRIPTION_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SESSION_ID = 'session-1';
const IDENTITY: GatewayIdentity = Object.freeze({
  mode: 'real',
  gatewayId: 'gw:test:one',
  connectionEpoch: 'connection-1',
  capabilityDigest: 'digest-1',
});

async function settle(): Promise<void> {
  for (let index = 0; index < 12; index += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function messageItem(id: string, text = `Message ${id}`): SessionTranscriptItem {
  return {
    id,
    kind: 'message',
    role: 'assistant',
    authorLabel: 'Codex',
    timeLabel: 'now',
    blocks: [{ kind: 'text', text }],
  };
}

function cursor(seq: number, epoch = 'epoch-1', streamId = 'session.transcript:session-1'): StreamCursor {
  return { streamId, epoch, seq };
}

function snapshot(
  seq: number,
  items: readonly SessionTranscriptItem[],
  olderPageToken: string | null = null,
  epoch = 'epoch-1',
) {
  return {
    sessionId: SESSION_ID,
    cursor: cursor(seq, epoch),
    items,
    olderPageToken,
  };
}

function historyPage(
  items: readonly SessionTranscriptItem[],
  olderPageToken: string | null,
) {
  return { sessionId: SESSION_ID, items, olderPageToken };
}

function deltaEvent(
  eventCursor: StreamCursor,
  delta:
    | {
        readonly kind: 'item.upsert';
        readonly item: SessionTranscriptItem;
        readonly beforeItemId: string | null;
      }
    | { readonly kind: 'item.remove'; readonly itemId: string },
  subscriptionId = SUBSCRIPTION_ID,
): unknown {
  return {
    v: 1,
    type: 'stream',
    subscriptionId,
    topic: SESSION_TRANSCRIPT_TOPIC,
    event: { kind: 'delta', delta, cursor: eventCursor },
    ackRequired: true,
  };
}

function resyncEvent(
  reason: 'epoch_changed' | 'cursor_expired' | 'server_reset',
): unknown {
  return {
    v: 1,
    type: 'stream',
    subscriptionId: SUBSCRIPTION_ID,
    topic: SESSION_TRANSCRIPT_TOPIC,
    event: { kind: 'resync_required', reason },
    ackRequired: false,
  };
}

function closedEvent(reason = 'producer-closed'): unknown {
  return {
    v: 1,
    type: 'stream',
    subscriptionId: SUBSCRIPTION_ID,
    topic: SESSION_TRANSCRIPT_TOPIC,
    event: { kind: 'closed', reason },
    ackRequired: false,
  };
}

function snapshotPageEvent(
  eventCursor: StreamCursor,
  items: readonly SessionTranscriptItem[],
  final: boolean,
  olderPageToken: string | null = 'older-page',
  sessionId = SESSION_ID,
): unknown {
  return {
    v: 1,
    type: 'stream',
    subscriptionId: SUBSCRIPTION_ID,
    topic: SESSION_TRANSCRIPT_TOPIC,
    event: {
      kind: 'snapshot',
      page: { sessionId, items, olderPageToken },
      final,
      cursor: eventCursor,
    },
    ackRequired: true,
  };
}

class FakeSessionClient implements SessionStageGatewayClient {
  readonly snapshots: Array<unknown | Error> = [];
  readonly history: Array<unknown | Error> = [];
  readonly fetchCalls: Array<{ sessionId: string; cursor: StreamCursor | null }> = [];
  readonly olderCalls: Array<{ sessionId: string; pageToken: string }> = [];
  readonly acks: StreamCursor[] = [];
  subscribeCursors: StreamCursor[] = [];
  subscriptionCloseCalls = 0;
  subscriptionCloseErrors: Error[] = [];
  subscriptionError: Error | null = null;
  ackError: Error | null = null;
  onEvent: ((event: unknown) => void) | null = null;
  onDisconnect: (() => void) | null = null;

  async fetchSnapshot(input: {
    sessionId: string;
    cursor: StreamCursor | null;
  }): Promise<unknown> {
    this.fetchCalls.push({ sessionId: input.sessionId, cursor: input.cursor });
    const next = this.snapshots.shift();
    if (!next) throw new Error('missing fake snapshot');
    if (next instanceof Error) throw next;
    return next;
  }

  async loadOlder(input: { sessionId: string; pageToken: string }): Promise<unknown> {
    this.olderCalls.push(input);
    const next = this.history.shift();
    if (!next) throw new Error('missing fake history page');
    if (next instanceof Error) throw next;
    return next;
  }

  async subscribe(input: {
    sessionId: string;
    cursor: StreamCursor;
    onEvent: (event: unknown) => void;
    onDisconnect: () => void;
  }): Promise<SessionGatewaySubscription> {
    this.subscribeCursors.push(input.cursor);
    if (this.subscriptionError) throw this.subscriptionError;
    this.onEvent = input.onEvent;
    this.onDisconnect = input.onDisconnect;
    return {
      subscriptionId: SUBSCRIPTION_ID,
      ack: (nextCursor) => {
        this.acks.push(nextCursor);
        if (this.ackError) return Promise.reject(this.ackError);
        return undefined;
      },
      close: () => {
        this.subscriptionCloseCalls += 1;
        const error = this.subscriptionCloseErrors.shift();
        if (error) throw error;
      },
    };
  }
}

test('SessionController applies contiguous deltas, ACKs accepted frames, and ignores duplicates', async () => {
  const client = new FakeSessionClient();
  client.snapshots.push(snapshot(5, [messageItem('item-1')]));
  const controller = new SessionController(client, SESSION_ID, IDENTITY);
  await controller.start();

  assert.equal(controller.getState().phase, 'ready');
  assert.deepEqual(controller.getState().cursor, cursor(5));
  assert.deepEqual(controller.getState().identity, IDENTITY);
  assert.ok(controller.getState().scopeKey);
  assert.deepEqual(client.acks, []);

  const added = messageItem('item-2', 'Second');
  client.onEvent?.(deltaEvent(cursor(6), { kind: 'item.upsert', beforeItemId: null, item: added }));
  assert.deepEqual(
    controller.getState().items.map((item) => item.id),
    ['item-1', 'item-2'],
  );
  assert.deepEqual(controller.getState().cursor, cursor(6));
  assert.deepEqual(client.acks, [cursor(6)]);

  client.onEvent?.(deltaEvent(cursor(6), { kind: 'item.upsert', beforeItemId: null, item: messageItem('item-2', 'Stale') }));
  assert.equal(controller.getState().items[1]?.id, 'item-2');
  const secondItem = controller.getState().items[1];
  assert.equal(
    secondItem?.kind === 'message' &&
      secondItem.blocks[0]?.kind === 'text'
      ? secondItem.blocks[0].text
      : null,
    'Second',
  );
  assert.deepEqual(client.acks, [cursor(6)]);

  client.onEvent?.(deltaEvent(cursor(7), { kind: 'item.remove', itemId: 'item-1' }));
  assert.deepEqual(controller.getState().items.map((item) => item.id), ['item-2']);
  assert.deepEqual(client.acks, [cursor(6), cursor(7)]);
  await controller.dispose();
});

test('SessionController applies insertion ordering and resyncs when a beforeItemId target is missing', async () => {
  const client = new FakeSessionClient();
  client.snapshots.push(
    snapshot(1, [messageItem('item-1'), messageItem('item-3')]),
    snapshot(5, [messageItem('item-1'), messageItem('item-2'), messageItem('item-3')]),
  );
  const controller = new SessionController(client, SESSION_ID, IDENTITY);
  await controller.start();

  client.onEvent?.(
    deltaEvent(cursor(2), {
      kind: 'item.upsert',
      item: messageItem('item-2', 'Inserted'),
      beforeItemId: 'item-3',
    }),
  );
  assert.deepEqual(
    controller.getState().items.map((item) => item.id),
    ['item-1', 'item-2', 'item-3'],
  );
  assert.deepEqual(client.acks, [cursor(2)]);

  const beforeMissing = controller.getState();
  client.onEvent?.(
    deltaEvent(cursor(3), {
      kind: 'item.upsert',
      item: messageItem('item-0', 'Missing target'),
      beforeItemId: 'not-present',
    }),
  );
  assert.equal(controller.getState().phase, 'resyncing');
  assert.equal(controller.getState().errorCode, 'event_target_missing');
  assert.strictEqual(controller.getState().items, beforeMissing.items);
  assert.deepEqual(client.acks, [cursor(2)]);
  await settle();
  assert.equal(controller.getState().phase, 'ready');
  assert.deepEqual(controller.getState().cursor, cursor(5));
  await controller.dispose();
});

test('SessionController buffers snapshot pages and applies them atomically only on final', async () => {
  const client = new FakeSessionClient();
  client.snapshots.push(snapshot(1, [messageItem('old')]));
  const controller = new SessionController(client, SESSION_ID, IDENTITY);
  await controller.start();
  const before = controller.getState();
  const pageSequences = [5, 6, 7, 8, 9, 10];
  for (let index = 0; index < pageSequences.length - 1; index += 1) {
    client.onEvent?.(
      snapshotPageEvent(
        cursor(pageSequences[index]!),
        [messageItem(`page-${index + 1}`)],
        false,
        'intermediate-token',
      ),
    );
    assert.strictEqual(controller.getState().items, before.items);
    assert.deepEqual(controller.getState().cursor, before.cursor);
    assert.equal(controller.getState().phase, 'ready');
    assert.equal(controller.getState().cached, false);
    assert.deepEqual(client.acks, []);
  }

  const finalCursor = cursor(pageSequences.at(-1)!);
  client.onEvent?.(
    snapshotPageEvent(finalCursor, [messageItem('page-6')], true, 'older-token'),
  );
  assert.equal(controller.getState().phase, 'ready');
  assert.deepEqual(
    controller.getState().items.map((item) => item.id),
    ['page-1', 'page-2', 'page-3', 'page-4', 'page-5', 'page-6'],
  );
  assert.deepEqual(controller.getState().cursor, finalCursor);
  assert.equal(controller.getState().olderPageToken, 'older-token');
  assert.equal(controller.getState().revision, before.revision + 1);
  assert.deepEqual(client.acks, [finalCursor]);

  client.onEvent?.(
    deltaEvent(cursor(11), {
      kind: 'item.upsert',
      beforeItemId: null,
      item: messageItem('live-after-snapshot'),
    }),
  );
  assert.deepEqual(
    controller.getState().items.map((item) => item.id),
    ['page-1', 'page-2', 'page-3', 'page-4', 'page-5', 'page-6', 'live-after-snapshot'],
  );
  assert.deepEqual(controller.getState().cursor, cursor(11));
  assert.deepEqual(client.acks.at(-1), cursor(11));
  await controller.dispose();
});

test('SessionController discards a buffered snapshot atomically when a later page is corrupt', async () => {
  const client = new FakeSessionClient();
  client.snapshots.push(
    snapshot(1, [messageItem('confirmed')]),
    snapshot(9, [messageItem('recovered')]),
  );
  const controller = new SessionController(client, SESSION_ID, IDENTITY);
  await controller.start();
  const before = controller.getState();

  client.onEvent?.(
    snapshotPageEvent(cursor(5), [messageItem('page-1')], false),
  );
  assert.strictEqual(controller.getState().items, before.items);
  assert.equal(controller.getState().revision, before.revision);
  assert.deepEqual(client.acks, []);

  client.onEvent?.(
    snapshotPageEvent(
      cursor(6),
      [{ ...messageItem('page-2'), extra: true } as unknown as SessionTranscriptItem],
      true,
    ),
  );
  assert.equal(controller.getState().phase, 'resyncing');
  assert.equal(controller.getState().errorCode, 'malformed_event');
  assert.equal(controller.getState().cached, true);
  assert.strictEqual(controller.getState().items, before.items);
  assert.deepEqual(controller.getState().cursor, before.cursor);
  assert.equal(controller.getState().revision, before.revision);
  assert.deepEqual(client.acks, []);

  await settle();
  assert.equal(controller.getState().phase, 'ready');
  assert.deepEqual(controller.getState().cursor, cursor(9));
  assert.deepEqual(
    controller.getState().items.map((item) => item.id),
    ['recovered'],
  );
  await controller.dispose();
});

test('SessionController rejects gapped and duplicate snapshot page cursors', async () => {
  const cases: Array<{ secondSeq: number; errorCode: string }> = [
    { secondSeq: 7, errorCode: 'event_gap' },
    { secondSeq: 5, errorCode: 'malformed_event' },
  ];
  for (const scenario of cases) {
    const client = new FakeSessionClient();
    client.snapshots.push(
      snapshot(1, [messageItem('confirmed')]),
      snapshot(20, [messageItem('recovered')]),
    );
    const controller = new SessionController(client, SESSION_ID, IDENTITY);
    await controller.start();
    const before = controller.getState();

    client.onEvent?.(
      snapshotPageEvent(cursor(5), [messageItem('page-1')], false),
    );
    assert.strictEqual(controller.getState().items, before.items);
    assert.deepEqual(client.acks, []);

    client.onEvent?.(
      snapshotPageEvent(cursor(scenario.secondSeq), [messageItem('page-2')], false),
    );
    assert.equal(controller.getState().phase, 'resyncing');
    assert.equal(controller.getState().errorCode, scenario.errorCode);
    assert.equal(controller.getState().cached, true);
    assert.strictEqual(controller.getState().items, before.items);
    assert.deepEqual(controller.getState().cursor, before.cursor);
    assert.equal(controller.getState().revision, before.revision);
    assert.deepEqual(client.acks, []);

    await settle();
    assert.equal(controller.getState().phase, 'ready');
    assert.deepEqual(controller.getState().cursor, cursor(20));
    assert.deepEqual(
      controller.getState().items.map((item) => item.id),
      ['recovered'],
    );
    await controller.dispose();
  }
});

test('SessionController rejects malformed and non-contiguous frames atomically without ACK, then resyncs', async () => {
  const client = new FakeSessionClient();
  client.snapshots.push(
    snapshot(1, [messageItem('item-1')]),
    snapshot(20, [messageItem('item-20')], null, 'epoch-1'),
  );
  const controller = new SessionController(client, SESSION_ID, IDENTITY);
  await controller.start();
  const before = controller.getState();

  client.onEvent?.(
    deltaEvent(cursor(3), { kind: 'item.upsert', beforeItemId: null, item: messageItem('gap') }),
  );
  const immediate = controller.getState();
  assert.equal(immediate.phase, 'resyncing');
  assert.equal(immediate.errorCode, 'event_gap');
  assert.equal(immediate.cached, true);
  assert.equal(immediate.revision, before.revision);
  assert.strictEqual(immediate.items, before.items);
  assert.deepEqual(immediate.cursor, before.cursor);
  assert.deepEqual(client.acks, []);

  await settle();
  assert.equal(controller.getState().phase, 'ready');
  assert.deepEqual(controller.getState().cursor, cursor(20));
  assert.deepEqual(controller.getState().items.map((item) => item.id), ['item-20']);
  assert.deepEqual(client.fetchCalls.at(-1), {
    sessionId: SESSION_ID,
    cursor: cursor(1),
  });
  assert.equal(client.subscriptionCloseCalls, 1);

  const malformed = deltaEvent(cursor(21), {
    kind: 'item.upsert',
    beforeItemId: null,
    item: { ...messageItem('bad'), privatePath: '/secret' } as unknown as SessionTranscriptItem,
  });
  client.snapshots.push(snapshot(30, [messageItem('item-30')]));
  client.onEvent?.(malformed);
  assert.equal(controller.getState().phase, 'resyncing');
  assert.equal(controller.getState().errorCode, 'malformed_event');
  assert.deepEqual(client.acks, []);
  await settle();
  assert.equal(controller.getState().phase, 'ready');
  assert.deepEqual(controller.getState().cursor, cursor(30));
  await controller.dispose();
});

test('SessionController detects epoch and stream changes, then atomically replaces on server resync', async () => {
  const client = new FakeSessionClient();
  client.snapshots.push(
    snapshot(1, [messageItem('item-1')]),
    snapshot(5, [messageItem('item-5')], null, 'epoch-2'),
    snapshot(9, [messageItem('item-9')], null, 'epoch-2'),
  );
  const controller = new SessionController(client, SESSION_ID, IDENTITY);
  await controller.start();

  client.onEvent?.(
    deltaEvent(cursor(2, 'epoch-2'), {
      kind: 'item.upsert',
      beforeItemId: null,
      item: messageItem('wrong-epoch'),
    }),
  );
  assert.equal(controller.getState().phase, 'resyncing');
  assert.equal(controller.getState().errorCode, 'event_epoch_mismatch');
  assert.deepEqual(controller.getState().items.map((item) => item.id), ['item-1']);
  assert.deepEqual(client.acks, []);
  await settle();
  assert.equal(controller.getState().cursor?.epoch, 'epoch-2');

  client.onEvent?.(
    deltaEvent(cursor(6, 'epoch-2', 'different-stream'), {
      kind: 'item.upsert',
      beforeItemId: null,
      item: messageItem('wrong-stream'),
    }),
  );
  assert.equal(controller.getState().phase, 'resyncing');
  assert.equal(controller.getState().errorCode, 'event_stream_mismatch');
  assert.deepEqual(controller.getState().items.map((item) => item.id), ['item-5']);
  await settle();
  assert.deepEqual(controller.getState().cursor, cursor(9, 'epoch-2'));
  assert.deepEqual(client.acks, []);

  client.snapshots.push(snapshot(12, [messageItem('item-12')], null, 'epoch-2'));
  client.onEvent?.(resyncEvent('server_reset'));
  assert.equal(controller.getState().phase, 'resyncing');
  assert.equal(controller.getState().errorCode, 'server_reset');
  assert.deepEqual(controller.getState().items.map((item) => item.id), ['item-9']);
  await settle();
  assert.equal(controller.getState().phase, 'ready');
  assert.deepEqual(controller.getState().cursor, cursor(12, 'epoch-2'));
  await controller.dispose();
});

test('SessionController keeps cached items offline and resyncs only when explicitly reconnected', async () => {
  const client = new FakeSessionClient();
  client.snapshots.push(
    snapshot(4, [messageItem('item-4')]),
    snapshot(9, [messageItem('item-9')]),
  );
  const controller = new SessionController(client, SESSION_ID, IDENTITY);
  await controller.start();
  client.onDisconnect?.();
  assert.equal(controller.getState().phase, 'offline');
  assert.equal(controller.getState().cached, true);
  assert.deepEqual(controller.getState().items.map((item) => item.id), ['item-4']);
  await controller.loadOlder();
  assert.equal(client.olderCalls.length, 0);

  await controller.reconnect();
  assert.equal(controller.getState().phase, 'ready');
  assert.equal(controller.getState().cached, false);
  assert.deepEqual(controller.getState().cursor, cursor(9));
  assert.deepEqual(client.fetchCalls.at(-1), {
    sessionId: SESSION_ID,
    cursor: cursor(4),
  });
  await controller.dispose();
});

test('SessionController distinguishes authoritative empty, empty cache, offline, and initial failure', async () => {
  const emptyClient = new FakeSessionClient();
  emptyClient.snapshots.push(snapshot(1, []));
  const empty = new SessionController(emptyClient, SESSION_ID, IDENTITY);
  await empty.start();
  assert.equal(empty.getState().phase, 'empty');
  assert.equal(empty.getState().cached, false);
  emptyClient.onDisconnect?.();
  assert.equal(empty.getState().phase, 'offline');
  assert.equal(empty.getState().cached, true);
  assert.deepEqual(empty.getState().items, []);
  emptyClient.snapshots.push(new Error('resync failed'));
  await empty.reconnect();
  assert.equal(empty.getState().phase, 'offline');
  assert.equal(empty.getState().errorCode, 'snapshot_failed');
  assert.notEqual(empty.getState().phase, 'empty');
  await empty.dispose();

  const failedClient = new FakeSessionClient();
  failedClient.snapshots.push(new Error('snapshot failed'));
  const failed = new SessionController(failedClient, SESSION_ID, IDENTITY);
  await failed.start();
  assert.equal(failed.getState().phase, 'error');
  assert.equal(failed.getState().errorCode, 'snapshot_failed');
  assert.equal(failed.getState().cached, false);
  await failed.dispose();
});

test('SessionController preserves a complete snapshot when subscription setup is offline', async () => {
  const client = new FakeSessionClient();
  client.subscriptionError = new Error('transport offline');
  client.snapshots.push(snapshot(3, [messageItem('item-3')]));
  const controller = new SessionController(client, SESSION_ID, IDENTITY);
  await controller.start();
  assert.equal(controller.getState().phase, 'offline');
  assert.equal(controller.getState().cached, true);
  assert.equal(controller.getState().errorCode, 'subscription_failed');
  assert.deepEqual(controller.getState().items.map((item) => item.id), ['item-3']);

  client.subscriptionError = null;
  client.snapshots.push(snapshot(6, [messageItem('item-6')]));
  await controller.refresh();
  assert.equal(controller.getState().phase, 'ready');
  assert.deepEqual(controller.getState().cursor, cursor(6));
  await controller.dispose();
});

test('SessionController loads a bounded latest window backward without moving the live cursor', async () => {
  const client = new FakeSessionClient();
  const latest = Array.from({ length: 80 }, (_, index) =>
    messageItem(`live-${index + 1920}`),
  );
  client.snapshots.push(snapshot(50, latest, 'page-0'));
  for (let page = 0; page < 12; page += 1) {
    const items = Array.from({ length: 80 }, (_, index) =>
      messageItem(`history-${page}-${index}`),
    );
    client.history.push(historyPage(items, page === 24 ? null : `page-${page + 1}`));
  }
  const controller = new SessionController(client, SESSION_ID, IDENTITY);
  await controller.start();
  assert.equal(controller.getState().items.length, 80);
  assert.equal(canLoadOlder(controller.getState()), true);

  for (let page = 0; page < 9; page += 1) {
    await controller.loadOlder();
  }
  assert.equal(controller.getState().items.length, MAX_SESSION_ITEMS);
  assert.equal(controller.getState().items[0]?.id, 'history-8-0');
  assert.equal(controller.getState().items.at(-1)?.id, 'live-1999');
  assert.deepEqual(controller.getState().cursor, cursor(50));
  assert.equal(controller.getState().olderPageToken, 'page-9');
  assert.equal(canLoadOlder(controller.getState()), false);
  const callsAtCap = client.olderCalls.length;
  await controller.loadOlder();
  assert.equal(client.olderCalls.length, callsAtCap);

  client.snapshots.push(snapshot(51, latest, 'page-0'));
  client.onEvent?.(
    deltaEvent(cursor(51), {
      kind: 'item.upsert',
      beforeItemId: null,
      item: messageItem('over-cap-live'),
    }),
  );
  assert.equal(controller.getState().phase, 'resyncing');
  assert.equal(controller.getState().errorCode, 'malformed_event');
  assert.equal(controller.getState().items.length, MAX_SESSION_ITEMS);
  assert.deepEqual(controller.getState().cursor, cursor(50));
  await settle();
  assert.equal(controller.getState().items.length, 80);
  await controller.dispose();
});

test('SessionController reports history failures without replacing the current transcript', async () => {
  const client = new FakeSessionClient();
  client.snapshots.push(snapshot(2, [messageItem('item-2')], 'older-token'));
  client.history.push({ sessionId: SESSION_ID, items: [], unexpected: true });
  const controller = new SessionController(client, SESSION_ID, IDENTITY);
  await controller.start();
  const before = controller.getState();
  await controller.loadOlder();
  assert.equal(controller.getState().historyErrorCode, 'history_failed');
  assert.equal(controller.getState().loadingOlder, false);
  assert.strictEqual(controller.getState().items, before.items);
  assert.deepEqual(controller.getState().cursor, before.cursor);
  await controller.dispose();
});

test('SessionController turns ACK failure into one recoverable resync without unhandled rejection', async () => {
  const client = new FakeSessionClient();
  client.ackError = new Error('ack failed');
  client.snapshots.push(
    snapshot(1, [messageItem('item-1')]),
    snapshot(8, [messageItem('item-8')]),
  );
  const controller = new SessionController(client, SESSION_ID, IDENTITY);
  await controller.start();
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    client.onEvent?.(
      deltaEvent(cursor(2), { kind: 'item.upsert', beforeItemId: null, item: messageItem('item-2') }),
    );
    assert.deepEqual(controller.getState().cursor, cursor(2));
    await settle();
    assert.equal(controller.getState().phase, 'ready');
    assert.deepEqual(controller.getState().cursor, cursor(8));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
    await controller.dispose();
  }
});

test('SessionController clears cached transcript data on revocation and ignores late events', async () => {
  const client = new FakeSessionClient();
  client.snapshots.push(snapshot(1, [messageItem('item-1')]));
  const controller = new SessionController(client, SESSION_ID, IDENTITY);
  await controller.start();
  controller.revoke();
  assert.equal(controller.getState().phase, 'revoked');
  assert.equal(controller.getState().errorCode, 'authorization_revoked');
  assert.equal(controller.getState().cached, false);
  assert.deepEqual(controller.getState().items, []);
  assert.equal(controller.getState().cursor, null);
  client.onEvent?.(
    deltaEvent(cursor(2), { kind: 'item.upsert', beforeItemId: null, item: messageItem('late') }),
  );
  assert.deepEqual(controller.getState().items, []);
  await controller.dispose();
});

test('SessionController handles stream closed events as cached read-only state', async () => {
  const client = new FakeSessionClient();
  client.snapshots.push(snapshot(1, [messageItem('item-1')]));
  const controller = new SessionController(client, SESSION_ID, IDENTITY);
  await controller.start();
  client.onEvent?.(closedEvent());
  assert.equal(controller.getState().phase, 'offline');
  assert.equal(controller.getState().cached, true);
  assert.equal(controller.getState().errorCode, 'stream_closed');
  assert.deepEqual(controller.getState().items.map((item) => item.id), ['item-1']);
  await controller.dispose();
});
