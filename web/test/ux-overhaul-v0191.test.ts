import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '../src/i18n/store';
import type { Host, SessionSummary } from '../src/lib/api';
import { applyMarkdownListAutoIndent } from '../src/lib/composerMarkdownEdit';
import { parseHandoffUserMessage } from '../src/lib/handoffPromptParse';
import { sanitizeSessionDisplayTitle } from '../src/lib/sessionTitle';
import { Markdown } from '../src/lib/markdown';
import { TranscriptStore } from '../src/lib/transcriptStore';
import {
  buildAiErrorAnalyzePrompt,
  dispatchAiErrorAnalyze,
  SOVREL_AI_ANALYZE_ERROR_EVENT,
  type AiErrorAnalyzeDetail,
} from '../src/lib/aiErrorAnalyze';

Object.assign(globalThis, { React });
setLocale('zh-CN');

const { CollapsibleRecentSection } = await import('../src/components/rail/CollapsibleRecentSection');
const { AgentProviderBadge } = await import('../src/components/AgentProviderBadge');
const { AgentSpeedPill } = await import('../src/components/AgentSpeedPill');
const { TurnSection } = await import('../src/components/transcript/TurnSection');
const { TurnFooterBar } = await import('../src/components/transcript/TurnFooterBar');
const { AiErrorAnalyzeButton } = await import('../src/components/AiErrorAnalyzeButton');

const here = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(here, '..');

function makeHost(id: string, name: string): Host {
  return {
    id,
    name,
    kind: 'local',
    enabled: true,
    status: 'online',
    lastSeenAt: 1000,
    error: null,
    serverVersion: '0.1.91',
  };
}

function makeSession(hostId: string, id: string, title: string, extra: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    hostId,
    title,
    cwd: 'C:/Projects/demo',
    nativeProjectId: null,
    projectId: null,
    source: null,
    updatedAt: 5000,
    createdAt: 4000,
    status: 'idle',
    model: null,
    reasoningEffort: null,
    preview: null,
    liveOwner: 'hub',
    ownership: 'hub-owned',
    provider: 'codex',
    archived: false,
    ...extra,
  };
}

test('CollapsibleRecentSection prioritizes running sessions, filters archive mode, and folds handoff chains', () => {
  const host = makeHost('h1', 'win');
  const sessions = [
    makeSession('h1', 's-idle', 'Idle old', { updatedAt: 10_000, status: 'idle' }),
    makeSession('h1', 's-run', 'Running task', { updatedAt: 1_000, status: 'running' }),
    makeSession('h1', 's-arch', 'Archived item', { updatedAt: 20_000, archived: true }),
    makeSession('h1', 's-chain-1', 'Chain Codex', {
      updatedAt: 5_000,
      provider: 'codex',
      turnLinkGroupId: 'grp-1',
      linkedProviders: ['codex', 'agy'],
    }),
    makeSession('h1', 's-chain-2', 'Chain AGY', {
      updatedAt: 6_000,
      provider: 'agy',
      turnLinkGroupId: 'grp-1',
      linkedProviders: ['codex', 'agy'],
    }),
  ];
  const html = renderToStaticMarkup(
    createElement(CollapsibleRecentSection, {
      hosts: [host],
      sessionsByHost: new Map([['h1', sessions]]),
      selectedHostId: null,
      selectedSessionId: null,
      archiveFilter: 'active',
      unread: new Set(),
      onSelectSession: () => {},
    }),
  );
  assert.match(html, /data-testid="rail-recent-collapsible"/);
  assert.match(html, /data-testid="rail-recent-running-count"/);
  assert.match(html, /Running task/);
  assert.doesNotMatch(html, /Archived item/);
  assert.match(html, /Chain AGY/);
  assert.doesNotMatch(html, /Chain Codex/);
  assert.match(html, /rail-chain-icons/);
  assert.ok(html.indexOf('Running task') < html.indexOf('Idle old'));
});

test('AgentProviderBadge renders pure icon-only glyphs by default', () => {
  for (const prov of ['codex', 'agy', 'claude-code', 'paseo'] as const) {
    const html = renderToStaticMarkup(createElement(AgentProviderBadge, { provider: prov, compact: true }));
    assert.match(html, /agent-badge--icon-only/);
    assert.match(html, /<svg/);
    assert.doesNotMatch(html, />Codex<|>AGY<|>Claude<|>Paseo</);
  }
});

test('TurnSection Option A folds earlier narration messages and TurnFooterBar renders a single timestamp span', () => {
  setLocale('en-US');
  const completedAt = new Date(2026, 11, 31, 4, 20, 0).getTime();
  const store = new TranscriptStore();
  store.reset([
    {
      id: 'turn-multi',
      status: 'completed',
      startedAt: completedAt - 5600,
      completedAt,
      items: [
        { id: 'u1', type: 'userMessage', text: 'Check report' },
        { id: 'a1', type: 'agentMessage', text: 'First checking files.' },
        { id: 'a2', type: 'agentMessage', text: 'Now reading logs.' },
        { id: 'a3', type: 'agentMessage', text: 'Final verified answer.' },
      ],
    },
  ]);
  const turn = store.getStructure()[0]!;
  const html = renderToStaticMarkup(
    createElement(TurnSection, {
      sessionId: 's1',
      turnId: turn.id,
      turnView: turn,
      itemIds: turn.itemIds,
      store,
      showActivity: false,
      isActivityExpanded: false,
      isToolsCollapsed: false,
      isEagerMediaTurn: false,
      fallbackUsage: null,
      onToggleActivity: () => {},
      onToggleTools: () => {},
    }),
  );
  assert.match(html, /Final verified answer\./);
  assert.doesNotMatch(html, /First checking files\./);
  assert.doesNotMatch(html, /Now reading logs\./);
  assert.doesNotMatch(html, /Agent reply/);

  const footerHtml = renderToStaticMarkup(
    createElement(TurnFooterBar, { sessionId: 's1', turn, store }),
  );
  assert.equal((footerHtml.match(/turn-footer-meta__time/g) ?? []).length, 1);
  assert.doesNotMatch(footerHtml, /turn-footer-meta__absolute/);
});

