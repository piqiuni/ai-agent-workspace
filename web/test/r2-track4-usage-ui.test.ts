import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '../src/i18n/store';
import type { UsageOverviewResponse, UsageSpeedSnapshot } from '../src/lib/api';

Object.assign(globalThis, { React });
const { AgentSpeedPill } = await import('../src/components/AgentSpeedPill');
const { UsageAnalyticsView } = await import('../src/views/usage/UsageAnalyticsView');
const { UsageStackedChart } = await import('../src/views/usage/UsageStackedChart');

const here = path.dirname(fileURLToPath(import.meta.url));
const webSrc = path.resolve(here, '../src');
const NOW = Date.UTC(2026, 11, 26, 12, 0, 0);

const baseSpeed: UsageSpeedSnapshot = {
  generatedAt: NOW,
  activeConcurrency: 0,
  currentTps: 0,
  peakTps60s: 45,
  avgTps60s: 12.4,
  outputTokens60s: 744,
  totalTokens60s: 1800,
  slowdownDetected: false,
  slowdownReason: null,
  sparkline: [],
  byHost: [],
  activeSessions: [],
};

test('#6 AgentSpeedPill keeps decaying TPS visible when idle and shows avgTps60s when active with 0 currentTps', () => {
  setLocale('zh-CN');
  const decayingHtml = renderToStaticMarkup(
    createElement(AgentSpeedPill, { autoLoad: false, initialSpeed: baseSpeed }),
  );
  assert.match(decayingHtml, /data-speed-active="false"/);
  assert.match(decayingHtml, /data-speed-mode="decaying"/);
  assert.match(decayingHtml, /刚完成 · 余波 · 12\.4 tok\/s/);

  const activeAvgHtml = renderToStaticMarkup(
    createElement(AgentSpeedPill, {
      autoLoad: false,
      initialSpeed: { ...baseSpeed, activeConcurrency: 2, currentTps: 0, avgTps60s: 18.6 },
    }),
  );
  assert.match(activeAvgHtml, /data-speed-active="true"/);
  assert.match(activeAvgHtml, /data-speed-mode="streaming"/);
  assert.match(activeAvgHtml, /2 并发 · 18\.6 tok\/s/);

  // No 400ms blur disconnect remains; hydrates prefs from /api/usage/settings
  const pillSrc = fs.readFileSync(path.join(webSrc, 'components/AgentSpeedPill.tsx'), 'utf8');
  assert.equal(pillSrc.includes('BLUR_RELEASE_MS'), false);
  assert.equal(pillSrc.includes("removeEventListener('blur'"), false);
  assert.match(pillSrc, /api\s*\.\s*usageSettings\(\)/);
});

