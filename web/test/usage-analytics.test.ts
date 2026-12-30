import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '../src/i18n/store';
import {
  api,
  configureHubClient,
  createHubClient,
  type Host,
  type UsageHostsResponse,
  type UsageOverviewResponse,
  type UsageSessionDetailResponse,
  type UsageSessionsResponse,
  type UsageSettingsResponse,
  type UsageSyncResponse,
} from '../src/lib/api';
import { TranscriptStore } from '../src/lib/transcriptStore';

setLocale('en-US');
Object.assign(globalThis, { React });

const {
  BUILT_IN_ACTIVITIES,
  BUILT_IN_ACTIVITY_IDS,
  createActivityRegistry,
  isBuiltInActivityId,
} = await import('../src/views/shell/activityRegistry');
const { ActivityBar, formatActivityShortcut, resolveActivityShortcutIndex } =
  await import('../src/views/shell/ActivityBar');
const { QuotaRemainingBar } = await import(
  '../src/views/usage/QuotaRemainingBar'
);
const { UsageAnalyticsView } = await import(
  '../src/views/usage/UsageAnalyticsView'
);
const { AgentSpeedPanel } = await import(
  '../src/views/usage/AgentSpeedPanel'
);
const { SessionUsageInspectorCard } = await import(
  '../src/components/SessionUsageInspectorCard'
);
const { ArtifactPanel } = await import('../src/components/ArtifactPanel');
const { AgentSpeedPill } = await import('../src/components/AgentSpeedPill');
const {
  publishSharedSpeedSnapshot,
  resetSharedSpeedStreamForTest,
  setSpeedStreamConnectorForTest,
  subscribeSharedSpeedStream,
} = await import('../src/lib/usageSpeedStream');
const { GlobalTopBar } = await import('../src/views/shell/GlobalTopBar');
const { StatusWidgetsGrid } = await import(
  '../src/views/shell/extensions/StatusWidgetsGrid'
);

const here = path.dirname(fileURLToPath(import.meta.url));
const NOW = Date.UTC(2026, 11, 5, 12, 0, 0);

const sampleHost: Host = {
  id: 'host-local',
  name: 'Local Workstation',
  kind: 'local',
  enabled: true,
  status: 'online',
  lastSeenAt: NOW - 30_000,
  error: null,
  serverVersion: '0.1.55',
};

