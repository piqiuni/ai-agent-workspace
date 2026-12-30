import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

Object.assign(globalThis, { React });

import { setLocale } from '../src/i18n/store';
import type { AcpUsage, ModelInfo, SessionSummary, Turn } from '../src/lib/api';
import {
  computeContextRatio,
  formatCompactTokens,
  formatTurnClockTime,
  resolveTurnTiming,
} from '../src/lib/sessionUsage';
import { TranscriptStore } from '../src/lib/transcriptStore';
import {
  resolveAgyConversationId,
  resolveEffectiveSessionProvider,
} from '../src/lib/sessionStream';
import {
  TURN_NAV_MAX_VISIBLE,
  computeTurnNavWindow,
} from '../src/lib/turnNavRail';
import { workspaceKeyFor } from '../src/lib/workspaceTabs';
import {
  ComposerModelEffortPopover,
  ComposerModelEffortTrigger,
  DEFAULT_EFFORT_LEVELS,
  filterComposerModels,
  resolveEffortSliderIndex,
  resolveEffortSliderLevels,
} from '../src/components/ComposerModelEffortPopover';
import { Composer } from '../src/components/Composer';
import {
  HANDOFF_PROVIDERS,
  HandoffProviderSelector,
} from '../src/components/HandoffProviderBar';
import { SessionUsageMetrics } from '../src/components/SessionUsageMetrics';
import { Transcript } from '../src/components/Transcript';
import { TurnNavRail } from '../src/components/TurnNavRail';
import {
  SOVREL_FORK_SESSION_EVENT,
  TurnFooterBar,
  extractTurnAssistantMarkdown,
} from '../src/components/transcript/TurnFooterBar';
import { TurnSection } from '../src/components/transcript/TurnSection';
import { WorkspaceSessionTabBar } from '../src/views/workspace/WorkspaceSessionTabBar';

const here = path.dirname(fileURLToPath(import.meta.url));
const srcRoot = path.resolve(here, '../src');
const stylesDir = path.resolve(here, '../src/styles');

function makeSession(id: string): SessionSummary {
  return {
    id,
    hostId: 'h1',
    title: `Chat ${id}`,
    cwd: '/repos/demo',
    updatedAt: 1_700_000_000_000,
    createdAt: 1_700_000_000_000,
    status: 'idle',
    provider: 'codex',
    archived: false,
  } as SessionSummary;
}

test('Issue #167 #1: WorkspaceSessionTabBar removes duplicate Split/Terminal/Services action icons', () => {
  setLocale('zh-CN');
  const html = renderToStaticMarkup(
    createElement(WorkspaceSessionTabBar, {
      workspaceName: 'AI创作',
      workspaceKey: workspaceKeyFor('h1', '/repos/demo'),
      items: [
        {
          id: 'agent:h1:s1',
          kind: 'agent',
          title: '主对话',
          running: false,
          approval: false,
          dormant: false,
        },
      ],
      activeId: 'agent:h1:s1',
      compact: false,
      workspaceSessions: [{ hostId: 'h1', hostName: 'Local', session: makeSession('s1') }],
      onSelect: () => {},
      onClose: () => {},
      onSelectWorkspaceSession: () => {},
      onNewSession: () => {},
      onOpenTerminal: () => {},
      onOpenServices: () => {},
      onSplitTab: () => {},
    }),
  );

  // Right actions area keeps only "+ New Chat" and "Workspace chats (1)" picker
  assert.match(html, /aria-label="在当前工作区新建会话"/);
  assert.match(html, /data-workspace-sessions-trigger="true"/);
  assert.match(html, /工作区会话 \(1\)/);
  assert.doesNotMatch(html, /aria-label="分屏查看当前对话"/);
  assert.doesNotMatch(html, /aria-label="打开终端"/);
  assert.doesNotMatch(html, /aria-label="打开服务预览"/);
});