test('#13 UsageAnalyticsView keeps constant settings button label with active state & rotating chevron', () => {
  setLocale('zh-CN');
  const overview: UsageOverviewResponse = {
    range: '7d',
    generatedAt: NOW,
    timezone: { offsetMinutes: 480, tzName: 'Asia/Shanghai' },
    totals: {
      sessionsCount: 1,
      turnCount: 2,
      inputTokens: 1000,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 200,
      reasoningTokens: 0,
      totalTokens: 1200,
      cacheHitRate: null,
      nativeCostUsd: 0,
      estimatedCostUsd: 1.5,
      totalKnownCostUsd: 1.5,
      unpricedTokens: 0,
      unpricedSessions: 0,
      avgRpm: 0.5,
      avgTpm: 300,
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
    budgets: [],
    syncMeta: { lastSyncedAt: NOW, hostsSynced: 1, hostsTotal: 1, stale: false, pricingFetchedAt: NOW, pricingStale: false },
  };

  const closedHtml = renderToStaticMarkup(
    createElement(UsageAnalyticsView, {
      onOpenSession: () => {},
      initialOverview: overview,
      initialSettingsOpen: false,
      autoLoad: false,
    }),
  );
  const openHtml = renderToStaticMarkup(
    createElement(UsageAnalyticsView, {
      onOpenSession: () => {},
      initialOverview: overview,
      initialSettingsOpen: true,
      autoLoad: false,
    }),
  );
  const closedBtn = closedHtml.match(/<button[^>]*data-testid="usage-settings-toggle"[^>]*>[\s\S]*?<\/button>/)?.[0] ?? '';
  const openBtn = openHtml.match(/<button[^>]*data-testid="usage-settings-toggle"[^>]*>[\s\S]*?<\/button>/)?.[0] ?? '';
  assert.match(closedBtn, /价目与预算/);
  assert.doesNotMatch(closedBtn, /收起设置/);
  assert.match(openBtn, /价目与预算/);
  assert.doesNotMatch(openBtn, /收起设置/);
  assert.match(openBtn, /\bis-active\b/);
  assert.match(openBtn, /usage-settings-chevron is-open/);
});

test('#14 UsageStackedChart never silently hides unpriced models with tokens > 0', () => {
  setLocale('zh-CN');
  const mixedDaily = [
    {
      day: '2026-12-26',
      dayUtc: '2026-12-26',
      sessionsCount: 2,
      turnCount: 4,
      inputTokens: 5000,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 1000,
      reasoningTokens: 0,
      totalTokens: 6000,
      nativeCostUsd: 0,
      estimatedCostUsd: 1.2,
      totalKnownCostUsd: 1.2,
      byModel: [
        { model: 'gpt-6.3-astra', provider: 'codex' as const, tokens: 4000, costUsd: 1.2 },
        { model: 'mystery-unpriced', provider: 'codex' as const, tokens: 2000, costUsd: 0 },
      ],
    },
  ];
  const mixedHtml = renderToStaticMarkup(
    createElement(UsageStackedChart, { daily: mixedDaily, totalKnownUsd: 1.2, totalTokens: 6000 }),
  );
  assert.match(mixedHtml, /data-chart-metric="cost"/);
  assert.match(mixedHtml, /data-testid="usage-chart-unpriced-tokens-hint"/);

  const zeroCostHtml = renderToStaticMarkup(
    createElement(UsageStackedChart, {
      daily: [{ ...mixedDaily[0]!, estimatedCostUsd: 0, totalKnownCostUsd: 0, byModel: [{ model: 'mystery-unpriced', provider: 'codex' as const, tokens: 2000, costUsd: 0 }] }],
      totalKnownUsd: 0,
      totalTokens: 2000,
    }),
  );
  assert.match(zeroCostHtml, /data-chart-metric="tokens"/);
  assert.match(zeroCostHtml, /mystery-unpriced/);
});

test('CSS guardrails and line budgets hold across Track 4 files', () => {
  for (const rel of [
    'styles/components/31-activity-shell.css',
    'styles/components/38-usage-analytics.css',
    'styles/components/39-usage-relay.css',
  ]) {
    const css = fs.readFileSync(path.join(webSrc, rel), 'utf8');
    const noComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
    assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(noComments), false, `${rel} contains hex literal`);
    assert.equal(/\b(?:rgb|rgba|hsl|hsla)\s*\(/i.test(noComments), false, `${rel} contains rgb/hsl literal`);
    assert.equal(/backdrop-filter/i.test(noComments), false, `${rel} contains backdrop-filter`);
    assert.equal(/\/\*(?:(?!\*\/)[\s\S])*#\d+/.test(css), false, `${rel} contains #123 issue comment`);
  }

  const shellCss = fs.readFileSync(path.join(webSrc, 'styles/components/31-activity-shell.css'), 'utf8');
  assert.match(shellCss, /\.activity-canvas-body[\s\S]*?scrollbar-gutter:\s*stable/);

  const usageCss = fs.readFileSync(path.join(webSrc, 'styles/components/38-usage-analytics.css'), 'utf8');
  assert.match(usageCss, /\.usage-toolbar__filters\s*\{\s*flex:\s*0 1 auto;/);
  assert.match(usageCss, /\.usage-toolbar__filters select\s*\{[^}]*width:\s*148px;/);
  assert.match(usageCss, /\.usage-toolbar__actions\s*\{[^}]*flex:\s*none;/);
  assert.match(usageCss, /\.button--ghost\.is-active/);

  const relayCss = fs.readFileSync(path.join(webSrc, 'styles/components/39-usage-relay.css'), 'utf8');
  assert.match(relayCss, /:not\(\.usage-settings-panel\)/);
  assert.match(relayCss, /\.usage-shell \.usage-settings-panel/);

  assert.ok(fs.readFileSync(path.join(webSrc, 'views/usage/UsageAnalyticsView.tsx'), 'utf8').split(/\r?\n/).length <= 500);
  assert.ok(fs.readFileSync(path.join(webSrc, 'views/usage/AgentSpeedPanel.tsx'), 'utf8').split(/\r?\n/).length <= 300);
  assert.ok(fs.readFileSync(path.join(webSrc, 'views/usage/UsageStackedChart.tsx'), 'utf8').split(/\r?\n/).length <= 500);
});
