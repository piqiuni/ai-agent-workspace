import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '../src/i18n/store';
import '../src/i18n/accountCatalogs';
import '../src/i18n/quickWindowCatalogs';
import '../src/i18n/recapRollupCatalogs';
import '../src/i18n/settingsCatalogs';
import { zhCN } from '../src/i18n/locales/zh-CN';
import { enUS } from '../src/i18n/locales/en-US';
import { account as zhAccount } from '../src/i18n/locales/zh-CN/account';
import { account as enAccount } from '../src/i18n/locales/en-US/account';
import { recapRollupZh } from '../src/i18n/recapRollupCatalogs';
import { DEFAULT_VOICE_SETTINGS } from '../src/lib/voiceSettingsStore';
import { TELEMETRY_DEFAULT_METRICS } from '../src/lib/telemetryPrefs';
import { idleJob, failJob, startJob } from '../src/lib/hostStatusJobs';
import { configureDesktopBridge, createBrowserDesktopBridge } from '../src/lib/desktop';
import type { Host, HostTelemetry, SessionSummary } from '../src/lib/api';
import type { SettingsPanelActions, SettingsPanelSnapshot } from '../src/views/settings/types';

Object.assign(globalThis, { React });

const { DEFAULT_COMPOSER_DRAFT, ImageStudioComposer } = await import(
  '../src/views/imageStudio/ImageStudioComposer'
);
const { VoiceSettingsPanel } = await import('../src/views/settings/VoiceSettingsPanel');
const { RecapPeriodTabsView } = await import('../src/views/recap/RecapPeriodTabs');
const { QuickWindowTabBar } = await import('../src/views/quickWindow/QuickWindowTabBar');
const { QuickWindowComposerBar } = await import('../src/views/quickWindow/QuickWindowComposerBar');
const { HostResourceCard } = await import('../src/views/nodes/HostResourceCard');
const { AccountPanel } = await import('../src/views/settings/AccountPanel');
const { ExternalBusyFooter, ReadonlySessionBanner } = await import(
  '../src/views/console/ReadonlySessionFooter'
);
const { Rail } = await import('../src/components/Rail');
const { WorkspaceOnlyRail } = await import('../src/views/workspace/WorkspaceOnlyRail');
const { NativeHostSessionList } = await import('../src/components/rail/NativeHostSessionList');
const { ProjectFirstWorkspaceCards } = await import(
  '../src/components/rail/ProjectFirstWorkspaceTree'
);

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const MODIFIED_CSS_FILES = [
  'src/styles/components/89-visual-evolution.css',
  'src/styles/components/31-activity-shell.css',
  'src/styles/components/88-quick-window-redesign.css',
  'src/styles/components/89-quick-window-r9.css',
  'src/styles/components/53-task-workspaces.css',
  'src/styles/components/04-rail-tree.css',
  'src/styles/components/78-image-studio-responsive.css',
  'src/styles/components/12b-settings-pairing.css',
  'src/styles/components/60-nodes-clean.css',
] as const;