const sampleOverview: UsageOverviewResponse = {
  range: '7d',
  generatedAt: NOW,
  totals: {
    sessionsCount: 14,
    turnCount: 82,
    inputTokens: 1_250_000,
    cachedInputTokens: 750_000,
    cacheWriteTokens: 50_000,
    outputTokens: 180_000,
    reasoningTokens: 45_000,
    totalTokens: 1_480_000,
    cacheHitRate: 0.6,
    nativeCostUsd: 1.45,
    estimatedCostUsd: 8.75,
    totalKnownCostUsd: 10.2,
    unpricedTokens: 120_000,
    unpricedSessions: 2,
  },
  daily: [
    {
      dayUtc: '2026-12-03',
      sessionsCount: 4,
      turnCount: 20,
      inputTokens: 300_000,
      cachedInputTokens: 150_000,
      cacheWriteTokens: 10_000,
      outputTokens: 50_000,
      reasoningTokens: 10_000,
      totalTokens: 360_000,
      nativeCostUsd: 0.45,
      estimatedCostUsd: 2.25,
      totalKnownCostUsd: 2.7,
    },
    {
      dayUtc: '2026-12-05',
      sessionsCount: 10,
      turnCount: 62,
      inputTokens: 950_000,
      cachedInputTokens: 600_000,
      cacheWriteTokens: 40_000,
      outputTokens: 130_000,
      reasoningTokens: 35_000,
      totalTokens: 1_120_000,
      nativeCostUsd: 1.0,
      estimatedCostUsd: 6.5,
      totalKnownCostUsd: 7.5,
    },
  ],
  byModel: [
    {
      model: 'gpt-5-codex',
      provider: 'codex',
      sessionsCount: 8,
      totalTokens: 920_000,
      inputTokens: 800_000,
      cachedInputTokens: 520_000,
      cacheWriteTokens: 0,
      outputTokens: 120_000,
      reasoningTokens: 35_000,
      cacheHitRate: 0.65,
      nativeCostUsd: 0,
      estimatedCostUsd: 5.5,
      totalKnownCostUsd: 5.5,
      costSource: 'estimated',
    },
    {
      model: 'claude-sonnet-4-5',
      provider: 'claude-code',
      sessionsCount: 4,
      totalTokens: 440_000,
      inputTokens: 350_000,
      cachedInputTokens: 230_000,
      cacheWriteTokens: 50_000,
      outputTokens: 40_000,
      reasoningTokens: 0,
      cacheHitRate: 0.52,
      nativeCostUsd: 0,
      estimatedCostUsd: 3.25,
      totalKnownCostUsd: 3.25,
      costSource: 'estimated',
    },
    {
      model: 'custom-unlisted-model',
      provider: 'agy',
      sessionsCount: 2,
      totalTokens: 120_000,
      inputTokens: 100_000,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 20_000,
      reasoningTokens: 10_000,
      cacheHitRate: 0,
      nativeCostUsd: 0,
      estimatedCostUsd: 0,
      totalKnownCostUsd: 0,
      costSource: 'unpriced',
    },
  ],
  byProvider: [
    {
      provider: 'codex',
      billingMode: 'subscription',
      sessionsCount: 8,
      totalTokens: 920_000,
      cacheHitRate: 0.65,
      nativeCostUsd: 0,
      estimatedCostUsd: 5.5,
      totalKnownCostUsd: 5.5,
      unpricedTokens: 0,
      unpricedSessions: 0,
    },
    {
      provider: 'claude-code',
      billingMode: 'api',
      sessionsCount: 4,
      totalTokens: 440_000,
      cacheHitRate: 0.52,
      nativeCostUsd: 0,
      estimatedCostUsd: 3.25,
      totalKnownCostUsd: 3.25,
      unpricedTokens: 0,
      unpricedSessions: 0,
    },
  ],
  byCost: {
    nativeUsd: 1.45,
    estimatedApiUsd: 3.25,
    estimatedSubscriptionUsd: 5.5,
    totalKnownUsd: 10.2,
    unpricedTokens: 120_000,
    unpricedSessions: 2,
  },
  quotas: [
    {
      source: 'native-rate-limit',
      hostId: 'host-local',
      hostName: 'Local Workstation',
      provider: 'codex',
      limitId: 'codex',
      limitName: 'Codex Pro',
      planType: 'pro',
      primary: {
        usedPercent: 32,
        remainingPercent: 68,
        windowMinutes: 300,
        resetsAt: NOW + 2 * 3600_000 + 15 * 60_000,
      },
      secondary: {
        usedPercent: 86,
        remainingPercent: 14,
        windowMinutes: 10080,
        resetsAt: NOW + 3 * 86400_000,
      },
      credits: {
        hasCredits: true,
        unlimited: false,
        balance: 42.5,
      },
      spendControlReached: false,
      sampledAt: NOW - 120_000,
    },
  ],
  budgets: [
    {
      source: 'user-budget',
      scope: 'global',
      monthUtc: '2026-12',
      billingMode: 'mixed',
      monthlyUsdLimit: 50,
      monthlyTokenLimit: 10_000_000,
      warnThresholdPercent: 80,
      usedUsd: 42.5,
      remainingUsd: 7.5,
      usdUsedPercent: 85,
      usedTokens: 4_500_000,
      remainingTokens: 5_500_000,
      tokenUsedPercent: 45,
      status: 'warn',
    },
    {
      source: 'user-budget',
      scope: 'claude-code',
      monthUtc: '2026-12',
      billingMode: 'api',
      monthlyUsdLimit: 20,
      monthlyTokenLimit: null,
      warnThresholdPercent: 80,
      usedUsd: 22.4,
      remainingUsd: -2.4,
      usdUsedPercent: 112,
      usedTokens: 1_200_000,
      remainingTokens: null,
      tokenUsedPercent: null,
      status: 'exceeded',
    },
    {
      source: 'user-budget',
      scope: 'agy',
      monthUtc: '2026-12',
      billingMode: 'api',
      monthlyUsdLimit: null,
      monthlyTokenLimit: null,
      warnThresholdPercent: 80,
      usedUsd: 1.45,
      remainingUsd: null,
      usdUsedPercent: null,
      usedTokens: 120_000,
      remainingTokens: null,
      tokenUsedPercent: null,
      status: 'unconfigured',
    },
  ],
  syncMeta: {
    lastSyncedAt: NOW - 60_000,
    hostsSynced: 2,
    hostsTotal: 2,
    stale: false,
  },
};

const sampleHosts: UsageHostsResponse = {
  range: '7d',
  hosts: [
    {
      hostId: 'host-local',
      hostName: 'Local Workstation',
      hostKind: 'local',
      enabled: true,
      providers: ['codex', 'claude-code'],
      sessionsCount: 10,
      turnCount: 60,
      inputTokens: 900_000,
      cachedInputTokens: 550_000,
      cacheWriteTokens: 40_000,
      outputTokens: 120_000,
      reasoningTokens: 30_000,
      totalTokens: 1_060_000,
      cacheHitRate: 0.61,
      nativeCostUsd: 0,
      estimatedCostUsd: 7.25,
      totalKnownCostUsd: 7.25,
      unpricedSessions: 0,
      lastActivityAt: NOW - 180_000,
      lastSyncedAt: NOW - 60_000,
    },
    {
      hostId: 'host-ssh-gpu',
      hostName: 'GPU Cluster SSH',
      hostKind: 'ssh',
      enabled: true,
      providers: ['agy'],
      sessionsCount: 4,
      turnCount: 22,
      inputTokens: 350_000,
      cachedInputTokens: 200_000,
      cacheWriteTokens: 10_000,
      outputTokens: 60_000,
      reasoningTokens: 15_000,
      totalTokens: 420_000,
      cacheHitRate: 0.57,
      nativeCostUsd: 1.45,
      estimatedCostUsd: 1.5,
      totalKnownCostUsd: 2.95,
      unpricedSessions: 2,
      lastActivityAt: NOW - 300_000,
      lastSyncedAt: NOW - 60_000,
    },
  ],
};

