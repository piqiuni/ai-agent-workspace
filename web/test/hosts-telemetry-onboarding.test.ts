import assert from 'node:assert/strict';
import test from 'node:test';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale, tNow } from '../src/i18n/store';
import '../src/i18n/settingsCatalogs';
import { formatRelativeTime } from '../src/i18n/format';
import type { Host, HostProviderAuthGroup, HostTelemetry } from '../src/lib/api';
import {
  effectiveHostStatus,
  effectiveTelemetryStatus,
  environmentDetailedCounts,
  environmentSummaryLabel,
  hostStatusLabel,
  hostTrouble,
  probeSummary,
  telemetryTargets,
} from '../src/lib/environmentsSummary';
import {
  formatProviderRefreshFeedback,
  localizeHostError,
} from '../src/lib/hostErrorLocale';
import { summarizeSessionIndexWarnings } from '../src/lib/sessionIndexWarnings';
import {
  parseWorkspaceTabsStore,
  serializeWorkspaceTabsStore,
} from '../src/lib/workspaceTabsPersistence';
import { makeAgentTab } from '../src/lib/workspaceTabs';
import {
  shouldShowQuickResume,
  WorkspaceOnboardingCard,
} from '../src/components/WorkspaceOnboardingCard';
import { summarizeHydratedCliProbe } from '../src/views/console/useConsoleHostActions';
import { HostsPanel } from '../src/views/settings/HostsPanel';
import type { SettingsPanelActions, SettingsPanelSnapshot } from '../src/views/settings/types';

Object.assign(globalThis, { React });

const makeHost = (overrides: Partial<Host>): Host => ({
  id: 'h-1',
  name: 'host',
  kind: 'ssh',
  status: 'unknown',
  lastSeenAt: null,
  error: null,
  serverVersion: null,
  ...overrides,
});

const freshTelemetry = (now: number): HostTelemetry => ({
  status: 'fresh',
  sampledAt: now,
  expiresAt: now + 15_000,
  cpuPercent: 7,
  load1: 0.1,
  cpuCount: 4,
  memory: { usedBytes: 52, totalBytes: 100, percent: 52 },
  disk: { mount: '/', usedBytes: 69, totalBytes: 100, percent: 69 },
  gpu: null,
  error: null,
});

test('local win and SSH-reachable tencent with an unavailable enabled CLI count as 2/2 online', () => {
  setLocale('zh-CN');
  const now = 1_700_000_000_000;
  const win = makeHost({
    id: 'win',
    name: 'win',
    kind: 'local',
    status: 'unknown',
    hostReachable: true,
  });
  const tencent = makeHost({
    id: 'tencent',
    name: 'tencent',
    kind: 'ssh',
    status: 'offline',
    hostReachable: true,
    errorKind: 'cli-missing',
    error: 'codex CLI was not found on the host',
  });
  const telemetry = {
    win: freshTelemetry(now),
    tencent: freshTelemetry(now),
  };

  assert.equal(effectiveHostStatus(win, telemetry.win), 'online');
  assert.equal(effectiveHostStatus(tencent, telemetry.tencent), 'degraded');
  assert.equal(hostStatusLabel('degraded', tNow), '在线 · CLI 不可用');

  const counts = environmentDetailedCounts([win, tencent], telemetry);
  assert.deepEqual(counts, {
    total: 2,
    online: 2,
    degraded: 1,
    attention: 0,
    disabled: 0,
  });
  assert.equal(
    environmentSummaryLabel(counts, tNow),
    '2/2 在线 · 1 个缺少 CLI',
  );

  // Both local and SSH-reachable degraded hosts remain telemetry targets.
  assert.deepEqual(telemetryTargets([win, tencent]), ['win', 'tencent']);

  // Trouble copy stays Provider-agnostic instead of blaming Codex.
  const trouble = hostTrouble(tencent, tNow, telemetry.tencent);
  assert.ok(trouble);
  assert.match(trouble.detail, /SSH 已连通.*Provider CLI/);

  // Probe summary for SSH-reachable cli-missing uses warn tone + friendly Chinese.
  const probe = probeSummary(
    {
      ok: false,
      sshReachable: true,
      kind: 'cli-missing',
      detail: 'codex CLI was not found on the host',
    },
    tNow,
  );
  assert.equal(probe?.tone, 'warn');
  assert.equal(probe?.label, 'SSH 已连通 · 已启用 CLI 不可用');
  assert.match(probe?.detail ?? '', /SSH 已连通/);
});

