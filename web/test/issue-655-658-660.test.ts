import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '../src/i18n/store';
import { recapEn, recapZh } from '../src/i18n/recapCatalogs';
import { recapMirrorEn, recapMirrorZh } from '../src/i18n/recapMirrorCatalogs';
import '../src/i18n/usageCatalogs';
import { ApiError } from '../src/lib/api/core';
import { DEFAULT_RECAP_SCOPE, type RecapDocumentRecord, type RecapSettings } from '../src/lib/api/recap';
import type { Host, HostProviderCapability, UsageOverviewResponse } from '../src/lib/api';

Object.assign(globalThis, { React });

const { classifyPlanLoadError, formatPlanErrorDetail } = await import('../src/views/plan/planLoadErrors');
const { PlanLoadIssueBanner } = await import('../src/views/plan/PlanLoadIssueBanner');
const { PlanView } = await import('../src/views/plan/PlanView');
const { OrchestrateView } = await import('../src/views/orchestrate/OrchestrateView');
const { ActivityHeatmap, buildHeatmapGrid, computeHeatmapLevel } = await import('../src/components/ActivityHeatmap');
const { resolveRecapProviderReadiness } = await import('../src/views/recap/RecapProviderSwitcher');
const { classifyRecapWorkCategory } = await import('../src/views/recap/recapWorkCategory');
const { RecapActivityHeatmap } = await import('../src/views/recap/RecapActivityHeatmap');
const { RecapView } = await import('../src/views/recap/RecapView');
const { UsageChartsSection } = await import('../src/views/usage/UsageChartsSection');

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const HOST: Host = {
  id: 'h-local',
  name: 'Win Box',
  kind: 'local',
  enabled: true,
  status: 'online',
  lastSeenAt: 1,
  error: null,
  serverVersion: null,
  providers: [{ id: 'codex', available: true }],
};

const BASE_SETTINGS: RecapSettings = {
  scope: DEFAULT_RECAP_SCOPE,
  timeZone: 'UTC',
  cutoverHour: 0,
  executorKind: 'cli-agent',
  cliHostId: 'h-local',
  cliProvider: 'codex',
  cliModel: null,
  cliEffort: null,
  promptTemplate: '',
  timeoutMs: 120_000,
};

function makeRecapDoc(dateKey: string, generatedMarkdown: string): RecapDocumentRecord {
  return {
    userId: 'u1',
    periodKind: 'daily',
    periodKey: dateKey,
    timeZone: 'UTC',
    cutoverHour: 0,
    scope: DEFAULT_RECAP_SCOPE,
    coverage: {
      windowStartIso: `${dateKey}T00:00:00.000Z`,
      windowEndIso: `${dateKey}T23:59:59.000Z`,
      durationHours: 24,
      hostCoverage: [],
      breakdown: {
        sovrelCli: 3, directModels: 0, meetings: 0, externalSessions: 0,
        totalSessions: 3, totalItems: 3, excludedRecapSelf: 0, excludedSideChats: 0,
        excludedByFilter: 0, approximateCount: 0,
      },
      warnings: [],
    },
    executor: { kind: 'cli-agent', hostId: 'h-local', provider: 'codex', model: null, effort: null, readOnly: true },
    generatedMarkdown,
    notesMarkdown: '',
    fullMarkdown: generatedMarkdown,
    revision: 1,
    status: 'ready',
    createdAt: 1,
    updatedAt: 1,
  };
}

