import assert from 'node:assert/strict';
import test from 'node:test';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '../src/i18n/store';
import '../src/i18n/usageCatalogs';
import type { UsageSpeedSessionItem, UsageSpeedSnapshot } from '../src/lib/api';

Object.assign(globalThis, { React });
const { AgentSpeedSessionList } = await import('../src/views/usage/AgentSpeedSessionList');
const { AgentSpeedPill } = await import('../src/components/AgentSpeedPill');

const NOW = Date.UTC(2026, 11, 27, 3, 0, 0);

function makeSessions(count: number): UsageSpeedSessionItem[] {
  return Array.from({ length: count }, (_, idx) => ({
    hostId: idx % 2 === 0 ? 'h-win' : 'h-zgca',
    hostName: idx % 2 === 0 ? 'win' : 'zgca',
    provider: idx % 3 === 0 ? 'agy' : idx % 3 === 1 ? 'claude-code' : 'codex',
    sessionId: `sess-${idx + 1}`,
    model: `model-${idx + 1}`,
    active: true,
    activityState: 'streaming',
    currentTps: 20 + idx,
    endToEndTps: 20 + idx,
    postTtftTps: 25 + idx,
    ttftMs: 500,
    outputTokens60s: 200,
    totalTokens60s: 400,
    lastEventAt: NOW - idx * 100,
  }));
}

function makeSnapshot(count: number): UsageSpeedSnapshot {
  const activeSessions = makeSessions(count);
  return {
    generatedAt: NOW,
    activeConcurrency: count,
    streamingConcurrency: count,
    thinkingConcurrency: 0,
    currentTps: count * 20,
    endToEndTps: count * 20,
    postTtftTps: count * 25,
    ttftMs: 500,
    peakTps60s: count * 25,
    avgTps60s: count * 15,
    outputTokens60s: count * 200,
    totalTokens60s: count * 400,
    slowdownDetected: false,
    slowdownReason: null,
    sparkline: [{ ts: NOW - 5000, tps: 100, tokens: 500, concurrency: count }],
    byHost: [
      {
        hostId: 'h-win',
        hostName: 'win',
        activeConcurrency: Math.ceil(count / 2),
        currentTps: 100,
        outputTokens60s: 1000,
        totalTokens60s: 2000,
        providers: ['agy', 'codex'],
      },
    ],
    activeSessions,
  };
}

test('AgentSpeedSessionList renders up to 16 active sessions instead of truncating at 6', () => {
  setLocale('zh-CN');
  const html = renderToStaticMarkup(
    createElement(AgentSpeedSessionList, {
      byHost: makeSnapshot(20).byHost,
      activeSessions: makeSessions(20),
      tpsMode: 'end_to_end',
    }),
  );
  const rows = html.match(/data-testid="agent-speed-session-host"/g) ?? [];
  assert.equal(rows.length, 16);
  assert.match(html, /model-16/);
  assert.doesNotMatch(html, /model-17/);
});

test('AgentSpeedPill popover caps at 8 visible rows and renders +N overflow badge when > 8 active sessions', () => {
  setLocale('zh-CN');
  const html12 = renderToStaticMarkup(
    createElement(AgentSpeedPill, {
      initialSpeed: makeSnapshot(12),
      initialOpen: true,
      autoLoad: false,
    }),
  );
  const rows12 = html12.match(/data-testid="agent-speed-popover-session-host"/g) ?? [];
  assert.equal(rows12.length, 8);
  assert.match(html12, /data-testid="agent-speed-popover-overflow">\+4</);

  setLocale('en-US');
  const html8 = renderToStaticMarkup(
    createElement(AgentSpeedPill, {
      initialSpeed: makeSnapshot(8),
      initialOpen: true,
      autoLoad: false,
    }),
  );
  const rows8 = html8.match(/data-testid="agent-speed-popover-session-host"/g) ?? [];
  assert.equal(rows8.length, 8);
  assert.doesNotMatch(html8, /agent-speed-popover-overflow/);
});
