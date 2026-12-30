import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '../src/i18n/store';
import type { AcpUsage, Host, SessionSummary, Turn } from '../src/lib/api';
import type { PaseoHostNode } from '../src/lib/projectGroups';
import { TranscriptStore } from '../src/lib/transcriptStore';

Object.assign(globalThis, { React });
setLocale('en-US');

const {
  INLINE_SESSION_PAGE_SIZE,
  PaseoHostTree,
  providerBadgeOf,
  visibleWorkspaceSessions,
} = await import('../src/components/rail/PaseoHostTree');
const {
  AUTO_LOAD_SCROLL_THRESHOLD,
  Transcript,
  shouldAutoLoadOlder,
} = await import('../src/components/Transcript');
const { SessionUsageMetrics } = await import('../src/components/SessionUsageMetrics');
const { localPathOf, renderMarkdown } = await import('../src/lib/markdown');
const {
  formatOutputSpeed,
  formatTurnDuration,
  readUsage,
  resolveLatestOutputMetrics,
} = await import('../src/lib/sessionUsage');

const here = path.dirname(fileURLToPath(import.meta.url));
const stylesDir = path.resolve(here, '../src/styles');

function makeSession(
  id: string,
  updatedAt: number,
  overrides: Partial<SessionSummary> = {},
): SessionSummary {
  return {
    id,
    title: `Session ${id}`,
    cwd: 'C:/Projects/demo',
    nativeProjectId: null,
    projectId: null,
    source: null,
    updatedAt,
    createdAt: updatedAt - 1000,
    status: 'idle',
    model: 'gpt-5',
    reasoningEffort: null,
    preview: null,
    liveOwner: null,
    ownership: 'unknown',
    ...overrides,
  };
}

test('PaseoHostTree renders expandable workspace nodes with inline sessions, context attrs, and Show more', () => {
  const host: Host = {
    id: 'host-win',
    name: 'win',
    kind: 'local',
    enabled: true,
    status: 'online',
    lastSeenAt: 1,
    error: null,
    serverVersion: null,
  };
  const now = Date.now();
  const sessions: SessionSummary[] = Array.from({ length: 18 }, (_, i) =>
    makeSession(
      i === 0 ? 'agy:conv-0' : i === 1 ? 'claude:conv-1' : `codex-${i}`,
      now - i * 60_000,
      {
        provider: i === 0 ? 'agy' : i === 1 ? 'claude-code' : 'codex',
        status: i === 0 ? 'running' : 'idle',
      },
    ),
  );
  sessions.push(makeSession('archived-1', now + 10_000, { archived: true }));

  const filtered = visibleWorkspaceSessions(sessions);
  assert.equal(filtered.length, 18);
  assert.equal(filtered[0]?.id, 'agy:conv-0');
  assert.equal(providerBadgeOf(filtered[0]!).label, 'AGY');
  assert.equal(providerBadgeOf(filtered[1]!).label, 'Claude');
  assert.equal(providerBadgeOf(filtered[2]!).label, 'Codex');

  const wsKey = 'host-win::c:/projects/demo';
  const hostNodes: PaseoHostNode[] = [
    {
      host,
      workspaces: [
        {
          workspaceKey: wsKey,
          hostId: host.id,
          cwd: 'C:/Projects/demo',
          name: '3DPrint',
          workspaceId: 'ws-3d',
          logicalProjectId: 'proj-3d',
          kind: 'checkout',
          branch: 'main',
          managed: true,
          sessions,
          status: {
            runningCount: 1,
            approvalCount: 0,
            unreadCount: 0,
            sessionCount: 18,
            latestUpdatedAt: now,
          },
        },
      ],
      unmanaged: [],
      status: {
        runningCount: 1,
        approvalCount: 0,
        unreadCount: 0,
        sessionCount: 18,
        latestUpdatedAt: now,
      },
    },
  ];

  const html = renderToStaticMarkup(
    createElement(PaseoHostTree, {
      hostNodes,
      selectedWorkspaceKey: wsKey,
      selectedHostId: host.id,
      selectedSessionId: 'agy:conv-0',
      collapsedHosts: new Set(),
      expandedUnmanaged: new Set(),
      expandedWorkspaces: new Set([wsKey]),
      onToggleHost: () => {},
      onToggleUnmanaged: () => {},
      onToggleWorkspace: () => {},
      onSelectWorkspace: () => {},
      onSelectSession: () => {},
      onAddWorkspace: () => {},
      onNewSessionForWorkspace: () => {},
    }),
  );

  assert.match(html, /data-context-type="project"[^>]*data-project-id="proj-3d"/);
  assert.match(html, /data-workspace-toggle="host-win::c:\/projects\/demo"/);
  assert.match(html, /data-context-type="session"[^>]*data-session-id="agy:conv-0"/);
  assert.match(html, /class="paseo-session-row is-selected"/);
  assert.match(html, /data-agent-provider="agy"[^>]*aria-label="AGY"/);
  assert.match(html, /data-agent-provider="claude-code"[^>]*aria-label="Claude"/);
  assert.match(html, /data-agent-provider="codex"[^>]*aria-label="Codex"/);
  const renderedRows = html.match(/data-context-type="session"/g) ?? [];
  assert.equal(renderedRows.length, INLINE_SESSION_PAGE_SIZE);
  assert.match(html, /Show more \(13\)/);
});

