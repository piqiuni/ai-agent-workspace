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
import type { UsageSpeedSnapshot } from '../src/lib/api';
import {
  DEFAULT_USAGE_SPEED_PANEL,
  saveUsageSpeedPrefs,
  selectSpeedForPrefs,
} from '../src/lib/usageSpeedPrefs';

Object.assign(globalThis, { React });
const { AgentSpeedPanel } = await import('../src/views/usage/AgentSpeedPanel');
const { AgentSpeedPill } = await import('../src/components/AgentSpeedPill');
const { UsageSpeedPanelSettings } = await import('../src/views/usage/UsageSpeedPanelSettings');

const webSrc = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src');
const NOW = Date.UTC(2026, 11, 27, 2, 0, 0);

const multiHostSnapshot: UsageSpeedSnapshot = {
  generatedAt: NOW,
  activeConcurrency: 2,
  streamingConcurrency: 2,
  thinkingConcurrency: 0,
  currentTps: 65,
  endToEndTps: 40,
  postTtftTps: 88.5,
  ttftMs: 1400,
  peakTps60s: 120,
  avgTps60s: 30,
  outputTokens60s: 1800,
  totalTokens60s: 4200,
  slowdownDetected: false,
  slowdownReason: null,
  sparkline: [{ ts: NOW - 5000, tps: 65, tokens: 325, concurrency: 2 }],
  byHost: [
    {
      hostId: 'h-win',
      hostName: 'win',
      activeConcurrency: 1,
      currentTps: 15,
      endToEndTps: 12,
      postTtftTps: 28.5,
      ttftMs: 1200,
      outputTokens60s: 400,
      totalTokens60s: 1000,
      providers: ['agy'],
    },
    {
      hostId: 'h-zgca',
      hostName: 'zgca',
      activeConcurrency: 1,
      currentTps: 50,
      endToEndTps: 28,
      postTtftTps: 60,
      ttftMs: 1600,
      outputTokens60s: 1400,
      totalTokens60s: 3200,
      providers: ['codex'],
    },
  ],
  activeSessions: [
    {
      hostId: 'h-win',
      hostName: 'win',
      provider: 'agy',
      sessionId: 'agy:win-1',
      model: 'gemini-4-neon',
      active: true,
      activityState: 'streaming',
      currentTps: 15,
      endToEndTps: 12,
      postTtftTps: 28.5,
      ttftMs: 1200,
      outputTokens60s: 400,
      totalTokens60s: 1000,
      lastEventAt: NOW,
    },
    {
      hostId: 'h-zgca',
      hostName: 'zgca',
      provider: 'codex',
      sessionId: 'codex-zgca-1',
      model: 'gpt-6.3-astra',
      active: true,
      activityState: 'streaming',
      currentTps: 50,
      endToEndTps: 28,
      postTtftTps: 60,
      ttftMs: 1600,
      outputTokens60s: 1400,
      totalTokens60s: 3200,
      lastEventAt: NOW,
    },
  ],
};

test('selectSpeedForPrefs filters top-level metrics by hostIds and switches dual TPS modes', () => {
  const filteredWin = selectSpeedForPrefs(multiHostSnapshot, {
    ...DEFAULT_USAGE_SPEED_PANEL,
    hostIds: ['h-win'],
    tpsMode: 'end_to_end',
  });
  assert.equal(filteredWin.concurrency, 1);
  assert.equal(filteredWin.displayTps, 12);
  assert.equal(filteredWin.tokens60s, 400);
  assert.equal(filteredWin.peakTps, 15);
  assert.deepEqual(filteredWin.activeHostNames, ['win']);

  const filteredWinPost = selectSpeedForPrefs(multiHostSnapshot, {
    ...DEFAULT_USAGE_SPEED_PANEL,
    hostIds: ['h-win'],
    tpsMode: 'post_ttft',
  });
  assert.equal(filteredWinPost.displayTps, 28.5);
  assert.equal(filteredWinPost.peakTps, 28.5);
});

