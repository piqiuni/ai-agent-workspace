import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '../src/i18n/store';
import '../src/i18n/usageCatalogs';
import type { SessionSummary, UsageSpeedSnapshot } from '../src/lib/api';
import {
  normalizeStreamSessionSummary,
  resolveSessionStreamTransport,
} from '../src/views/console/streamSessionSummary';

Object.assign(globalThis, { React });
const { AgentProviderBadge, resolveAgentProvider } = await import(
  '../src/components/AgentProviderBadge'
);
const { AgentSpeedPill, buildSpeedSparklineGeometry } = await import(
  '../src/components/AgentSpeedPill'
);

const webSrc = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src');

function makeSession(overrides: Partial<SessionSummary>): SessionSummary {
  return {
    id: 'paseo:agent-1',
    title: 'Mirror session',
    cwd: 'C:/Projects/demo',
    nativeProjectId: null,
    projectId: null,
    source: 'paseo',
    updatedAt: 1_700_000_000_000,
    createdAt: 1_699_999_000_000,
    status: 'running',
    model: 'gemini-4-neon',
    reasoningEffort: null,
    preview: null,
    liveOwner: 'external',
    ownership: 'linked-readonly',
    ...overrides,
  };
}

test('#644: AgentProviderBadge displays underlying provider for paseo mirrors and keeps Paseo origin in tooltip', () => {
  setLocale('zh-CN');
  const agyMirror = makeSession({ id: 'paseo:d751312e', provider: 'agy', source: 'paseo' });
  assert.deepEqual(resolveAgentProvider(agyMirror), {
    id: 'agy',
    label: 'AGY',
    origin: 'paseo',
  });
  const agyHtml = renderToStaticMarkup(createElement(AgentProviderBadge, { session: agyMirror, compact: true }));
  assert.match(agyHtml, /class="agent-badge agent-badge--agy agent-badge--compact agent-badge--icon-only"/);
  assert.match(agyHtml, /data-agent-provider="agy"/);
  assert.match(agyHtml, /data-origin-source="paseo"/);
  assert.match(agyHtml, /title="AGY · 源自 Paseo"/);
  assert.match(agyHtml, /aria-label="AGY"[^>]*role="img"><svg/);

  const claudeMirror = makeSession({
    id: 'paseo:claude-mirror',
    provider: undefined,
    paseoProvider: 'claude',
    source: 'paseo',
  });
  assert.deepEqual(resolveAgentProvider(claudeMirror), {
    id: 'claude-code',
    label: 'Claude',
    origin: 'paseo',
  });

  const unknownMirror = makeSession({
    id: 'paseo:unknown-mirror',
    provider: undefined,
    paseoProvider: undefined,
    source: 'paseo',
  });
  assert.deepEqual(resolveAgentProvider(unknownMirror), {
    id: 'paseo',
    label: 'Paseo',
    origin: 'paseo',
  });
  setLocale('en-US');
  const enHtml = renderToStaticMarkup(createElement(AgentProviderBadge, { session: agyMirror }));
  assert.match(enHtml, /title="AGY · From Paseo"/);
});