test('Transcript auto-load helper, top history bar, and TranscriptStore.mergeTurns work together', () => {
  assert.equal(AUTO_LOAD_SCROLL_THRESHOLD, 140);
  assert.equal(
    shouldAutoLoadOlder({
      scrollTop: 80,
      hiddenOlder: 12,
      hasServerOlder: false,
      loadingOlderHistory: false,
    }),
    'window',
  );
  assert.equal(
    shouldAutoLoadOlder({
      scrollTop: 50,
      hiddenOlder: 0,
      hasServerOlder: true,
      loadingOlderHistory: false,
    }),
    'server',
  );
  assert.equal(
    shouldAutoLoadOlder({
      scrollTop: 50,
      hiddenOlder: 0,
      hasServerOlder: true,
      loadingOlderHistory: true,
    }),
    null,
  );
  assert.equal(
    shouldAutoLoadOlder({
      scrollTop: 220,
      hiddenOlder: 30,
      hasServerOlder: true,
      loadingOlderHistory: false,
    }),
    null,
  );

  const store = new TranscriptStore();
  const initialTurns: Turn[] = [
    {
      id: 'turn-2',
      status: 'completed',
      startedAt: 2000,
      completedAt: 4000,
      durationMs: 2000,
      outputTokens: 120,
      tokensPerSecond: 60,
      items: [{ id: 'item-2', type: 'agentMessage', text: 'Second turn reply' }],
    },
  ];
  store.reset(initialTurns);
  store.mergeTurns([
    {
      id: 'turn-1',
      status: 'completed',
      startedAt: 1000,
      completedAt: 1500,
      items: [{ id: 'item-1', type: 'userMessage', text: 'First turn prompt' }],
    },
    initialTurns[0]!,
  ]);
  assert.deepEqual(
    store.getStructure().map((turn) => turn.id),
    ['turn-1', 'turn-2'],
  );

  const html = renderToStaticMarkup(
    createElement(Transcript, {
      structure: store.getStructure(),
      store,
      approvals: [],
      approvalBusyId: null,
      onApprovalDecision: () => {},
      showActivity: false,
      hasServerOlder: true,
      loadingOlderHistory: false,
      onLoadServerHistory: () => {},
    }),
  );
  assert.match(html, /transcript-window-bar--older/);
  assert.match(html, /Load earlier history/);
  assert.match(html, /Load all history/);
  assert.match(html, /data-turn-meta="turn-2"/);
  assert.match(html, /120 tok/);
  assert.match(html, /60\.0 tok\/s/);
  assert.match(html, /2\.0s/);
});

