import assert from 'node:assert/strict';
import test from 'node:test';
import {
  parseSessionDelta,
  parseSessionHistoryPage,
  parseSessionSnapshot,
  parseSessionStreamEvent,
} from '../src/features/session/validation';
import {
  MAX_SESSION_BLOCKS,
  MAX_SESSION_DIFF_LINES,
  MAX_SESSION_TEXT_LENGTH,
  SESSION_TRANSCRIPT_TOPIC,
  type SessionTranscriptItem,
} from '../src/features/session/types';

const SESSION_ID = 'session-1';
const SUBSCRIPTION_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

function message(id = 'item-1'): SessionTranscriptItem {
  return {
    id,
    kind: 'message',
    role: 'assistant',
    authorLabel: 'Codex',
    timeLabel: 'now',
    blocks: [{ kind: 'text', text: 'Safe text' }],
  };
}

function snapshot() {
  return {
    sessionId: SESSION_ID,
    cursor: { streamId: 'session.transcript:session-1', epoch: 'epoch-1', seq: 1 },
    items: [message()],
    olderPageToken: 'opaque-page',
  };
}

test('session snapshot validation accepts rich content and exact wire shapes', () => {
  const rich: SessionTranscriptItem[] = [
    message(),
    {
      id: 'reasoning-1',
      kind: 'reasoning',
      authorLabel: 'Codex',
      timeLabel: 'now',
      title: 'Check',
      blocks: [{ kind: 'text', text: 'Reasoning text' }],
    },
    {
      id: 'tool-1',
      kind: 'tool',
      authorLabel: 'Codex',
      timeLabel: 'now',
      toolName: 'shell',
      summary: 'Run typecheck',
      status: 'completed',
      output: [
        { kind: 'code', language: 'ts', code: 'const ok = true;' },
        {
          kind: 'diff',
          label: 'Patch',
          lines: [
            { kind: 'context', text: 'same' },
            { kind: 'added', text: 'added' },
            { kind: 'removed', text: '' },
          ],
        },
      ],
    },
    {
      id: 'notice-1',
      kind: 'notice',
      text: 'Connection resumed',
      tone: 'warning',
    },
    {
      id: 'message-media',
      kind: 'message',
      role: 'user',
      authorLabel: 'You',
      timeLabel: 'now',
      blocks: [
        {
          kind: 'media',
          mediaId: 'media-1',
          mediaKind: 'image',
          label: 'Preview',
          detail: '',
        },
      ],
    },
  ];
  const parsed = parseSessionSnapshot(
    {
      ...snapshot(),
      items: rich,
      olderPageToken: null,
    },
    SESSION_ID,
  );
  assert.ok(parsed);
  assert.equal(parsed.items.length, 5);
  assert.equal(parsed.olderPageToken, null);
  assert.deepEqual(parsed.cursor, {
    streamId: 'session.transcript:session-1',
    epoch: 'epoch-1',
    seq: 1,
  });

  assert.ok(parseSessionHistoryPage(
    { sessionId: SESSION_ID, items: [message('history-1')], olderPageToken: null },
    SESSION_ID,
  ));
});

test('session snapshot validation rejects unknown fields, wrong session, duplicate ids, and malformed cursors', () => {
  const valid = snapshot();
  const cases: unknown[] = [
    null,
    { ...valid, unexpected: true },
    { ...valid, sessionId: 'session-other' },
    { ...valid, cursor: { streamId: 's', epoch: 'e' } },
    { ...valid, cursor: { streamId: 's', epoch: 'e', seq: 0 } },
    { ...valid, cursor: { streamId: 's', epoch: 'e', seq: 1, extra: true } },
    { ...valid, olderPageToken: '' },
    { ...valid, olderPageToken: 'bad\u0000token' },
    { ...valid, items: [message(), message()] },
    { ...valid, items: Array.from({ length: 201 }, (_, index) => message(`item-${index}`)) },
  ];
  for (const value of cases) {
    assert.equal(parseSessionSnapshot(value, SESSION_ID), null);
  }
  assert.equal(
    parseSessionSnapshot({ ...valid, items: [{ ...message(), extra: true }] }, SESSION_ID),
    null,
  );
});