const sampleSessions: UsageSessionsResponse = {
  range: '7d',
  total: 2,
  sessions: [
    {
      hostId: 'host-local',
      hostName: 'Local Workstation',
      provider: 'codex',
      sessionId: 'sess-codex-1',
      title: 'Implement Wave 8 Usage UI',
      workspaceLabel: 'ai-agent-workspace',
      model: 'gpt-5-codex',
      turnCount: 18,
      inputTokens: 420_000,
      cachedInputTokens: 280_000,
      cacheWriteTokens: 0,
      outputTokens: 54_000,
      reasoningTokens: 12_000,
      totalTokens: 474_000,
      cacheHitRate: 0.667,
      nativeCostUsd: null,
      estimatedCostUsd: 2.15,
      displayCostUsd: 2.15,
      costSource: 'estimated',
      billingMode: 'subscription',
      startedAt: NOW - 3_600_000,
      lastActivityAt: NOW - 120_000,
      durationMs: 3_480_000,
      syncedAt: NOW - 60_000,
    },
    {
      hostId: 'host-ssh-gpu',
      hostName: 'GPU Cluster SSH',
      provider: 'agy',
      sessionId: 'sess-agy-2',
      title: 'Benchmark model',
      workspaceLabel: 'bench-lab',
      model: 'custom-unlisted-model',
      turnCount: 6,
      inputTokens: 80_000,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 12_000,
      reasoningTokens: 4_000,
      totalTokens: 92_000,
      cacheHitRate: 0,
      nativeCostUsd: null,
      estimatedCostUsd: null,
      displayCostUsd: null,
      costSource: 'unpriced',
      billingMode: 'api',
      startedAt: NOW - 7_200_000,
      lastActivityAt: NOW - 300_000,
      durationMs: 6_900_000,
      syncedAt: NOW - 60_000,
    },
  ],
};

const sampleDetail: UsageSessionDetailResponse = {
  session: sampleSessions.sessions[0],
  contextWindow: {
    used: 128_000,
    peakUsed: 152_000,
    size: 200_000,
  },
  pricingApplied: {
    matchedRule: 'gpt-5-codex',
    source: 'builtin',
    price: {
      inputPer1M: 1.25,
      cachedInputPer1M: 0.125,
      cacheWritePer1M: 0,
      outputPer1M: 10,
    },
  },
  sampledAt: NOW - 30_000,
};

const sampleSettings: UsageSettingsResponse = {
  settings: {
    pricingOverrides: {
      'custom-model': {
        inputPer1M: 2,
        cachedInputPer1M: 0.5,
        cacheWritePer1M: 2.5,
        outputPer1M: 8,
      },
    },
    providerModes: {
      codex: 'subscription',
      'claude-code': 'api',
    },
    budgets: {
      global: {
        monthlyUsdLimit: 50,
        monthlyTokenLimit: 10_000_000,
        warnThresholdPercent: 80,
      },
      byProvider: {},
    },
    remotePricingUrl: null,
    modelAliases: {
      'gpt-6.2-astra': 'gpt-5.2',
    },
  },
  defaultPricing: [
    {
      model: 'gpt-5-codex',
      provider: 'codex',
      price: {
        inputPer1M: 1.25,
        cachedInputPer1M: 0.125,
        cacheWritePer1M: 0,
        outputPer1M: 10,
      },
    },
  ],
  remotePricing: {
    sourceUrl: 'https://raw.githubusercontent.com/Wei-Shaw/model-price-repo/main/model_prices_and_context_window.json',
    defaultUrl: 'https://raw.githubusercontent.com/Wei-Shaw/model-price-repo/main/model_prices_and_context_window.json',
    fetchedAt: NOW - 60_000,
    modelCount: 420,
    lastError: null,
  },
  unpricedModels: ['custom-unlisted-model'],
  updatedAt: NOW - 10_000,
};

const sampleSync: UsageSyncResponse = {
  syncedHosts: 2,
  updatedSessions: 5,
  skippedUnchanged: 11,
  syncedAt: NOW,
  warnings: [
    {
      hostId: 'host-offline',
      hostName: 'Lab Box',
      code: 'host_unreachable',
      message: 'Host timed out after 30s',
    },
  ],
};

