import assert from 'node:assert/strict';
import test from 'node:test';
import type { HostHistoryEvent } from '../src/lib/api';
import { buildHostHistory, hostHistoryEmptyMessage } from '../src/lib/hostHistory';

const event = (overrides: Partial<HostHistoryEvent> = {}): HostHistoryEvent => ({
  id: 'e1',
  hostId: 'h1',
  hostName: 'Alpha',
  hostKind: 'ssh',
  status: 'offline',
  previousStatus: 'online',
  errorKind: 'unreachable',
  error: null,
  at: 100,
  ...overrides,
});

test('host history keeps failures and only real recoveries', () => {
  const items = buildHostHistory([
    event({ id: 'first', status: 'online', previousStatus: 'unknown', errorKind: null, error: null, at: 10 }),
    event({ id: 'failed', error: 'host could not be reached', at: 20 }),
    event({ id: 'auth', status: 'auth-required', previousStatus: 'offline', errorKind: 'auth-required', error: 'login required', at: 30 }),
    event({ id: 'recovered', status: 'online', previousStatus: 'auth-required', errorKind: null, error: null, at: 40 }),
  ]);

  assert.deepEqual(items.map((item) => item.key), ['recovered', 'auth', 'failed']);
  assert.deepEqual(items.map((item) => item.tone), ['recovery', 'failure', 'failure']);
  assert.equal(items[0]?.label, 'Recovered');
  assert.equal(items[0]?.detail, 'Host connection restored');
  assert.equal(items[1]?.label, 'Login required');
  assert.equal(items[2]?.detail, 'host could not be reached');
});

test('host history classifies stable error kinds without inventing recovery', () => {
  const items = buildHostHistory([
    event({ status: 'offline', error: null, errorKind: 'timeout', at: 1 }),
    event({ status: 'offline', errorKind: 'cli-missing', at: 2 }),
    event({ status: 'offline', errorKind: 'protocol-error', at: 3 }),
    event({ status: 'offline', error: null, errorKind: 'unreachable', at: 4 }),
    event({ status: 'online', previousStatus: 'offline', at: 5 }),
  ]);
  assert.deepEqual(items.map((item) => item.label), ['Recovered', 'Offline', 'Offline', 'Offline', 'Offline']);
  assert.equal(items[1]?.detail, 'Host could not be reached');
  assert.equal(items[2]?.detail, 'Provider rejected the connection');
  assert.equal(items[3]?.detail, 'Codex CLI was not found on the Host');
  assert.equal(items[4]?.detail, 'Host did not respond before the deadline');
});

test('host history bounds rows and exposes empty-state text', () => {
  const items = buildHostHistory(
    Array.from({ length: 20 }, (_, index) => event({ id: `e${index}`, at: index })),
    4,
  );
  assert.equal(items.length, 4);
  assert.deepEqual(items.map((item) => item.key), ['e19', 'e18', 'e17', 'e16']);
  assert.equal(hostHistoryEmptyMessage([], false), 'No Host failures or recoveries recorded');
  assert.equal(hostHistoryEmptyMessage(null, true), 'Host history is unavailable');
  assert.equal(hostHistoryEmptyMessage(null, false), 'Checking Host history');
});
