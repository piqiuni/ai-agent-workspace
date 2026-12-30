import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '../src/i18n/store';
import type { Host, SessionSummary, TaskWorkspace, TurnLinkSegment, UsageOverviewResponse } from '../src/lib/api';
import { partitionHandoffTimeline } from '../src/lib/handoffTimeline';
import { buildWorkspaceContextMenuItems } from '../src/lib/workspaceContextMenu';
import { AgentSpeedPill } from '../src/components/AgentSpeedPill';
import { AgentSpeedTodayCard } from '../src/views/usage/AgentSpeedTodayCard';
import { CollapsibleRecentSection } from '../src/components/rail/CollapsibleRecentSection';
import { INLINE_SESSION_PAGE_SIZE } from '../src/components/rail/PaseoHostTree';
import { DEFAULT_VISIBLE_SESSIONS, WorkspaceCardSessionList } from '../src/views/workspace/WorkspaceCardSessionList';
import { resolveTaskWorkspaceTabEntries } from '../src/views/console/useWorkspaceChatMode';
import { ComposerModelEffortTrigger } from '../src/components/ComposerModelEffortPopover';
import { ComposerMenuChips, type ComposerMenusHandle } from '../src/components/composer/ComposerMenus';
import { buildAutomationMentionCandidates } from '../src/components/composer/AutomationMentionChips';
import { tNow } from '../src/i18n/store';

Object.assign(globalThis, { React });

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');

function makeHost(id = 'h1', name = 'win'): Host {
  return { id, name, kind: 'local', status: 'online', lastSeenAt: null, error: null, serverVersion: null };
}

function makeSession(id: string, updatedAt: number, extra: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    hostId: 'h1',
    title: `Session ${id}`,
    cwd: 'C:/Projects/App',
    provider: 'codex',
    status: 'idle',
    createdAt: updatedAt - 10,
    updatedAt,
    preview: `Preview ${id}`,
    nativeProjectId: null,
    projectId: null,
    source: null,
    model: null,
    reasoningEffort: null,
    ...extra,
  } as SessionSummary;
}

test('v0.1.92 #1: Speed pill omits host chip and Today card renders byModel & byHost with percentages', () => {
  setLocale('zh-CN');
  const pillHtml = renderToStaticMarkup(
    createElement(AgentSpeedPill, {
      autoLoad: false,
      initialSpeed: {
        generatedAt: 1,
        windowSec: 60,
        activeConcurrency: 2,
        totalTps: 100,
        postTtftTps: 120,
        endToEndTps: 100,
        peakTps: 180,
        tokens60s: 2000,
        activeHostNames: ['win', 'zgca'],
        finishedHostNames: [],
        slowdownDetected: false,
        sparkline: [],
        byHost: [],
        activeSessions: [],
      } as never,
    }),
  );
  assert.doesNotMatch(pillHtml, /data-testid="agent-speed-pill-host"/);

  const overview: UsageOverviewResponse = {
    range: 'today',
    generatedAt: 1,
    totals: {
      sessionsCount: 3,
      turnCount: 10,
      inputTokens: 100,
      cachedInputTokens: 50,
      cacheWriteTokens: 0,
      outputTokens: 50,
      reasoningTokens: 0,
      totalTokens: 1000,
      cacheHitRate: 0.5,
      nativeCostUsd: 0,
      estimatedCostUsd: 1.5,
      totalKnownCostUsd: 1.5,
      unpricedTokens: 0,
      unpricedSessions: 0,
    } as never,
    daily: [],
    byModel: [
      { model: 'gemini-4-neon', provider: 'agy', sessionsCount: 2, totalTokens: 700, inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheHitRate: 0.5, nativeCostUsd: 0, estimatedCostUsd: 1, totalKnownCostUsd: 1, costSource: 'estimated' },
      { model: 'gpt-6.3-astra', provider: 'codex', sessionsCount: 1, totalTokens: 300, inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheHitRate: 0.5, nativeCostUsd: 0, estimatedCostUsd: 0.5, totalKnownCostUsd: 0.5, costSource: 'estimated' },
    ],
    byProvider: [],
    byHost: [
      { hostId: 'h1', hostName: 'win', sessionsCount: 2, totalTokens: 600, totalKnownCostUsd: 1 },
      { hostId: 'h2', hostName: 'zgca', sessionsCount: 1, totalTokens: 400, totalKnownCostUsd: 0.5 },
    ],
    byCost: { nativeUsd: 0, estimatedApiUsd: 1.5, estimatedSubscriptionUsd: 0, totalKnownUsd: 1.5, unpricedTokens: 0, unpricedSessions: 0 },
    quotas: [],
    budgets: [],
    syncMeta: { lastSyncedAt: 1, hostsSynced: 2, hostsTotal: 2, stale: false },
  };
  const cardHtml = renderToStaticMarkup(createElement(AgentSpeedTodayCard, { overview }));
  assert.match(cardHtml, /data-testid="agent-speed-today-by-model"/);
  assert.match(cardHtml, /data-testid="agent-speed-today-by-host"/);
  assert.match(cardHtml, /按模型/);
  assert.match(cardHtml, /按主机/);
  assert.match(cardHtml, /70%/);
  assert.match(cardHtml, /30%/);
  assert.match(cardHtml, /60%/);
  assert.match(cardHtml, /40%/);
});

