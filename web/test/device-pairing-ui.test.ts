import assert from 'node:assert/strict';
import test from 'node:test';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '../src/i18n/store';

setLocale('en-US');

import type { DevicePairingRequest, DeviceRegistryResponse, Host } from '../src/lib/api';
import type { DevicePairingView } from '../src/lib/devicePairing';
import type {
  SettingsPanelActions,
  SettingsPanelSnapshot,
} from '../src/views/settings/types';

// The tsx test loader uses the classic JSX transform, while Vite uses react-jsx.
Object.assign(globalThis, { React });
const { DevicePairingPanel } = await import('../src/views/settings/DevicePairingPanel');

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
    devicePairingRequests: [],
    deviceRegistry: null,
    deviceRegistryBusy: false,
    deviceRegistryError: '',
    deviceApprovalScopes: {},
    deviceApproveFor: null,
    deviceDenyFor: null,
    deviceRevokeFor: null,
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
  return renderToStaticMarkup(createElement(DevicePairingPanel, { snapshot, actions }));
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

const ownerUser = { id: 'user-1', username: 'owner', role: 'admin' };
const ownerRequest: DevicePairingRequest = {
  id: 'request-a', deviceId: 'dev:v1:test', displayLabel: 'Device test',
  keyFingerprint: 'fingerprint-owner-a',
  requestedScope: [{ type: 'host', id: host.id }, { type: 'provider', id: 'codex' }],
  submittedAt: 1_700_000_000_000, expiresAt: 1_700_000_600_000,
  status: 'pending_owner_confirmation',
};
const ownerRegistry: DeviceRegistryResponse = {
  devices: [{
    id: 'dev:v1:test', keyFingerprint: 'fingerprint-owner-a', displayLabel: 'Device test',
    status: 'active', createdAt: 1_700_000_000_000, revokedAt: null,
    grants: [{
      id: 'grant-a', scopeType: 'host', scopeId: host.id,
      createdAt: 1_700_000_000_000, revokedAt: null,
    }],
  }],
  audit: [{
    id: 'audit-a', action: 'approve', result: 'approved', at: 1_700_000_000_000,
    deviceId: 'dev:v1:test', scope: [{ type: 'host', id: host.id }],
  }],
  auditLimit: 100,
};
const ownerMarkup = (extra: Partial<SettingsPanelSnapshot> = {}): string =>
  markup({
    user: ownerUser,
    devicePairingRequests: [ownerRequest],
    deviceRegistry: ownerRegistry,
    deviceApprovalScopes: { [ownerRequest.id]: [{ type: 'host', id: host.id }] },
    ...extra,
  });
const expectAll = (text: string, patterns: RegExp[]) =>
  patterns.forEach((pattern) => assert.match(text, pattern));

test('owner request list renders explicit subset selection without expansion', () => {
  const text = ownerMarkup();
  expectAll(text, [/fingerprint-owner-a/, /host:Studio host/, /provider:codex/, /1 selected/]);
  assert.equal((text.match(/data-device-approval="true"/g) ?? []).length, 2);
  expectAll(text, [/checked=""/, /Approve selection/, /Deny/, /Device test/, /Object grants/, /Audit history/, /approved/]);
  assert.doesNotMatch(text, /SecretBundle|secret_bundle|global|redeem/i);
});

test('approve, deny, and revoke confirmations default to cancel', () => {
  const approve = ownerMarkup({ deviceApproveFor: ownerRequest.id });
  expectAll(approve, [/Confirm device approval/, /autoFocus|autofocus/, /data-default-action="cancel"/, /fingerprint-owner-a/, /host:Studio host/]);
  const deny = markup({ user: ownerUser, devicePairingRequests: [ownerRequest], deviceDenyFor: ownerRequest.id });
  expectAll(deny, [/Confirm denial/, /data-default-action="cancel"/, /fingerprint-owner-a/]);
  const revoke = markup({ user: ownerUser, deviceRegistry: ownerRegistry, deviceRevokeFor: 'dev:v1:test' });
  expectAll(revoke, [/Confirm device revocation/, /data-default-action="cancel"/, /fingerprint-owner-a/, /host:Studio host/]);
});

test('device management is owner-only and audit is visible to the owner', () => {
  const member = markup({ devicePairingRequests: [ownerRequest], deviceRegistry: ownerRegistry });
  assert.doesNotMatch(member, /device-pairing-request/);
  assert.doesNotMatch(member, /fingerprint-owner-a/);
  assert.match(member, /Only an owner/);
  const audit = ownerMarkup();
  expectAll(audit, [/Audit history/, /approve/, /host:Studio host/]);
});