test('telemetry freshness and relative time never produce stale + sampled now contradiction', () => {
  const now = 1_700_000_100_000;
  const sample = freshTelemetry(now - 20_000); // 20s old -> past 15s TTL

  assert.equal(effectiveTelemetryStatus(sample, now), 'stale');
  const zhRelative = formatRelativeTime(20_000, 'zh-CN');
  assert.notEqual(zhRelative, '现在');
  assert.match(zhRelative, /20/);

  const freshSample = freshTelemetry(now - 5_000); // 5s old -> inside 15s TTL
  assert.equal(effectiveTelemetryStatus(freshSample, now), 'fresh');
  assert.equal(formatRelativeTime(5_000, 'zh-CN'), '现在');
});

test('sessionIndexWarnings and hostErrorLocale localize backend English errors cleanly in zh-CN', () => {
  setLocale('zh-CN');
  assert.match(localizeHostError('host could not be reached', tNow), /无法连接到主机/);
  assert.match(
    localizeHostError('connection closed before the request completed', tNow),
    /连接在请求完成前断开/,
  );
  assert.match(
    localizeHostError('provider CLI was not found on the host', tNow),
    /未安装对应 CLI/,
  );
  assert.match(
    localizeHostError('provider CLI is not configured for this Host', tNow),
    /未为此主机配置/,
  );

  const summary = summarizeSessionIndexWarnings(
    [
      {
        hostId: 'tencent',
        provider: 'codex',
        message: 'host could not be reached',
      },
    ],
    [{ id: 'tencent', name: 'tencent' }],
    tNow,
  );
  assert.ok(summary);
  assert.equal(
    summary.summary,
    '无法从 tencent 加载部分会话（可能未安装对应 CLI 或连接断开）',
  );
  assert.match(summary.detail, /tencent \(Codex\): 无法连接到主机/);
  assert.doesNotMatch(summary.summary, /Some sessions could not be loaded/);
  assert.doesNotMatch(summary.detail, /host could not be reached/);
});

test('formatProviderRefreshFeedback summarizes ready and missing/unconfigured CLI results', () => {
  setLocale('zh-CN');
  const winGroup: HostProviderAuthGroup = {
    hostId: 'win',
    name: 'win',
    kind: 'local',
    providers: [
      {
        provider: 'codex',
        availability: 'available',
        version: '0.172.0',
        loginStatus: 'authenticated',
        cachedAt: 1_000,
        expiresAt: 601_000,
        stale: false,
        errorKind: null,
      },
      {
        provider: 'agy',
        availability: 'available',
        version: '1.5.25',
        loginStatus: 'authenticated',
        cachedAt: 1_000,
        expiresAt: 601_000,
        stale: false,
        errorKind: null,
      },
      {
        provider: 'claude-code',
        availability: 'available',
        version: '2.1.138',
        loginStatus: 'authenticated',
        cachedAt: 1_000,
        expiresAt: 601_000,
        stale: false,
        errorKind: null,
      },
    ],
  };
  const tencentGroup: HostProviderAuthGroup = {
    hostId: 'tencent',
    name: 'tencent',
    kind: 'ssh',
    providers: [
      {
        provider: 'codex',
        availability: 'missing',
        version: null,
        loginStatus: null,
        cachedAt: 1_000,
        expiresAt: 601_000,
        stale: false,
        errorKind: 'cli-missing',
      },
      {
        provider: 'agy',
        availability: 'unsupported',
        version: null,
        loginStatus: null,
        cachedAt: 1_000,
        expiresAt: 601_000,
        stale: false,
        errorKind: 'not-configured',
      },
      {
        provider: 'claude-code',
        availability: 'unsupported',
        version: null,
        loginStatus: null,
        cachedAt: 1_000,
        expiresAt: 601_000,
        stale: false,
        errorKind: 'not-configured',
      },
    ],
  };

  assert.equal(
    formatProviderRefreshFeedback([winGroup, tencentGroup], ['win'], tNow),
    'win 检测完成：Codex / AGY / Claude 均已就绪',
  );
  assert.equal(
    formatProviderRefreshFeedback([winGroup, tencentGroup], ['tencent'], tNow),
    'tencent 检测完成：Codex 缺失，AGY / Claude 未配置',
  );

  // Hydrated CLI probe helper produces ready status from persisted SQLite matrix group.
  const hydrated = summarizeHydratedCliProbe('win', winGroup, tNow);
  assert.equal(hydrated?.status, 'ready');
  assert.match(hydrated?.detail ?? '', /CODEX \+ AGY \+ Claude/);
});