test('#655: classifies unconfigured workspace, unconfigured githubRepo, and real 5xx errors', () => {
  setLocale('zh-CN');
  const wsErr = classifyPlanLoadError(
    new ApiError(400, 'Local workspace root is required for Markdown PM mode', 'workspace_not_configured' as never),
  );
  assert.equal(wsErr.kind, 'workspace_not_configured');
  assert.equal(wsErr.code, 'workspace_not_configured');

  const wsHtml = renderToStaticMarkup(
    React.createElement(PlanLoadIssueBanner, {
      projectName: '3DPrint',
      error: wsErr,
      onSelectWorkspace: () => {},
      onLinkGithub: () => {},
    }),
  );
  assert.match(wsHtml, /data-plan-error-kind="workspace_not_configured"/);
  assert.match(wsHtml, /尚未配置本地项目工作区/);
  assert.match(wsHtml, /选择工作区/);
  assert.match(wsHtml, /关联 GitHub 仓库/);
  assert.doesNotMatch(wsHtml, /role="alert"/);

  const ghErr = classifyPlanLoadError(
    new ApiError(400, 'Configure githubRepo before accessing GitHub PM mode', 'github_repo_not_configured' as never),
  );
  assert.equal(ghErr.kind, 'github_repo_not_configured');
  const ghHtml = renderToStaticMarkup(
    React.createElement(PlanLoadIssueBanner, {
      projectName: 'interactive-nav-platform',
      error: ghErr,
      onLinkGithub: () => {},
    }),
  );
  assert.match(ghHtml, /data-plan-error-kind="github_repo_not_configured"/);
  assert.match(ghHtml, /尚未关联 GitHub 仓库/);

  const ambigErr = classifyPlanLoadError(
    new ApiError(409, 'An explicit definitionWorkspaceId is required before resolving Markdown project files', 'config_source_ambiguous' as never),
  );
  assert.equal(ambigErr.kind, 'workspace_not_configured');
  assert.equal(ambigErr.code, 'config_source_ambiguous');

  const serverErr = classifyPlanLoadError(
    new ApiError(502, 'Upstream GitHub gateway timeout', 'upstream_failed'),
  );
  assert.equal(serverErr.kind, 'error');
  assert.match(formatPlanErrorDetail(serverErr, 'fallback'), /HTTP 502 · upstream_failed/);
  const errHtml = renderToStaticMarkup(
    React.createElement(PlanLoadIssueBanner, {
      projectName: '3DPrint',
      error: serverErr,
      onRetry: () => {},
    }),
  );
  assert.match(errHtml, /role="alert"/);
  assert.match(errHtml, /HTTP 502 · upstream_failed/);
  assert.match(errHtml, /Upstream GitHub gateway timeout/);

  const planTasksSrc = fs.readFileSync(path.join(WEB_ROOT, 'src/views/plan/tasks/PlanTasks.tsx'), 'utf8');
  assert.doesNotMatch(planTasksSrc, /catch\s*\{\s*return\s*\{\s*failed:/);
  assert.match(planTasksSrc, /classifyPlanLoadError/);
  assert.match(planTasksSrc, /PlanLoadIssueBanner/);
});

test('#658: PlanView & OrchestrateView share ActivityCanvasHead, flow cues, cross-nav, and clean registered CSS', () => {
  setLocale('zh-CN');
  const activities: string[] = [];
  const planHtml = renderToStaticMarkup(
    React.createElement(PlanView, {
      logicalProjects: [{ id: 'p1', name: 'Demo', workspaces: [] }],
      onSelectActivity: (id) => activities.push(id),
      initialData: {
        config: {
          userId: 'u1', projectId: 'p1', mode: 'markdown', mdRoot: '.sovrel', roadmapPath: 'docs/roadmap.md',
          githubRepo: null, githubProjectNumber: null, branchTemplate: 'feat/{id}', worktreeRoot: null,
          createdAt: 1, updatedAt: 1,
        },
        capabilities: null as never,
        items: [], conflicts: [], phases: [], docs: [],
      },
    }),
  );
  assert.match(planHtml, /class="activity-canvas-head"/);
  assert.match(planHtml, /data-testid="plan-orch-flow"/);
  assert.match(planHtml, /data-testid="plan-nav-orchestrate-btn"/);
  assert.match(planHtml, /1\. 定义目标与任务/);
  assert.match(planHtml, /2\. 调度 Agent 执行/);

  let openedPlan = false;
  const orchHtml = renderToStaticMarkup(
    React.createElement(OrchestrateView, {
      hosts: [HOST],
      autoLoad: false,
      onOpenSession: () => {},
      onOpenTasks: () => {},
      onOpenInbox: () => {},
      onOpenDelegationCompose: () => {},
      onOpenDelegationReview: () => {},
      onOpenWorkerInspector: () => {},
      onOpenSettings: () => {},
      onOpenPlan: () => { openedPlan = true; },
    }),
  );
  assert.match(orchHtml, /class="activity-canvas-head"/);
  assert.match(orchHtml, /data-testid="orchestrate-plan-flow"/);
  assert.match(orchHtml, /data-testid="orchestrate-nav-plan-btn"/);
  assert.match(orchHtml, /返回项目排期/);

  const cssPath = path.join(WEB_ROOT, 'src/styles/components/92-plan-orch-recap.css');
  const css = fs.readFileSync(cssPath, 'utf8');
  assert.ok(css.split(/\r?\n/).length <= 800, '92-plan-orch-recap.css <= 800 lines');
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(css), false, 'no hex literals');
  assert.equal(/\b(?:rgb|hsl)a?\s*\(/i.test(css), false, 'no rgb/hsl literals');
  assert.equal(/backdrop-filter/i.test(css), false, 'no backdrop-filter');
  assert.equal(/\btransition\s*:/i.test(css), false, 'no static transition');
  assert.equal(/\/\*[\s\S]*?#\d+[\s\S]*?\*\//.test(css), false, 'no #issue comments');

  for (const reg of ['src/styles/components.css', 'src/styles/components-core.css', 'src/views/plan/plan-lazy.css']) {
    const content = fs.readFileSync(path.join(WEB_ROOT, reg), 'utf8');
    assert.match(content, /92-plan-orch-recap\.css/, `${reg} must register 92-plan-orch-recap.css`);
  }
});

test('#660: Recap unified header, visible CLI provider switcher, Obsidian/Git copy, and i18n parity', () => {
  assert.deepEqual(Object.keys(recapEn).sort(), Object.keys(recapZh).sort());
  assert.deepEqual(Object.keys(recapMirrorEn).sort(), Object.keys(recapMirrorZh).sort());
  assert.match(recapMirrorZh['recap.mirror.heading'], /Obsidian/);
  assert.match(recapMirrorEn['recap.mirror.heading'], /Obsidian/);
  assert.match(recapMirrorZh['recap.mirror.hint'], /Git/);
  assert.match(recapMirrorEn['recap.mirror.hint'], /Git/);

  const caps: HostProviderCapability[] = [
    { hostId: 'h-local', provider: 'codex', availability: 'available', version: '0.45.0' } as never,
    { hostId: 'h-local', provider: 'claude-code', availability: 'missing', version: null, probe: { errorKind: 'cli-missing' } } as never,
    { hostId: 'h-local', provider: 'agy', availability: 'missing', version: null, probe: { errorKind: 'auth-required' } } as never,
  ];

  setLocale('en-US');
  const html = renderToStaticMarkup(
    React.createElement(RecapView, {
      autoLoad: false,
      hosts: [HOST],
      initialDateKey: '2026-07-02',
      initialSettings: { ...BASE_SETTINGS, cliProvider: 'claude-code' },
      initialProviderCapabilities: caps,
    }),
  );
  assert.match(html, /class="activity-canvas-head"/);
  assert.match(html, /<h2 class="activity-canvas-head__title">Recap<\/h2>/);
  assert.match(html, /Cross-host daily recap, coverage hints/);
  assert.match(html, /data-testid="recap-toolbar-provider-switcher"/);
  assert.doesNotMatch(html, /data-testid="recap-empty-provider-switcher"/);
  assert.match(html, /data-recap-provider-option="codex"[^>]*data-recap-provider-availability="available"/);
  assert.match(html, /data-recap-provider-option="claude-code"[^>]*data-recap-provider-availability="unavailable"/);
  assert.match(html, /data-recap-provider-option="agy"[^>]*data-recap-provider-availability="unavailable"/);
  assert.match(html, /CLI not installed/);
  assert.match(html, /Sign-in required/);
  assert.match(html, /data-testid="recap-activity-heatmap"/);

  const codexReady = resolveRecapProviderReadiness('codex', 'h-local', caps, (k) => k);
  assert.equal(codexReady.availability, 'available');
  assert.equal(codexReady.version, '0.45.0');
  const claudeReady = resolveRecapProviderReadiness('claude-code', 'h-local', caps, (k) => k);
  assert.equal(claudeReady.availability, 'unavailable');
  assert.equal(claudeReady.reason, 'recap.provider.reason.cliMissing');
  const agyReady = resolveRecapProviderReadiness('agy', 'h-local', caps, (k) => k);
  assert.equal(agyReady.availability, 'unavailable');
  assert.equal(agyReady.reason, 'recap.provider.reason.authRequired');
});

test('#660: ActivityHeatmap renders intensity (Usage) & category (Recap) modes cleanly', () => {
  assert.equal(computeHeatmapLevel(0, 100), 0);
  assert.equal(computeHeatmapLevel(10, 100), 1);
  assert.equal(computeHeatmapLevel(30, 100), 2);
  assert.equal(computeHeatmapLevel(60, 100), 3);
  assert.equal(computeHeatmapLevel(90, 100), 4);

  assert.equal(classifyRecapWorkCategory(makeRecapDoc('2026-07-01', 'Fixed bug in API route, refactored UI component, wrote unit test PR.')), 'coding');
  assert.equal(classifyRecapWorkCategory(makeRecapDoc('2026-07-02', 'Drafted PRD doc, writing review summary and meeting notes.')), 'writing');
  assert.equal(classifyRecapWorkCategory(makeRecapDoc('2026-07-03', 'SQL query analytics, CSV dataset pipeline, usage metric chart.')), 'data');

  const grid = buildHeatmapGrid(
    [{ dateKey: '2026-07-01', count: 5, category: 'coding', tooltip: '2026-07-01 coding' }],
    { endDateKey: '2026-07-03', weeks: 4 },
  );
  assert.equal(grid.columns.length, 4);
  assert.equal(grid.maxCount, 5);
  const heatmapHtml = renderToStaticMarkup(
    React.createElement(ActivityHeatmap, {
      title: 'Heatmap',
      cells: [{ dateKey: '2026-07-01', count: 5, category: 'coding', tooltip: '2026-07-01 coding' }],
      endDateKey: '2026-07-03',
      weeks: 4,
      mode: 'category',
      onSelectDate: () => {},
    }),
  );
  assert.match(heatmapHtml, /<button[^>]*data-heatmap-date="2026-07-01"/);

  setLocale('zh-CN');
  const recapHeatmapHtml = renderToStaticMarkup(
    React.createElement(RecapActivityHeatmap, {
      documents: [
        makeRecapDoc('2026-07-01', '修复接口缺陷并完成组件测试'),
        makeRecapDoc('2026-07-02', '整理数据报表与 SQL 统计指标'),
      ],
      selectedDateKey: '2026-07-01',
      endDateKey: '2026-07-02',
      onSelectDate: () => {},
    }),
  );
  assert.match(recapHeatmapHtml, /data-heatmap-date="2026-07-01"[^>]*data-heatmap-category="coding"/);
  assert.match(recapHeatmapHtml, /data-heatmap-date="2026-07-02"[^>]*data-heatmap-category="data"/);

  const overview: UsageOverviewResponse = {
    range: '30d',
    generatedAt: 1,
    totals: {
      sessionsCount: 4, turnCount: 12, inputTokens: 1000, cachedInputTokens: 200,
      cacheWriteTokens: 0, outputTokens: 500, reasoningTokens: 0, totalTokens: 1700,
      cacheHitRate: 0.2, nativeCostUsd: 0.1, estimatedCostUsd: 0, totalKnownCostUsd: 0.1,
      unpricedTokens: 0, unpricedSessions: 0,
    },
    daily: [
      {
        day: '2026-07-01', dayUtc: '2026-07-01', sessionsCount: 2, turnCount: 6,
        inputTokens: 400, cachedInputTokens: 100, cacheWriteTokens: 0, outputTokens: 200,
        reasoningTokens: 0, totalTokens: 700, nativeCostUsd: 0.04, estimatedCostUsd: 0, totalKnownCostUsd: 0.04,
      },
      {
        day: '2026-07-02', dayUtc: '2026-07-02', sessionsCount: 2, turnCount: 6,
        inputTokens: 600, cachedInputTokens: 100, cacheWriteTokens: 0, outputTokens: 300,
        reasoningTokens: 0, totalTokens: 1000, nativeCostUsd: 0.06, estimatedCostUsd: 0, totalKnownCostUsd: 0.06,
      },
    ],
    byModel: [], byProvider: [],
    byCost: { nativeUsd: 0.1, estimatedApiUsd: 0, estimatedSubscriptionUsd: 0, totalKnownUsd: 0.1, unpricedTokens: 0, unpricedSessions: 0 },
    quotas: [], budgets: [],
    syncMeta: { lastSyncedAt: 1, hostsSynced: 1, hostsTotal: 1, stale: false },
  };
  const usageHtml = renderToStaticMarkup(
    React.createElement(UsageChartsSection, {
      overview,
      activeHostsCount: 1,
      totalHostsCount: 1,
    }),
  );
  assert.match(usageHtml, /data-testid="usage-daily-heatmap"/);
  assert.match(usageHtml, /每日 Token 热力图/);
  assert.match(usageHtml, /data-heatmap-date="2026-07-02"[^>]*data-heatmap-level="4"/);
});
