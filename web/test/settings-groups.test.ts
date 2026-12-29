import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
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
  assert.equal(SETTINGS_GROUPS.length, 16);
  assert.equal(SETTINGS_SECTION_IDS.length, 29);
  assert.equal(new Set(SETTINGS_SECTION_IDS).size, SETTINGS_SECTION_IDS.length);
  assert.equal(DEFAULT_SETTINGS_GROUP, 'hosts');
  assert.ok(SETTINGS_GROUPS.some((group) => group.id === 'provider-accounts'));
  assert.ok(SETTINGS_GROUPS.some((group) => group.id === 'git-worktrees'));
  assert.ok(SETTINGS_GROUPS.some((group) => group.id === 'storage'));
  assert.ok(SETTINGS_GROUPS.some((group) => group.id === 'mcp'));
  assert.ok(SETTINGS_GROUPS.some((group) => group.id === 'skills'));
  assert.ok(SETTINGS_GROUPS.some((group) => group.id === 'notifications'));
  assert.ok(SETTINGS_GROUPS.some((group) => group.id === 'voice'));
  assert.ok(SETTINGS_GROUPS.some((group) => group.id === 'shortcuts'));
  assert.ok(SETTINGS_GROUPS.some((group) => group.id === 'devices'));
  assert.ok(SETTINGS_SECTION_IDS.includes('notifications'));
  assert.ok(SETTINGS_SECTION_IDS.includes('voice-input'));
  assert.ok(SETTINGS_SECTION_IDS.includes('voice-duplex'));
  assert.ok(SETTINGS_SECTION_IDS.includes('sovrel-relay-config'));
  assert.ok(SETTINGS_SECTION_IDS.includes('automation-policy'));
});

test('settings groups render one active tab and one panel', () => {
  const markup = settingsMarkup();
  assert.equal((markup.match(/role="tab"/g) ?? []).length, 16);
  assert.equal((markup.match(/role="tabpanel"/g) ?? []).length, 1);
  assert.match(markup, /aria-label="Hosts &amp; CLIs"/);
  assert.match(markup, /aria-label="Appearance &amp; Interface"/);
  assert.match(markup, /aria-label="Notifications &amp; Alerts"/);
  assert.match(markup, /aria-label="Voice &amp; Input"/);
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
  for (const section of ['remote-entry', 'sovrel-relay-config', 'automation-policy', 'labs', 'users']) {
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

test('notifications group renders tray and independent system notification controls, and general removes duplicates', () => {
  const notifMarkup = settingsMarkup('notifications');
  assert.match(notifMarkup, /data-settings-section="tray-alerts"/);
  assert.match(notifMarkup, /data-settings-section="notifications"/);
  assert.match(notifMarkup, /System notifications/);
  assert.match(notifMarkup, /OS notifications/);
  assert.match(notifMarkup, /Tray alerts and system notifications are independent controls\./);
  assert.match(notifMarkup, /Send test/);

  const generalMarkup = settingsMarkup('general');
  assert.doesNotMatch(generalMarkup, /data-settings-section="notifications"/);
  assert.doesNotMatch(generalMarkup, /data-settings-section="automation-policy"/);
  assert.doesNotMatch(generalMarkup, /data-settings-section="account"/);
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

test('device pairing strips raw backend technical warnings in zh-CN and en-US and keeps neutral guidance', () => {
  const backendWarnings = [
    'Pairing metadata is not a login. It cannot create a session, set a cookie, or grant Host access.',
    'A pending code is short-lived and single-use. Redeeming it creates only a pending owner-confirmation request.',
    'No public entrypoint or Relay is created. Exposure still depends on an operator-managed tunnel or firewall.',
    'CSRF, CSP, and the existing session cookie are unchanged; /api/auth/remote-entry remains the authoritative posture descriptor.',
    'Cookie ch_session must not leak into operator copy.',
  ];
  assert.deepEqual(dedupePairingWarnings(backendWarnings), []);

  try {
    for (const locale of ['zh-CN', 'en-US'] as const) {
      setLocale(locale);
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
          stateLabel: locale === 'zh-CN' ? '已阻止' : 'Blocked',
          rows: [],
          pending: null,
          warnings: backendWarnings,
        },
        // Pass raw unfiltered warnings directly to verify panel-level defense-in-depth too.
        pairingWarnings: backendWarnings,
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
      assert.doesNotMatch(markup, /\/api\/auth\/remote-entry/);
      assert.doesNotMatch(markup, /\bCSRF\b/);
      assert.doesNotMatch(markup, /\bCSP\b/);
      assert.doesNotMatch(markup, /\bch_session\b/);
      assert.doesNotMatch(markup, /short-lived and single-use\. Redeeming/i);
      assert.doesNotMatch(markup, /No public entrypoint or Relay is created\. Exposure/i);
      assert.doesNotMatch(markup, /device-pairing-warnings/);
      assert.match(markup, /class="device-pairing-guidance"/);
      if (locale === 'zh-CN') {
        assert.match(markup, /配对码短期且单次有效/);
        assert.match(markup, /系统不会自动创建公网入口或中继服务/);
      } else {
        assert.match(markup, /Pairing codes are short-lived and single-use/);
        assert.match(markup, /No public entrypoint or relay is created automatically/);
      }

      // Real runtime errors continue to surface through FieldError with error code.
      const errorMarkup = renderToStaticMarkup(
        createElement(DevicePairingPanel, {
          snapshot: {
            ...snapshot,
            devicePairingError: locale === 'zh-CN' ? '创建配对请求失败' : 'Failed to create pairing intent',
            devicePairingErrorCode: 'pairing_intent_active',
          },
          actions: {},
        }),
      );
      assert.match(errorMarkup, /class="field-error"/);
      assert.match(errorMarkup, /pairing_intent_active/);
    }
  } finally {
    setLocale('en-US');
  }

  const css = fs.readFileSync(path.resolve('web/src/styles/components/12b-settings-pairing.css'), 'utf8');
  assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b|rgba?\(/i);
  const guidanceBlock = css.match(/\.device-pairing-guidance\s*\{[^}]*\}/)?.[0] ?? '';
  const warningsBlock = css.match(/\.device-pairing-warnings\s*\{[^}]*\}/)?.[0] ?? '';
  assert.match(guidanceBlock, /color:\s*var\(--muted\)/);
  assert.match(warningsBlock, /color:\s*var\(--muted\)/);
  assert.doesNotMatch(warningsBlock, /var\(--warn\)|var\(--danger/);
});
