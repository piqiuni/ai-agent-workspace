import assert from 'node:assert/strict';
import test from 'node:test';

import type { SessionSummary } from '../src/lib/api';
import {
  resolveSessionStream,
  sameSessionStream,
  sessionProviderFor,
  sessionStreamKey,
  type SessionStreamIdentity,
} from '../src/lib/sessionStream';
import { mergeKnownSessionIndex } from '../src/views/console/useSessionIndex';

function summary(
  hostId: string,
  id: string,
  provider: 'codex' | 'agy' | 'claude-code' = 'codex',
  title = id,
): SessionSummary {
  return {
    id,
    hostId,
    title,
    status: 'idle',
    updatedAt: 1,
    provider,
  } as SessionSummary;
}

const identity: SessionStreamIdentity = {
  hostId: 'host-1',
  sessionId: 'session-1',
  provider: 'codex',
  surface: 'agent',
};

test('stream identity is independent of index metadata', () => {
  const first = resolveSessionStream(identity);
  const refreshed = resolveSessionStream({
    ...identity,
    provider: sessionProviderFor('session-1', summary('host-1', 'session-1', 'codex', 'new title')),
  });
  assert.ok(first);
  assert.ok(refreshed);
  assert.equal(first.key, refreshed.key);
  assert.equal(sameSessionStream(first, refreshed), true);
  assert.equal(first.key, sessionStreamKey('host-1', 'session-1', 'codex', 'agent'));
});

test('stream identity changes only with selection, provider, or surface', () => {
  const base = resolveSessionStream(identity);
  const otherSession = resolveSessionStream({ ...identity, sessionId: 'session-2' });
  const otherHost = resolveSessionStream({ ...identity, hostId: 'host-2' });
  const agy = resolveSessionStream({ ...identity, provider: 'agy' });
  const terminal = resolveSessionStream({ ...identity, surface: 'terminal' });

  for (const changed of [otherSession, otherHost, agy, terminal]) {
    assert.ok(base);
    assert.ok(changed);
    assert.notEqual(changed.key, base.key);
    assert.equal(sameSessionStream(base, changed), false);
  }
  assert.equal(sameSessionStream(base, base), true);
});

test('provider identity follows canonical ids before an optional index row', () => {
  assert.equal(sessionProviderFor('agy:conversation'), 'agy');
  assert.equal(sessionProviderFor('claude:thread'), 'claude-code');
  assert.equal(sessionProviderFor('codex-thread'), 'codex');
  assert.equal(
    sessionProviderFor('plain-id', summary('host-1', 'plain-id', 'agy')),
    'agy',
  );
  assert.equal(
    sessionProviderFor('agy:conversation', summary('host-1', 'agy:conversation', 'codex')),
    'agy',
  );
});

test('a null stream only matches another null stream', () => {
  const missing = resolveSessionStream({ ...identity, sessionId: null });
  const service = resolveSessionStream({ ...identity, surface: 'service' });
  const live = resolveSessionStream(identity);
  assert.equal(missing, null);
  assert.ok(service);
  assert.equal(sameSessionStream(missing, null), true);
  assert.equal(sameSessionStream(missing, service), false);
  assert.equal(sameSessionStream(missing, live), false);
});

test('known session index survives filtered refreshes and updates metadata', () => {
  const previous = new Map([
    ['host-1', [summary('host-1', 'a', 'codex', 'old title'), summary('host-1', 'b')]],
    ['host-2', [summary('host-2', 'c')]],
  ]);
  const incoming = new Map([
    ['host-1', [summary('host-1', 'a', 'codex', 'new title')]],
  ]);
  const merged = mergeKnownSessionIndex(previous, incoming, ['host-1']);

  assert.deepEqual(merged.get('host-1')?.map((row) => row.id), ['a', 'b']);
  assert.equal(merged.get('host-1')?.find((row) => row.id === 'a')?.title, 'new title');
  // Hosts that left the active set are not retained.
  assert.equal(merged.has('host-2'), false);
});
