import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '../src/i18n/store';
import type {
  AgySwarmSnapshot,
  CodexWorkerSnapshot,
  Host,
  PluginsDiscoveryResponse,
  TaskItem,
  UsageOverviewResponse,
} from '../src/lib/api';
import {
  applyStoredOrder,
  loadPluginOrderPrefs,
  moveIdByStep,
  reorderIds,
  savePluginOrderPrefs,
} from '../src/lib/pluginPrefs';
import { summarizeSwarmCounts } from '../src/lib/agySwarmModel';
import { AUTO_SYNC_STALE_MS, shouldAutoSyncUsage } from '../src/views/usage/usageAutoSync';

Object.assign(globalThis, { React });

const { NodesRemoteView } = await import('../src/views/nodes/NodesRemoteView');
const { OrchestrateView, summarizeOrchestrateWorkers } = await import(
  '../src/views/orchestrate/OrchestrateView'
);
const { AgySwarmPanel } = await import('../src/components/swarm/AgySwarmPanel');
const { ExtensionsSlotView } = await import('../src/views/shell/ExtensionsSlotView');
const { BUILT_IN_ACTIVITIES, createActivityRegistry } = await import(
  '../src/views/shell/activityRegistry'
);
const { UsageAnalyticsView } = await import('../src/views/usage/UsageAnalyticsView');
const { QuotaRemainingBar } = await import('../src/views/usage/QuotaRemainingBar');
const { UsageBudgetModal } = await import('../src/views/usage/UsageBudgetModal');
const { UsageDrilldownSection } = await import('../src/views/usage/UsageDrilldownSection');

const here = path.dirname(fileURLToPath(import.meta.url));
const stylesDir = path.resolve(here, '../src/styles');

test('#16 NodesRemoteView always preserves host name on first line and wraps long status badge on its own row', () => {
  setLocale('zh-CN');
  const hosts: Host[] = [
    {
      id: 'host-win',
      name: 'win',
      kind: 'local',
      enabled: true,
      status: 'online',
      lastSeenAt: Date.now(),
      error: null,
      serverVersion: '0.1.61',
    },
    {
      id: 'host-tencent',
      name: 'tencent',
      kind: 'ssh',
      enabled: true,
      status: 'degraded',
      lastSeenAt: Date.now(),
      error: 'codex CLI not found in PATH',
      serverVersion: null,
    },
  ];

  const html = renderToStaticMarkup(
    createElement(NodesRemoteView, {
      user: { id: 'u1', username: 'admin', role: 'admin' },
      hosts,
      services: [],
      onAddHost: () => {},
      onImportSshConfig: () => {},
      onEditHost: () => {},
      onSetHostEnabled: async (h) => h,
      onOpenServiceTab: () => {},
      onOpenServices: () => {},
      onOpenSettings: () => {},
    }),
  );

  assert.match(html, /data-nodes-host-name="host-win"[^>]*>win</);
  assert.match(html, /data-nodes-host-name="host-tencent"[^>]*>tencent</);
  assert.match(html, /class="nodes-host-card__header"/);
  assert.match(html, /class="nodes-host-card__status-row"/);
  assert.match(html, /data-nodes-host-status="host-tencent"/);

  // Deduplicated status text: StatusDot in first row keeps dot + aria-label only (no visible text),
  // and each host's visible status label renders exactly once in .nodes-host-card__status-row.
  assert.match(html, /class="status-dot status-dot--ok"[^>]*aria-label="在线"><span class="status-dot__dot"[^>]*><\/span><\/span>/);
  assert.match(html, /class="status-dot status-dot--warn"[^>]*aria-label="在线 · 缺少 Codex CLI"><span class="status-dot__dot"[^>]*><\/span><\/span>/);
  assert.equal((html.match(/>在线</g) ?? []).length, 1);
  assert.equal((html.match(/>在线 · 缺少 Codex CLI</g) ?? []).length, 1);
});

