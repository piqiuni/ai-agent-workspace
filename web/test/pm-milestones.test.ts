import assert from 'node:assert/strict';
import test from 'node:test';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { PlanMilestonesTab } from '../src/views/plan/PlanMilestonesTab';
import { setLocale } from '../src/i18n/store';
import { milestones as zh } from '../src/i18n/locales/zh-CN/milestones';
import { milestones as en } from '../src/i18n/locales/en-US/milestones';
import { configureHubClient, createHubClient, ApiError } from '../src/lib/api/core';
import { getPmMilestones } from '../src/lib/api/pmMilestones';
import type { ProjectMilestoneView } from '../src/lib/api/types/pmMilestones';

const fixture: ProjectMilestoneView = { projectId: 'p1', sampledAt: '2026-12-15T00:00:00Z',
  timeZone: 'UTC', nodes: [], unscheduled: [], next: null, diagnostics: [
    { code: 'missing_document', path: 'docs/roadmap.md', ref: null, detail: 'roadmap' },
  ] };

test('milestone unavailable is explicit and does not expose stale successful fixture in GitHub mode', () => {
  setLocale('en-US');
  const html = renderToStaticMarkup(React.createElement(PlanMilestonesTab,
    { projectId: 'p1', mode: 'github', initialData: fixture }));
  assert.match(html, /Planning source unavailable/);
  assert.match(html, /GitHub phase compatibility/);
  assert.doesNotMatch(html, /No phases or milestones/);
  assert.doesNotMatch(html, /missing_document/);
});

test('configured empty planning keeps source diagnostics visible and catalogs have matching keys', () => {
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort());
  for (const locale of ['en-US', 'zh-CN'] as const) {
    setLocale(locale);
    const html = renderToStaticMarkup(React.createElement(PlanMilestonesTab,
      { projectId: 'p1', mode: 'markdown', initialData: fixture }));
    assert.match(html, /missing_document/);
    assert.match(html, /docs\/roadmap.md/);
    assert.doesNotMatch(html, /⟦/);
  }
});

test('first render cannot expose a previous project fixture before effects clear it', () => {
  const html = renderToStaticMarkup(React.createElement(PlanMilestonesTab,
    { projectId: 'p2', mode: 'markdown', initialData: fixture }));
  assert.doesNotMatch(html, /missing_document|docs\/roadmap.md/);
});

test('client encodes project/timezone and preserves unavailable as an error', async () => {
  let requested = '';
  configureHubClient(createHubClient({ fetcher: async (input) => {
    requested = String(input);
    return new Response(JSON.stringify({ error: { code: 'config_source_ambiguous', message: 'Source unavailable' } }),
      { status: 409, headers: { 'Content-Type': 'application/json' } });
  } }));
  try {
    await assert.rejects(getPmMilestones('project/a', 'America/New_York'),
      (error: unknown) => error instanceof ApiError && error.status === 409);
    assert.match(requested, /project%2Fa/);
    assert.match(requested, /America%2FNew_York/);
  } finally { configureHubClient(createHubClient()); }
});
