import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  AgySwarmSnapshot,
  AgySwarmUpdateEvent,
  Host,
  Item,
  SessionSummary,
} from '../src/lib/api';
import {
  applyAgySwarmUpdate,
  deriveSwarmBannerState,
  extractAgyConversationId,
  extractSwarmToolSummary,
  filterBoardMessages,
  findMemberDrilldownSession,
  isAgySession,
  isCoordinatorSilentWait,
  mergeSwarmSnapshots,
  readAgySwarmUpdateEvent,
  sortSwarmMembers,
  summarizeSwarmCounts,
  tokenizeBoardMessage,
} from '../src/lib/agySwarmModel';
import { setLocale } from '../src/i18n/store';

Object.assign(globalThis, { React });

const { AgySwarmPanel } = await import('../src/components/swarm/AgySwarmPanel');
const { SwarmStatusBanner } = await import('../src/components/swarm/SwarmStatusBanner');
const { ToolUsageItem } = await import('../src/components/TranscriptItem');
const { WorkspaceTabBar } = await import('../src/components/WorkspaceTabBar');
const { PaseoHostTree } = await import('../src/components/rail/PaseoHostTree');
const { ConsoleArtifacts } = await import('../src/views/console/ConsoleArtifacts');
const { TranscriptStore } = await import('../src/lib/transcriptStore');

const here = path.dirname(fileURLToPath(import.meta.url));
const webSrc = path.resolve(here, '../src');

const sampleSnapshot: AgySwarmSnapshot = {
  conversationId: '249fb8be-5860-40ee-a450-330d5d2cf23d',
  summary: {
    hasSwarm: true,
    title: 'Wave C Swarm',
    activeCount: 1,
    waitingCount: 1,
    stoppedCount: 0,
    killedCount: 0,
    totalMembers: 2,
    boardHeadSeq: 12,
    planDone: 2,
    planTotal: 4,
    updatedAt: 1_700_000_000_000,
  },
  members: [
    {
      name: 'wavec-35-frontend',
      role: 'worker',
      model: 'gemini-2.5-pro',
      state: 'working',
      workspaceMode: 'share',
      briefPreview: 'Implement AGY Swarm Inspector and banner',
      lastSeq: 12,
      lastActiveAt: 1_700_000_000_000,
    },
    {
      name: 'coordinator',
      role: 'coordinator',
      model: 'claude-sonnet',
      state: 'waiting',
      workspaceMode: 'inherit',
      briefPreview: null,
      lastSeq: 10,
      lastActiveAt: 1_700_000_000_000,
    },
  ],
  plan: {
    title: 'Issue #43 Swarm UI',
    steps: [
      { title: 'Add API contracts', status: 'done' },
      { title: 'Build pure view model', status: 'done' },
      { title: 'Mount Swarm Inspector', status: 'in_progress' },
      { title: 'Verify build and tests', status: 'pending' },
    ],
    summaryMarkdown: 'All 4 milestones tracked.',
    updatedAt: 1_700_000_000_000,
  },
  board: {
    headSeq: 12,
    sinceSeq: 1,
    hasMore: true,
    messages: [
      {
        seq: 10,
        agent: 'coordinator',
        kind: 'brief',
        text: '@wavec-35-frontend start implementing #43',
        truncated: false,
        mentions: ['wavec-35-frontend'],
        timestamp: 1_700_000_000_000,
      },
      {
        seq: 11,
        agent: 'monitor',
        kind: 'message',
        text: '@coordinator [stall] worker check timeout on #10',
        truncated: false,
        mentions: ['coordinator'],
        timestamp: 1_700_000_001_000,
      },
      {
        seq: 12,
        agent: 'wavec-35-frontend',
        kind: 'message',
        text: '@verifier-wavec [done] PR ready referencing #10',
        truncated: false,
        mentions: ['verifier-wavec'],
        timestamp: 1_700_000_002_000,
      },
    ],
  },
  truncated: false,
  collectedAt: 1_700_000_002_000,
};

