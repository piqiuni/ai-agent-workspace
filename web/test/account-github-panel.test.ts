import assert from 'node:assert/strict';
import test from 'node:test';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '../src/i18n/store';
import '../src/i18n/accountCatalogs';
import '../src/i18n/settingsCatalogs';

import { configureDesktopBridge, createBrowserDesktopBridge } from '../src/lib/desktop';
import type { SettingsPanelActions, SettingsPanelSnapshot } from '../src/views/settings/types';
import { loadCss } from './cssStyles';

Object.assign(globalThis, { React });
const { AccountPanel } = await import('../src/views/settings/AccountPanel');
const { SettingsDrawer } = await import('../src/views/SettingsDrawer');
const { LoginView } = await import('../src/views/LoginView');

function sampleSnapshot(): SettingsPanelSnapshot {
  return {
    user: { id: 'user-account-1', username: 'alice', role: 'admin' },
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
    agents: [
      {
        id: 'agent-1',
        name: 'Office Mac',
        online: true,
        createdAt: 1_760_000_000_000,
        lastSeenAt: 1_760_000_100_000,
        hosts: 1,
      },
    ],
    agentName: '',
    agentToken: null,
    copied: false,
    revokeAgentFor: null,
    users: [{ id: 'user-account-1', username: 'alice', role: 'admin' }],
    loadingUsers: false,
    username: '',
    password: '',
    role: 'member',
    passwordFor: null,
    newPassword: '',
    deleteFor: null,
    fontPreset: 'medium',
    uiFontSize: 14,
    uiFont: 'system',
    customUiFont: '',
    codeDisplay: {
      fontFamily: 'system',
      fontSize: 13,
      lineHeight: 1.5,
      tabSize: 2,
      wrap: false,
    },
    themeMode: 'dark',
    themeSkin: 'sovrel-cyan',
    locale: 'en-US',
    attentionMuted: false,
    diagnostics: {
      rows: [],
      phase: 'unknown',
      canRestartGateway: false,
      canOpenLogs: false,
      canQuitApp: false,
    },
    pairingView: null,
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
    deviceRegistry: {
      devices: [
        {
          id: 'dev-1',
          displayLabel: 'ThinkPad X1',
          keyFingerprint: 'sha256:abcdef123456',
          status: 'active',
          createdAt: 1_760_000_000_000,
          revokedAt: null,
          grants: [],
        },
      ],
      audit: [],
    },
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
}

test('AccountPanel renders profile, password form, GitHub Device Flow card, and active sessions bilingually', () => {
  configureDesktopBridge(createBrowserDesktopBridge());
  const linkedStatus = {
    configured: true,
    deviceFlowEnabled: true,
    oauthFlowEnabled: false,
    clientId: 'Ov23liTestClient001',
    callbackUrl: '',
    linkedAccount: {
      githubUserId: '42001',
      login: 'alice-gh',
      name: 'Alice Octocat',
      avatarUrl: 'https://avatars.githubusercontent.com/u/42001',
      linkedAt: Date.now() - 60_000,
    },
  };
  const activeFlow = {
    flowId: 'flow-test-1',
    userCode: 'ABCD-9876',
    verificationUri: 'https://github.com/login/device',
    expiresIn: 900,
    interval: 5,
  };

  setLocale('en-US');
  const enHtml = renderToStaticMarkup(
    createElement(AccountPanel, {
      snapshot: sampleSnapshot(),
      actions: { signOut: () => {}, revokeDevice: () => {} } as unknown as SettingsPanelActions,
      onOpenSecurity: () => {},
      initialGitHubStatus: linkedStatus,
      initialGitHubFlow: activeFlow,
    }),
  );
  assert.match(enHtml, /data-settings-section="account-profile"/);
  assert.match(enHtml, /data-settings-section="github-auth"/);
  assert.match(enHtml, /data-settings-section="account-sessions"/);
  assert.match(enHtml, /Account profile/);
  assert.match(enHtml, /Change password/);
  assert.match(enHtml, /Alice Octocat \(@alice-gh\)/);
  assert.match(enHtml, /ABCD-9876/);
  assert.match(enHtml, /Open github\.com\/login\/device/);
  assert.match(enHtml, /data-testid="github-auth-purpose"/);
  assert.match(enHtml, /Relay/i);
  assert.match(enHtml, /ThinkPad X1/);
  assert.doesNotMatch(enHtml, /⟦/);

  setLocale('zh-CN');
  const zhHtml = renderToStaticMarkup(
    createElement(AccountPanel, {
      snapshot: sampleSnapshot(),
      actions: { signOut: () => {}, revokeDevice: () => {} } as unknown as SettingsPanelActions,
      onOpenSecurity: () => {},
      initialGitHubStatus: linkedStatus,
      initialGitHubFlow: activeFlow,
    }),
  );
  assert.match(zhHtml, /账号资料/);
  assert.match(zhHtml, /修改密码/);
  assert.match(zhHtml, /GitHub 登录与账号绑定/);
  assert.match(zhHtml, /read:user/);
  assert.match(zhHtml, /Relay|中转|GitHub/);
  assert.match(zhHtml, /ABCD-9876/);
  assert.match(zhHtml, /活跃会话与设备概览/);
  assert.doesNotMatch(zhHtml, /⟦/);
});

test('SettingsDrawer mounts Account & Sign-in group cleanly with all three sections', () => {
  setLocale('en-US');
  configureDesktopBridge(createBrowserDesktopBridge());
  const html = renderToStaticMarkup(
    createElement(SettingsDrawer, {
      user: { id: 'u-acct', username: 'alice', role: 'admin' },
      hosts: [],
      logicalProjects: [],
      onLogicalProjectsChange: () => {},
      onSetHostEnabled: async (h) => h,
      onAddHost: () => {},
      onImportSshConfig: () => {},
      onEditHost: () => {},
      onClose: () => {},
      onAttentionMutedChange: () => {},
      onSignedOut: () => {},
      onNewSession: () => {},
      onDelegateTask: () => {},
      initialGroup: 'account',
    }),
  );
  for (const section of ['account-profile', 'github-auth', 'account-sessions']) {
    assert.equal(
      (html.match(new RegExp(`data-settings-section="${section}"`, 'g')) ?? []).length,
      1,
      `Expected section ${section} once in AccountPanel`,
    );
  }
  assert.match(html, /aria-label="Sovrel Account &amp; Sign-in"/);
});

test('LoginView keeps password sign-in primary and renders GitHub Device Flow entry only when configured', () => {
  setLocale('en-US');
  const hiddenHtml = renderToStaticMarkup(
    createElement(LoginView, {
      onAuthenticated: () => {},
      initialGitHubStatus: {
        configured: false,
        deviceFlowEnabled: false,
        oauthFlowEnabled: false,
      },
    }),
  );
  assert.match(hiddenHtml, /name="username"/);
  assert.match(hiddenHtml, /name="password"/);
  assert.doesNotMatch(hiddenHtml, /data-testid="login-github-entry"/);

  const visibleHtml = renderToStaticMarkup(
    createElement(LoginView, {
      onAuthenticated: () => {},
      initialGitHubStatus: {
        configured: true,
        deviceFlowEnabled: true,
        oauthFlowEnabled: true,
      },
    }),
  );
  assert.match(visibleHtml, /data-testid="login-github-entry"/);
  assert.match(visibleHtml, /Sign in with GitHub/);
  assert.match(visibleHtml, /Sign in with GitHub OAuth/);

  const flowHtml = renderToStaticMarkup(
    createElement(LoginView, {
      onAuthenticated: () => {},
      initialGitHubStatus: {
        configured: true,
        deviceFlowEnabled: true,
        oauthFlowEnabled: false,
      },
      initialDeviceFlow: {
        flowId: 'login-flow-1',
        userCode: 'LMNO-4321',
        verificationUri: 'https://github.com/login/device',
        expiresIn: 900,
        interval: 5,
      },
    }),
  );
  assert.match(flowHtml, /data-testid="login-github-device-flow"/);
  assert.match(flowHtml, /LMNO-4321/);
  assert.match(flowHtml, /Back to password sign-in/);
  assert.doesNotMatch(flowHtml, /⟦/);
});

test('AccountPanel keeps GitHub OAuth config collapsed by default for admins and hides toggle from members', () => {
  setLocale('en-US');
  configureDesktopBridge(createBrowserDesktopBridge());
  const unconfigured = {
    configured: false,
    deviceFlowEnabled: false,
    oauthFlowEnabled: false,
  };
  const adminHtml = renderToStaticMarkup(
    createElement(AccountPanel, {
      snapshot: sampleSnapshot(),
      actions: { signOut: () => {}, revokeDevice: () => {} } as unknown as SettingsPanelActions,
      initialGitHubStatus: unconfigured,
    }),
  );
  assert.match(adminHtml, /Optional · Off/);
  assert.match(adminHtml, />Configure</);
  assert.doesNotMatch(adminHtml, /data-testid="github-auth-config-form"/);

  const memberSnapshot = {
    ...sampleSnapshot(),
    user: { id: 'user-member-2', username: 'bob', role: 'member' },
  } as SettingsPanelSnapshot;
  const memberHtml = renderToStaticMarkup(
    createElement(AccountPanel, {
      snapshot: memberSnapshot,
      actions: { signOut: () => {}, revokeDevice: () => {} } as unknown as SettingsPanelActions,
      initialGitHubStatus: unconfigured,
    }),
  );
  assert.doesNotMatch(memberHtml, />Configure</);
  assert.doesNotMatch(memberHtml, /data-testid="github-auth-config-form"/);
});

test('AccountPanel hides local sign-out and password form in local-owner mode while keeping GitHub/Relay card', () => {
  setLocale('en-US');
  configureDesktopBridge(createBrowserDesktopBridge());
  const localSnapshot = {
    ...sampleSnapshot(),
    user: { id: 'local-owner-1', username: 'local', role: 'admin', authMode: 'local-owner' as const },
  } as SettingsPanelSnapshot;
  const html = renderToStaticMarkup(
    createElement(AccountPanel, {
      snapshot: localSnapshot,
      actions: { signOut: () => {}, revokeDevice: () => {} } as unknown as SettingsPanelActions,
      initialGitHubStatus: {
        configured: false,
        deviceFlowEnabled: false,
        oauthFlowEnabled: false,
      },
    }),
  );
  assert.match(html, /data-testid="account-local-mode-badge"/);
  assert.match(html, /data-testid="account-local-mode-note"/);
  assert.doesNotMatch(html, /account-password-form/);
  assert.doesNotMatch(html, />Sign out<\/button>/);
  assert.doesNotMatch(html, /lucide-log-out/);
  assert.match(html, /GitHub Sign-in &amp; Account Link/);
});

test('account-github stylesheet contains zero literal colors', () => {
  const css = loadCss('components/42-account-github.css');
  assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b|rgba?\(/i);
});