test('#15/#2/#14 OrchestrateView removes internal codenames, syncs worker stats, defaults workers collapsed, and bounds Task Center scroll', () => {
  setLocale('zh-CN');
  const now = Date.now();
  const workers: CodexWorkerSnapshot[] = [
    {
      execution: {
        executionId: 'exec-run-1',
        delegationId: 'del-1',
        state: 'running',
        updatedAt: now - 5_000,
      },
      worker: { worktree: { branch: 'feat/a', changedFiles: ['a.ts'] } },
    } as unknown as CodexWorkerSnapshot,
    {
      execution: {
        executionId: 'exec-wait-2',
        delegationId: 'del-2',
        state: 'queued',
        updatedAt: now - 10_000,
      },
    } as unknown as CodexWorkerSnapshot,
    {
      execution: {
        executionId: 'exec-done-3',
        delegationId: 'del-3',
        state: 'succeeded',
        updatedAt: now - 20_000,
      },
    } as unknown as CodexWorkerSnapshot,
  ];

  assert.deepEqual(summarizeOrchestrateWorkers(workers), {
    total: 3,
    running: 1,
    waiting: 1,
    done: 1,
  });

  const tasks: TaskItem[] = [
    {
      id: 'task-1',
      kind: 'turn',
      state: 'running',
      availability: 'available',
      hostId: 'h1',
      hostName: 'win',
      provider: 'codex',
      conversationId: 'c1',
      title: 'Background sync task',
      updatedAt: now,
    } as unknown as TaskItem,
  ];

  const html = renderToStaticMarkup(
    createElement(OrchestrateView, {
      hosts: [],
      onOpenSession: () => {},
      onOpenTasks: () => {},
      onOpenInbox: () => {},
      onOpenDelegationCompose: () => {},
      onOpenDelegationReview: () => {},
      onOpenWorkerInspector: () => {},
      onOpenSettings: () => {},
      initialWorkers: workers,
      initialTasks: tasks,
      autoLoad: false,
    }),
  );

  // #15 plain language, zero WP8.9 / ADR 0022 jargon
  assert.doesNotMatch(html, /WP8\.9/);
  assert.doesNotMatch(html, /ADR 0022/);
  assert.match(html, /多 Agent 协作与编排中心/);
  assert.match(html, /data-testid="orchestrate-tabs"/);

  // #2 synced worker stats and collapsed-by-default worker cards
  assert.match(html, /总 Worker 3/);
  assert.match(html, /运行中 1/);
  assert.match(html, /等待中 1/);
  assert.match(html, /已完成 1/);
  assert.match(html, /data-orchestrate-worker="exec-run-1"[^>]*data-orchestrate-worker-expanded="false"/);
  assert.match(html, /role="progressbar"/);

  // #14 Task Center intro and fixed-height scroll container
  assert.match(html, /集中记录系统后台执行的同步、索引、代理与委派任务状态/);
  assert.match(html, /data-testid="orchestrate-tasks-scroll"/);
});

