import assert from 'node:assert/strict';
import test from 'node:test';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '../src/i18n/store';
import '../src/i18n/accountCatalogs';
import '../src/i18n/settingsCatalogs';
import { configureDesktopBridge, createBrowserDesktopBridge } from '../src/lib/desktop';
import type { ProviderAccountsSnapshot } from '../src/lib/api';
import type { SettingsPanelActions, SettingsPanelSnapshot } from '../src/views/settings/types';

Object.assign(globalThis, { React });
const { ProviderAccountsPanel } = await import('../src/views/accounts/ProviderAccountsPanel');
const { CodexAccountsSection } = await import('../src/views/accounts/CodexAccountsSection');
const { ClaudeAccountsSection } = await import('../src/views/accounts/ClaudeAccountsSection');
const { SovrelRelayConfigCard } = await import('../src/views/settings/SovrelRelayConfigCard');
const { GitHubAuthCard } = await import('../src/views/settings/GitHubAuthCard');
const { MobileAppDownloadGuideCard, SOVREL_RELEASES_URL } = await import(
  '../src/views/settings/MobileAppDownloadGuideCard'
);
const { DevicePairingPanel } = await import('../src/views/settings/DevicePairingPanel');

function sampleAccountsSnapshot(): ProviderAccountsSnapshot {
  return {
    agy: { available: true, currentAccountId: null, activeDrift: false, authEmail: null, accounts: [] },
    codex: { currentPresent: false, activeAccountId: null, accounts: [] },
    claude: { currentPresent: false, activeAccountId: null, accounts: [] },
    relays: [
      {
        id: 'relay-1',
        name: 'Primary Relay',
        baseUrl: 'https://relay.example.com',
        codexUrl: 'https://relay.example.com/v1',
        claudeUrl: 'https://relay.example.com',
        agyUrl: 'https://relay.example.com',
        maskedApiKey: 'sk-...9988',
        defaultModel: 'gpt-5-codex',
        wireApi: 'responses',
        claudeAuthField: 'ANTHROPIC_AUTH_TOKEN',
        targets: ['codex', 'claude-code', 'agy'],
        appliedTargets: ['codex', 'agy'],
        discoveredModels: ['gpt-5-codex', 'claude-sonnet-4-5'],
        lastTestedAt: Date.now(),
        lastTestOk: true,
        lastTestError: null,
        syncedModelGateway: true,
        syncedRelayQuota: false,
        createdAt: Date.now() - 10_000,
        updatedAt: Date.now(),
      },
    ],
    agyRelay: {
      enabled: true,
      stationId: 'relay-1',
      label: 'Primary Relay',
      baseUrl: 'https://relay.example.com',
      defaultModel: 'gpt-5-codex',
      maskedApiKey: 'sk-...9988',
      updatedAt: Date.now(),
    },
    autoSwitch: {
      config: {
        enabled: false,
        thresholdPercent: 15,
        watchGroups: ['gemini'],
        normalIntervalSec: 300,
        lowIntervalSec: 60,
        criticalIntervalSec: 20,
        restartOnlyRunning: true,
        webhookConfigured: false,
        updatedAt: Date.now(),
      },
      status: {
        running: false,
        currentTier: 'stopped',
        nextIntervalSec: 300,
        lastCheckAt: null,
        lastSwitchAt: null,
        lastError: null,
        logs: [],
      },
    },
  };
}

test('ProviderAccountsPanel renders top-level 5-tab nav and standalone RelayStationsSection', () => {
  setLocale('zh-CN');
  const html = renderToStaticMarkup(
    createElement(ProviderAccountsPanel, { initialSnapshot: sampleAccountsSnapshot() }),
  );
  const renderedTabs = Array.from(
    html.matchAll(/data-accounts-tab="([^"]+)"/g),
    (match) => match[1],
  );
  assert.deepEqual(renderedTabs, ['all', 'relays', 'agy', 'codex', 'claude']);
  assert.match(html, /aria-selected="true"[^>]*data-accounts-tab="all"/);
  assert.match(html, /data-testid="relay-stations-section"/);
  assert.match(html, /data-testid="agy-relay-active-banner"/);
  assert.match(html, /https:\/\/relay\.example\.com\/v1/);
  assert.match(html, /sk-\.\.\.9988/);
  assert.match(html, /切回官方 OAuth/);
  assert.doesNotMatch(html, /⟦/);

  // Codex & Claude sections replace duplicated relay forms with shortcut buttons
  const codexHtml = renderToStaticMarkup(
    createElement(CodexAccountsSection, {
      codex: { currentPresent: false, activeAccountId: null, accounts: [] },
      busy: false,
      onSnapshotCurrent: () => {},
      onAddApiKey: () => {},
      onOpenRelays: () => {},
      onSwitch: () => {},
      onRename: () => {},
      onDelete: () => {},
    }),
  );
  assert.match(codexHtml, /data-testid="codex-open-relays-btn"/);
  assert.doesNotMatch(codexHtml, /data-testid="codex-relay-form"/);

  const claudeHtml = renderToStaticMarkup(
    createElement(ClaudeAccountsSection, {
      claude: { currentPresent: false, activeAccountId: null, accounts: [] },
      busy: false,
      onSnapshotCurrent: () => {},
      onOpenRelays: () => {},
      onSwitch: () => {},
      onRename: () => {},
      onDelete: () => {},
    }),
  );
  assert.match(claudeHtml, /data-testid="claude-open-relays-btn"/);
  assert.doesNotMatch(claudeHtml, /data-testid="claude-relay-form"/);
});

