import assert from 'node:assert/strict';
import test from 'node:test';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '../src/i18n/store';
import '../src/i18n/usageCatalogs';
import type {
  UsageSpeedSnapshot,
  UsageTpsMetric,
  UsageTrustedTpsMetrics,
} from '../src/lib/api';
import {
  DEFAULT_USAGE_SPEED_PANEL,
  saveUsageSpeedPrefs,
  selectSpeedForPrefs,
} from '../src/lib/usageSpeedPrefs';

Object.assign(globalThis, { React });
const { TrustedTpsMetrics } = await import('../src/views/usage/TrustedTpsMetrics');
const { AgentSpeedPanel } = await import('../src/views/usage/AgentSpeedPanel');

function metric(overrides: Partial<UsageTpsMetric>): UsageTpsMetric {
  return {
    value: 20,
    unit: 'tokens_per_second',
    state: 'available',
    source: 'provider_usage',
    clockDomain: 'provider-a',
    clientClockDomain: 'client-a',
    observedAtClientMonotonicMs: 500,
    staleAfterMs: 5_000,
    tokens: 20,
    windowMs: 1_000,
    reason: null,
    ...overrides,
  };
}

const trustedTps: UsageTrustedTpsMetrics = {
  provider: metric({ value: 20, contributingTurns: 3 }),
  display: metric({
    value: 100,
    state: 'stale',
    source: 'client_stream',
    reason: 'source_stale',
  }),
  endToEnd: metric({
    value: null,
    state: 'unavailable',
    source: 'client_dispatch_terminal',
    reason: 'missing_provider_usage',
    tokens: null,
    windowMs: null,
  }),
  scope: 'terminal',
};

test('trusted TPS follows the existing Host visibility filter', () => {
  const second = {
    ...trustedTps,
    provider: metric({ value: 40 }),
  };
  const snapshot = {
    generatedAt: 1_000,
    activeConcurrency: 2,
    currentTps: 60,
    peakTps60s: 60,
    avgTps60s: 60,
    outputTokens60s: 60,
    totalTokens60s: 60,
    slowdownDetected: false,
    slowdownReason: null,
    sparkline: [],
    byHost: [
      {
        hostId: 'host-a',
        hostName: 'A',
        activeConcurrency: 1,
        currentTps: 20,
        outputTokens60s: 20,
        totalTokens60s: 20,
        providers: ['codex'],
        trustedTps,
      },
      {
        hostId: 'host-b',
        hostName: 'B',
        activeConcurrency: 1,
        currentTps: 40,
        outputTokens60s: 40,
        totalTokens60s: 40,
        providers: ['codex'],
        trustedTps: second,
      },
    ],
    activeSessions: [],
    trustedTps: {
      ...trustedTps,
      provider: metric({ value: 60 }),
    },
  } satisfies UsageSpeedSnapshot;
  const view = selectSpeedForPrefs(snapshot, {
    ...DEFAULT_USAGE_SPEED_PANEL,
    hostIds: ['host-b'],
  });
  assert.equal(view.trustedTps.provider.value, 40);
  assert.equal(view.trustedTps.provider.contributingTurns, 1);
});

test('trusted TPS definitions render distinct labels, values, stale state, and tooltips', () => {
  setLocale('en-US');
  const html = renderToStaticMarkup(
    createElement(TrustedTpsMetrics, { metrics: trustedTps }),
  );
  assert.match(html, /data-testid="trusted-tps-definitions"/);
  assert.match(html, /Provider TPS/);
  assert.match(html, /Display TPS/);
  assert.match(html, /End-to-end TPS/);
  assert.match(html, /20\.0 tok\/s/);
  assert.match(html, /100 tok\/s/);
  assert.match(html, /Latest completed turns/);
  assert.match(html, /Turns: 3/);
  assert.match(html, /data-testid="trusted-tps-display"[^>]*data-state="stale"/);
  assert.match(html, /Stale · last trustworthy value retained/);
  assert.match(html, /Unavailable/);
  assert.match(html, /provider generation interval/);
  assert.match(html, /client monotonic receipt interval/);
  assert.match(html, /dispatch acceptance to the terminal projection/);

  setLocale('zh-CN');
  const zh = renderToStaticMarkup(
    createElement(TrustedTpsMetrics, { metrics: trustedTps }),
  );
  assert.match(zh, /Provider TPS/);
  assert.match(zh, /已过期 · 保留上次可信值/);
  assert.match(zh, /包含排队、模型与传输时间/);
});

test('AgentSpeedPanel exposes the trusted definitions beside the legacy live TPS view', () => {
  setLocale('en-US');
  saveUsageSpeedPrefs({ ...DEFAULT_USAGE_SPEED_PANEL, metrics: {
    ...DEFAULT_USAGE_SPEED_PANEL.metrics,
    tps: true,
  } });
  const snapshot: UsageSpeedSnapshot = {
    generatedAt: 1_000,
    activeConcurrency: 1,
    currentTps: 20,
    peakTps60s: 20,
    avgTps60s: 20,
    outputTokens60s: 20,
    totalTokens60s: 20,
    slowdownDetected: false,
    slowdownReason: null,
    sparkline: [{ ts: 1_000, tps: 20, tokens: 20, concurrency: 1 }],
    byHost: [{
      hostId: 'host-a',
      hostName: 'Host A',
      activeConcurrency: 1,
      currentTps: 20,
      outputTokens60s: 20,
      totalTokens60s: 20,
      providers: ['codex'],
      trustedTps,
    }],
    activeSessions: [{
      hostId: 'host-a',
      hostName: 'Host A',
      provider: 'codex',
      sessionId: 'session-a',
      model: 'gpt-test',
      active: true,
      currentTps: 20,
      outputTokens60s: 20,
      totalTokens60s: 20,
      lastEventAt: 1_000,
      trustedTps,
    }],
    trustedTps,
  };
  const html = renderToStaticMarkup(
    createElement(AgentSpeedPanel, { initialSpeed: snapshot, autoLoad: false }),
  );
  assert.match(html, /data-testid="agent-speed-panel"/);
  assert.match(html, /data-testid="trusted-tps-definitions"/);
  assert.match(html, /Provider TPS/);
  assert.match(html, /End-to-end TPS/);
  assert.match(html, /data-testid="trusted-tps-host-host-a"/);
  assert.match(html, /data-testid="trusted-tps-session-host-a-codex-session-a"/);
  saveUsageSpeedPrefs(DEFAULT_USAGE_SPEED_PANEL);
});