test('#625 modified CSS files use semantic tokens only and apply all layout polish rules', () => {
  for (const rel of MODIFIED_CSS_FILES) {
    const clean = read(rel).replace(/\/\*[\s\S]*?\*\//g, '');
    assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(clean), false, `${rel} must not contain hex colors`);
    assert.equal(
      /\b(?:rgb|rgba|hsl|hsla)\s*\(/i.test(clean),
      false,
      `${rel} must not contain rgb/hsl color literals`,
    );
  }

  assert.doesNotMatch(read('src/styles/components/89-quick-window-r9.css'), /backdrop-filter/);

  const visual = read('src/styles/components/89-visual-evolution.css');
  assert.match(visual, /\.canvas-card\.nodes-hosts-section,\s*\.canvas-card\.nodes-hosts-section:hover/);
  assert.match(visual, /\.rail \.ws-rail-card__top\s*\{[^}]*gap:\s*10px;/);
  assert.match(visual, /\.nodes-scope-check input\[type='checkbox'\],/);
  assert.match(visual, /\.accounts-inline-check input\[type='checkbox'\]/);
  assert.match(visual, /\.recap-period-date-wrap/);

  const shellCss = read('src/styles/components/31-activity-shell.css');
  assert.match(shellCss, /\.global-top-bar \.window-controls\s*\{[^}]*height:\s*100%;[^}]*min-height:\s*0;/);

  const qwCss = read('src/styles/components/88-quick-window-redesign.css');
  assert.match(qwCss, /\.quick-compose:has\(\.quick-window__bootstrap-card\)\s*\{[^}]*gap:\s*12px;/);
  const shortMedia = qwCss.slice(qwCss.indexOf('@media (max-height: 260px)'));
  assert.match(shortMedia, /\.quick-compose:has\(\.quick-window__bootstrap-card\)\s*\{[^}]*gap:\s*12px;/);

  assert.match(
    read('src/styles/components/53-task-workspaces.css'),
    /\.task-ws-item__main\s*\{[^}]*flex-direction:\s*column;[^}]*gap:\s*1px;/,
  );
  assert.match(read('src/styles/components/04-rail-tree.css'), /\.rail \.paseo-workspace__main\s*\{[^}]*column-gap:\s*10px;/);

  const imgResp = read('src/styles/components/78-image-studio-responsive.css');
  assert.match(imgResp, /\.image-studio-composer-actions::before\s*\{[\s\S]*linear-gradient\(to bottom,\s*transparent,\s*var\(--rail\)\)/);
  assert.match(imgResp.slice(imgResp.indexOf('@media (max-width: 860px)')), /\.image-studio-composer-actions::before\s*\{\s*display:\s*none;\s*\}/);

  const pairingCss = read('src/styles/components/12b-settings-pairing.css');
  assert.doesNotMatch(pairingCss, /text-transform:\s*uppercase/);
  assert.match(pairingCss, /\.device-pairing-option input\[type='checkbox'\][\s\S]*appearance:\s*none;/);

  const nodesCss = read('src/styles/components/60-nodes-clean.css');
  assert.match(nodesCss, /\.nodes-host-card__metrics\.is-stale\s*\{\s*opacity:\s*0\.56;\s*\}/);
  assert.match(nodesCss, /\.nodes-host-card__metrics\.is-stale \.nodes-metric__fill\s*\{\s*background:\s*var\(--muted\);\s*\}/);
});

test('#625 i18n copy eliminates jargon leaks while preserving required tokens and line limits', () => {
  assert.equal((zhCN as Record<string, string>)['settings.voice.duplex.bargeInLabel'], '开口说话时打断当前语音播报');
  assert.doesNotMatch((zhCN as Record<string, string>)['settings.voice.duplex.bargeInLabel']!, /Barge-In/i);

  assert.equal((zhCN as Record<string, string>)['settings.security.pairingHosts'], '主机');
  assert.equal((zhCN as Record<string, string>)['settings.security.pairingProviders'], '模型与 CLI');
  assert.equal((zhCN as Record<string, string>)['settings.security.pairingProfiles'], '运行配置');
  assert.ok(read('src/i18n/locales/zh-CN/settings.ts').split(/\r?\n/).length <= 800);

  for (const [label, dict] of [
    ['zh-CN', zhAccount],
    ['en-US', enAccount],
  ] as const) {
    assert.match(dict['account.github.setupGuideStep2'], /Enable Device Flow/);
    assert.match(dict['account.github.purposeNote'], /read:user/);
    assert.match(dict['account.github.purposeNote'], /Relay/);
    for (const [key, value] of Object.entries(dict)) {
      if (key === 'account.github.setupGuideStep2') continue;
      assert.doesNotMatch(value, /Device Flow/i, `${label} ${key} should not leak Device Flow jargon`);
    }
  }

  for (const key of [
    'quickWindow.composer.autoDisconnectedHint',
    'quickWindow.search.someHostsUnavailableNamed',
    'shell.nodes.hosts.lastSeen',
    'shell.nodes.hosts.probeLocalStale',
    'shell.nodes.telemetry.sampledJustNow',
  ]) {
    assert.ok((zhCN as Record<string, string>)[key], `missing zh ${key}`);
    assert.ok((enUS as Record<string, string>)[key], `missing en ${key}`);
  }
});

