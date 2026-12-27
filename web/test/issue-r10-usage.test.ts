import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  classifyUsageError,
  normalizeSpeedSnapshot,
  normalizeUsageHosts,
  normalizeUsageOverview,
  normalizeUsageSessions,
} from '../src/views/usage/usagePayload';
import { zhCN } from '../src/i18n/locales/zh-CN';
import { enUS } from '../src/i18n/locales/en-US';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const read = (rel: string) => fs.readFileSync(path.resolve(HERE, '..', rel), 'utf8');

test('overview normalisation defaults every collection the view reads .length from', () => {
  const o = normalizeUsageOverview({ range: '7d' } as never)!;
  for (const k of ['daily', 'byModel', 'byProvider', 'quotas', 'budgets', 'subscriptionWindows'] as const) {
    assert.deepEqual(o[k], [], k);
  }
  assert.equal(o.totals.totalTokens, 0);
  assert.equal(o.syncMeta.hostsTotal, 0);
  assert.equal(normalizeUsageOverview(null), null);
  assert.equal(normalizeUsageOverview(undefined), null);
});

test('hosts / sessions normalisation tolerates missing arrays', () => {
  assert.deepEqual(normalizeUsageHosts({ range: '7d' } as never)!.hosts, []);
  const h = normalizeUsageHosts({ range: '7d', hosts: [{ hostId: 'win' }] } as never)!;
  assert.deepEqual(h.hosts[0]!.providers, []);
  const s = normalizeUsageSessions({ range: '7d', sessions: [{ sessionId: 'a' }] } as never)!;
  assert.deepEqual((s.sessions[0] as unknown as { models: unknown[] }).models, []);
  assert.equal(normalizeUsageSessions({} as never)!.sessions.length, 0);
});

test('speed snapshot normalisation: arrays defaulted and concurrency never 0 while TPS > 0', () => {
  const s = normalizeSpeedSnapshot({ generatedAt: 1, activeConcurrency: 0, currentTps: 12 } as never)!;
  assert.deepEqual(s.sparkline, []);
  assert.deepEqual(s.byHost, []);
  assert.deepEqual(s.activeSessions, []);
  assert.ok(s.activeConcurrency >= 1);
  const idle = normalizeSpeedSnapshot({ generatedAt: 1, activeConcurrency: 0, currentTps: 0 } as never)!;
  assert.equal(idle.activeConcurrency, 0);
  assert.equal(normalizeSpeedSnapshot(null), null);
});

test('error classification never relies on raw message as headline', () => {
  assert.equal(classifyUsageError({ status: 401 }), 'auth');
  assert.equal(classifyUsageError({ status: 503 }), 'server');
  assert.equal(classifyUsageError(new TypeError('Failed to fetch')), 'network');
  assert.equal(classifyUsageError(new TypeError("Cannot read properties of undefined (reading 'length')")), 'unknown');
});

test('view wires designed error state, boundary, and keeps raw message inside details', () => {
  const view = read('src/views/usage/UsageAnalyticsView.tsx');
  assert.match(view, /<UsageErrorState/);
  assert.match(view, /UsageRenderBoundary/);
  assert.doesNotMatch(view, /<span>\{error\}<\/span>/);
  const state = read('src/views/usage/UsageErrorState.tsx');
  assert.match(state, /<details/);
  assert.match(state, /usage-error-retry/);
  const css = read('src/styles/components/38-usage-analytics.css');
  const block = css.slice(css.indexOf('Round 10'));
  assert.doesNotMatch(block, /#[0-9a-fA-F]{3,8}\b|rgba?\(|hsl\(|backdrop-filter/);
  assert.match(block, /var\(--fs-/);
  assert.ok(read('src/views/usage/AgentSpeedPanel.tsx').split('\n').length <= 300);
});

test('i18n keys exist in zh and en', () => {
  for (const k of ['title', 'retry', 'details', 'hint.network', 'hint.auth', 'hint.server', 'hint.unknown']) {
    const key = `usage.errorState.${k}`;
    assert.ok((zhCN as Record<string, string>)[key], `zh ${key}`);
    assert.ok((enUS as Record<string, string>)[key], `en ${key}`);
  }
});