test('rich block validation enforces boundaries, exact keys, and safe text', () => {
  const valid = snapshot();
  const withBlocks = (blocks: unknown) => ({
    ...valid,
    items: [{ ...message(), blocks }],
  });
  const invalidBlocks: unknown[] = [
    [{ kind: 'text', text: '' }],
    [{ kind: 'text', text: 'x', extra: true }],
    [{ kind: 'text', text: 'x'.repeat(MAX_SESSION_TEXT_LENGTH + 1) }],
    [{ kind: 'code', language: 'ts' }],
    [{ kind: 'code', language: '', code: 'x' }],
    [{ kind: 'code', language: 'ts', code: '' }],
    [{ kind: 'diff', label: 'Patch', lines: [] }],
    [{ kind: 'diff', label: 'Patch', lines: [{ kind: 'changed', text: 'x' }] }],
    [{
      kind: 'diff',
      label: 'Patch',
      lines: Array.from({ length: MAX_SESSION_DIFF_LINES + 1 }, () => ({
        kind: 'context',
        text: 'x',
      })),
    }],
    [{ kind: 'media', mediaId: 'id', mediaKind: 'pdf', label: 'Doc', detail: '' }],
    [{ kind: 'media', mediaId: '', mediaKind: 'file', label: 'Doc', detail: '' }],
    [{ kind: 'unknown', text: 'x' }],
    Array.from({ length: MAX_SESSION_BLOCKS + 1 }, () => ({ kind: 'text', text: 'x' })),
  ];
  for (const blocks of invalidBlocks) {
    assert.equal(parseSessionSnapshot(withBlocks(blocks), SESSION_ID), null);
  }
  assert.equal(
    parseSessionSnapshot(
      {
        ...valid,
        items: [{
          ...message(),
          blocks: [{ kind: 'text', text: `bad-${String.fromCharCode(0xd800)}` }],
        }],
      },
      SESSION_ID,
    ),
    null,
  );
});

test('session deltas and stream events use exact schemas, full cursors, and ADR topic', () => {
  assert.deepEqual(
    parseSessionDelta({ kind: 'item.upsert', item: message(), beforeItemId: null }),
    { kind: 'item.upsert', item: message(), beforeItemId: null },
  );
  assert.equal(parseSessionDelta({ kind: 'item.upsert', item: message() }), null);
  assert.equal(
    parseSessionDelta({ kind: 'item.upsert', item: message(), beforeItemId: 1 }),
    null,
  );
  assert.equal(
    parseSessionDelta({ kind: 'item.upsert', item: message(), beforeItemId: 'bad id' }),
    null,
  );
  assert.deepEqual(
    parseSessionDelta({ kind: 'item.remove', itemId: 'item-1' }),
    { kind: 'item.remove', itemId: 'item-1' },
  );
  assert.equal(parseSessionDelta({ kind: 'item.remove', itemId: '' }), null);
  assert.equal(parseSessionDelta({ kind: 'item.remove', itemId: 'item-1', extra: true }), null);
  assert.equal(parseSessionDelta({ kind: 'reset' }), null);

  const event = {
    v: 1,
    type: 'stream',
    subscriptionId: SUBSCRIPTION_ID,
    topic: SESSION_TRANSCRIPT_TOPIC,
    event: {
      kind: 'delta',
      delta: { kind: 'item.remove', itemId: 'item-1' },
      cursor: { streamId: 'session.transcript:session-1', epoch: 'epoch-1', seq: 2 },
    },
    ackRequired: true,
  };
  assert.ok(parseSessionStreamEvent(event));
  assert.equal(parseSessionStreamEvent({ ...event, topic: 'session.other' }), null);
  assert.equal(parseSessionStreamEvent({ ...event, extra: true }), null);
  assert.equal(
    parseSessionStreamEvent({
      ...event,
      event: { ...event.event, cursor: { epoch: 'epoch-1', seq: 2 } },
    }),
    null,
  );
});
