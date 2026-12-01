import assert from 'node:assert/strict';
import test from 'node:test';

import type { Host } from '../src/lib/api';
import {
  hostBaseSignature,
  overlayHosts,
  reconcileHostOverlay,
  recordHostOverlay,
} from '../src/lib/hostOverlay';

const host = (overrides: Partial<Host> = {}): Host => ({
  id: 'host-a',
  name: 'Host A',
  kind: 'ssh',
  status: 'unknown',
  lastSeenAt: null,
  error: null,
  serverVersion: null,
  ...overrides,
});

test('a probe result wins over the prop snapshot it replaced', () => {
  const prop = host();
  const probed = host({ status: 'online', serverVersion: '0.1.12' });
  const overlay = recordHostOverlay({}, prop, probed);

  assert.deepEqual(overlayHosts([prop], overlay), [probed]);
});

test('a newer prop revision evicts a stale probe result', () => {
  const prop = host();
  const overlay = recordHostOverlay({}, prop, host({ status: 'online' }));
  const revised = host({ status: 'offline', errorKind: 'unreachable' });

  assert.deepEqual(overlayHosts([revised], overlay), [revised]);
});

test('a toggle that flips enabled state stays applied until props catch up', () => {
  const prop = host({ enabled: true, status: 'online' });
  const disabled = host({ enabled: false, status: 'disabled' });
  const overlay = recordHostOverlay({}, prop, disabled);

  assert.deepEqual(overlayHosts([prop], overlay), [disabled]);
  assert.deepEqual(reconcileHostOverlay([prop], overlay), overlay);
  assert.deepEqual(reconcileHostOverlay([disabled], overlay), {});
});

test('reconciliation drops deleted hosts', () => {
  const prop = host();
  const overlay = recordHostOverlay({}, prop, host({ status: 'online' }));

  assert.deepEqual(reconcileHostOverlay([host({ id: 'host-b' })], overlay), {});
});

test('the base signature ignores fields a probe result does not replace', () => {
  const base = hostBaseSignature(host());
  assert.equal(hostBaseSignature(host({ name: 'Renamed' })), base);
  assert.notEqual(hostBaseSignature(host({ status: 'online' })), base);
  assert.notEqual(hostBaseSignature(host({ enabled: false })), base);
});