test('#625 ImageStudioComposer moves size into Advanced, pairs ratio labels, and removes duplicate key-missing button', () => {
  setLocale('en-US');
  const html = renderToStaticMarkup(
    createElement(ImageStudioComposer, {
      draft: { ...DEFAULT_COMPOSER_DRAFT, provider: 'openai-compatible', size: '1024x1024', aspectRatio: '1:1' },
      settings: {
        activeProvider: 'openai-compatible',
        providers: {
          'openai-compatible': {
            apiBaseUrl: 'https://api.example.com/v1',
            model: 'gpt-image-1',
            apiKeyConfigured: false,
            apiKeyHint: null,
            modelEndpointId: null,
          },
          'gemini-imagen': {
            apiBaseUrl: '',
            model: '',
            apiKeyConfigured: false,
            apiKeyHint: null,
            modelEndpointId: null,
          },
          'gemini-generate': {
            apiBaseUrl: '',
            model: '',
            apiKeyConfigured: false,
            apiKeyHint: null,
            modelEndpointId: null,
          },
        },
        defaults: {
          model: 'gpt-image-1',
          size: '1024x1024',
          aspectRatio: '1:1',
          quality: 'auto',
          style: '',
          n: 1,
          responseFormat: 'b64_json',
          steps: null,
          guidanceScale: null,
        },
      },
      generating: false,
      error: '',
      onChange: () => {},
      onGenerate: () => {},
      onOpenSettings: () => {},
    }),
  );

  const hintBlock = html.match(/<div class="image-studio-hint"[\s\S]*?<\/div>/)?.[0] ?? '';
  assert.ok(hintBlock, 'expected key-missing hint');
  assert.doesNotMatch(hintBlock, /<button\b/);

  const beforeAdvanced = html.slice(0, html.indexOf('data-image-studio-advanced="true"'));
  const insideAdvanced = html.slice(html.indexOf('data-image-studio-advanced="true"'));
  assert.match(beforeAdvanced, /16:9 \(1792x1024\)/);
  assert.doesNotMatch(beforeAdvanced, />Size</);
  assert.match(insideAdvanced, />Size</);
});

test('#625 VoiceSettingsPanel disables Detect and Save buttons when voice input is off', () => {
  setLocale('zh-CN');
  const html = renderToStaticMarkup(
    createElement(VoiceSettingsPanel, {
      autoLoad: false,
      initialSettings: { ...DEFAULT_VOICE_SETTINGS, enabled: false, backend: 'local-cli' },
    }),
  );
  assert.match(html, /disabled=""[^>]*data-voice-probe-btn="true"/);
  assert.match(html, /disabled=""[^>]*data-voice-save-btn="true"/);
});

test('#625 RecapPeriodTabsView displays ISO YYYY-MM-DD with transparent native date input', () => {
  const tr = (key: keyof typeof recapRollupZh) => recapRollupZh[key];
  const html = renderToStaticMarkup(
    createElement(RecapPeriodTabsView, {
      activeKind: 'daily',
      selectedKey: '2026-12-28',
      onSelectKind: () => {},
      onSelectKey: () => {},
      t: tr,
    }),
  );
  assert.match(html, /recap-period-date-wrap/);
  assert.match(html, /data-recap-period-display="daily">2026-12-28</);
  assert.match(html, /type="date"[^>]*data-recap-period-input="daily"/);
});