test('AgentSpeedPanel and AgentSpeedPill show Recently finished + host badge instead of 0 active standby, and toggle TPS modes', () => {
  setLocale('zh-CN');
  saveUsageSpeedPrefs({ ...DEFAULT_USAGE_SPEED_PANEL, hostIds: [], tpsMode: 'post_ttft' });

  const activePanelHtml = renderToStaticMarkup(
    createElement(AgentSpeedPanel, { initialSpeed: multiHostSnapshot, autoLoad: false }),
  );
  assert.match(activePanelHtml, /data-tps-mode="post_ttft"/);
  assert.match(activePanelHtml, /88\.5 tok\/s/);
  assert.match(activePanelHtml, /data-testid="agent-speed-tps-hosts"[^>]*>win 28\.5 · zgca 60/);
  assert.match(activePanelHtml, /data-testid="agent-speed-session-host">win/);
  assert.match(activePanelHtml, /data-testid="agent-speed-session-host">zgca/);
  assert.match(activePanelHtml, /data-testid="agent-speed-tps-mode-toggle"/);
  assert.match(activePanelHtml, /全过程 TPS/);
  assert.match(activePanelHtml, /纯输出 TPS/);

  const multiPillHtml = renderToStaticMarkup(
    createElement(AgentSpeedPill, { initialSpeed: multiHostSnapshot, initialOpen: true, autoLoad: false }),
  );
  assert.doesNotMatch(multiPillHtml, /data-testid="agent-speed-pill-host"/);
  assert.match(multiPillHtml, /data-testid="agent-speed-popover-session-host">win/);
  assert.match(multiPillHtml, /data-testid="agent-speed-popover-session-host">zgca/);

  const finishedSnap: UsageSpeedSnapshot = {
    ...multiHostSnapshot,
    activeConcurrency: 0,
    currentTps: 27.5,
    endToEndTps: 27.5,
    postTtftTps: 50,
    byHost: [{ ...multiHostSnapshot.byHost[0]!, activeConcurrency: 0, endToEndTps: 27.5, postTtftTps: 50 }],
    activeSessions: [{ ...multiHostSnapshot.activeSessions[0]!, active: false, endToEndTps: 27.5, postTtftTps: 50 }],
  };
  saveUsageSpeedPrefs({ ...DEFAULT_USAGE_SPEED_PANEL, hostIds: [], tpsMode: 'end_to_end' });
  const finishedPanelHtml = renderToStaticMarkup(
    createElement(AgentSpeedPanel, { initialSpeed: finishedSnap, autoLoad: false }),
  );
  assert.match(finishedPanelHtml, /刚完成 · 余波 · win/);
  assert.doesNotMatch(finishedPanelHtml, /0 并发 · 待命/);

  const finishedPillHtml = renderToStaticMarkup(
    createElement(AgentSpeedPill, { initialSpeed: finishedSnap, autoLoad: false }),
  );
  assert.match(finishedPillHtml, /刚完成 · 余波 · 27\.5 tok\/s/);
  assert.doesNotMatch(finishedPillHtml, /data-testid="agent-speed-pill-host"/);

  // English locale & settings select check
  setLocale('en-US');
  const enFinished = renderToStaticMarkup(
    createElement(AgentSpeedPanel, { initialSpeed: finishedSnap, autoLoad: false }),
  );
  assert.match(enFinished, /Recently finished · win/);
  const settingsHtml = renderToStaticMarkup(
    createElement(UsageSpeedPanelSettings, {
      config: { ...DEFAULT_USAGE_SPEED_PANEL, tpsMode: 'post_ttft' },
      hosts: [{ id: 'h-win', name: 'win' }],
      onChange: () => {},
    }),
  );
  assert.match(settingsHtml, /data-testid="usage-speed-tps-mode-select"/);
  assert.match(settingsHtml, /Post-TTFT TPS/);

  // Line budget guard
  const panelLines = fs.readFileSync(path.join(webSrc, 'views/usage/AgentSpeedPanel.tsx'), 'utf8').split(/\r?\n/).length;
  assert.ok(panelLines <= 300, `AgentSpeedPanel.tsx must stay <= 300 lines (got ${panelLines})`);
  saveUsageSpeedPrefs(DEFAULT_USAGE_SPEED_PANEL);
});