test('#2 AgySwarmPanel syncs overview counts strictly from snapshot.members and renders workers collapsed by default', () => {
  setLocale('zh-CN');
  const staleSummarySnapshot: AgySwarmSnapshot = {
    conversationId: 'conv-1',
    summary: {
      hasSwarm: true,
      title: 'Sync Check Swarm',
      // Deliberately stale summary counts that disagree with members[]
      activeCount: 99,
      waitingCount: 88,
      stoppedCount: 0,
      killedCount: 0,
      totalMembers: 10,
      boardHeadSeq: 5,
      planDone: 1,
      planTotal: 2,
      updatedAt: Date.now(),
    },
    members: [
      {
        name: 'coordinator',
        role: 'coordinator',
        model: 'claude-sonnet',
        state: 'waiting',
        workspaceMode: 'inherit',
        briefPreview: null,
        lastSeq: 5,
        lastActiveAt: Date.now(),
      },
      {
        name: 'worker-alpha',
        role: 'worker',
        model: 'gemini-pro',
        state: 'working',
        workspaceMode: 'share',
        briefPreview: 'Implement fix',
        lastSeq: 4,
        lastActiveAt: Date.now(),
      },
      {
        name: 'worker-beta',
        role: 'worker',
        model: 'gemini-pro',
        state: 'stopped',
        workspaceMode: 'share',
        briefPreview: 'Finished tests',
        lastSeq: 5,
        lastActiveAt: Date.now(),
      },
    ],
    plan: null,
    board: {
      headSeq: 5,
      sinceSeq: 1,
      hasMore: false,
      messages: [
        {
          seq: 5,
          agent: 'worker-beta',
          kind: 'message',
          text: '@coordinator [done] All tests green',
          truncated: false,
          mentions: ['coordinator'],
          timestamp: Date.now(),
        },
      ],
    },
    truncated: false,
    collectedAt: Date.now(),
  };

  const counts = summarizeSwarmCounts(staleSummarySnapshot);
  assert.equal(counts.totalMembers, 3);
  assert.equal(counts.activeCount, 1);
  assert.equal(counts.waitingCount, 1);
  assert.equal(counts.doneCount, 1);

  const html = renderToStaticMarkup(
    createElement(AgySwarmPanel, {
      hostId: 'local',
      conversationId: 'conv-1',
      initialSnapshot: staleSummarySnapshot,
      sessionStatus: 'running',
      onClose: () => {},
    }),
  );

  assert.match(html, /共 3 名成员/);
  assert.match(html, /1 运行/);
  assert.match(html, /1 等待/);
  assert.match(html, /1 已完成/);
  assert.match(html, /data-swarm-member="worker-alpha"[^>]*data-swarm-member-expanded="false"/);
  assert.doesNotMatch(html, /data-swarm-member-details="worker-alpha"/);
});

test('#17 Plugins page hides numeric "排序 10" and provides move-up/down + drag reorder with persistence', () => {
  setLocale('zh-CN');
  const storageMap = new Map<string, string>();
  const storage = {
    getItem: (k: string) => storageMap.get(k) ?? null,
    setItem: (k: string, v: string) => { storageMap.set(k, v); },
    removeItem: (k: string) => { storageMap.delete(k); },
  };

  assert.deepEqual(moveIdByStep(['a', 'b', 'c'], 'b', 'up'), ['b', 'a', 'c']);
  assert.deepEqual(moveIdByStep(['a', 'b', 'c'], 'b', 'down'), ['a', 'c', 'b']);
  assert.deepEqual(moveIdByStep(['a', 'b', 'c'], 'a', 'up'), ['a', 'b', 'c']);
  assert.deepEqual(reorderIds(['a', 'b', 'c'], 2, 0), ['c', 'a', 'b']);

  savePluginOrderPrefs('user-1', ['plug-b', 'plug-a'], storage);
  assert.deepEqual(loadPluginOrderPrefs('user-1', storage), ['plug-b', 'plug-a']);
  assert.deepEqual(
    applyStoredOrder([{ id: 'plug-a' }, { id: 'plug-b' }], ['plug-b', 'plug-a']).map((x) => x.id),
    ['plug-b', 'plug-a'],
  );

  const reg = createActivityRegistry();
  const usageBefore = reg.list().findIndex((a) => a.id === 'usage');
  reg.move('usage', 'up', false);
  const ids = reg.list().map((a) => a.id);
  assert.equal(ids.indexOf('usage'), usageBefore - 1);

  const discovery: PluginsDiscoveryResponse = {
    schemaVersion: 'sovrel-plugin-v1',
    scannedAt: Date.now(),
    plugins: [
      {
        schemaVersion: 'sovrel-plugin-v1',
        id: 'plug-a',
        version: '1.0.0',
        displayName: 'Alpha',
        description: 'A',
        entrySlot: 'extensions',
        capabilities: ['readonly-panel'],
        panelSummary: 'A',
        externalUrl: null,
        externalLabel: null,
        quickAction: null,
        quickActionLabel: null,
        dirName: 'plug-a',
      },
      {
        schemaVersion: 'sovrel-plugin-v1',
        id: 'plug-b',
        version: '1.0.0',
        displayName: 'Beta',
        description: 'B',
        entrySlot: 'extensions',
        capabilities: ['readonly-panel'],
        panelSummary: 'B',
        externalUrl: null,
        externalLabel: null,
        quickAction: null,
        quickActionLabel: null,
        dirName: 'plug-b',
      },
    ],
    diagnostics: [],
  };

  const html = renderToStaticMarkup(
    createElement(ExtensionsSlotView, {
      activities: BUILT_IN_ACTIVITIES,
      onSelectActivity: () => {},
      user: { id: 'u1', username: 'alice', role: 'member' },
      initialDiscovery: discovery,
      autoLoad: false,
    }),
  );

  assert.doesNotMatch(html, /排序 10/);
  assert.doesNotMatch(html, /Order 10/);
  assert.match(html, /data-activity-move-up="sessions"[^>]*disabled/);
  assert.match(html, /data-activity-move-down="schedules"[^>]*disabled/);
  assert.match(html, /data-plugin-move-up="plug-a"[^>]*disabled/);
  assert.match(html, /data-plugin-move-down="plug-b"[^>]*disabled/);
  assert.match(html, /draggable="true"/);
});

