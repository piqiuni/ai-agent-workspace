import assert from 'node:assert/strict';
import test from 'node:test';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '../src/i18n/store';
import '../src/i18n/uxOverhaulCatalogs';
import type { SessionSummary, UsageOverviewResponse } from '../src/lib/api';
import { resolveConcreteModel, sanitizeDisplayModelName } from '../src/lib/cliModelCatalog';
import { resolveCliModelPickerStatus } from '../src/lib/useProviderAuthMatrix';

Object.assign(globalThis, { React });
const { SessionTopMetaStrip, sortSessionsPinnedFirst } = await import('../src/components/SessionMarks');
const { AgentSpeedTodayCard } = await import('../src/views/usage/AgentSpeedTodayCard');
const { ComposerModelEffortPopover, ComposerModelEffortTrigger } = await import('../src/components/ComposerModelEffortPopover');

test('v0.1.93: sortSessionsPinnedFirst orders pinned sessions first and SessionTopMetaStrip shows pin & tags', () => {
  setLocale('zh-CN');
  const sorted = sortSessionsPinnedFirst([
    { id: 'a', updatedAt: 300, pinned: false },
    { id: 'b', updatedAt: 100, pinned: true },
    { id: 'c', updatedAt: 200, pinned: true },
  ]);
  assert.deepEqual(sorted.map((s) => s.id), ['b', 'c', 'a']);

  const session = {
    id: 's-1',
    title: 'Demo',
    status: 'idle',
    provider: 'codex',
    pinned: true,
    tags: ['重要', 'Bug'],
  } as unknown as SessionSummary;

  const html = renderToStaticMarkup(
    createElement(SessionTopMetaStrip, {
      hostId: 'h-1',
      session,
      onTogglePin: () => {},
      onManageTags: () => {},
    }),
  );
  assert.match(html, /data-testid="session-top-meta-strip"/);
  assert.match(html, /data-testid="session-top-pin-btn"/);
  assert.match(html, /aria-pressed="true"/);
  assert.match(html, /重要/);
  assert.match(html, /Bug/);
  assert.match(html, /data-testid="session-top-tags-btn"/);
});

test('v0.1.93: AgentSpeedTodayCard renders stacked layout with USD cost per model and host', () => {
  setLocale('zh-CN');
  const overview = {
    totals: {
      totalTokens: 1000,
      inputTokens: 800,
      outputTokens: 200,
      cacheHitRate: 0.5,
      totalKnownCostUsd: 12.5,
    },
    byModel: [
      { provider: 'codex', model: 'gpt-6.3-astra', totalTokens: 600, totalKnownCostUsd: 8.25 },
      { provider: 'agy', model: 'gemini-4-neon-high', totalTokens: 400, totalKnownCostUsd: 4.25 },
    ],
    byHost: [
      { hostId: 'h1', hostName: 'zgca', sessionsCount: 2, totalTokens: 600, totalKnownCostUsd: 7.5 },
      { hostId: 'h2', hostName: 'win', sessionsCount: 1, totalTokens: 400, totalKnownCostUsd: 5.0 },
    ],
  } as unknown as UsageOverviewResponse;

  const html = renderToStaticMarkup(createElement(AgentSpeedTodayCard, { overview }));
  assert.match(html, /agent-speed-today-breakdowns--stacked/);
  assert.match(html, /\$8\.250/);
  assert.match(html, /\$4\.250/);
  assert.match(html, /\$7\.500/);
  assert.match(html, /\$5\.000/);
});

test('v0.1.93: sanitizeDisplayModelName hides <synthetic> and model picker shows CLI login/missing status', () => {
  setLocale('zh-CN');
  assert.equal(sanitizeDisplayModelName('<synthetic>'), '');
  const resolved = resolveConcreteModel({
    provider: 'claude-code',
    sessionModel: '<synthetic>',
  });
  assert.equal(resolved.displayName, 'claude-sonnet-4-6');

  const unauth = resolveCliModelPickerStatus('claude-code', {
    provider: 'claude-code',
    availability: 'available',
    version: '2.1.138',
    loginStatus: 'unauthenticated',
    cachedAt: 1,
    expiresAt: 2,
    stale: false,
    errorKind: null,
  });
  assert.equal(unauth.blocksUsage, true);
  assert.equal(unauth.kind, 'unauthenticated');
  assert.equal(unauth.loginCommand, 'claude login');

  const missing = resolveCliModelPickerStatus('claude-code', {
    provider: 'claude-code',
    availability: 'missing',
    version: null,
    loginStatus: null,
    cachedAt: 1,
    expiresAt: 2,
    stale: false,
    errorKind: 'cli-missing',
  });
  assert.equal(missing.kind, 'missing');
  assert.equal(missing.blocksUsage, true);

  const triggerHtml = renderToStaticMarkup(
    createElement(ComposerModelEffortTrigger, {
      provider: 'claude-code',
      displayModel: 'claude-sonnet-4-6',
      displayEffort: '',
      cliStatus: unauth,
      open: false,
      disabled: false,
      onToggle: () => {},
    }),
  );
  assert.match(triggerHtml, /data-testid="composer-model-cli-warning"/);
  assert.match(triggerHtml, /未登录/);

  const popoverHtml = renderToStaticMarkup(
    createElement(ComposerModelEffortPopover, {
      open: true,
      models: [],
      activeProvider: 'claude-code',
      providerGroups: [
        {
          provider: 'claude-code',
          label: 'Claude Code',
          enabled: true,
          authStatus: unauth,
          models: [{ id: 'claude-sonnet-4-6', displayName: 'claude-sonnet-4-6', description: null, isDefault: true, defaultReasoningEffort: 'medium', supportedReasoningEfforts: ['medium'] }],
        },
        {
          provider: 'codex',
          label: 'Codex',
          enabled: false,
          authStatus: missing,
          models: [],
        },
      ],
      modelOverride: '',
      effortOverride: '',
      effortOptions: ['medium'],
      onSelectModel: () => {},
      onResetModel: () => {},
      onChangeEffort: () => {},
      onResetEffort: () => {},
      onRefreshCliStatus: () => {},
      onClose: () => {},
    }),
  );
  assert.match(popoverHtml, /data-cli-auth-status="unauthenticated"/);
  assert.match(popoverHtml, /data-cli-auth-status="missing"/);
  assert.match(popoverHtml, /data-testid="composer-cli-status-banner"/);
  assert.match(popoverHtml, /claude login/);
  assert.match(popoverHtml, /data-testid="composer-cli-status-refresh"/);
});