test('returning users see Quick Resume instead of 3-step onboarding and tabs recover non-empty bucket', () => {
  setLocale('zh-CN');
  assert.equal(
    shouldShowQuickResume({ hostCount: 2, visibleSessionCount: 5, cliStatus: 'ready' }),
    true,
  );
  assert.equal(
    shouldShowQuickResume({
      hostCount: 1,
      visibleSessionCount: 0,
      cliStatus: 'unknown',
      onboardingCompleted: false,
    }),
    false,
  );

  const resumeHtml = renderToStaticMarkup(
    createElement(WorkspaceOnboardingCard, {
      scopeHostName: '全部 Host',
      hostCount: 2,
      visibleSessionCount: 4,
      cliProbe: { status: 'ready', detail: 'CODEX + AGY + Claude 已在 win 上就绪' },
      recentSessions: [
        {
          hostId: 'win',
          hostName: 'win',
          session: {
            id: 's-1',
            title: '修复登录态水合',
            status: 'idle',
            updatedAt: Date.now() - 3_000,
          },
        },
        {
          hostId: 'win',
          hostName: 'win',
          session: {
            id: 's-2',
            title: '<chat-history-summary>truncated compaction',
            cwd: 'C:\\Projects\\sovrel-app',
            status: 'idle',
            updatedAt: Date.now() - 60_000,
          },
        },
      ],
      onCheckCli: () => undefined,
      onAddHost: () => undefined,
      onNewSession: () => undefined,
    }),
  );
  assert.match(resumeHtml, /data-testid="workspace-quick-resume"/);
  assert.match(resumeHtml, /快速继续/);
  assert.match(resumeHtml, /修复登录态水合/);
  assert.match(resumeHtml, /sovrel-app · /);
  assert.doesNotMatch(resumeHtml, /chat-history-summary/i);
  assert.match(resumeHtml, /workbench-resume__item-host/);
  assert.doesNotMatch(resumeHtml, /class="chip"/);
  assert.doesNotMatch(resumeHtml, /尚未检查/);

  // parseWorkspaceTabsStore restores a non-empty bucket when activeWorkspaceKey is null.
  const tab = makeAgentTab('win', 's-1', 2000)!;
  const serialized = serializeWorkspaceTabsStore(
    {
      activeWorkspaceKey: null,
      buckets: {
        'win::/proj': { tabs: [tab], activeId: tab.id, closed: [] },
      },
    },
    'u-1',
  );
  const restored = parseWorkspaceTabsStore(serialized, 'u-1');
  assert.equal(restored.activeWorkspaceKey, 'win::/proj');
  assert.equal(restored.buckets['win::/proj']?.tabs.length, 1);
});

test('HostsPanel collapses empty Agent daemon section with plain-language copy and renders CLI feedback', () => {
  setLocale('zh-CN');
  const snapshot = {
    user: { id: 'u1', username: 'admin', role: 'admin' },
    hosts: [],
    displayHosts: [],
    hostCounts: { total: 0, online: 0, degraded: 0, attention: 0, disabled: 0 },
    logicalProjects: [],
    telemetry: {},
    probes: {},
    samplingResources: false,
    probeBusyId: null,
    busy: false,
    providerAuth: {
      generatedAt: Date.now(),
      groups: [
        {
          hostId: 'win',
          name: 'win',
          kind: 'local',
          providers: [
            {
              provider: 'codex',
              availability: 'available',
              version: '0.172.0',
              loginStatus: 'authenticated',
              cachedAt: Date.now(),
              expiresAt: Date.now() + 600_000,
              stale: false,
              errorKind: null,
            },
          ],
        },
      ],
    },
    providerAuthBusy: true,
    providerAuthBusyTarget: 'win',
    providerAuthFeedback: 'win 检测完成：Codex 均已就绪',
    providerAuthError: '',
    agents: [],
    agentName: '',
    agentToken: null,
    copied: false,
    revokeAgentFor: null,
  } as unknown as SettingsPanelSnapshot;

  const noop = () => undefined;
  const actions = new Proxy({}, { get: () => noop }) as unknown as SettingsPanelActions;

  const html = renderToStaticMarkup(createElement(HostsPanel, { snapshot, actions }));
  assert.match(html, /data-agents-collapsed="true"/);
  assert.match(html, /远程接入守护进程（可选）/);
  assert.match(html, /仅内网反向接入需要，本机\/SSH 可忽略/);
  assert.match(html, /data-testid="provider-auth-feedback"/);
  assert.match(html, /win 检测完成：Codex 均已就绪/);
  assert.match(html, /检测中…/);
});
