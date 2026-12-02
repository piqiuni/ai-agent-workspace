import assert from 'node:assert/strict';
import test from 'node:test';

import type { Host, HostProviderCapability } from '../src/lib/api';
import { nextDialogTabStopIndex } from '../src/lib/dialogFocus';
import { recommendationEligible } from '../src/lib/hostRecommendation';
import { loadedHostCount } from '../src/lib/loadedHosts';
import { SETUP_USERNAME_PATTERN } from '../src/lib/setupForm';

function host(overrides: Partial<Host> = {}): Host {
  return {
    id: 'host-1',
    name: 'Host 1',
    kind: 'local',
    enabled: true,
    status: 'online',
    lastSeenAt: null,
    serverVersion: null,
    error: null,
    ...overrides,
  };
}

function descriptor(overrides: Partial<HostProviderCapability> = {}): HostProviderCapability {
  return {
    hostId: 'host-1',
    provider: 'codex',
    availability: 'available',
    runtimeStatus: 'online',
    version: '0.172.0',
    capabilities: {},
    ...overrides,
  };
}

test('SetupView username pattern is valid in Chromium /v mode', () => {
  const pattern = new RegExp(SETUP_USERNAME_PATTERN, 'v');
  const full = new RegExp(`^(?:${SETUP_USERNAME_PATTERN})$`, 'v');
  assert.equal(full.test('admin.user_1-name'), true);
  assert.equal(full.test('admin/user'), false);
  assert.throws(() => new RegExp('[A-Za-z0-9._-]+', 'v'), /Invalid character in character class/);
});

test('loaded Host count excludes offline and failed index Hosts', () => {
  const hosts = [
    host({ id: 'online-1' }),
    host({ id: 'online-2' }),
    host({ id: 'offline-1', status: 'offline' }),
    host({ id: 'disabled-1', enabled: false }),
  ];
  assert.equal(
    loadedHostCount(hosts, [{ hostId: 'online-2', provider: 'codex', message: 'timed out' }]),
    1,
  );
  assert.equal(loadedHostCount(hosts, []), 2);
});

test('recommendations skip offline and CLI-missing Hosts', () => {
  assert.equal(recommendationEligible(host(), descriptor()), true);
  assert.equal(recommendationEligible(host({ status: 'offline' }), descriptor()), false);
  assert.equal(
    recommendationEligible(host(), descriptor({ runtimeStatus: 'offline' })),
    false,
  );
  assert.equal(
    recommendationEligible(host(), descriptor({ availability: 'missing' })),
    false,
  );
  assert.equal(recommendationEligible(host({ enabled: false }), descriptor()), false);
});

test('dialog Tab stops wrap in both directions', () => {
  assert.equal(nextDialogTabStopIndex(2, 3, false), 0);
  assert.equal(nextDialogTabStopIndex(0, 3, true), 2);
  assert.equal(nextDialogTabStopIndex(-1, 3, false), 0);
  assert.equal(nextDialogTabStopIndex(0, 0, false), -1);
});