test('GitHubAuthCard shows source badge, token-link box, gh CLI link button, and SovrelRelayConfigCard', () => {
  setLocale('zh-CN');
  configureDesktopBridge(createBrowserDesktopBridge());
  const ghHtml = renderToStaticMarkup(
    createElement(GitHubAuthCard, {
      isAdmin: true,
      initialStatus: {
        configured: true,
        deviceFlowEnabled: true,
        oauthFlowEnabled: false,
        clientIdSource: 'db',
        clientId: 'Ov23liTestClient001',
        linkedAccount: null,
      },
      initialGhStatus: {
        available: true,
        authenticated: true,
        username: 'octo-dev',
      },
    }),
  );
  assert.match(ghHtml, /data-testid="github-client-id-source"/);
  assert.match(ghHtml, /来源：已保存配置/);
  assert.match(ghHtml, /data-testid="github-cli-link-btn"/);
  assert.match(ghHtml, /data-testid="github-token-link-box"/);
  assert.doesNotMatch(ghHtml, /⟦/);

  const relayHtml = renderToStaticMarkup(
    createElement(SovrelRelayConfigCard, {
      initialConfig: {
        configured: true,
        serverUrl: 'wss://relay.sovrel.test',
        routeId: 'team-alpha',
        tokenConfigured: true,
        maskedToken: '••••5678',
        updatedAt: Date.now(),
      },
    }),
  );
  assert.match(relayHtml, /data-testid="sovrel-relay-config-section"/);
  assert.match(relayHtml, /wss:\/\/relay\.sovrel\.test/);
  assert.match(relayHtml, /••••5678/);
  assert.match(relayHtml, /data-testid="sovrel-relay-save-btn"/);
  assert.match(relayHtml, /data-testid="sovrel-relay-test-btn"/);
  assert.doesNotMatch(relayHtml, /⟦/);
});

test('MobileAppDownloadGuideCard and DevicePairingPanel render QR codes, releases link, and select-all shortcut', () => {
  setLocale('zh-CN');
  configureDesktopBridge(createBrowserDesktopBridge());

  const guideHtml = renderToStaticMarkup(
    createElement(MobileAppDownloadGuideCard, { gatewayPort: 8060 }),
  );
  assert.match(guideHtml, /data-testid="mobile-app-download-guide"/);
  assert.match(guideHtml, /data-testid="mobile-guide-way-a"/);
  assert.match(guideHtml, /data-testid="mobile-guide-way-b"/);
  assert.match(guideHtml, /data-testid="mobile-guide-loopback-warning"/);
  assert.match(guideHtml, /data-qr-code="true"/);
  assert.ok(SOVREL_RELEASES_URL.includes('/releases/latest'));
  assert.doesNotMatch(guideHtml, /⟦/);

  const pairingSnapshot = {
    user: { id: 'u-1', username: 'alice', role: 'admin' },
    hosts: [{ id: 'h-1', name: 'win', kind: 'local', enabled: true }],
    pairingView: {
      rows: [],
      pending: {
        expiryLabel: 'in 5m',
        requestedScope: [{ type: 'provider', id: 'codex' }],
      },
    },
    pairingScope: [{ type: 'provider', id: 'codex' }],
    pairingProfiles: [],
    pairingCode: 'PAIR-1234',
    pairingCopied: false,
    pairingBusy: false,
    pairingWarnings: [],
    devicePairing: { pending: { expiresAt: Date.now() + 300_000 } },
    devicePairingError: '',
    devicePairingErrorCode: '',
    devicePairingRequests: [],
    deviceRegistry: { devices: [], audit: [] },
    deviceRegistryBusy: false,
    deviceRegistryError: '',
    deviceApprovalScopes: {},
    deviceApproveFor: null,
    deviceDenyFor: null,
    deviceRevokeFor: null,
    remoteEntry: { gateway: { port: 8060 } },
  } as unknown as SettingsPanelSnapshot;

  const panelHtml = renderToStaticMarkup(
    createElement(DevicePairingPanel, {
      snapshot: pairingSnapshot,
      actions: {
        togglePairingScope: () => {},
        copyPairingCode: () => {},
        createPairingIntent: () => {},
        setDeviceApproveFor: () => {},
        setDeviceDenyFor: () => {},
        setDeviceRevokeFor: () => {},
      } as unknown as SettingsPanelActions,
    }),
  );
  assert.match(panelHtml, /data-testid="mobile-app-download-guide"/);
  assert.match(panelHtml, /data-testid="device-pairing-select-all-btn"/);
  assert.match(panelHtml, /data-testid="device-pairing-qr-code"/);
  assert.match(panelHtml, /全选常用范围/);
  assert.doesNotMatch(panelHtml, /⟦/);
});