test('Issue #167 #2: TurnNavRail caps visible ticks to 20 via sliding window and supports dynamic hide/reveal', () => {
  setLocale('zh-CN');
  const turns: Turn[] = Array.from({ length: 120 }, (_, i) => ({
    id: `turn-${i + 1}`,
    status: 'completed',
    startedAt: 1_700_000_000_000 + i * 10_000,
    completedAt: 1_700_000_005_000 + i * 10_000,
    items: [
      { id: `u-${i + 1}`, type: 'userMessage', text: `Prompt ${i + 1}` },
      { id: `a-${i + 1}`, type: 'agentMessage', text: `Reply ${i + 1}` },
    ],
  }));
  const store = new TranscriptStore();
  store.reset(turns);
  const structure = store.getStructure();

  assert.equal(TURN_NAV_MAX_VISIBLE, 20);
  const midWindow = computeTurnNavWindow(
    structure.map((t, i) => ({
      id: t.id,
      turnIndex: i,
      displayIndex: i + 1,
      preview: `Prompt ${i + 1}`,
    })),
    60,
  );
  assert.equal(midWindow.items.length, 20);
  assert.equal(midWindow.startIndex, 50);
  assert.equal(midWindow.endIndex, 70);
  assert.equal(midWindow.hasBefore, true);
  assert.equal(midWindow.hasAfter, true);

  const hiddenHtml = renderToStaticMarkup(
    createElement(TurnNavRail, {
      structure,
      store,
      activeTurnId: 'turn-61',
      revealed: false,
      onJumpToTurn: () => {},
    }),
  );
  assert.match(hiddenHtml, /data-rail-visible="false"/);
  assert.match(hiddenHtml, /data-has-before="true"/);
  assert.match(hiddenHtml, /data-has-after="true"/);
  assert.match(hiddenHtml, /data-total-turns="120"/);
  assert.equal((hiddenHtml.match(/data-turn-nav-id="/g) ?? []).length, 20);

  const revealedHtml = renderToStaticMarkup(
    createElement(TurnNavRail, {
      structure,
      store,
      activeTurnId: 'turn-61',
      revealed: true,
      onJumpToTurn: () => {},
    }),
  );
  assert.match(revealedHtml, /class="turn-nav-rail is-visible"/);
  assert.match(revealedHtml, /data-rail-visible="true"/);

  const railCss = fs.readFileSync(
    path.join(stylesDir, 'components/44-turn-nav-rail.css'),
    'utf8',
  );
  assert.match(railCss, /max-height:\s*46%/);
  assert.match(railCss, /opacity:\s*0\.16/);
  assert.doesNotMatch(railCss, /transition\s*:[^;]*(?:background|color|border-color)/i);
});

test('Issue #167 #8: TurnFooterBar renders Copy/Fork/derived timing and SessionUsageMetrics uses two-tier layout', () => {
  setLocale('zh-CN');
  const store = new TranscriptStore();
  // Turn without explicit usage metrics — timestamp & duration inferred from raw item metadata
  const tStart = new Date(2026, 5, 10, 15, 41, 29).getTime();
  const tEnd = new Date(2026, 5, 10, 15, 42, 0).getTime();
  store.reset([
    {
      id: 'turn-inferred',
      status: 'completed',
      startedAt: null,
      completedAt: null,
      items: [
        { id: 'u1', type: 'userMessage', text: 'Question', raw: { createdAt: tStart } },
        {
          id: 'a1',
          type: 'agentMessage',
          text: '## Answer\n\nComplete markdown reply.',
          raw: { completedAt: tEnd },
        },
      ],
    },
  ]);

  const turn = store.getStructure()[0]!;
  const timing = resolveTurnTiming(turn, store);
  assert.equal(timing.startedAt, tStart);
  assert.equal(timing.completedAt, tEnd);
  assert.equal(timing.durationMs, 31_000);
  assert.equal(formatTurnClockTime(tEnd), '15:42');
  assert.equal(
    extractTurnAssistantMarkdown(turn, store),
    '## Answer\n\nComplete markdown reply.',
  );

  const footerHtml = renderToStaticMarkup(
    createElement(TurnFooterBar, {
      sessionId: 'sess-1',
      turn,
      store,
      onForkTurn: () => {},
    }),
  );
  assert.match(footerHtml, /data-turn-action="copy"/);
  assert.match(footerHtml, /复制消息/);
  assert.match(footerHtml, /data-turn-action="fork"/);
  assert.match(footerHtml, /创建分支/);
  assert.match(footerHtml, /data-turn-time="15:42"/);
  assert.match(footerHtml, /data-turn-duration="31\.0s"/);
  assert.equal(SOVREL_FORK_SESSION_EVENT, 'sovrel:fork-session');

  // Two-tier SessionUsageMetrics: mini bar + compact primary context/steps + muted secondary without cumulative input clutter
  assert.equal(formatCompactTokens(335_000), '335K');
  assert.equal(formatCompactTokens(1_048_576), '1M');
  assert.equal(formatCompactTokens(1_240), '1.2K');
  assert.equal(computeContextRatio(335_000, 1_048_576), 32);

  const usage: AcpUsage = {
    used: 335_000,
    size: 1_048_576,
    cost: null,
    steps: 608,
    updatedAt: 1,
    inputTokens: 5_967_399,
    lastInputTokens: 5_967_399,
    lastOutputTokens: 1_240,
    cacheHitRate: 96,
    tokensPerSecond: 58,
    lastDurationMs: 31_000,
  };
  const metricsHtml = renderToStaticMarkup(
    createElement(SessionUsageMetrics, { usage }),
  );
  assert.match(metricsHtml, /data-usage-primary="true"/);
  assert.match(metricsHtml, /role="progressbar"[^>]*aria-valuenow="32"/);
  assert.match(metricsHtml, /上下文 335K \/ 1M/);
  assert.match(metricsHtml, /608 步/);
  assert.match(metricsHtml, /最近输出 1\.2K/);
  assert.match(metricsHtml, /缓存 96%/);
  assert.match(metricsHtml, /58\.0 tok\/s/);
  assert.match(metricsHtml, /31\.0s/);
  assert.doesNotMatch(metricsHtml, /5,967,399/);
});

test('Issue #167 #4: Scalable Agent dropdown and Codex-style Model + Reasoning Effort slider popover', () => {
  setLocale('zh-CN');

  // Closed Agent dropdown renders a single compact pill instead of 3 side-by-side buttons
  const closedAgentHtml = renderToStaticMarkup(
    createElement(HandoffProviderSelector, {
      currentProvider: 'agy',
      targetProvider: 'agy',
      onSelectTarget: () => {},
    }),
  );
  assert.match(closedAgentHtml, /data-testid="handoff-provider-trigger"/);
  assert.doesNotMatch(closedAgentHtml, /data-testid="handoff-provider-menu"/);
  assert.equal((closedAgentHtml.match(/<button\b/g) ?? []).length, 1);

  // Open Agent dropdown renders full menu with badge, description, current tag, and check
  const openAgentHtml = renderToStaticMarkup(
    createElement(HandoffProviderSelector, {
      currentProvider: 'agy',
      targetProvider: 'codex',
      defaultOpen: true,
      providers: HANDOFF_PROVIDERS,
      onSelectTarget: () => {},
    }),
  );
  assert.match(openAgentHtml, /data-testid="handoff-provider-menu"/);
  assert.match(openAgentHtml, /data-handoff-option="codex"[^>]*data-handoff-active="true"/);
  assert.match(openAgentHtml, /data-handoff-option="agy"/);
  assert.match(openAgentHtml, /data-handoff-option="claude-code"/);
  assert.match(openAgentHtml, /handoff-provider-menu__origin[^>]*>当前</);

  // Combined Model + Effort trigger and interactive slider popover
  const models: ModelInfo[] = [
    {
      id: 'gemini-4-neon-high',
      displayName: 'gemini-4-neon-high',
      description: 'Fast multimodal reasoning model',
      supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    },
    {
      id: 'gpt-5.4',
      displayName: 'gpt-5.4',
      description: 'Flagship coding model',
    },
  ];
  assert.deepEqual(
    filterComposerModels(models, 'neon').map((m) => m.id),
    ['gemini-4-neon-high'],
  );
  const levels = resolveEffortSliderLevels(DEFAULT_EFFORT_LEVELS, 'high');
  assert.deepEqual(levels, ['low', 'medium', 'high', 'max']);
  assert.equal(resolveEffortSliderIndex(levels, 'high'), 2);
  assert.equal(resolveEffortSliderIndex(levels, 'max'), 3);

  const triggerHtml = renderToStaticMarkup(
    createElement(ComposerModelEffortTrigger, {
      displayModel: 'gemini-4-neon-high',
      displayEffort: 'high',
      open: false,
      disabled: false,
      onToggle: () => {},
    }),
  );
  assert.match(triggerHtml, /data-testid="composer-model-effort-trigger"/);
  assert.match(triggerHtml, /gemini-4-neon-high/);
  assert.match(triggerHtml, /composer-model-effort__sep/);
  assert.match(triggerHtml, /data-testid="composer-model-effort-level"[^>]*>High/);

  const popoverHtml = renderToStaticMarkup(
    createElement(ComposerModelEffortPopover, {
      open: true,
      models: [
        ...models,
        { id: 'gpt-5.3', displayName: 'gpt-5.3' },
        { id: 'gpt-5.2', displayName: 'gpt-5.2' },
        { id: 'claude-sonnet-4-6', displayName: 'claude-sonnet-4-6' },
        { id: 'claude-opus-4-6', displayName: 'claude-opus-4-6' },
      ],
      modelOverride: 'gemini-4-neon-high',
      effortOverride: 'xhigh',
      effortOptions: [...DEFAULT_EFFORT_LEVELS],
      sessionModel: 'gpt-5.4',
      sessionEffort: 'medium',
      onSelectModel: () => {},
      onResetModel: () => {},
      onChangeEffort: () => {},
      onResetEffort: () => {},
      onClose: () => {},
    }),
  );
  assert.match(popoverHtml, /data-testid="composer-model-effort-popover"/);
  assert.match(popoverHtml, /data-testid="composer-model-filter"/);
  assert.match(popoverHtml, /data-model-option="gemini-4-neon-high"/);
  assert.match(popoverHtml, /data-testid="composer-effort-pills"/);
  assert.match(popoverHtml, /data-effort-level="low"/);
  assert.match(popoverHtml, /data-effort-level="xhigh"[^>]*aria-pressed="true"/);
  assert.match(popoverHtml, /data-effort-level="max"/);
});

test('Issue #167 #3 & Hygiene: 600-turn transcript stays bounded/memoized, Composer <= 640 lines, CSS clean', () => {
  setLocale('en-US');
  // 600-turn transcript mounts only bounded window (<= 40 turns) and caps TurnNavRail ticks to 20
  const store = new TranscriptStore();
  const turns600: Turn[] = Array.from({ length: 600 }, (_, i) => ({
    id: `turn-${i + 1}`,
    status: 'completed',
    startedAt: 1_700_000_000_000 + i * 2_000,
    completedAt: 1_700_000_001_500 + i * 2_000,
    items: [
      { id: `u-${i + 1}`, type: 'userMessage', text: `Step ${i + 1}` },
      { id: `a-${i + 1}`, type: 'agentMessage', text: `Done step ${i + 1}` },
    ],
  }));
  store.reset(turns600);
  const html600 = renderToStaticMarkup(
    createElement(Transcript, {
      sessionId: 'sess-600',
      structure: store.getStructure(),
      store,
      approvals: [],
      approvalBusyId: null,
      onApprovalDecision: () => {},
      showActivity: false,
    }),
  );
  const mountedTurns = (html600.match(/class="turn"/g) ?? []).length;
  const mountedNavTicks = (html600.match(/data-turn-nav-id="/g) ?? []).length;
  assert.ok(mountedTurns <= 40, `600-turn session must bound DOM turns <= 40 (got ${mountedTurns})`);
  assert.equal(mountedNavTicks, 20, 'TurnNavRail must render at most 20 ticks');

  // Verify React.memo wrappers exist on key hot-path components
  assert.equal((Transcript as { $$typeof?: symbol }).$$typeof, Symbol.for('react.memo'));
  assert.equal((TurnSection as { $$typeof?: symbol }).$$typeof, Symbol.for('react.memo'));
  assert.equal((TurnNavRail as { $$typeof?: symbol }).$$typeof, Symbol.for('react.memo'));
  assert.equal((SessionUsageMetrics as { $$typeof?: symbol }).$$typeof, Symbol.for('react.memo'));

  // Composer.tsx strict <= 640 line budget
  const composerLines = fs
    .readFileSync(path.join(srcRoot, 'components/Composer.tsx'), 'utf8')
    .split(/\r?\n/).length;
  assert.ok(composerLines <= 640, `Composer.tsx must stay <= 640 lines (got ${composerLines})`);

  // Verify Composer integrates both compact triggers
  const composerHtml = renderToStaticMarkup(
    createElement(Composer, {
      hostId: 'h1',
      sessionId: 's1',
      running: false,
      activeTurnId: null,
      provider: 'agy',
      agyConversationId: 'conv-1',
      sessionModel: 'gemini-4-neon-high',
      sessionEffort: 'high',
    }),
  );
  assert.match(composerHtml, /data-testid="composer-model-effort-trigger"/);
  assert.match(composerHtml, /data-active-provider="agy"/);

  // Wave 16 visual polish: AGY / Claude session provider & placeholder stay synced even without agyConversationId or with stale provider prop
  setLocale('zh-CN');
  assert.equal(
    resolveEffectiveSessionProvider({ sessionId: 'agy:conv-42', provider: 'codex' }),
    'agy',
  );
  assert.equal(
    resolveEffectiveSessionProvider({
      sessionId: 'plain-42',
      session: { provider: 'agy' },
      provider: 'codex',
    }),
    'agy',
  );
  assert.equal(
    resolveEffectiveSessionProvider({ sessionId: 'claude:c-42', provider: 'codex' }),
    'claude-code',
  );
  assert.equal(
    resolveAgyConversationId('agy:conv-42', null, 'agy'),
    'conv-42',
  );
  assert.equal(
    resolveAgyConversationId('plain-42', { provider: 'agy', nativeId: 'native-42' }, 'agy'),
    'native-42',
  );

  const agySyncedHtml = renderToStaticMarkup(
    createElement(Composer, {
      hostId: 'h1',
      sessionId: 'agy:conv-42',
      running: false,
      activeTurnId: null,
      provider: 'codex',
    }),
  );
  assert.match(agySyncedHtml, /data-active-provider="agy"/);
  assert.match(agySyncedHtml, /placeholder="给 Antigravity 发消息"/);

  const agyNoConvIdHtml = renderToStaticMarkup(
    createElement(Composer, {
      hostId: 'h1',
      sessionId: 'plain-42',
      running: false,
      activeTurnId: null,
      provider: 'agy',
    }),
  );
  assert.match(agyNoConvIdHtml, /data-active-provider="agy"/);
  assert.match(agyNoConvIdHtml, /placeholder="给 Antigravity 发消息"/);

  const claudeSyncedHtml = renderToStaticMarkup(
    createElement(Composer, {
      hostId: 'h1',
      sessionId: 'claude:c-42',
      running: false,
      activeTurnId: null,
      provider: 'codex',
    }),
  );
  assert.match(claudeSyncedHtml, /data-active-provider="claude-code"/);
  assert.match(claudeSyncedHtml, /placeholder="给 Claude Code 发消息"/);
  setLocale('en-US');

  // CSS hygiene across modified/added stylesheets
  const themeCss = fs.readFileSync(path.join(stylesDir, 'theme.css'), 'utf8');
  const darkBlock = themeCss.match(/:root\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';
  const definedVars = new Set(
    [...darkBlock.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)].map((m) => m[1]),
  );

  for (const rel of [
    'components/44-turn-nav-rail.css',
    'components/48-console-draft-metrics.css',
    'components/52-handoff-composer.css',
    'components/54-composer-popover.css',
  ]) {
    const raw = fs.readFileSync(path.join(stylesDir, rel), 'utf8');
    const lines = raw.split(/\r?\n/).length;
    assert.ok(lines <= 650, `${rel} must stay <= 650 lines (got ${lines})`);
    const clean = raw.replace(/\/\*[\s\S]*?\*\//g, '');
    assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(clean), false, `${rel}: no hex colors`);
    assert.equal(/\b(?:rgb|rgba|hsl|hsla)\s*\(/i.test(clean), false, `${rel}: no rgb/hsl colors`);
    assert.equal(
      /transition\s*:[^;]*(?:background|color|border-color)/i.test(clean),
      false,
      `${rel}: no static color/background transitions`,
    );
    const usedVars = [
      ...new Set([...clean.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)].map((m) => m[1])),
    ];
    const runtimeVars = new Set(['--composer-popover-avail']);
    const undefinedVars = usedVars.filter((name) => !definedVars.has(name) && !runtimeVars.has(name));
    assert.deepEqual(undefinedVars, [], `${rel}: undefined CSS variables`);
  }
});
