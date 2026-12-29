import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '../src/i18n/store';
import { configureDesktopBridge, createBrowserDesktopBridge, createTauriDesktopBridge } from '../src/lib/desktop';
import {
  DEFAULT_APPEARANCE_STUDIO_PREFS,
  applyAppearanceStudioPrefs,
  sanitizeHexColor,
  setAppearanceStudioPrefs,
} from '../src/lib/uiAppearancePrefs';
import type { SettingsPanelActions, SettingsPanelSnapshot } from '../src/views/settings/types';
import { estimateVoiceModelResources } from '../src/views/settings/voiceModelEstimate';
import { loadCss } from './cssStyles';

Object.assign(globalThis, { React });

const { AppearanceLivePreview } = await import('../src/views/settings/AppearanceLivePreview');
const { AccountPanel } = await import('../src/views/settings/AccountPanel');
const { SecurityPanel } = await import('../src/views/settings/SecurityPanel');
const { HostsPanel } = await import('../src/views/settings/HostsPanel');
const { ProviderAccountsPanel } = await import('../src/views/accounts/ProviderAccountsPanel');
const { VoiceSettingsPanel } = await import('../src/views/settings/VoiceSettingsPanel');
const { SettingsGroupTabs } = await import('../src/views/settings/SettingsGroupTabs');

const here = path.dirname(fileURLToPath(import.meta.url));
const stylesDir = path.resolve(here, '../src/styles');

const noopActions = new Proxy({}, { get: () => () => undefined }) as unknown as SettingsPanelActions;

function baseSnapshot(): SettingsPanelSnapshot {
  return {
    user: { id: 'u1', username: 'admin', role: 'admin' },
    hosts: [
      { id: 'h-local', name: 'Local PC', kind: 'local', enabled: true, status: 'online' },
      { id: 'h-ssh', name: 'SSH ZGCA', kind: 'ssh', enabled: true, status: 'online' },
    ],
    displayHosts: [
      { id: 'h-local', name: 'Local PC', kind: 'local', enabled: true, status: 'online' },
      { id: 'h-ssh', name: 'SSH ZGCA', kind: 'ssh', enabled: true, status: 'online' },
    ],
    hostCounts: { online: 2, offline: 0, disabled: 0 },
    logicalProjects: [],
    telemetry: {},
    probes: {},
    samplingResources: false,
    probeBusyId: null,
    busy: false,
    providerAuth: {
      groups: [
        {
          hostId: 'h-local',
          name: 'Local PC',
          kind: 'local',
          providers: [
            { provider: 'codex', availability: 'available', loginStatus: 'authenticated', version: '0.98.0', cachedAt: Date.now() },
          ],
        },
        {
          hostId: 'h-ssh',
          name: 'SSH ZGCA',
          kind: 'ssh',
          providers: [
            { provider: 'agy', availability: 'available', loginStatus: 'authenticated', version: '1.4.0', cachedAt: Date.now() },
          ],
        },
      ],
    },
    providerAuthBusy: false,
    providerAuthBusyTarget: null,
    providerAuthFeedback: '',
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
    uiFontSize: 16,
    uiFont: 'system',
    customUiFont: '',
    codeDisplay: { fontSize: 13, lineHeight: 1.55, tabSize: 2, wrap: false, ligatures: true },
    themeMode: 'dark',
    themeSkin: 'sovrel-cyan',
    locale: 'en-US',
    attentionMuted: false,
    diagnostics: { rows: [], phase: 'ready', canRestartGateway: false, canOpenLogs: false, canQuitApp: false },
    pairingView: { state: 'ready', stateLabel: 'Ready', rows: [], pending: null, warnings: [] },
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
  } as unknown as SettingsPanelSnapshot;
}