test('#18/#19/#20/#21 Usage auto-sync (>2m/firstOpen), subscription windows, compact budget modal, and fixed-height session scroll', () => {
  const now = Date.UTC(2026, 11, 7, 12, 0, 0);
  assert.equal(AUTO_SYNC_STALE_MS, 2 * 60_000);
  assert.equal(
    shouldAutoSyncUsage({ lastSyncedAt: now - 30_000, hostsSynced: 1, hostsTotal: 1, stale: false }, now, { firstOpen: false }),
    false,
  );
  assert.equal(
    shouldAutoSyncUsage({ lastSyncedAt: now - 30_000, hostsSynced: 1, hostsTotal: 1, stale: false }, now, { firstOpen: true }),
    true,
  );
  assert.equal(
    shouldAutoSyncUsage({ lastSyncedAt: now - 150_000, hostsSynced: 1, hostsTotal: 1, stale: false }, now, { firstOpen: false }),
    true,
  );

  setLocale('zh-CN');
  const overview: UsageOverviewResponse = {
    range: '7d',
    generatedAt: now,
    totals: {
      sessionsCount: 2,
      turnCount: 10,
      inputTokens: 100_000,
      cachedInputTokens: 20_000,
      cacheWriteTokens: 0,
      outputTokens: 15_000,
      reasoningTokens: 0,
      totalTokens: 115_000,
      cacheHitRate: 0.2,
      nativeCostUsd: 0,
      estimatedCostUsd: 1.5,
      totalKnownCostUsd: 1.5,
      unpricedTokens: 0,
      unpricedSessions: 0,
    },
    daily: [],
    byModel: [],
    byProvider: [],
    byCost: {
      nativeUsd: 0,
      estimatedApiUsd: 1.5,
      estimatedSubscriptionUsd: 0,
      totalKnownUsd: 1.5,
      unpricedTokens: 0,
      unpricedSessions: 0,
    },
    quotas: [],
    subscriptionWindows: [
      {
        provider: 'agy',
        planType: 'ultra',
        detectionSource: 'local-window',
        tokens5h: 45_000,
        sessions5h: 2,
        tokens7d: 320_000,
        sessions7d: 8,
        primary: null,
        secondary: null,
        sampledAt: now,
      },
    ],
    budgets: [],
    syncMeta: { lastSyncedAt: now - 180_000, hostsSynced: 1, hostsTotal: 1, stale: true },
  };

  const quotaHtml = renderToStaticMarkup(
    createElement(QuotaRemainingBar, {
      quotas: overview.quotas,
      subscriptionWindows: overview.subscriptionWindows,
      budgets: overview.budgets,
      onOpenSettings: () => {},
      now,
    }),
  );
  assert.match(quotaHtml, /data-quota-source="subscription-window"/);
  assert.match(quotaHtml, /data-quota-provider="agy"/);
  assert.match(quotaHtml, /近 5h/);
  assert.match(quotaHtml, /近 7d/);

  const modalHtml = renderToStaticMarkup(
    createElement(UsageBudgetModal, {
      initialScope: 'global',
      autoLoad: false,
      onClose: () => {},
    }),
  );
  assert.match(modalHtml, /data-testid="usage-budget-modal-backdrop"/);
  assert.match(modalHtml, /data-testid="usage-budget-modal"/);
  assert.match(modalHtml, /role="dialog"[^>]*aria-modal="true"/);
  assert.match(modalHtml, /data-testid="usage-budget-usd-input"/);

  const viewWithModalHtml = renderToStaticMarkup(
    createElement(UsageAnalyticsView, {
      onOpenSession: () => {},
      initialOverview: overview,
      initialBudgetModalScope: 'codex',
      autoLoad: false,
    }),
  );
  assert.match(viewWithModalHtml, /data-testid="usage-budget-modal"/);

  const drilldownHtml = renderToStaticMarkup(
    createElement(UsageDrilldownSection, {
      hosts: [],
      selectedHostId: '',
      onSelectHost: () => {},
      sessions: [
        {
          hostId: 'h1',
          hostName: 'win',
          provider: 'codex',
          sessionId: 's1',
          title: 'Session 1',
          workspaceLabel: 'repo',
          model: 'gpt-5-codex',
          models: ['gpt-5-codex'],
          turnCount: 3,
          inputTokens: 1000,
          cachedInputTokens: 200,
          cacheWriteTokens: 0,
          outputTokens: 300,
          reasoningTokens: 0,
          totalTokens: 1300,
          cacheHitRate: 0.2,
          nativeCostUsd: null,
          estimatedCostUsd: 0.05,
          displayCostUsd: 0.05,
          costSource: 'estimated',
          billingMode: 'subscription',
          startedAt: now - 60_000,
          lastActivityAt: now,
          durationMs: 60_000,
          syncedAt: now,
        },
      ],
      sessionsTotal: 1,
      search: '',
      onSearchChange: () => {},
      sort: 'recent',
      sortDir: 'desc',
      onSortChange: () => {},
      offset: 0,
      limit: 50,
      onOffsetChange: () => {},
      onOpenSession: () => {},
    }),
  );
  assert.match(drilldownHtml, /data-testid="usage-sessions-scroll"/);
});