test('v0.1.92 #2-#5: Sub-project import menu item, standalone collapsed even when active, 5-item default cap', () => {
  setLocale('zh-CN');
  const menu = buildWorkspaceContextMenuItems({
    handlers: {
      onNewChat: () => {},
      onImportStandaloneSessions: () => {},
    },
    t: tNow,
  });
  const importItem = menu.find((i) => i.kind !== 'separator' && i.id === 'workspace-import-standalone');
  assert.ok(importItem && importItem.kind !== 'separator');
  assert.equal(importItem.label, '导入独立对话…');

  assert.equal(INLINE_SESSION_PAGE_SIZE, 5);
  assert.equal(DEFAULT_VISIBLE_SESSIONS, 5);

  const manySessions = Array.from({ length: 8 }, (_, idx) => makeSession(`s${idx}`, 5000 - idx * 10));
  const wsNodeHtml = renderToStaticMarkup(
    createElement(WorkspaceCardSessionList, {
      ws: {
        workspaceKey: 'h1::c:/projects/app',
        hostId: 'h1',
        cwd: 'C:/Projects/App',
        name: 'App',
        workspaceId: 'ws-1',
        logicalProjectId: null,
        kind: 'checkout',
        branch: 'main',
        managed: true,
        sessions: manySessions,
        status: { runningCount: 0, waitingCount: 0, approvalCount: 0, unreadCount: 0, sessionCount: 8, heartbeatActive: false, latestUpdatedAt: 5000 },
      },
      sessions: manySessions,
      selectedHostId: 'h1',
      selectedSessionId: 's0',
      showStandaloneLabel: true,
    }),
  );
  assert.match(wsNodeHtml, /aria-expanded="false"[^>]*data-ws-standalone-label=/);
  assert.doesNotMatch(wsNodeHtml, /data-ws-card-session="s0"/);

  const recentHtml = renderToStaticMarkup(
    createElement(CollapsibleRecentSection, {
      hosts: [makeHost()],
      sessionsByHost: new Map([['h1', manySessions]]),
      selectedHostId: null,
      selectedSessionId: null,
      unread: new Set(),
      onSelectSession: () => {},
    }),
  );
  const renderedRows = (recentHtml.match(/class="paseo-session-row recent-conv-row/g) ?? []).length;
  assert.equal(renderedRows, 5);
  assert.match(recentHtml, /展开更多 \(3\)/);
});

test('v0.1.92 #10: resolveTaskWorkspaceTabEntries returns only subtask bound active sessions', () => {
  const tw: TaskWorkspace = {
    id: 'tw-1',
    userId: 'u1',
    hostId: 'h1',
    projectCwd: 'C:/Projects/App',
    title: 'Subtask',
    branchName: null,
    worktreePath: null,
    tags: [],
    archived: false,
    pinned: false,
    createdAt: 1,
    updatedAt: 2,
    sessions: [
      { workspaceId: 'tw-1', hostId: 'h1', sessionId: 'b1', provider: 'codex', sortOrder: 0, addedAt: 1 },
      { workspaceId: 'tw-1', hostId: 'h1', sessionId: 'b2', provider: 'agy', sortOrder: 1, addedAt: 2 },
    ],
  };
  const sessionsByHost = new Map([
    ['h1', [makeSession('b1', 100), makeSession('b2', 200), makeSession('unrelated', 999)]],
  ]);
  const tabs = resolveTaskWorkspaceTabEntries(tw, [], sessionsByHost);
  assert.deepEqual(tabs, [
    { hostId: 'h1', sessionId: 'b2' },
    { hostId: 'h1', sessionId: 'b1' },
  ]);
});

test('v0.1.92 #6: partitionHandoffTimeline orders resumed A->B->A turns chronologically', () => {
  const codexTurns = [
    { id: 'c1', status: 'completed', startedAt: 1000, completedAt: 1100, items: [] },
    { id: 'c2', status: 'completed', startedAt: 3000, completedAt: 3100, items: [] },
    { id: 'c3', status: 'completed', startedAt: 4000, completedAt: 4100, items: [] },
  ];
  const agyTurns = [
    { id: 'a1', status: 'completed', startedAt: 2000, completedAt: 2100, items: [] },
  ];
  const segments = [
    {
      link: { id: 'l1', groupId: 'g1', hostId: 'h1', sessionId: 'codex-1', provider: 'codex', position: 0, createdAt: 1000 },
      active: true,
      turns: codexTurns,
    },
    {
      link: { id: 'l2', groupId: 'g1', hostId: 'h1', sessionId: 'agy-1', provider: 'agy', position: 1, createdAt: 1900 },
      active: false,
      turns: agyTurns,
    },
    {
      link: { id: 'l3', groupId: 'g1', hostId: 'h1', sessionId: 'codex-1', provider: 'codex', position: 2, createdAt: 2900 },
      active: true,
      turns: codexTurns,
    },
  ] as unknown as TurnLinkSegment[];

  const result = partitionHandoffTimeline(segments, 'codex-1');
  assert.equal(result.activeIdx, 2);
  assert.deepEqual(
    result.beforeSegments.map((s) => ({ sid: s.link.sessionId, turns: s.turns.map((t) => t.id) })),
    [
      { sid: 'codex-1', turns: ['c1'] },
      { sid: 'agy-1', turns: ['a1'] },
    ],
  );
  assert.deepEqual([...result.excludedCurrentTurnIds], ['c1']);
  assert.equal(result.afterSegments.length, 0);
});

test('v0.1.92 #7-#9: Merged model+effort trigger, permission icons & red full access, deduplicated @screen', () => {
  setLocale('zh-CN');
  const triggerHtml = renderToStaticMarkup(
    createElement(ComposerModelEffortTrigger, {
      provider: 'codex',
      displayModel: 'GPT-5',
      displayEffort: 'high',
      open: false,
      disabled: false,
      onToggle: () => {},
    }),
  );
  assert.match(triggerHtml, /GPT-5/);
  assert.match(triggerHtml, /data-testid="composer-model-effort-level"/);

  const menusStub = {
    provider: 'codex',
    isAgy: false,
    permission: 'full',
    agyMode: '',
    permissionLabel: '完全访问',
    agyModeLabel: '默认模式',
    displayModel: 'GPT-5',
    displayEffort: 'high',
    menu: 'none',
    toggleMenu: () => {},
  } as unknown as ComposerMenusHandle;
  const chipsHtml = renderToStaticMarkup(
    createElement(ComposerMenuChips, { disabled: false, menus: menusStub }),
  );
  assert.match(chipsHtml, /composer-chip--danger/);
  assert.match(chipsHtml, /data-permission-danger="true"/);
  assert.match(chipsHtml, /composer-chip__danger-dot/);
  assert.doesNotMatch(chipsHtml, /data-testid="composer-effort-trigger"/);

  const candidates = buildAutomationMentionCandidates({
    query: 'screen',
    screens: [{ id: 'primary', label: 'Primary Display (win32)', width: 0, height: 0, scaleFactor: 1, isPrimary: true }],
    t: tNow,
  });
  assert.equal(candidates.filter((c) => c.automationKind === 'screen').length, 1);

  const css = fs.readFileSync(
    path.join(repoRoot, 'web', 'src', 'styles', 'components', '95-ux-polish-v0192.css'),
    'utf8',
  );
  assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(|backdrop-filter\s*:\s*blur/);
  assert.doesNotMatch(
    fs.readFileSync(path.join(repoRoot, 'web', 'src', 'styles', 'components', '54-input-reuse.css'), 'utf8'),
    /#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(|backdrop-filter\s*:\s*blur/,
  );
});