test('Issue 661: density, radius, and sidebarGrouping CSS & AppearanceLivePreview are wired cleanly', () => {
  const studioCss = fs.readFileSync(path.join(stylesDir, 'components/61-appearance-studio.css'), 'utf8');
  assert.doesNotMatch(studioCss, /#[0-9a-f]{3,8}\b|rgba?\(/i);
  assert.match(studioCss, /:root\[data-density\] \.paseo-session-row[\s\S]*--rail-row-min/);
  assert.match(studioCss, /:root\[data-density\] \.task-ws-item/);
  assert.match(studioCss, /:root\[data-density\] \.transcript-body/);
  assert.match(studioCss, /:root\[data-density\] \.settings-page \.settings-section/);
  assert.match(studioCss, /:root\[data-radius\] \.settings-section[\s\S]*var\(--radius\)/);

  const railSource = fs.readFileSync(path.resolve(here, '../src/components/Rail.tsx'), 'utf8');
  assert.match(railSource, /useAppearanceStudioPrefs/);
  assert.match(railSource, /sidebarGrouping=\{effectiveGrouping\}/);

  setLocale('en-US');
  const previewHtml = renderToStaticMarkup(createElement(AppearanceLivePreview));
  assert.match(previewHtml, /data-preview-density="comfortable"/);
  assert.match(previewHtml, /data-preview-radius="balanced"/);
  assert.match(previewHtml, /data-preview-grouping="by-host"/);
});

test('Issue 661: custom hex sanitization and desktop notification error diagnostics preserve concrete errors', async () => {
  assert.equal(sanitizeHexColor('#4B9BF0'), '#4b9bf0');
  assert.equal(sanitizeHexColor('javascript:alert(1)'), '');
  assert.equal(sanitizeHexColor('#fff'), '');

  const prevDoc = (globalThis as Record<string, unknown>).document;
  const props = new Map<string, string>();
  const removed = new Set<string>();
  const dataset: Record<string, string | undefined> = {};
  (globalThis as Record<string, unknown>).document = {
    documentElement: {
      dataset,
      style: {
        setProperty: (k: string, v: string) => props.set(k, v),
        removeProperty: (k: string) => {
          removed.add(k);
          props.delete(k);
        },
      },
    },
  };
  try {
    setAppearanceStudioPrefs({ customAccentColor: '#12ab34', customSurfaceColor: '#101218' });
    assert.equal(props.get('--accent'), '#12ab34');
    assert.equal(props.get('--bg'), '#101218');
    assert.equal(dataset.customAccent, 'true');
    assert.equal(dataset.customSurface, 'true');

    applyAppearanceStudioPrefs(DEFAULT_APPEARANCE_STUDIO_PREFS);
    assert.equal(dataset.customAccent, undefined);
    assert.ok(removed.has('--accent'));
  } finally {
    if (prevDoc === undefined) delete (globalThis as Record<string, unknown>).document;
    else (globalThis as Record<string, unknown>).document = prevDoc;
  }

  const failingBridge = createTauriDesktopBridge(async (cmd) => {
    if (cmd === 'send_test_notification') {
      throw new Error('Windows toast disabled in Action Center');
    }
    return null as never;
  });
  const res = await failingBridge.notifications.sendTest();
  assert.deepEqual(res, { ok: false, error: 'Windows toast disabled in Action Center' });

  const notifPanelSource = fs.readFileSync(
    path.resolve(here, '../src/views/settings/NotificationSettingsPanel.tsx'),
    'utf8',
  );
  assert.match(notifPanelSource, /testFailedWithReason/);
  assert.match(notifPanelSource, /capabilities\.lastError/);
});

test('Issue 663: nodes-host-grid uses auto-fit, settings container widened, and 92-settings-polish.css registered in both bundles', () => {
  const nodesR11 = fs.readFileSync(path.join(stylesDir, 'components/91-nodes-plan-r11.css'), 'utf8');
  const activityShell = fs.readFileSync(path.join(stylesDir, 'components/31-activity-shell.css'), 'utf8');
  assert.match(nodesR11, /\.nodes-host-grid\s*\{[^}]*auto-fit/);
  assert.doesNotMatch(nodesR11, /\.nodes-host-grid\s*\{[^}]*auto-fill/);
  assert.match(activityShell, /\.nodes-host-grid\s*\{[^}]*auto-fit/);
  assert.doesNotMatch(activityShell, /\.nodes-host-grid\s*\{[^}]*auto-fill/);

  const shellCss = fs.readFileSync(path.join(stylesDir, 'components/09-settings-shell.css'), 'utf8');
  const overhaulCss = fs.readFileSync(path.join(stylesDir, 'components/53-settings-overhaul.css'), 'utf8');
  const evoCss = fs.readFileSync(path.join(stylesDir, 'components/89-visual-evolution.css'), 'utf8');
  assert.match(shellCss, /max-width:\s*min\(1240px,\s*100%\)/);
  assert.match(overhaulCss, /max-width:\s*min\(1240px,\s*100%\)/);
  assert.match(evoCss, /\.settings-page-content\s*\{[^}]*max-width:\s*min\(1240px,\s*100%\)/);

  const componentsCss = fs.readFileSync(path.join(stylesDir, 'components.css'), 'utf8');
  const coreCss = fs.readFileSync(path.join(stylesDir, 'components-core.css'), 'utf8');
  assert.match(componentsCss, /92-settings-polish\.css/);
  assert.match(coreCss, /92-settings-polish\.css/);

  const polishCss = loadCss('components/92-settings-polish.css');
  assert.doesNotMatch(polishCss, /#[0-9a-f]{3,8}\b|rgba?\(/i);
});

test('Issue 663: Relay moves from Account to Security, Hosts nests CLI readiness, ProviderAccounts overview & Voice resources render', () => {
  setLocale('en-US');
  configureDesktopBridge(createBrowserDesktopBridge());
  const snapshot = baseSnapshot();

  const accountHtml = renderToStaticMarkup(createElement(AccountPanel, { snapshot, actions: noopActions }));
  assert.doesNotMatch(accountHtml, /data-settings-section="sovrel-relay-config"/);

  const securityHtml = renderToStaticMarkup(createElement(SecurityPanel, { snapshot, actions: noopActions }));
  assert.match(securityHtml, /data-settings-section="sovrel-relay-config"/);

  const hostsHtml = renderToStaticMarkup(createElement(HostsPanel, { snapshot, actions: noopActions }));
  assert.match(hostsHtml, /data-settings-hosts-grid="auto-fit"/);
  assert.match(hostsHtml, /data-settings-host-clis="h-local"/);
  assert.match(hostsHtml, /data-settings-host-clis="h-ssh"/);
  assert.match(hostsHtml, /CLI readiness/);

  const sidebarHtml = renderToStaticMarkup(
    createElement(SettingsGroupTabs, { active: 'hosts', onSelect: () => {}, scalePercent: 100, versionLabel: '0.1.82' }),
  );
  assert.match(sidebarHtml, /data-testid="settings-sidebar-version"/);
  assert.match(sidebarHtml, /0\.1\.82/);

  const accountsHtml = renderToStaticMarkup(
    createElement(ProviderAccountsPanel, {
      initialSnapshot: {
        agy: { available: false, currentAccountId: null, activeDrift: false, authEmail: null, accounts: [] },
        codex: { currentPresent: false, activeAccountId: null, accounts: [] },
        claude: { currentPresent: false, activeAccountId: null, accounts: [] },
        relays: [],
        autoSwitch: {
          config: { enabled: false, thresholdPercent: 15, watchGroups: ['gemini'], normalIntervalSec: 300, lowIntervalSec: 60, criticalIntervalSec: 15, restartOnlyRunning: true, webhookConfigured: false, updatedAt: 0 },
          status: { running: false, currentTier: 'stopped', nextIntervalSec: 0, lastCheckAt: null, lastSwitchAt: null, lastError: null, logs: [] },
        },
      },
    }),
  );
  assert.match(accountsHtml, /data-testid="provider-accounts-overview"/);

  assert.equal(estimateVoiceModelResources({ backend: 'api', apiModel: 'whisper-1' }).kind, 'cloud');
  assert.equal(estimateVoiceModelResources({ backend: 'browser' }).kind, 'browser');
  const smallEst = estimateVoiceModelResources({ backend: 'local-cli', localModelPath: 'C:/models/ggml-small.bin' });
  assert.equal(smallEst.kind, 'local-known');
  assert.equal(smallEst.ramEstimate, '~1.0 GB');
  assert.equal(smallEst.diskEstimate, '~466 MB');

  const voiceHtml = renderToStaticMarkup(
    createElement(VoiceSettingsPanel, {
      autoLoad: false,
      initialSettings: {
        enabled: true,
        backend: 'local-cli',
        language: 'auto',
        apiBaseUrl: '',
        apiModel: '',
        apiKeyConfigured: false,
        providerAccountId: null,
        localCliPath: '',
        localModelPath: '/models/ggml-small.bin',
        localExtraArgs: '',
      },
    }),
  );
  assert.match(voiceHtml, /data-testid="voice-model-resources"/);
  assert.match(voiceHtml, /ggml-small\.bin/);
  assert.match(voiceHtml, /~1\.0 GB/);
  assert.match(voiceHtml, /~466 MB/);
});
