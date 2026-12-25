import assert from 'node:assert/strict';
import test from 'node:test';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '../src/i18n/store';

setLocale('en-US');

import { configureDesktopBridge, createBrowserDesktopBridge } from '../src/lib/desktop';
import {
  dedupePairingWarnings,
  DEVICE_PAIRING_NOTE,
} from '../src/lib/devicePairing';
import {
  DEFAULT_SETTINGS_GROUP,
  SETTINGS_GROUPS,
  SETTINGS_SECTION_IDS,
} from '../src/views/settings/groups';
import type { SettingsPanelSnapshot } from '../src/views/settings/types';

// The tsx test loader uses the classic JSX transform, while Vite uses react-jsx.
Object.assign(globalThis, { React });
const { SettingsDrawer } = await import('../src/views/SettingsDrawer');
const { DevicePairingPanel } = await import('../src/views/settings/DevicePairingPanel');

function settingsMarkup(initialGroup?: string): string {
  configureDesktopBridge(createBrowserDesktopBridge());
  return renderToStaticMarkup(
    createElement(SettingsDrawer, {
      user: { id: 'user-1', username: 'groups', role: 'admin' },
      hosts: [],
      logicalProjects: [],
      onLogicalProjectsChange: () => {},
      onSetHostEnabled: async () => {
        throw new Error('not used by static render');
      },
      onAddHost: () => {},
      onEditHost: () => {},
      onClose: () => {},
      onAttentionMutedChange: () => {},
      onSignedOut: () => {},
      onNewSession: () => {},
      onDelegateTask: () => {},
      initialGroup,
    }),
  );
}

test('settings groups cover every section exactly once', () => {
  assert.equal(SETTINGS_GROUPS.length, 13);
  assert.equal(SETTINGS_SECTION_IDS.length, 28);
  assert.equal(new Set(SETTINGS_SECTION_IDS).size, SETTINGS_SECTION_IDS.length);
  assert.equal(DEFAULT_SETTINGS_GROUP, 'hosts');
  assert.ok(SETTINGS_GROUPS.some((group) => group.id === 'provider-accounts'));
  assert.ok(SETTINGS_GROUPS.some((group) => group.id === 'git-worktrees'));
  assert.ok(SETTINGS_GROUPS.some((group) => group.id === 'storage'));
  assert.ok(SETTINGS_GROUPS.some((group) => group.id === 'shortcuts'));
  assert.ok(SETTINGS_GROUPS.some((group) => group.id === 'devices'));
  assert.ok(SETTINGS_SECTION_IDS.includes('notifications'));
  assert.ok(SETTINGS_SECTION_IDS.includes('automation-policy'));
});

test('settings groups render one active tab and one panel', () => {
  const markup = settingsMarkup();
  assert.equal((markup.match(/role="tab"/g) ?? []).length, 13);
  assert.equal((markup.match(/role="tabpanel"/g) ?? []).length, 1);
  assert.match(markup, /aria-label="Hosts &amp; CLIs"/);
  assert.match(markup, /aria-label="Shortcuts"/);
  assert.match(markup, /aria-selected="true"/);
  assert.match(markup, /Hosts &amp; CLIs/);
  assert.doesNotMatch(markup, /data-settings-section="preferences"/);
});

test('default Hosts group keeps Hosts, Agents, CLI access and Web services', () => {
  const markup = settingsMarkup();
  assert.match(markup, /data-settings-section="hosts"/);
  assert.match(markup, /data-settings-section="agents"/);
  assert.match(markup, /data-settings-section="provider-auth"/);
  assert.match(markup, /data-settings-section="web-services"/);
  assert.doesNotMatch(markup, /data-settings-section="preferences"/);
  assert.doesNotMatch(markup, /data-settings-section="device-pairing"/);
  assert.match(markup, /Reading cached CLI results/);
});

test('initialGroup selects Security and keeps section headings singular', () => {
  const markup = settingsMarkup('security');
  for (const section of ['remote-entry', 'labs', 'users']) {
    assert.equal(
      (markup.match(new RegExp(`data-settings-section="${section}"`, 'g')) ?? []).length,
      1,
    );
  }
  assert.doesNotMatch(markup, /data-settings-section="device-pairing"/);
  assert.match(markup, /data-testid="security-devices-link"/);
  assert.match(markup, /aria-label="Security"/);
  assert.doesNotMatch(markup, /data-settings-section="hosts"/);

  const devicesMarkup = settingsMarkup('devices');
  assert.equal(
    (devicesMarkup.match(/data-settings-section="device-pairing"/g) ?? []).length,
    1,
  );
  assert.match(devicesMarkup, /Device pairing/);
  assert.match(devicesMarkup, /aria-label="Devices &amp; Pairing"/);
});

test('general group renders the independent system notification controls', () => {
  const markup = settingsMarkup('general');
  assert.match(markup, /data-settings-section="notifications"/);
  assert.match(markup, /System notifications/);
  assert.match(markup, /OS notifications/);
  assert.match(markup, /Tray alerts and system notifications are independent controls\./);
  assert.match(markup, /Send test/);
});

test('device pairing note is rendered once even when a warning repeats it', () => {
  const warnings = [
    DEVICE_PAIRING_NOTE,
    `  ${DEVICE_PAIRING_NOTE.toUpperCase()}  `,
    'Pairing metadata is not a login. It cannot create a session, set a cookie, or grant Host access.',
    'Pairing stays review-only.',
  ];
  const snapshot = {
    user: { id: 'user-1', username: 'groups', role: 'admin' },
    hosts: [],
    displayHosts: [],
    hostCounts: { online: 0, offline: 0, disabled: 0 },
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
    attentionMuted: false,
    diagnostics: {
      rows: [],
      phase: 'unknown',
      canRestartGateway: false,
      canOpenLogs: false,
      canQuitApp: false,
    },
    pairingView: {
      state: 'blocked',
      stateLabel: 'Blocked',
      rows: [],
      pending: null,
      warnings,
    },
    pairingWarnings: dedupePairingWarnings(warnings),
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
  } as unknown as SettingsPanelSnapshot;

  const markup = renderToStaticMarkup(
    createElement(DevicePairingPanel, {
      snapshot,
      actions: {},
    }),
  );
  assert.equal((markup.match(/Pairing metadata is not a login/gi) ?? []).length, 1);
  assert.doesNotMatch(markup, /It cannot create a session/);
  assert.equal((markup.match(/Pairing stays review-only/g) ?? []).length, 1);
});