test('agySwarmModel merges SSE swarm_update incrementally without duplicates', () => {
  const rawEvent: AgySwarmUpdateEvent = {
    conversationId: sampleSnapshot.conversationId,
    revision: '13:abc:1700000003000',
    summary: {
      ...sampleSnapshot.summary,
      activeCount: 0,
      waitingCount: 2,
      boardHeadSeq: 13,
      planDone: 3,
      updatedAt: 1_700_000_003_000,
    },
    boardDelta: [
      sampleSnapshot.board.messages[2]!,
      {
        seq: 13,
        agent: 'verifier-wavec',
        kind: 'message',
        text: '@coordinator [done] Verified #12',
        truncated: false,
        mentions: ['coordinator'],
        timestamp: 1_700_000_003_000,
      },
    ],
    truncated: false,
    updatedAt: 1_700_000_003_000,
  };

  const parsed = readAgySwarmUpdateEvent(rawEvent);
  assert.ok(parsed);
  assert.equal(readAgySwarmUpdateEvent({ invalid: true }), null);

  const next = applyAgySwarmUpdate(sampleSnapshot, parsed);
  assert.equal(next.board.headSeq, 13);
  assert.equal(next.board.messages.length, 4);
  assert.deepEqual(
    next.board.messages.map((m) => m.seq),
    [10, 11, 12, 13],
  );
  assert.equal(next.summary.planDone, 3);
  assert.equal(summarizeSwarmCounts(next).planPercent, 75);

  const remerged = mergeSwarmSnapshots(next, sampleSnapshot);
  assert.equal(remerged.board.messages.length, 4);
  assert.equal(remerged.board.headSeq, 13);
});

test('agySwarmModel detects coordinator swarm_wait silent wait and sorts members', () => {
  assert.equal(isCoordinatorSilentWait(sampleSnapshot, sampleSnapshot.summary, 'idle'), true);
  const banner = deriveSwarmBannerState({
    snapshot: sampleSnapshot,
    summary: sampleSnapshot.summary,
    sessionStatus: 'idle',
  });
  assert.equal(banner.visible, true);
  assert.equal(banner.silentWait, true);
  assert.deepEqual(banner.workingMembers, ['wavec-35-frontend']);

  const sorted = sortSwarmMembers(sampleSnapshot.members);
  assert.equal(sorted[0]?.name, 'coordinator');
  assert.equal(sorted[1]?.name, 'wavec-35-frontend');

  assert.equal(isAgySession('agy:1234', null), true);
  assert.equal(extractAgyConversationId('agy:abc-1', null), 'abc-1');
  assert.equal(isAgySession('codex-1', null), false);
});

test('agySwarmModel tokenizes mentions, [done], [stall], #seq and filters messages', () => {
  const tokens = tokenizeBoardMessage('@verifier [done] fixed [stall] on #43');
  assert.deepEqual(
    tokens.filter((token) => token.kind !== 'text'),
    [
      { kind: 'mention', value: '@verifier' },
      { kind: 'done', value: '[done]' },
      { kind: 'stall', value: '[stall]' },
      { kind: 'seq', value: '#43' },
    ],
  );

  assert.equal(
    filterBoardMessages(sampleSnapshot.board.messages, { tag: 'done' }).length,
    1,
  );
  assert.equal(
    filterBoardMessages(sampleSnapshot.board.messages, { tag: 'stall' }).length,
    1,
  );
  assert.equal(
    filterBoardMessages(sampleSnapshot.board.messages, { tag: 'brief' }).length,
    1,
  );
  assert.equal(
    filterBoardMessages(sampleSnapshot.board.messages, { agent: 'wavec-35-frontend' }).length,
    2,
  );
  assert.equal(
    filterBoardMessages(sampleSnapshot.board.messages, { query: '#11' }).length,
    1,
  );
});

test('agySwarmModel extracts structured summaries for all Swarm and subagent tools', () => {
  const makeToolItem = (name: string, args: Record<string, unknown>, status = 'completed'): Item => ({
    id: `call-${name}`,
    type: 'functionCall',
    tool: {
      type: 'functionCall',
      name,
      namespace: null,
      callId: `c-${name}`,
      status,
      arguments: args,
      argumentsText: JSON.stringify(args),
      command: null,
      cwd: null,
      exitCode: null,
      durationMs: null,
      output: '{"ok":true}',
      stdout: null,
      stderr: null,
      error: null,
      tools: null,
      truncated: false,
    },
  });

  const swarmAdd = extractSwarmToolSummary(
    makeToolItem('default_api:swarm', {
      action: 'add',
      name: 'verifier-wavec',
      brief: 'Verify PR build and tests',
    }),
  );
  assert.equal(swarmAdd?.toolName, 'swarm');
  assert.equal(swarmAdd?.action, 'add');
  assert.equal(swarmAdd?.target, 'verifier-wavec');

  const post = extractSwarmToolSummary(
    makeToolItem('post_message', { text: '@verifier-wavec [done] shipped #43' }),
  );
  assert.equal(post?.toolName, 'post_message');
  assert.equal(post?.target, '@verifier-wavec');

  const wait = extractSwarmToolSummary(
    makeToolItem('swarm_wait', { since: 123, mentions_only: true }, 'running'),
  );
  assert.equal(wait?.toolName, 'swarm_wait');
  assert.equal(wait?.sinceSeq, 123);
  assert.equal(wait?.isWait, true);
  assert.equal(wait?.statusTone, 'warn');

  const read = extractSwarmToolSummary(
    makeToolItem('read_board', { seqs: [77, 123] }),
  );
  assert.equal(read?.toolName, 'read_board');
  assert.equal(read?.target, '#77, #123');

  const subagent = extractSwarmToolSummary(
    makeToolItem('invoke_subagent', { name: 'helper', prompt: 'Audit CSS variables' }),
  );
  assert.equal(subagent?.toolName, 'invoke_subagent');
  assert.equal(subagent?.target, 'helper');

  const exec = extractSwarmToolSummary(makeToolItem('exec_command', { cmd: 'ls' }));
  assert.equal(exec, null);
});

