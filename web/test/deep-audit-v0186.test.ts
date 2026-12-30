import assert from 'node:assert/strict';
import test from 'node:test';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale, translate } from '../src/i18n/store';
import type { AcpUsage, Item, SessionSummary } from '../src/lib/api';
import { TranscriptStore } from '../src/lib/transcriptStore';
import { reconcileWorkspaceModeStore, reconcileWorkspaceTabsStore } from '../src/lib/workspaceTabsReconcile';
import {
  activeWorkspaceTabId,
  canonicalAgentTabId,
  emptyWorkspaceTabsState,
  makeAgentTab,
  reduceWorkspaceTabs,
} from '../src/lib/workspaceTabs';
import { buildWorkspaceTabItems } from '../src/views/console/consoleViewModel';
import { TAB_MIN_WIDTH_PX, computeTabOverflowLayout } from '../src/components/WorkspaceTabOverflow';
import { TurnSection } from '../src/components/transcript/TurnSection';
import { AgentMessage } from '../src/components/TranscriptItem';
import { SessionUsageInspectorCard } from '../src/components/SessionUsageInspectorCard';

setLocale('zh-CN');
Object.assign(globalThis, { React });

test('buildWorkspaceTabItems keeps alias-matched and activeSession tabs while dropping unindexed ghosts', () => {
  const tZh = (key: Parameters<typeof translate>[1]) => translate('zh-CN', key);
  const archivedActive = {
    id: 'archived-1',
    hostId: 'h1',
    title: 'Archived Session',
    status: 'idle',
    archived: true,
  } as SessionSummary;
  const aliasIndexed = {
    id: 'agy:conv-99',
    nativeId: 'conv-99',
    hostId: 'h1',
    title: 'Aliased AGY',
    status: 'idle',
  } as SessionSummary;

  const built = buildWorkspaceTabItems({
    views: [
      { tab: makeAgentTab('h1', 'ghost-missing', 1)!, validity: 'missing', dormant: true },
      { tab: makeAgentTab('h1', 'archived-1', 2)!, validity: 'missing', dormant: true },
      { tab: makeAgentTab('h1', 'conv-99', 3)!, validity: 'live', dormant: false },
    ],
    tabSessionsByHost: new Map([['h1', [aliasIndexed]]]),
    services: [],
    selectedHostId: 'h1',
    selectedSessionId: 'archived-1',
    activeSession: archivedActive,
    approvals: [],
    t: tZh,
  });

  assert.deepEqual(
    built.map((item) => ({ id: item.id, title: item.title })),
    [
      { id: canonicalAgentTabId('h1', 'archived-1'), title: 'Archived Session' },
      { id: canonicalAgentTabId('h1', 'conv-99'), title: 'Aliased AGY' },
    ],
  );
});

test('reconcile stores preserve protectedSessionKeys while still pruning stale ghosts', () => {
  const wsKey = 'h1::/repo';
  const protectedKey = 'h1:archived-open';
  const storeV2 = {
    activeWorkspaceKey: wsKey,
    buckets: {
      [wsKey]: {
        tabs: [
          makeAgentTab('h1', 'archived-open', 20)!,
          makeAgentTab('h1', 'stale-ghost', 10)!,
        ],
        activeId: canonicalAgentTabId('h1', 'archived-open'),
        closed: [],
      },
    },
  };
  const outV2 = reconcileWorkspaceTabsStore(storeV2, new Map([['h1', []]]), {
    loadedHostIds: new Set(['h1']),
    protectedSessionKeys: new Set([protectedKey]),
    pruneUnmatchedLoaded: true,
  });
  assert.deepEqual(
    outV2.store.buckets[wsKey]?.tabs.map((t) => (t.kind === 'agent' ? t.sessionId : '')),
    ['archived-open'],
  );

  const modeStore = {
    activeWorkspaceKey: wsKey,
    buckets: {
      [wsKey]: {
        tabs: [
          { hostId: 'h1', sessionId: 'archived-open', openedAt: 20 },
          { hostId: 'h1', sessionId: 'stale-ghost', openedAt: 10 },
        ],
        activeSessionKey: protectedKey,
        visited: true,
        updatedAt: 20,
      },
    },
  };
  const outMode = reconcileWorkspaceModeStore(modeStore, new Map([['h1', []]]), {
    loadedHostIds: new Set(['h1']),
    protectedSessionKeys: new Set([protectedKey]),
    pruneUnmatchedLoaded: true,
  });
  assert.deepEqual(
    outMode.store.buckets[wsKey]?.tabs.map((t) => t.sessionId),
    ['archived-open'],
  );
});

test('tab minimum width prevents 1-char crushing while preserving 3-tab fit at 520px', () => {
  assert.ok(TAB_MIN_WIDTH_PX >= 156);
  assert.deepEqual(computeTabOverflowLayout(3, 520), { visibleCount: 3, overflowCount: 0 });
  const crowded = computeTabOverflowLayout(10, 520);
  assert.equal(crowded.visibleCount, 2);
  assert.equal(crowded.overflowCount, 8);
});

