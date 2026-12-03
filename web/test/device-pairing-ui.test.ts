import assert from 'node:assert/strict';
import test from 'node:test';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '../src/i18n/store';

setLocale('en-US');

import type { Host } from '../src/lib/api';
import type { DevicePairingView } from '../src/lib/devicePairing';
import type {
  SettingsPanelActions,
  SettingsPanelSnapshot,
} from '../src/views/settings/types';

// The tsx test loader uses the classic JSX transform, while Vite uses react-jsx.
Object.assign(globalThis, { React });
const { SecurityPanel } = await import('../src/views/settings/SecurityPanel');

const host: Host = {
  id: 'studio-host',
  name: 'Studio host',
  kind: 'local',
  enabled: true,
  status: 'online',
  lastSeenAt: null,
  serverVersion: null,
  error: null,
};

const blockedView: DevicePairingView = {
  state: 'blocked',
  stateLabel: 'Blocked',
  rows: [],
  pending: null,
  warnings: [],
};

function markup(
  overrides: Partial<SettingsPanelSnapshot> = {},
  hosts: Host[] = [host],
): string {
  const snapshot: SettingsPanelSnapshot = {
    user: { id: 'user-1', username: 'owner', role: 'member' },
    hosts,
    displayHosts: hosts,
    hostCounts: { online: hosts.length, offline: 0, disabled: 0 },
    logicalProjects: [],
    telemetry: {},
    probes: {},
    samplingResources: false,
    probeBusyId: null,
    busy: false,
    providerAuth: null,
    providerAuthBusy: false,
    providerAuthError: '',
    agents: [],
    agentName: '',
    agentToken: null,
    copied: false,
    revokeAgentFor: null,
    users: [],
    loadingUsers: false,
    username: '',
    password: '',
    role: 'member',
    passwordFor: null,
    newPassword: '',
    deleteFor: null,
    fontPreset: 'medium',
    themeMode: 'system',
    locale: 'en-US',
    attentionMuted: false,
    diagnostics: {
      rows: [],
      phase: 'unknown',
      canRestartGateway: false,
      canOpenLogs: false,
      canQuitApp: false,
    },
    pairingView: blockedView,
    pairingWarnings: [],
    pairingBusy: false,
    devicePairingError: '',
    devicePairingErrorCode: '',
    devicePairing: null,
    pairingScope: [],
    pairingProfiles: [],
    pairingCode: '',
    pairingCopied: false,
    remoteEntry: null,
    remoteEntryError: '',
    gatewayStatus: null,
    gatewayBusy: false,
    gatewayError: '',
    logsError: '',
    quitConfirm: false,
    quitBusy: false,
    quitError: '',
    ...overrides,
  };
  const actions = {
    togglePairingScope: () => {},
    createPairingIntent: () => {},
    copyPairingCode: () => {},
  } as unknown as SettingsPanelActions;
  return renderToStaticMarkup(createElement(SecurityPanel, { snapshot, actions }));
}

test('scope selection is required and an empty Host list stays explicit', () => {
  const empty = markup({}, []);
  assert.match(empty, /No Hosts are available/);
  assert.equal((empty.match(/type="checkbox"/g) ?? []).length, 3);
  assert.match(empty, /disabled=""/);
  assert.match(empty, /Select at least one Host or Provider/);
  assert.match(empty, /No pending pairing intent/);
});

test('selected explicit scope survives a failed creation', () => {
  const selected = markup({
    pairingScope: [{ type: 'host', id: host.id }],
    devicePairingError: 'requested scope must contain explicit objects',
    devicePairingErrorCode: 'pairing_scope_invalid',
  });
  assert.match(selected, /checked=""/);
  assert.doesNotMatch(selected, /disabled=""/);
  assert.match(selected, /pairing_scope_invalid/);
  assert.equal((selected.match(/type="checkbox"/g) ?? []).length, 4);
});

test('a created code renders once while GET preflight never supplies a code', () => {
  const pendingView: DevicePairingView = {
    state: 'pending_confirmation',
    stateLabel: 'Pending confirmation',
    rows: [],
    pending: {
      code: '',
      expiresAt: 1_700_000_600_000,
      ttlSeconds: 600,
      expiryLabel: '10 minutes',
      requestedScope: [{ type: 'host', id: host.id }],
    },
    warnings: [],
  };

  const created = markup({
    pairingView: pendingView,
    pairingScope: [{ type: 'host', id: host.id }],
    pairingCode: 'created-once-code',
  });
  assert.match(created, /created-once-code/);
  assert.match(created, /device-pairing-copy/);
  assert.match(created, /host:Studio host/);

  const preflight = markup({ pairingView: pendingView });
  assert.doesNotMatch(preflight, /class="device-pairing-code"/);
  assert.match(preflight, /cannot be retrieved again/);
});