test('SwarmStatusBanner, SwarmToolSummary, and AgySwarmPanel render clean markup', () => {
  setLocale('zh-CN');
  const bannerHtml = renderToStaticMarkup(
    createElement(SwarmStatusBanner, {
      snapshot: sampleSnapshot,
      summary: sampleSnapshot.summary,
      sessionStatus: 'idle',
      onOpenInspector: () => {},
    }),
  );
  assert.match(bannerHtml, /swarm-banner--silent-wait/);
  assert.match(bannerHtml, /Swarm · 1 运行 \/ 1 等待 · #12/);
  assert.match(bannerHtml, /swarm_wait/);
  assert.match(bannerHtml, /wavec-35-frontend/);
  assert.match(bannerHtml, /打开编排看板/);

  const emptyBanner = renderToStaticMarkup(
    createElement(SwarmStatusBanner, {
      snapshot: null,
      summary: null,
      onOpenInspector: () => {},
    }),
  );
  assert.equal(emptyBanner, '');

  const toolHtml = renderToStaticMarkup(
    createElement(ToolUsageItem, {
      item: {
        id: 'item-wait',
        type: 'functionCall',
        tool: {
          type: 'functionCall',
          name: 'swarm_wait',
          namespace: null,
          callId: 'c1',
          status: 'running',
          arguments: { since: 123 },
          argumentsText: '{"since":123}',
          command: null,
          cwd: null,
          exitCode: null,
          durationMs: null,
          output: null,
          stdout: null,
          stderr: null,
          error: null,
          tools: null,
          truncated: false,
        },
      },
      onOpenSwarm: () => {},
    }),
  );
  assert.match(toolHtml, /swarm-tool-row--wait/);
  assert.match(toolHtml, /等待消息板唤醒/);
  assert.match(toolHtml, /#123/);
  assert.match(toolHtml, /查看 Swarm 看板/);

  const workerSession = {
    id: 'agy:worker-sub-1',
    provider: 'agy',
    title: 'wavec-35-frontend',
    status: 'running',
  } as unknown as SessionSummary;
  assert.equal(
    findMemberDrilldownSession(sampleSnapshot.members[0]!, [workerSession], 'agy:coord')?.id,
    'agy:worker-sub-1',
  );

  const panelHtml = renderToStaticMarkup(
    createElement(AgySwarmPanel, {
      hostId: 'local',
      conversationId: sampleSnapshot.conversationId,
      initialSnapshot: sampleSnapshot,
      hostSessions: [workerSession],
      currentSessionId: 'agy:coord',
      onOpenSession: () => {},
      onClose: () => {},
    }),
  );
  assert.match(panelHtml, /Wave C Swarm/);
  assert.match(panelHtml, /Issue #43 Swarm UI/);
  assert.match(panelHtml, /swarm-progress__fill/);
  assert.match(panelHtml, /wavec-35-frontend/);
  assert.match(panelHtml, /打开子会话/);
  assert.match(panelHtml, /swarm-token--mention/);
  assert.match(panelHtml, /swarm-token--done/);
  assert.match(panelHtml, /swarm-token--stall/);
  assert.match(panelHtml, /swarm-token--seq/);
  assert.match(panelHtml, /加载更早消息/);
});

test('WorkspaceTabBar, PaseoHostTree, and ConsoleArtifacts integrate Swarm badges and switcher', () => {
  setLocale('en-US');
  const tabHtml = renderToStaticMarkup(
    createElement(WorkspaceTabBar, {
      items: [
        {
          id: 't1',
          kind: 'agent',
          title: 'AGY Coordinator',
          running: true,
          approval: false,
          dormant: false,
          swarmActiveCount: 3,
        },
      ],
      activeId: 't1',
      compact: false,
      onSelect: () => {},
      onClose: () => {},
      onNewSession: () => {},
      onOpenTerminal: () => {},
    }),
  );
  assert.match(tabHtml, /workspace-tab__swarm/);
  assert.match(tabHtml, /3 active Swarm member/);

  const host: Host = {
    id: 'h1',
    name: 'Dev Box',
    kind: 'local',
    enabled: true,
    status: 'online',
    lastSeenAt: 1,
    error: null,
    serverVersion: null,
  };
  const treeHtml = renderToStaticMarkup(
    createElement(PaseoHostTree, {
      hostNodes: [
        {
          host,
          workspaces: [
            {
              workspaceKey: 'h1:/repo',
              hostId: 'h1',
              cwd: '/repo',
              name: 'repo',
              workspaceId: 'w1',
              logicalProjectId: 'p1',
              kind: 'checkout',
              branch: 'main',
              managed: true,
              sessions: [
                {
                  id: 'agy:1',
                  title: 'Swarm',
                  swarmSummary: sampleSnapshot.summary,
                } as unknown as SessionSummary,
              ],
              status: {
                runningCount: 0,
                approvalCount: 0,
                unreadCount: 0,
                sessionCount: 1,
                latestUpdatedAt: 1,
              },
            },
          ],
          unmanaged: [],
          status: {
            runningCount: 0,
            approvalCount: 0,
            unreadCount: 0,
            sessionCount: 1,
            latestUpdatedAt: 1,
          },
        },
      ],
      selectedWorkspaceKey: null,
      collapsedHosts: new Set(),
      expandedUnmanaged: new Set(),
      onToggleHost: () => {},
      onToggleUnmanaged: () => {},
      onSelectWorkspace: () => {},
      onAddWorkspace: () => {},
      onNewSessionForWorkspace: () => {},
    }),
  );
  assert.match(treeHtml, /paseo-badge--swarm/);

  const inspectorHtml = renderToStaticMarkup(
    createElement(ConsoleArtifacts, {
      artifactOpen: true,
      panelMode: 'worker',
      resizing: null,
      startResize: () => {},
      services: [],
      hosts: [host],
      activeTab: null,
      openServiceTab: () => {},
      setArtifactOpen: () => {},
      selectedHostId: 'h1',
      selectedSessionId: `agy:${sampleSnapshot.conversationId}`,
      session: {
        id: `agy:${sampleSnapshot.conversationId}`,
        provider: 'agy',
        title: 'Coordinator',
        swarmSummary: sampleSnapshot.summary,
      } as unknown as SessionSummary,
      selectedHost: host,
      selectedClaude: false,
      preview: null,
      setPreview: () => {},
      openMedia: () => {},
      structure: [],
      store: new TranscriptStore(),
      approvals: [],
      approvalBusyId: null,
      decideApproval: async () => {},
      selectSession: () => {},
      swarmSnapshot: sampleSnapshot,
      swarmEvent: null,
      hostSessions: [],
      terminalHandoff: null,
      onHandoffPasted: () => {},
    }),
  );
  assert.match(inspectorHtml, /orchestration-switch/);
  assert.match(inspectorHtml, /AGY Swarm/);
  assert.match(inspectorHtml, /Codex Worker/);
  setLocale('zh-CN');
});

test('15-agy-swarm.css uses zero raw color literals and file line budgets hold', () => {
  const css = fs.readFileSync(
    path.join(webSrc, 'styles', 'components', '15-agy-swarm.css'),
    'utf8',
  );
  assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b/, 'CSS must not contain hex color literals');
  assert.doesNotMatch(css, /\brgba?\s*\(/i, 'CSS must not contain rgb()/rgba() literals');
  assert.doesNotMatch(css, /\bhsla?\s*\(/i, 'CSS must not contain hsl()/hsla() literals');

  const lineCount = (relPath: string) =>
    fs.readFileSync(path.join(webSrc, relPath), 'utf8').split(/\r?\n/).length;

  assert.ok(lineCount('lib/agySwarmModel.ts') <= 450, 'agySwarmModel.ts <= 450 lines');
  assert.ok(lineCount('components/swarm/AgySwarmPanel.tsx') <= 600, 'AgySwarmPanel.tsx <= 600');
  assert.ok(lineCount('components/swarm/SwarmStatusBanner.tsx') <= 600, 'SwarmStatusBanner.tsx <= 600');
  assert.ok(lineCount('components/swarm/SwarmToolSummary.tsx') <= 600, 'SwarmToolSummary.tsx <= 600');
  assert.ok(lineCount('components/TranscriptItem.tsx') <= 800, 'TranscriptItem.tsx <= 800');
  assert.ok(lineCount('views/ConsoleView.tsx') <= 800, 'ConsoleView.tsx <= 800');
});