test('usage API client sends exact ADR 0028 paths, query params, and HTTP methods', async () => {
  const calls: Array<{ url: string; method: string; body?: string }> = [];
  configureHubClient(
    createHubClient({
      baseUrl: '/api',
      fetcher: (async (input: RequestInfo | URL, init?: RequestInit) => {
        calls.push({
          url: String(input),
          method: (init?.method ?? 'GET').toUpperCase(),
          body: typeof init?.body === 'string' ? init.body : undefined,
        });
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof fetch,
    }),
  );

  await api.usageOverview({ range: '30d', hostId: 'h1', provider: 'codex', model: 'gpt-5-codex' });
  await api.usageHosts({ range: 'today' });
  await api.usageSessions({
    range: '7d',
    hostId: 'h1',
    provider: 'claude-code',
    q: 'refactor',
    sort: 'cost',
    sortDir: 'asc',
    limit: 25,
    offset: 50,
  });
  await api.usageSessionDetail('host/1', 'sess 2');
  await api.usageSync({ hostIds: ['h1'] });
  await api.usageSettings();
  await api.updateUsageSettings(sampleSettings.settings);
  await api.refreshUsagePricing({ url: 'https://prices.example.com/list.json' });

  assert.equal(
    calls[0]?.url,
    '/api/usage/overview?range=30d&hostId=h1&provider=codex&model=gpt-5-codex',
  );
  assert.equal(calls[0]?.method, 'GET');
  assert.equal(calls[1]?.url, '/api/usage/hosts?range=today');
  assert.equal(
    calls[2]?.url,
    '/api/usage/sessions?range=7d&hostId=h1&provider=claude-code&q=refactor&sort=cost&sortDir=asc&limit=25&offset=50',
  );
  assert.equal(calls[3]?.url, '/api/usage/session/host%2F1/sess%202');
  assert.equal(calls[4]?.url, '/api/usage/sync');
  assert.equal(calls[4]?.method, 'POST');
  assert.equal(calls[4]?.body, JSON.stringify({ hostIds: ['h1'] }));
  assert.equal(calls[5]?.url, '/api/usage/settings');
  assert.equal(calls[5]?.method, 'GET');
  assert.equal(calls[6]?.url, '/api/usage/settings');
  assert.equal(calls[6]?.method, 'PUT');
  assert.equal(calls[6]?.body, JSON.stringify(sampleSettings.settings));
  assert.equal(calls[7]?.url, '/api/usage/pricing/refresh');
  assert.equal(calls[7]?.method, 'POST');
  assert.equal(calls[7]?.body, JSON.stringify({ url: 'https://prices.example.com/list.json' }));
});

test('ActivityRegistry registers built-in usage domain with Alt+8 shortcut after default pinned domains', () => {
  setLocale('en-US');
  assert.deepEqual([...BUILT_IN_ACTIVITY_IDS], [
    'sessions',
    'workspaces',
    'plan',
    'orchestrate',
    'nodes',
    'extensions',
    'usage',
    'schedules',
    'recap',
    'image-studio',
    'models',
  ]);
  assert.equal(isBuiltInActivityId('usage'), true);

  const registry = createActivityRegistry();
  const usageEntry = registry.get('usage');
  assert.ok(usageEntry);
  assert.equal(usageEntry.builtIn, true);
  assert.equal(usageEntry.order, 50);
  assert.equal(registry.unregister('usage'), false);

  assert.equal(formatActivityShortcut(7), 'Alt+8');
  assert.equal(
    resolveActivityShortcutIndex({ key: '8', altKey: true }, BUILT_IN_ACTIVITIES.length),
    7,
  );

  const barHtml = renderToStaticMarkup(
    createElement(ActivityBar, {
      activities: BUILT_IN_ACTIVITIES,
      activeActivity: 'usage',
      onSelectActivity: () => {},
      attentionCount: 0,
      inboxLabel: 'Approval inbox',
      onOpenInbox: () => {},
      onOpenSettings: () => {},
    }),
  );
  assert.match(
    barHtml,
    /data-activity-id="usage"[^>]*data-activity-transient="true"[^>]*data-shortcut="Alt\+8"[^>]*aria-current="page"/,
  );
  assert.match(barHtml, /aria-keyshortcuts="Alt\+8"/);
});

test('QuotaRemainingBar distinguishes native-rate-limit vs user-budget with warn/exceeded/unconfigured states', () => {
  setLocale('en-US');
  const html = renderToStaticMarkup(
    createElement(QuotaRemainingBar, {
      quotas: sampleOverview.quotas,
      budgets: sampleOverview.budgets,
      onOpenSettings: () => {},
      now: NOW,
    }),
  );

  assert.match(html, /data-quota-source="native-rate-limit"/);
  assert.match(html, /Native rate limit/);
  assert.match(html, /Plan: pro/);
  assert.match(html, /5h window/);
  assert.match(html, /68% left/);
  assert.match(html, /7d window/);
  assert.match(html, /14% left/);
  assert.match(html, /Resets in 2h 15m/);
  assert.match(html, /Credits balance: \$42\.50/);

  assert.match(html, /data-quota-source="user-budget"/);
  assert.match(html, /data-budget-scope="global"[^>]*data-budget-status="warn"/);
  assert.match(html, /Warning/);
  assert.match(html, /data-budget-scope="claude-code"[^>]*data-budget-status="exceeded"/);
  assert.match(html, /Exceeded/);
  assert.match(html, /data-budget-scope="agy"[^>]*data-budget-status="unconfigured"/);
  assert.match(html, /Configure budget/);
});

test('UsageAnalyticsView renders KPIs, honest pricing, charts, host/session drilldown, sync warnings, and settings', () => {
  setLocale('en-US');
  const overviewWithWave10: UsageOverviewResponse = {
    ...sampleOverview,
    timezone: { offsetMinutes: 480, tzName: 'Asia/Shanghai' },
    totals: { ...sampleOverview.totals, avgRpm: 1.45, avgTpm: 14_800 },
    daily: sampleOverview.daily.map((d) => ({
      ...d,
      day: d.dayUtc,
      byModel: [
        { model: 'gpt-5-codex', provider: 'codex', tokens: Math.round(d.totalTokens * 0.6), costUsd: d.estimatedCostUsd },
        { model: 'claude-sonnet-4-5', provider: 'claude-code', tokens: Math.round(d.totalTokens * 0.4), costUsd: d.nativeCostUsd },
      ],
    })),
  };
  const sessionsWithMultiModel: UsageSessionsResponse = {
    ...sampleSessions,
    sessions: [
      { ...sampleSessions.sessions[0]!, models: ['gpt-5-codex', 'gpt-5-mini'] },
      sampleSessions.sessions[1]!,
    ],
  };

  const html = renderToStaticMarkup(
    createElement(UsageAnalyticsView, {
      hosts: [sampleHost],
      onOpenSession: () => {},
      initialOverview: overviewWithWave10,
      initialHosts: sampleHosts,
      initialSessions: sessionsWithMultiModel,
      initialSettings: sampleSettings,
      initialSyncResult: sampleSync,
      initialSettingsOpen: true,
      autoLoad: false,
    }),
  );

  assert.match(html, /data-testid="usage-analytics-view"/);
  assert.match(html, /data-usage-range="today"/);
  assert.match(html, /data-usage-range="7d"/);
  assert.match(html, /data-usage-range="30d"/);
  assert.match(html, /data-usage-range="all"/);

  // Honest cost breakdown + unpriced alert
  assert.match(html, /\$10\.20/);
  assert.match(html, /Native \$1\.45/);
  assert.match(html, /API est\. \$3\.25/);
  assert.match(html, /Estimated API-equivalent \(sub\) \$5\.50/);
  assert.match(html, /data-testid="usage-unpriced-warn"/);
  assert.match(html, /2 unpriced session\(s\)/);

  // Sync result & sanitized warnings
  assert.match(html, /data-testid="usage-sync-result"/);
  assert.match(html, /data-testid="usage-sync-warnings"/);
  assert.match(html, /Lab Box/);

  // Charts, host drilldown, session detail table, settings panel
  assert.match(html, /data-testid="usage-charts-section"/);
  assert.match(html, /data-usage-host-row="host-local"/);
  assert.match(html, /data-usage-host-row="host-ssh-gpu"/);
  assert.match(html, /data-usage-session-row="sess-codex-1"/);
  assert.match(html, /Implement Wave 8 Usage UI/);
  assert.match(html, /API-equivalent/);
  assert.match(html, /data-open-usage-session="sess-codex-1"/);
  assert.match(html, /data-usage-session-row="sess-agy-2"/);
  assert.match(html, /Unpriced/);
  assert.match(html, /58m 00s/);
  assert.match(html, /1h 55m/);
  for (const col of ['title', 'host', 'model', 'turns', 'duration', 'tokens', 'cacheHit', 'cost', 'recent']) {
    assert.match(html, new RegExp(`data-usage-sort-col="${col}"`));
  }
  assert.match(html, /aria-sort="descending"/);
  assert.match(html, /data-testid="usage-settings-panel"/);
  assert.match(html, /data-testid="usage-remote-pricing-card"/);
  assert.match(html, /data-testid="usage-pricing-refresh-btn"/);
  assert.match(html, /420 models loaded/);
  assert.match(html, /data-testid="usage-unpriced-quick-actions"/);
  assert.match(html, /data-unpriced-model="custom-unlisted-model"/);
  assert.match(html, /data-testid="usage-model-aliases-section"/);
  assert.match(html, /gpt-6\.2-astra/);
  assert.match(html, /custom-model/);

  // Wave 10A: 7 KPI cards, stacked chart + Bar/Area toggle + local timezone, multi-model badge, quick unpriced actions
  for (const kpi of ['sessions', 'cost', 'tokens', 'cache-read', 'cache-write', 'avg-rpm', 'avg-tpm']) {
    assert.match(html, new RegExp(`data-kpi="${kpi}"`));
  }
  assert.match(html, /data-testid="usage-stacked-chart"/);
  assert.match(html, /data-chart-mode-btn="bar"/);
  assert.match(html, /data-chart-mode-btn="area"/);
  assert.match(html, /viewBox="0 0 1120 300"/);
  assert.match(html, /data-bar-ratio="0\.72"/);
  assert.match(html, /Asia\/Shanghai/);
  assert.match(html, /data-testid="usage-chart-legend"/);
  assert.match(html, /data-usage-models-count="2"/);
  assert.match(html, /\+1/);
  assert.match(html, /data-unpriced-card-model="custom-unlisted-model"/);
  assert.match(html, /usage-provider-badge--codex/);
  assert.match(html, /usage-provider-badge--agy/);
  assert.match(html, /data-testid="agent-speed-panel"/);
});

test('AgentSpeedPanel renders standby mode clearly and live concurrency/TPS/waveform across hosts including AGY', () => {
  setLocale('zh-CN');
  const standbyHtml = renderToStaticMarkup(
    createElement(AgentSpeedPanel, {
      autoLoad: false,
      initialSpeed: null,
    }),
  );
  assert.match(standbyHtml, /data-testid="agent-speed-panel"[^>]*data-speed-active="false"/);
  assert.match(standbyHtml, /0 并发 · 待命/);
  assert.match(standbyHtml, /data-testid="agent-speed-panel-sparkline"/);
  assert.match(standbyHtml, /data-testid="agent-speed-panel-standby"/);

  setLocale('en-US');
  const activeHtml = renderToStaticMarkup(
    createElement(AgentSpeedPanel, {
      autoLoad: false,
      initialSpeed: {
        generatedAt: NOW,
        activeConcurrency: 3,
        currentTps: 68.4,
        peakTps60s: 112.0,
        avgTps60s: 44.2,
        outputTokens60s: 3_600,
        totalTokens60s: 9_200,
        slowdownDetected: false,
        slowdownReason: null,
        sparkline: Array.from({ length: 12 }, (_, i) => ({
          ts: NOW - (12 - i) * 5_000,
          tps: (i + 1) * 8,
          tokens: (i + 1) * 40,
          concurrency: i >= 9 ? 3 : 1,
        })),
        byHost: [
          {
            hostId: 'host-local',
            hostName: 'Local Workstation',
            activeConcurrency: 3,
            currentTps: 68.4,
            outputTokens60s: 3_600,
            totalTokens60s: 9_200,
            providers: ['codex', 'agy'],
          },
        ],
        activeSessions: [
          {
            hostId: 'host-local',
            hostName: 'Local Workstation',
            provider: 'agy',
            sessionId: 'agy:757e22f4-e4f3-4f0c-a014-5240b9faec48',
            model: 'gemini-4-neon-high',
            active: true,
            currentTps: 41.2,
            outputTokens60s: 2_100,
            totalTokens60s: 5_000,
            lastEventAt: NOW - 500,
          },
        ],
      },
    }),
  );
  assert.match(activeHtml, /data-testid="agent-speed-panel"[^>]*data-speed-active="true"/);
  assert.match(activeHtml, /3 active · 68\.4 tok\/s/);
  assert.match(activeHtml, /112 tok\/s/);
  assert.match(activeHtml, /gemini-4-neon-high/);
  assert.match(activeHtml, /usage-provider-badge--agy/);
});

test('AgentSpeedPill renders idle/active TPS, slowdown badge, sparkline, host breakdown, and mounts in WorkspaceHeader', async () => {
  setLocale('en-US');
  const calls: string[] = [];
  configureHubClient(
    createHubClient({
      baseUrl: '/api',
      fetcher: (async (input: RequestInfo | URL) => {
        calls.push(String(input));
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof fetch,
    }),
  );
  await api.usageSpeed();
  await api.usageOverview({ range: '7d', tzOffsetMinutes: 480, tzName: 'Asia/Shanghai' });
  assert.equal(calls[0], '/api/usage/speed');
  assert.equal(calls[1], '/api/usage/overview?range=7d&tzOffsetMinutes=480&tzName=Asia%2FShanghai');

  const activeHtml = renderToStaticMarkup(
    createElement(AgentSpeedPill, {
      autoLoad: false,
      initialOpen: true,
      initialSpeed: {
        generatedAt: NOW,
        activeConcurrency: 2,
        currentTps: 42.5,
        peakTps60s: 120,
        avgTps60s: 35,
        outputTokens60s: 2_100,
        totalTokens60s: 4_800,
        slowdownDetected: true,
        slowdownReason: 'throughput_drop',
        sparkline: Array.from({ length: 12 }, (_, i) => ({
          ts: NOW - (12 - i) * 5_000,
          tps: i === 11 ? 42.5 : i * 10,
          tokens: i * 50,
          concurrency: i >= 10 ? 2 : 1,
        })),
        byHost: [
          {
            hostId: 'host-local',
            hostName: 'Local Workstation',
            activeConcurrency: 2,
            currentTps: 42.5,
            outputTokens60s: 2_100,
            totalTokens60s: 4_800,
            providers: ['codex', 'agy'],
          },
        ],
        activeSessions: [
          {
            hostId: 'host-local',
            hostName: 'Local Workstation',
            provider: 'codex',
            sessionId: 'sess-live-1',
            model: 'gpt-5.2',
            active: true,
            currentTps: 30.2,
            outputTokens60s: 1_500,
            totalTokens60s: 3_200,
            lastEventAt: NOW - 1_000,
          },
        ],
      },
    }),
  );
  assert.match(activeHtml, /data-testid="agent-speed-pill"[^>]*data-speed-active="true"/);
  assert.match(activeHtml, /2 active · 42\.5 tok\/s/);
  assert.match(activeHtml, /data-testid="agent-speed-popover"/);
  assert.match(activeHtml, /data-speed-slowdown="false"/);
  assert.doesNotMatch(activeHtml, /data-testid="agent-speed-slowdown"/);
  assert.match(activeHtml, /Local Workstation/);
  assert.match(activeHtml, /gpt-5\.2/);

  const headerHtml = renderToStaticMarkup(
    createElement(GlobalTopBar, {
      domainLabel: 'Sessions',
      contextLabel: 'ai-agent-workspace',
      onOpenCommandPalette: () => {},
    }),
  );
  assert.match(headerHtml, /data-testid="agent-speed-pill"/);
});

test('SessionUsageInspectorCard renders 6-field breakdown, honest cost badge, and integrates into ArtifactPanel', () => {
  setLocale('en-US');
  const cardHtml = renderToStaticMarkup(
    createElement(SessionUsageInspectorCard, {
      hostId: 'host-local',
      sessionId: 'sess-codex-1',
      initialDetail: sampleDetail,
      onOpenUsage: () => {},
      autoLoad: false,
    }),
  );

  assert.match(cardHtml, /data-testid="session-usage-inspector"/);
  assert.match(cardHtml, /data-cost-source="estimated"/);
  assert.match(cardHtml, /474K/);
  assert.match(cardHtml, /66\.7%/);
  assert.match(cardHtml, /\$2\.15/);
  assert.match(cardHtml, /Built-in: gpt-5-codex/);
  assert.match(cardHtml, /128K \/ 200K/);
  assert.match(cardHtml, /Open Usage Analytics/);

  const unpricedHtml = renderToStaticMarkup(
    createElement(SessionUsageInspectorCard, {
      hostId: 'host-ssh-gpu',
      sessionId: 'sess-agy-2',
      initialDetail: {
        session: sampleSessions.sessions[1],
        contextWindow: null,
        pricingApplied: {
          matchedRule: null,
          source: 'none',
          price: null,
        },
        sampledAt: NOW,
      },
      autoLoad: false,
    }),
  );
  assert.match(unpricedHtml, /data-cost-source="unpriced"/);
  assert.match(unpricedHtml, /Unpriced \(no fabricated fallback rate\)/);

  const store = new TranscriptStore();
  const panelHtml = renderToStaticMarkup(
    createElement(ArtifactPanel, {
      session: {
        id: 'sess-codex-1',
        title: 'Implement Wave 8 Usage UI',
        cwd: '/srv/ai-agent-workspace',
        nativeProjectId: null,
        projectId: null,
        source: null,
        updatedAt: NOW,
        createdAt: NOW,
        status: 'idle',
        model: 'gpt-5-codex',
        reasoningEffort: null,
        preview: null,
        liveOwner: 'none',
        ownership: 'local',
      },
      structure: [],
      store,
      approvals: [],
      approvalBusyId: null,
      onApprovalDecision: () => {},
      onClose: () => {},
      hostId: 'host-local',
      preview: null,
      onClearPreview: () => {},
      onOpenMedia: () => {},
    }),
  );
  assert.match(panelHtml, /data-testid="session-usage-inspector"/);
});

test('StatusWidgetsGrid renders read-only usage-summary widget with 7d tokens, API-equivalent cost, and quota alert tone', () => {
  setLocale('en-US');
  const html = renderToStaticMarkup(
    createElement(StatusWidgetsGrid, {
      widgets: [
        {
          id: 'usage-7d',
          title: 'Weekly Usage',
          source: 'usage-summary',
          subtitle: 'Cross-host',
          pluginId: 'usage-pack',
          pluginName: 'Usage Pack',
          entrySlot: 'extensions',
        },
      ],
      initialProjection: {
        usageOverview: sampleOverview,
      },
      autoLoad: false,
    }),
  );

  assert.match(html, /data-widget-source="usage-summary"/);
  assert.match(html, /1\.48M tokens \(7d\)/);
  assert.match(html, /Known cost \$10\.20 \(incl\. API-equiv\.\)/);
  assert.match(html, /Quota exceeded/);
  assert.match(html, /canvas-chip--danger/);
  assert.equal(/<form\b|<input\b|<textarea\b/i.test(html), false);
});

test('ActivityCanvasHost lazy-loads UsageAnalyticsView and usage CSS/files satisfy hygiene and line budgets', () => {
  const webSrc = path.resolve(here, '../src');
  const hostSource = fs.readFileSync(
    path.join(webSrc, 'views/shell/ActivityCanvasHost.tsx'),
    'utf8',
  );
  assert.match(hostSource, /import\(['"]\.\.\/usage\/UsageAnalyticsView['"]\)/);
  assert.doesNotMatch(
    hostSource,
    /^import\s+.*UsageAnalyticsView/m,
    'UsageAnalyticsView must never be statically imported into ActivityCanvasHost',
  );

  const themeCss = fs.readFileSync(path.join(webSrc, 'styles/theme.css'), 'utf8');
  const usageCss = fs.readFileSync(
    path.join(webSrc, 'styles/components/38-usage-analytics.css'),
    'utf8',
  );
  const withoutComments = usageCss.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal(
    /#[0-9a-fA-F]{3,8}\b/.test(withoutComments),
    false,
    '38-usage-analytics.css must contain zero hex literals',
  );
  assert.equal(
    /\b(?:rgb|rgba|hsl|hsla)\s*\(/i.test(withoutComments),
    false,
    '38-usage-analytics.css must contain zero rgb/hsl literals',
  );
  const definedVars = new Set(
    Array.from(themeCss.matchAll(/(--[a-z0-9-]+)\s*:/gi), (m) => m[1]),
  );
  const usedVars = Array.from(
    withoutComments.matchAll(/var\(\s*(--[a-z0-9-]+)/gi),
    (m) => m[1],
  );
  assert.ok(usedVars.length > 0);
  const undefinedVars = usedVars.filter((name) => !definedVars.has(name));
  assert.deepEqual(
    undefinedVars,
    [],
    `38-usage-analytics.css referenced undefined theme vars: ${undefinedVars.join(', ')}`,
  );

  const usageViewFiles = [
    'views/usage/usageFormat.ts',
    'views/usage/usageAutoSync.ts',
    'views/usage/AgentSpeedPanel.tsx',
    'views/usage/QuotaRemainingBar.tsx',
    'views/usage/UsageStackedChart.tsx',
    'views/usage/UsageChartsSection.tsx',
    'views/usage/UsageDrilldownSection.tsx',
    'views/usage/UsageRemotePricingCard.tsx',
    'views/usage/UsageSettingsPanel.tsx',
    'views/usage/UsageAnalyticsView.tsx',
  ];
  for (const rel of usageViewFiles) {
    const lines = fs.readFileSync(path.join(webSrc, rel), 'utf8').split(/\r?\n/).length;
    const maxLines = rel === 'views/usage/AgentSpeedPanel.tsx' ? 300 : 500;
    assert.ok(lines <= maxLines, `${rel} must stay <= ${maxLines} lines (got ${lines})`);
  }

  const ownedFiles = [
    'lib/api/types/usage.ts',
    'lib/api/usage.ts',
    'lib/api/types/plugins.ts',
    'views/shell/activityRegistry.ts',
    'views/shell/ActivityCanvasHost.tsx',
    'views/shell/extensions/StatusWidgetsGrid.tsx',
    'views/shell/extensions/pluginLabels.ts',
    'components/AgentSpeedPill.tsx',
    'components/SessionUsageInspectorCard.tsx',
    'components/ArtifactPanel.tsx',
    'styles/components/38-usage-analytics.css',
    'i18n/locales/zh-CN/usage.ts',
    'i18n/locales/en-US/usage.ts',
  ];
  for (const rel of ownedFiles) {
    const lines = fs.readFileSync(path.join(webSrc, rel), 'utf8').split(/\r?\n/).length;
    assert.ok(lines <= 650, `${rel} must stay <= 650 lines (got ${lines})`);
  }
});

test('#612 AgentSpeedPill distinguishes thinking/executing from idle and usageSpeedStream refreshes cleanly on focus/reconnect', () => {
  // 1. Active thinking/executing without token deltas renders Thinking mode (not Idle) in zh-CN and en-US
  const thinkingSnapshot = {
    generatedAt: NOW,
    activeConcurrency: 1,
    streamingConcurrency: 0,
    thinkingConcurrency: 1,
    currentTps: 0,
    peakTps60s: 0,
    avgTps60s: 0,
    outputTokens60s: 0,
    totalTokens60s: 0,
    slowdownDetected: false,
    slowdownReason: null,
    sparkline: [],
    byHost: [
      {
        hostId: 'host-local',
        hostName: 'Local Workstation',
        activeConcurrency: 1,
        currentTps: 0,
        outputTokens60s: 0,
        totalTokens60s: 0,
        providers: ['codex' as const],
      },
    ],
    activeSessions: [
      {
        hostId: 'host-local',
        hostName: 'Local Workstation',
        provider: 'codex' as const,
        sessionId: 'sess-thinking-612',
        model: 'gpt-5.4',
        active: true,
        activityState: 'thinking' as const,
        currentTps: 0,
        outputTokens60s: 0,
        totalTokens60s: 0,
        lastEventAt: NOW - 20_000,
      },
    ],
  };

  setLocale('zh-CN');
  const zhThinking = renderToStaticMarkup(
    createElement(AgentSpeedPill, { autoLoad: false, initialOpen: true, initialSpeed: thinkingSnapshot }),
  );
  assert.match(zhThinking, /data-speed-active="true"/);
  assert.match(zhThinking, /data-speed-mode="thinking"/);
  assert.match(zhThinking, /1 并发 · 思考\/执行中/);
  assert.match(zhThinking, /思考 \/ 执行中/);

  setLocale('en-US');
  const enThinking = renderToStaticMarkup(
    createElement(AgentSpeedPill, { autoLoad: false, initialOpen: true, initialSpeed: thinkingSnapshot }),
  );
  assert.match(enThinking, /data-speed-active="true"/);
  assert.match(enThinking, /data-speed-mode="thinking"/);
  assert.match(enThinking, /1 active · Thinking/);
  assert.match(enThinking, /Thinking \/ Executing/);

  const idleHtml = renderToStaticMarkup(
    createElement(AgentSpeedPill, {
      autoLoad: false,
      initialSpeed: { ...thinkingSnapshot, activeConcurrency: 0, thinkingConcurrency: 0, activeSessions: [], byHost: [] },
    }),
  );
  assert.match(idleHtml, /data-speed-active="false"/);
  assert.match(idleHtml, /data-speed-mode="idle"/);
  assert.match(idleHtml, /0 active · Idle/);

  // 2. usageSpeedStream clears stale snapshot on detach (blur/hidden) and fires onReconnect after SSE recovery
  const prevWindow = (globalThis as Record<string, unknown>).window;
  (globalThis as Record<string, unknown>).window = {};
  try {
    resetSharedSpeedStreamForTest();
    let emitEvent: ((event: string, data: unknown) => void) | null = null;
    let emitPhase: ((phase: 'connecting' | 'live' | 'retrying' | 'failed' | 'stopped') => void) | null = null;
    let closes = 0;
    setSpeedStreamConnectorForTest((_path, handlers) => {
      emitEvent = (event, data) => handlers.onEvent(event, data, null);
      emitPhase = (phase) => handlers.onPhase(phase, 0);
      return {
        close: () => {
          closes += 1;
        },
        retry: () => {},
      };
    });

    const received: number[] = [];
    let reconnects = 0;
    const unsub1 = subscribeSharedSpeedStream({
      onSnapshot: (snap) => received.push(snap.activeConcurrency),
      onReconnect: () => {
        reconnects += 1;
      },
    });
    emitPhase!('live');
    assert.equal(reconnects, 0, 'initial connect is not a reconnect');
    emitEvent!('speed', { ...thinkingSnapshot, activeConcurrency: 0 });
    assert.deepEqual(received, [0]);

    // SSE drops and recovers -> triggers onReconnect
    emitPhase!('retrying');
    emitPhase!('live');
    assert.equal(reconnects, 1, 'recovering from retrying -> live fires onReconnect');

    // Publishing REST snapshot broadcasts immediately
    publishSharedSpeedSnapshot(thinkingSnapshot);
    assert.deepEqual(received, [0, 1]);

    // Detach clears stale snapshot so re-subscribing on focus never replays stale pre-blur state
    unsub1();
    assert.equal(closes, 1);
    const receivedAfterRefocus: number[] = [];
    const unsub2 = subscribeSharedSpeedStream({
      onSnapshot: (snap) => receivedAfterRefocus.push(snap.activeConcurrency),
    });
    assert.deepEqual(receivedAfterRefocus, [], 're-subscribing after detach must not replay stale snapshot');
    unsub2();
  } finally {
    resetSharedSpeedStreamForTest();
    if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window;
    else (globalThis as Record<string, unknown>).window = prevWindow;
  }
});