test('Markdown list auto-indent and inline emphasis work as expected', () => {
  assert.deepEqual(applyMarkdownListAutoIndent('1.', '1. ', 3), {
    text: '  1. ',
    selectionStart: 5,
    selectionEnd: 5,
  });
  assert.deepEqual(applyMarkdownListAutoIndent('-', '- ', 2), {
    text: '  - ',
    selectionStart: 4,
    selectionEnd: 4,
  });
  assert.equal(applyMarkdownListAutoIndent('```ts\n1.', '```ts\n1. ', 9), null);
  assert.equal(applyMarkdownListAutoIndent('  1.', '  1. ', 5), null);

  const mdHtml = renderToStaticMarkup(createElement(Markdown, { source: 'adsf*asd*sadf and **bold**' }));
  assert.match(mdHtml, /<em>asd<\/em>/);
  assert.match(mdHtml, /<strong>bold<\/strong>/);
});

test('AgentSpeedPill removes slowdown warning and renders non-slowdown state', () => {
  const html = renderToStaticMarkup(
    createElement(AgentSpeedPill, {
      autoLoad: false,
      initialOpen: true,
      initialSpeed: {
        generatedAt: Date.now(),
        activeConcurrency: 1,
        currentTps: 2.1,
        peakTps60s: 2.1,
        avgTps60s: 2.1,
        outputTokens60s: 42,
        totalTokens60s: 42,
        slowdownDetected: true,
        slowdownReason: 'low_tps',
        sparkline: [],
        byHost: [],
        activeSessions: [],
      },
    }),
  );
  assert.match(html, /data-speed-slowdown="false"/);
  assert.doesNotMatch(html, /速率偏慢|slowdown detected|slowdown warning|is-slowdown/i);
});

test('parseHandoffUserMessage and sanitizeSessionDisplayTitle strip handoff context envelopes', () => {
  const raw = [
    '[Cross-Agent Handoff Context]',
    '- Source Agent: Codex',
    '- Conversation: Test model',
    '',
    '### Recent Conversation Summary — Full History (1 turn(s))',
    '1. User: hello',
    '',
    '### Next Turn Instruction',
    '现在是什么模型',
  ].join('\n');
  const parsed = parseHandoffUserMessage(raw);
  assert.equal(parsed.isHandoff, true);
  assert.equal(parsed.metaSummary, 'Codex');
  assert.equal(parsed.userText, '现在是什么模型');
  assert.equal(sanitizeSessionDisplayTitle(raw), '现在是什么模型');
});

test('AiErrorAnalyzeButton renders and dispatchAiErrorAnalyze emits structured RW prompt event', () => {
  const btnHtml = renderToStaticMarkup(
    createElement(AiErrorAnalyzeButton, { errorMessage: 'boom', source: 'tool' }),
  );
  assert.match(btnHtml, /ai-error-analyze-btn/);

  const prompt = buildAiErrorAnalyzePrompt(
    { errorMessage: 'TypeError: x is undefined', source: 'tool', cwd: '/repo' },
    'zh-CN',
  );
  assert.match(prompt, /读写修复模式/);
  assert.match(prompt, /TypeError: x is undefined/);

  const prevWin = (globalThis as { window?: unknown }).window;
  const received: AiErrorAnalyzeDetail[] = [];
  const fakeWin = new EventTarget();
  (fakeWin as unknown as { addEventListener: EventTarget['addEventListener'] }).addEventListener(
    SOVREL_AI_ANALYZE_ERROR_EVENT,
    (ev) => received.push((ev as CustomEvent<AiErrorAnalyzeDetail>).detail),
  );
  (globalThis as { window?: unknown }).window = fakeWin;
  try {
    dispatchAiErrorAnalyze({ errorMessage: '  failed exit 1  ', source: 'composer' });
    assert.equal(received.length, 1);
    assert.equal(received[0]!.errorMessage, 'failed exit 1');
  } finally {
    (globalThis as { window?: unknown }).window = prevWin;
  }
});

test('94-ux-polish-v0191.css uses zero literal hex/rgb colors and zero backdrop-filter blur', () => {
  const css = fs.readFileSync(
    path.join(webRoot, 'src/styles/components/94-ux-polish-v0191.css'),
    'utf8',
  );
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(clean), false, 'no raw hex literals');
  assert.equal(/\b(?:rgb|rgba|hsl|hsla)\s*\(/i.test(clean), false, 'no raw rgb/hsl literals');
  assert.equal(/backdrop-filter\s*:/i.test(clean), false, 'no backdrop-filter blur');
});