test('TurnSection and AgentMessageRow suppress completed whitespace-only agentMessage headers', () => {
  const store = new TranscriptStore();
  const blankSpaceItem: Item = {
    id: 'msg-blank',
    type: 'agentMessage',
    text: ' ',
    media: [],
    raw: { id: 'msg-blank', type: 'message', status: 'completed' },
  };
  const realItem: Item = {
    id: 'msg-real',
    type: 'agentMessage',
    text: '实际回复内容',
    media: [],
    raw: { id: 'msg-real', type: 'message', status: 'completed' },
  };
  store.reset([
    {
      id: 'turn-1',
      status: 'completed',
      startedAt: 1,
      completedAt: 2,
      durationMs: 1000,
      error: null,
      items: [blankSpaceItem, realItem],
    },
  ]);

  assert.equal(
    renderToStaticMarkup(createElement(AgentMessage, { item: blankSpaceItem })),
    '',
  );

  const html = renderToStaticMarkup(
    createElement(TurnSection, {
      sessionId: 's1',
      turnId: 'turn-1',
      turnView: store.getStructure()[0]!,
      itemIds: ['msg-blank', 'msg-real'],
      store,
      showActivity: false,
      isActivityExpanded: false,
      isToolsCollapsed: false,
      isEagerMediaTurn: true,
      fallbackUsage: null,
      onToggleActivity: () => {},
      onToggleTools: () => {},
    }),
  );
  assert.equal((html.match(/item-row--agent/g) ?? []).length, 1);
  assert.match(html, /实际回复内容/);
});

test('SessionUsageInspectorCard normalizes Codex liveUsage total and cache hit rate without double-counting', () => {
  setLocale('zh-CN');
  const codexLive: AcpUsage = {
    used: 105_000,
    size: 272_000,
    cost: null,
    steps: 4,
    updatedAt: 1_700_000_000_000,
    inputTokens: 6_660_000,
    cachedInputTokens: 5_070_000,
    outputTokens: 94_900,
    cacheHitRate: 76.1,
  };
  const codexHtml = renderToStaticMarkup(
    createElement(SessionUsageInspectorCard, {
      hostId: 'h1',
      sessionId: 's1',
      session: { id: 's1', hostId: 'h1', title: 'Rollout Chat', status: 'idle', provider: 'codex' } as SessionSummary,
      liveUsage: codexLive,
      autoLoad: false,
    }),
  );
  assert.doesNotMatch(codexHtml, /尚未观测到该对话的用量样本/);
  assert.doesNotMatch(codexHtml, /11\.83M/);
  assert.doesNotMatch(codexHtml, /100\.0%/);
  assert.match(codexHtml, /6\.75M/);
  assert.match(codexHtml, /76\.1%/);
  assert.match(codexHtml, /105K|105\.0K/);
  assert.match(codexHtml, /272K|272\.0K/);

  const claudeHtml = renderToStaticMarkup(
    createElement(SessionUsageInspectorCard, {
      hostId: 'h1',
      sessionId: 'claude:c1',
      session: { id: 'claude:c1', hostId: 'h1', title: 'Claude Chat', status: 'idle', provider: 'claude-code' } as SessionSummary,
      liveUsage: {
        used: 12_000,
        size: 200_000,
        cost: null,
        steps: 2,
        updatedAt: 1_700_000_000_000,
        inputTokens: 1_000_000,
        cachedInputTokens: 4_000_000,
        outputTokens: 50_000,
      },
      autoLoad: false,
    }),
  );
  assert.match(claudeHtml, /5\.05M/);
  assert.match(claudeHtml, /80\.0%/);
});

test('activeWorkspaceTabId allows explicitly opened archived tabs while blocking host_disabled and preserving default fallback', () => {
  let state = reduceWorkspaceTabs(emptyWorkspaceTabsState(), {
    type: 'openAgent',
    hostId: 'h1',
    sessionId: 'live-1',
    at: 10,
  });
  state = reduceWorkspaceTabs(state, {
    type: 'openAgent',
    hostId: 'h1',
    sessionId: 'arch-1',
    at: 20,
  });
  const liveId = canonicalAgentTabId('h1', 'live-1');
  const archId = canonicalAgentTabId('h1', 'arch-1');
  const validity = { [liveId]: 'live' as const, [archId]: 'archived' as const };
  assert.equal(activeWorkspaceTabId(state, validity), liveId);
  assert.equal(activeWorkspaceTabId(state, validity, new Set([archId])), archId);
  assert.equal(
    activeWorkspaceTabId(state, { [liveId]: 'live', [archId]: 'host_disabled' }, new Set([archId])),
    liveId,
  );
});