test('55-views-polish.css obeys zero color literals, valid theme vars, <= 800 lines, and required layout contracts', () => {
  const themeCss = fs.readFileSync(path.join(stylesDir, 'theme.css'), 'utf8');
  const polishCss = fs.readFileSync(path.join(stylesDir, 'components/55-views-polish.css'), 'utf8');
  assert.ok(polishCss.split(/\r?\n/).length <= 800);

  const clean = polishCss.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(clean), false, 'zero hex colors');
  assert.equal(/\b(?:rgb|rgba|hsl|hsla)\s*\(/i.test(clean), false, 'zero rgb/hsl colors');
  assert.equal(/transition\s*:[^;]*(?:color|background-color)/i.test(clean), false, 'zero color/background-color transitions');

  const darkBlock = themeCss.match(/:root\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';
  const definedVars = new Set([...darkBlock.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)].map((m) => m[1]));
  const usedVars = [...new Set([...clean.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)].map((m) => m[1]))];
  const undefinedVars = usedVars.filter((v) => !definedVars.has(v));
  assert.deepEqual(undefinedVars, [], 'all vars in 55-views-polish.css must exist in theme.css');

  assert.match(clean, /\.usage-budget-modal\s*\{[\s\S]*max-width:\s*440px/);
  assert.match(clean, /\.orchestrate-tasks-scroll\s*\{[\s\S]*max-height:\s*420px[\s\S]*overflow-y:\s*auto/);
  assert.match(clean, /\.usage-sessions-scroll\s*\{[\s\S]*max-height:\s*480px[\s\S]*overflow-y:\s*auto/);
  assert.match(clean, /\.nodes-host-card__name\s*\{[\s\S]*flex:\s*0 0 auto/);
});