test('#625 QuickWindowTabBar, ComposerBar, and bootstrap naming polish', () => {
  setLocale('en-US');
  const tabHtml = renderToStaticMarkup(
    createElement(QuickWindowTabBar, {
      tabs: [
        {
          id: 'tab-1',
          mode: 'temporary',
          draft: '',
          project: null,
          provider: 'auto',
          profileId: '',
          model: '',
          effort: '',
          attachments: [],
          session: null,
          sending: false,
          error: '',
          warning: '',
        },
      ],
      activeTabId: 'tab-1',
      logicalProjects: [],
      onSelectTab: () => {},
      onAddTab: () => {},
      onCloseTab: () => {},
    }),
  );
  assert.match(tabHtml, /New chat/);
  assert.doesNotMatch(tabHtml, /Ephemeral/);

  const barHtml = renderToStaticMarkup(
    createElement(QuickWindowComposerBar, {
      userId: 'u1',
      mode: 'temporary',
      targetHostId: '',
      selectedProject: null,
      selectedProvider: 'auto',
      effectiveProvider: undefined,
      selectedProfileId: '',
      selectedModel: '',
      selectedEffort: '',
      models: [],
      profiles: [],
      hosts: [],
      logicalProjects: [],
      bootstrapLoading: false,
      activeTemplates: [],
      hasSelectedSession: false,
      expanded: false,
      historyOpen: false,
      openPopover: 'none',
      message: '',
      attachments: [],
      capturing: false,
      capability: null,
      capabilitySettledHost: '',
      capabilityLoading: false,
      canSend: false,
      sending: false,
      warning: '',
      error: '',
      voice: {
        enabled: false,
        state: {
          available: false,
          phase: 'idle',
          elapsedSec: 0,
          level: 0,
          error: null,
        },
        start: () => false,
        stop: () => {},
        abort: () => {},
        dismissError: () => {},
      },
      messageRef: { current: null },
      onOpenPopoverChange: () => {},
      onSelectTemporary: () => {},
      onSelectProject: () => {},
      onSelectProvider: () => {},
      onSelectProfileId: () => {},
      onSelectModel: () => {},
      onResetModel: () => {},
      onChangeEffort: () => {},
      onResetEffort: () => {},
      onMessageChange: () => {},
      onMessageKeyDown: () => {},
      onCaptureScreen: () => {},
      onRemoveAttachment: () => {},
      onSend: () => {},
    }),
  );
  assert.match(barHtml, /data-qw-disconnected-hint="true"/);
  assert.match(barHtml, /selected automatically once reconnected/i);

  assert.match(
    read('src/views/quickWindow/useQuickWindowBootstrap.ts'),
    /quickWindow\.search\.someHostsUnavailableNamed/,
  );
});

test('#625 HostResourceCard renders danger offline/auth pills, last seen, stale dim, and sampled just now', () => {
  const now = Date.now();
  const baseHost: Host = {
    id: 'h1',
    name: 'Studio',
    kind: 'local',
    enabled: true,
    status: 'online',
    lastSeenAt: now - 120_000,
    error: null,
    serverVersion: '0.1.73',
  };
  const freshSample: HostTelemetry = {
    status: 'fresh',
    sampledAt: now - 3_000,
    expiresAt: now + 60_000,
    cpuPercent: 20,
    load1: null,
    cpuCount: 8,
    cpuModel: 'Test CPU',
    memory: { usedBytes: 1024, totalBytes: 4096, percent: 25 },
    disk: { mount: '/', usedBytes: 1024, totalBytes: 4096, percent: 25 },
    gpu: null,
    gpus: [],
    network: null,
    swap: null,
    uptimeSec: 1000,
    error: null,
  };
  const common = {
    probe: null,
    cliGroup: null,
    telemetryGraceMs: 15_000,
    paused: false,
    metrics: TELEMETRY_DEFAULT_METRICS,
    toggleBusy: false,
    onProbe: () => {},
    onRefreshCli: () => {},
    onToggleHost: () => {},
    onEditHost: () => {},
  };

  setLocale('zh-CN');
  const freshZh = renderToStaticMarkup(
    createElement(HostResourceCard, { ...common, host: baseHost, sample: freshSample }),
  );
  assert.match(freshZh, /刚刚采样/);

  setLocale('en-US');
  const remoteBase: Host = {
    ...baseHost,
    kind: 'ssh',
    sshTarget: 'user@example.invalid',
  };
  const offlineHtml = renderToStaticMarkup(
    createElement(HostResourceCard, {
      ...common,
      host: { ...remoteBase, status: 'offline', hostReachable: false, error: 'Connection refused' },
      sample: null,
    }),
  );
  assert.match(offlineHtml, /canvas-chip--danger[^>]*data-nodes-host-status="h1"/);
  assert.match(offlineHtml, /nodes-host-offline-empty__meta/);
  assert.match(offlineHtml, /Last seen/);

  const authHtml = renderToStaticMarkup(
    createElement(HostResourceCard, {
      ...common,
      host: { ...remoteBase, status: 'auth-required', error: 'Auth failed' },
      sample: null,
    }),
  );
  assert.match(authHtml, /canvas-chip--danger[^>]*data-nodes-host-status="h1"/);

  const staleHtml = renderToStaticMarkup(
    createElement(HostResourceCard, {
      ...common,
      host: baseHost,
      sample: { ...freshSample, sampledAt: now - 120_000, expiresAt: now - 60_000 },
      telemetryState: failJob(startJob(idleJob(now - 120_000), now - 5_000), 'timeout', 'timeout', now),
    }),
  );
  assert.match(staleHtml, /class="nodes-host-card__metrics is-stale"/);
  assert.match(staleHtml, /canvas-chip--warn[^>]*data-nodes-host-status="h1"/);
  assert.match(staleHtml, /nodes-host-probe-line--warn/);
  assert.match(staleHtml, /Telemetry stale/);
});