test('Markdown parses angle-bracket and Windows local file links into clickable pills without raw syntax', () => {
  assert.equal(
    localPathOf('<C:/Projects/3DPrint/05 reprint/05_reprint.3mf>'),
    'C:/Projects/3DPrint/05 reprint/05_reprint.3mf',
  );
  assert.equal(
    localPathOf('file:///C:/Projects/demo/app.ts#L42'),
    'C:/Projects/demo/app.ts',
  );
  assert.equal(
    localPathOf('sandbox:/home/user/src/index.ts:10-20'),
    '/home/user/src/index.ts',
  );
  assert.equal(
    localPathOf('sandbox:///C:/Users/admin/.gemini/antigravity-cli/brain/a5abb0c1-59a3-4834-b251-384b91fb10d5/mesh_fg_and_office_da2.png'),
    'C:/Users/admin/.gemini/antigravity-cli/brain/a5abb0c1-59a3-4834-b251-384b91fb10d5/mesh_fg_and_office_da2.png',
  );
  assert.equal(localPathOf('javascript:alert(1)'), null);

  const source =
    'Ready: [05 重打盘切片](<C:/Projects/3DPrint/05 reprint/05_reprint.3mf>), ' +
    '![mesh](C:/Users/admin/.gemini/antigravity-cli/brain/a5abb0c1-59a3-4834-b251-384b91fb10d5/mesh_fg_and_office_da2.png), ' +
    '`C:/Projects/demo/out.json`, bare C:/Projects/demo/raw.txt and [bad](javascript:alert(1))';
  const html = renderToStaticMarkup(createElement('div', null, renderMarkdown(source)));
  assert.match(html, /class="md-file-link md-file-pill"/);
  assert.match(html, /data-local-path="C:\/Projects\/3DPrint\/05 reprint\/05_reprint\.3mf"/);
  assert.match(html, /data-local-path="C:\/Users\/admin\/\.gemini\/antigravity-cli\/brain\/a5abb0c1-59a3-4834-b251-384b91fb10d5\/mesh_fg_and_office_da2\.png"/);
  assert.match(html, /data-local-path="C:\/Projects\/demo\/out\.json"/);
  assert.match(html, /data-local-path="C:\/Projects\/demo\/raw\.txt"/);
  assert.match(html, /05 重打盘切片/);
  assert.doesNotMatch(html, /!mesh|<\/button>!/);
  assert.doesNotMatch(html, /\]\(&lt;C:/);
  assert.doesNotMatch(html, /href="javascript:/i);
});

test('SessionUsageMetrics displays output tokens, generation speed, and duration and omits zero/NaN', () => {
  const parsed = readUsage({
    used: 164_554,
    size: 272_000,
    steps: 7,
    lastOutputTokens: 1_240,
    lastDurationMs: 12_300,
    tokensPerSecond: 58.4,
    sampledAt: 1_700_000_000_000,
  });
  assert.ok(parsed);
  assert.equal(parsed.lastOutputTokens, 1_240);
  assert.equal(parsed.tokensPerSecond, 58.4);
  assert.equal(parsed.lastDurationMs, 12_300);

  const html = renderToStaticMarkup(
    createElement(SessionUsageMetrics, { usage: parsed }),
  );
  assert.match(html, /Context 165K \/ 272K/);
  assert.match(html, /7 steps/);
  assert.match(html, /Last out 1\.2K/);
  assert.match(html, /58\.4 tok\/s/);
  assert.match(html, /12\.3s/);

  // Live speed overrides stored TPS while running
  const liveResolved = resolveLatestOutputMetrics({
    usage: parsed,
    running: true,
    liveSpeed: { active: true, currentTps: 91.2, outputTokens60s: 2000 },
  });
  assert.equal(liveResolved.tokensPerSecond, 91.2);

  // Zero / NaN values are omitted cleanly
  assert.equal(formatOutputSpeed(0), null);
  assert.equal(formatOutputSpeed(Number.NaN), null);
  assert.equal(formatTurnDuration(0), null);
  const emptyUsage: AcpUsage = {
    used: 1000,
    size: 10000,
    cost: null,
    steps: 1,
    updatedAt: 1,
    lastOutputTokens: 0,
    tokensPerSecond: Number.NaN,
    lastDurationMs: 0,
  };
  const cleanHtml = renderToStaticMarkup(
    createElement(SessionUsageMetrics, { usage: emptyUsage }),
  );
  assert.doesNotMatch(cleanHtml, /acp-usage__output/);
  assert.doesNotMatch(cleanHtml, /NaN/);
  assert.doesNotMatch(cleanHtml, /tok\/s/);
});

test('43-sidebar-chat-layout.css uses semantic tokens only and aligns the 880px chat track', () => {
  const raw = fs.readFileSync(
    path.join(stylesDir, 'components/43-sidebar-chat-layout.css'),
    'utf8',
  );
  const lines = raw.split(/\r?\n/).length;
  assert.ok(lines <= 650, `expected <= 650 lines, got ${lines}`);

  const clean = raw.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(clean), false, 'no hex color literals');
  assert.equal(
    /\b(?:rgb|rgba|hsl|hsla)\s*\(/i.test(clean),
    false,
    'no rgb/rgba/hsl/hsla color literals',
  );
  assert.match(clean, /\.transcript-body\s*\{[^}]*max-width:\s*var\(--chat-track-max-width/);
  assert.match(clean, /\.acp-usage__inner\s*\{[^}]*max-width:\s*var\(--chat-track-max-width/);
  assert.match(clean, /\.composer-track\s*\{[^}]*max-width:\s*var\(--chat-track-max-width/);
});