test('#644: paseo mirror sessions route through backend /stream SSE and preserve visibility pause', () => {
  assert.equal(
    resolveSessionStreamTransport({ sessionId: 'paseo:d751312e', agyId: null, provider: 'agy' }),
    'session-sse',
  );
  assert.equal(
    resolveSessionStreamTransport({ sessionId: 'paseo:claude-1', agyId: null, provider: 'claude-code' }),
    'session-sse',
  );
  assert.equal(
    resolveSessionStreamTransport({ sessionId: 'agy:fb027c83', agyId: 'fb027c83', provider: 'agy' }),
    'agy-sse',
  );
  assert.equal(
    resolveSessionStreamTransport({ sessionId: 'claude:abc', agyId: null, provider: 'claude-code' }),
    'claude-rest',
  );

  const normalized = normalizeStreamSessionSummary(
    makeSession({ id: 'paseo:d751312e', provider: 'agy', nativeId: undefined, source: null }),
    { sessionId: 'paseo:d751312e', isPaseo: true, agyId: null, fallbackProvider: 'agy' },
  );
  assert.equal(normalized.source, 'paseo');
  assert.equal(normalized.provider, 'agy');
  assert.equal(normalized.nativeId, 'paseo:d751312e');

  const streamSrc = fs.readFileSync(path.join(webSrc, 'views/console/useSessionStream.ts'), 'utf8');
  assert.doesNotMatch(streamSrc, /if \(isPaseo\)\s*\{/);
  assert.match(streamSrc, /visibilitychange/);
  assert.match(streamSrc, /isDocHidden/);
  assert.ok(streamSrc.split(/\r?\n/).length <= 800);
});

test('#654: AgentSpeedPill renders smooth SVG line chart with gradient fill, latest dot, and bucket tooltips', () => {
  const empty = buildSpeedSparklineGeometry([], 10);
  assert.equal(empty.linePath, '');
  assert.equal(empty.latest, null);

  const single = buildSpeedSparklineGeometry([{ ts: 1, tps: 20, tokens: 100, concurrency: 1 }], 40);
  assert.ok(single.linePath.startsWith('M '));
  assert.ok(!single.linePath.includes('NaN'));
  assert.ok(single.latest);

  const NOW = Date.UTC(2026, 11, 29, 15, 0, 0);
  const sparkline = [0, 12, 48, 0, 32, 74, 60].map((tps, idx) => ({
    ts: NOW - (6 - idx) * 5_000,
    tps,
    tokens: tps * 5,
    concurrency: tps > 0 ? 1 : 0,
  }));
  const multi = buildSpeedSparklineGeometry(sparkline, 74);
  assert.ok(multi.linePath.includes(' C '));
  assert.ok(!multi.linePath.includes('NaN'));
  for (const pt of multi.points) {
    assert.ok(pt.y >= 4 && pt.y <= 28, `point y out of bounds: ${pt.y}`);
  }

  const speedSnap: UsageSpeedSnapshot = {
    generatedAt: NOW,
    activeConcurrency: 1,
    streamingConcurrency: 1,
    thinkingConcurrency: 0,
    currentTps: 60,
    endToEndTps: 45,
    postTtftTps: 60,
    ttftMs: 900,
    peakTps60s: 74,
    avgTps60s: 32,
    outputTokens60s: 1100,
    totalTokens60s: 2600,
    slowdownDetected: false,
    slowdownReason: null,
    sparkline,
    byHost: [
      {
        hostId: 'h-zgca',
        hostName: 'ZGCA',
        activeConcurrency: 1,
        currentTps: 60,
        endToEndTps: 45,
        postTtftTps: 60,
        ttftMs: 900,
        outputTokens60s: 1100,
        totalTokens60s: 2600,
        providers: ['agy'],
      },
    ],
    activeSessions: [
      {
        hostId: 'h-zgca',
        hostName: 'ZGCA',
        provider: 'agy',
        sessionId: 'agy:09ef0519',
        model: 'gemini-4-neon',
        active: true,
        activityState: 'streaming',
        currentTps: 60,
        endToEndTps: 45,
        postTtftTps: 60,
        ttftMs: 900,
        outputTokens60s: 1100,
        totalTokens60s: 2600,
        lastEventAt: NOW,
      },
    ],
  };

  const html = renderToStaticMarkup(
    createElement(AgentSpeedPill, { initialSpeed: speedSnap, initialOpen: true, autoLoad: false }),
  );
  assert.doesNotMatch(html, /agent-speed-spark__bar/);
  assert.match(html, /<linearGradient /);
  assert.match(html, /class="agent-speed-spark__area"/);
  assert.match(html, /class="agent-speed-spark__line"/);
  assert.match(html, /class="agent-speed-spark__dot is-lit"/);
  assert.match(html, /<title>74\.0 tok\/s<\/title>/);
  assert.match(html, /<title>0 tok\/s<\/title>/);

  const css = fs.readFileSync(path.join(webSrc, 'styles/components/38-usage-analytics.css'), 'utf8');
  const sparkLines = css.split(/\r?\n/).filter((line) => line.includes('.agent-speed-spark__'));
  for (const line of sparkLines) {
    assert.equal(/#[0-9a-fA-F]{3,8}\b|rgba?\s*\(/i.test(line), false, `no literal color in: ${line}`);
  }
});