test('#625 AccountPanel masks long user IDs and ReadonlySessionFooter deduplicates external-busy copy', () => {
  setLocale('en-US');
  configureDesktopBridge(createBrowserDesktopBridge());
  const snapshot = {
    user: { id: 'user-secret-9876', username: 'alice', role: 'member' },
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
    themeMode: 'dark',
    themeSkin: 'sovrel-cyan',
    locale: 'en-US',
    attentionMuted: false,
    diagnostics: { rows: [], phase: 'unknown', canRestartGateway: false, canOpenLogs: false, canQuitApp: false },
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

  const accountHtml = renderToStaticMarkup(
    createElement(AccountPanel, {
      snapshot,
      actions: { signOut: () => {}, revokeDevice: () => {} } as unknown as SettingsPanelActions,
    }),
  );
  assert.match(accountHtml, /•••9876/);
  assert.doesNotMatch(accountHtml, /user-secret-9876/);

  const liveSession = {
    id: 'ext-1',
    hostId: 'h1',
    provider: 'codex',
    model: 'gpt-5',
    title: 'External Run',
    status: 'running',
    liveOwner: 'external',
    externalBusy: true,
    updatedAt: Date.now(),
  } as SessionSummary;
  const bannerHtml = renderToStaticMarkup(
    createElement(ReadonlySessionBanner, { sessionId: liveSession.id, session: liveSession }),
  );
  assert.doesNotMatch(bannerHtml, /readonly-session-banner__meta/);

  const footerHtml = renderToStaticMarkup(
    createElement(ExternalBusyFooter, { session: liveSession, onBranchToNewConversation: () => {} }),
  );
  assert.doesNotMatch(footerHtml, /composer-readonly-headline/);
  assert.doesNotMatch(footerHtml, /readonly-session-footer__identity/);
});

test('#625 Rail numeric counts carry title and aria-label tooltips', () => {
  setLocale('en-US');
  const host: Host = {
    id: 'h1',
    name: 'Local',
    kind: 'local',
    enabled: true,
    status: 'online',
    lastSeenAt: 1,
    error: null,
    serverVersion: '0.1.73',
  };
  const session: SessionSummary = {
    id: 's1',
    hostId: 'h1',
    title: 'Hello',
    status: 'idle',
    updatedAt: 1,
    cwd: '/repo',
  };

  const railHtml = renderToStaticMarkup(
    createElement(Rail, {
      user: { id: 'u1', username: 'u', role: 'admin' },
      hosts: [host],
      sessionsByHost: new Map([['h1', [session]]]),
      loadingSessions: false,
      projectsByHost: new Map(),
      logicalProjects: [],
      archivedView: false,
      hostFilter: 'all',
      providerFilter: 'all',
      statusFilter: 'all',
      projectFilter: 'all',
      search: '',
      selectedSessionId: 's1',
      selectedHostId: 'h1',
      unread: new Set(),
      runningStarts: new Map(),
      indexWarning: null,
      drawer: false,
      onSearch: () => {},
      onRetrySessions: () => {},
      onArchivedView: () => {},
      onHostFilter: () => {},
      onProviderFilter: () => {},
      onStatusFilter: () => {},
      onProjectFilter: () => {},
      onSelectSession: () => {},
      onToggleArchive: () => {},
      onNewSession: () => {},
      onOpenWorkspace: () => {},
      onAddHost: () => {},
      onEditHost: () => {},
      onOpenSettings: () => {},
    }),
  );
  assert.match(railHtml, /class="rail-title-count"[^>]*title="1 sessions"[^>]*aria-label="1 sessions"/);

  const host2: Host = {
    ...host,
    id: 'h2',
    name: 'Remote',
    kind: 'ssh',
    sshTarget: 'user@example.invalid',
  };
  const nativeHtml = renderToStaticMarkup(
    createElement(NativeHostSessionList, {
      hosts: [host, host2],
      sessionsByHost: new Map([
        ['h1', [session]],
        ['h2', []],
      ]),
      selectedHostId: 'h1',
      selectedSessionId: 's1',
      unread: new Set(),
      collapsedHosts: new Set(),
      onToggleHost: () => {},
      onNewSessionForHost: () => {},
      onSelectSession: () => {},
    }),
  );
  assert.match(nativeHtml, /class="paseo-host__count"[^>]*title="1 sessions"[^>]*aria-label="1 sessions"/);

  const wsRailHtml = renderToStaticMarkup(
    createElement(WorkspaceOnlyRail, {
      hosts: [host],
      sessionsByHost: new Map([['h1', [session]]]),
      projectsByHost: new Map([['h1', [{ path: '/repo', name: 'Repo', sessions: 1, lastActivityAt: 1 }]]]),
      workspaces: [
        { id: 'w1', projectId: 'p1', hostId: 'h1', cwd: '/repo', branch: 'main', kind: 'checkout', parentWorkspaceId: null },
      ],
      logicalProjects: [
        {
          id: 'p1',
          userId: 'u1',
          name: 'Proj',
          createdAt: 1,
          updatedAt: 1,
          workspaces: [
            { id: 'w1', projectId: 'p1', hostId: 'h1', cwd: '/repo', branch: 'main', kind: 'checkout', parentWorkspaceId: null },
          ],
        },
      ],
      loadingSessions: false,
      hostFilter: 'all',
      selectedWorkspaceKey: null,
      selectedHostId: 'h1',
      selectedSessionId: 's1',
      unread: new Set(),
      indexWarning: null,
      drawer: false,
      onHostFilter: () => {},
      onRetrySessions: () => {},
      onCloseDrawer: () => {},
      onImportProjects: () => {},
      onSelectWorkspace: () => {},
      onSelectSession: () => {},
      onNewSessionForWorkspace: () => {},
      onManageWorkspace: () => {},
    }),
  );
  assert.match(wsRailHtml, /class="rail-title-count"[^>]*title="1 workspaces"[^>]*aria-label="1 workspaces"/);

  const cardsHtml = renderToStaticMarkup(
    createElement(ProjectFirstWorkspaceCards, {
      model: {
        topLevel: [
          {
            kind: 'group',
            group: {
              projectId: 'p1',
              name: 'Proj',
              workspaces: [
                {
                  host,
                  node: {
                    key: 'h1:/repo',
                    name: 'Repo',
                    cwd: '/repo',
                    hostId: 'h1',
                    sessions: [session],
                    branch: 'main',
                    unmanaged: false,
                    workspaceId: 'w1',
                    projectId: 'p1',
                    projectName: 'Proj',
                    kind: 'checkout',
                    parentWorkspaceId: null,
                  },
                },
                {
                  host,
                  node: {
                    key: 'h1:/repo2',
                    name: 'Repo2',
                    cwd: '/repo2',
                    hostId: 'h1',
                    sessions: [],
                    branch: 'feat',
                    unmanaged: false,
                    workspaceId: 'w2',
                    projectId: 'p1',
                    projectName: 'Proj',
                    kind: 'worktree',
                    parentWorkspaceId: 'w1',
                  },
                },
              ],
            },
          },
        ],
        unmanaged: [],
      },
      collapsedProjects: new Set(),
      unmanagedExpanded: false,
      onToggleProject: () => {},
      onToggleUnmanaged: () => {},
      renderCard: () => null,
    }),
  );
  assert.match(cardsHtml, /class="paseo-project__count"[^>]*title="2 workspaces"[^>]*aria-label="2 workspaces"/);
});
