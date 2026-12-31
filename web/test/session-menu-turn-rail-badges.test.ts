import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale, tNow } from '../src/i18n/store';
import type { Host, SessionSummary, Turn } from '../src/lib/api';
import type { PaseoHostNode } from '../src/lib/projectGroups';
import { buildSessionDeepLink } from '../src/lib/sessionDeepLinks';
import {
  buildSessionContextMenuItems,
  dispatchSessionKeyboardAction,
  resolveSessionKeyboardAction,
} from '../src/lib/sessionContextMenu';
import { TranscriptStore } from '../src/lib/transcriptStore';
import {
  computeTurnTickGeometry,
  extractTurnNavNodes,
  resolveActiveTurnId,
  sanitizeTurnPreview,
} from '../src/lib/turnNavRail';

Object.assign(globalThis, { React });
setLocale('en-US');

const { AgentProviderBadge, resolveAgentProvider, tagToneIndex } = await import(
  '../src/components/AgentProviderBadge'
);
const { TurnNavRail } = await import('../src/components/TurnNavRail');
const { PaseoHostTree } = await import('../src/components/rail/PaseoHostTree');
const { Transcript } = await import('../src/components/Transcript');

const here = path.dirname(fileURLToPath(import.meta.url));
const stylesDir = path.resolve(here, '../src/styles');

function makeSession(
  id: string,
  overrides: Partial<SessionSummary> = {},
): SessionSummary {
  return {
    id,
    title: `Session ${id}`,
    cwd: 'C:/Projects/demo',
    nativeProjectId: null,
    projectId: null,
    source: null,
    updatedAt: 1_700_000_000_000,
    createdAt: 1_699_999_000_000,
    status: 'idle',
    model: 'gpt-5',
    reasoningEffort: null,
    preview: null,
    liveOwner: null,
    ownership: 'unknown',
    ...overrides,
  };
}

test('buildSessionDeepLink generates standard protocol URLs for Codex, AGY, Claude, and Paseo', () => {
  const codex = buildSessionDeepLink(
    makeSession('thr-abc-123', { provider: 'codex', nativeId: 'thr-abc-123' }),
  );
  assert.equal(codex.provider, 'codex');
  assert.equal(codex.url, 'codex://threads/thr-abc-123');
  assert.equal(codex.labelKey, 'common.contextMenu.copyCodexLink');

  const agy = buildSessionDeepLink(
    makeSession('agy:550e8400-e29b-41d4-a716-446655440000', {
      provider: 'agy',
    }),
  );
  assert.equal(agy.provider, 'agy');
  assert.equal(agy.rawId, '550e8400-e29b-41d4-a716-446655440000');
  assert.equal(
    agy.url,
    'agy://conversations/550e8400-e29b-41d4-a716-446655440000',
  );
  assert.equal(agy.labelKey, 'common.contextMenu.copyAgyLink');

  const claude = buildSessionDeepLink(
    makeSession('claude:sess-9988', {
      provider: 'claude-code',
      nativeId: 'claude:sess-9988',
    }),
  );
  assert.equal(claude.provider, 'claude-code');
  assert.equal(claude.url, 'claude://sessions/sess-9988');
  assert.equal(claude.labelKey, 'common.contextMenu.copyClaudeLink');

  const paseo = buildSessionDeepLink(
    makeSession('paseo:agent-42', {
      provider: 'codex',
      source: 'paseo',
      nativeId: 'paseo:agent-42',
    }),
  );
  assert.equal(paseo.provider, 'paseo');
  assert.equal(paseo.url, 'paseo://agents/agent-42');
  assert.equal(paseo.labelKey, 'common.contextMenu.copyPaseoLink');
});

test('buildSessionContextMenuItems includes all required actions, provider link label, and right-aligned shortcuts', () => {
  setLocale('zh-CN');
  const session = makeSession('agy:uuid-77', {
    provider: 'agy',
    archived: false,
  });
  const calls: string[] = [];
  const items = buildSessionContextMenuItems({
    hostId: 'host-1',
    session,
    isUnread: false,
    t: tNow,
    handlers: {
      onOpenSession: () => calls.push('open'),
      onOpenSessionInSplit: () => calls.push('split'),
      onCopyDeepLink: () => calls.push('copy-link'),
      onRenameSession: () => calls.push('rename'),
      onToggleUnread: (_h, _s, next) => calls.push(`unread:${next}`),
      onManageTags: () => calls.push('tags'),
      onForkSession: () => calls.push('fork'),
      onToggleArchive: (_h, _s, next) => calls.push(`archive:${next}`),
    },
  });

  const actions = items.filter((item) => item.kind !== 'separator');
  assert.deepEqual(
    actions.map((item) => [item.id, item.label, item.shortcut]),
    [
      ['session-open', '打开会话', 'Enter'],
      ['session-open-split', '在右侧分屏打开', 'Ctrl+Enter'],
      ['session-copy-link', '复制 AGY 链接', 'Ctrl+Shift+L'],
      ['session-rename', '重命名', 'F2'],
      ['session-toggle-unread', '标为未读', 'U'],
      ['session-manage-tags', '管理标签', 'T'],
      ['session-fork', '创建分支（Fork）', 'Ctrl+Shift+B'],
      ['session-toggle-archive', '归档', 'Delete'],
    ],
  );

  for (const action of actions) {
    action.onSelect();
  }
  assert.deepEqual(calls, [
    'open',
    'split',
    'copy-link',
    'rename',
    'unread:true',
    'tags',
    'fork',
    'archive:true',
  ]);
  setLocale('en-US');
});

test('resolveSessionKeyboardAction maps all session shortcuts and respects editable/IME/modal guards', () => {
  assert.equal(resolveSessionKeyboardAction({ key: 'Enter' }), 'open');
  assert.equal(resolveSessionKeyboardAction({ key: 'Enter', ctrlKey: true }), 'split');
  assert.equal(
    resolveSessionKeyboardAction({ key: 'L', ctrlKey: true, shiftKey: true }),
    'copy-link',
  );
  assert.equal(resolveSessionKeyboardAction({ key: 'F2' }), 'rename');
  assert.equal(resolveSessionKeyboardAction({ key: 'u' }), 'toggle-unread');
  assert.equal(resolveSessionKeyboardAction({ key: 'T' }), 'manage-tags');
  assert.equal(
    resolveSessionKeyboardAction({ key: 'b', ctrlKey: true, shiftKey: true }),
    'fork',
  );
  assert.equal(resolveSessionKeyboardAction({ key: 'Delete' }), 'toggle-archive');

  // Single-key shortcuts suppressed when allowSingleKey=false
  assert.equal(
    resolveSessionKeyboardAction({ key: 'u' }, { allowSingleKey: false }),
    null,
  );
  assert.equal(
    resolveSessionKeyboardAction({ key: 'F2' }, { allowSingleKey: false }),
    'rename',
  );

  // Editable targets, IME composing, and open modals are ignored
  assert.equal(
    resolveSessionKeyboardAction({
      key: 'u',
      target: { tagName: 'INPUT' } as unknown as EventTarget,
    }),
    null,
  );
  assert.equal(
    resolveSessionKeyboardAction({ key: 'F2', isComposing: true }),
    null,
  );
  assert.equal(
    resolveSessionKeyboardAction({ key: 'F2' }, { modalOpen: true }),
    null,
  );

  const triggered: string[] = [];
  const handled = dispatchSessionKeyboardAction(
    'toggle-unread',
    'host-1',
    makeSession('s1'),
    true,
    {
      onToggleUnread: (_h, _s, nextUnread) => triggered.push(`unread:${nextUnread}`),
    },
  );
  assert.equal(handled, true);
  assert.deepEqual(triggered, ['unread:false']);
});

test('TurnNavRail tick geometry, preview extraction, active turn resolution, and Transcript integration', () => {
  assert.equal(
    sanitizeTurnPreview('### Fix `auth.ts` bug\n```ts\nconst x = 1;\n```\nPlease check.'),
    'Fix auth.ts bug Please check.',
  );

  // Dock proximity ladder around hovered index 4
  assert.deepEqual(computeTurnTickGeometry(4, 4, 1), {
    widthPx: 26,
    heightPx: 3,
    tone: 'hover',
  });
  assert.deepEqual(computeTurnTickGeometry(3, 4, 1), {
    widthPx: 20,
    heightPx: 2.5,
    tone: 'near',
  });
  assert.deepEqual(computeTurnTickGeometry(2, 4, 1), {
    widthPx: 15,
    heightPx: 2,
    tone: 'near',
  });
  assert.deepEqual(computeTurnTickGeometry(1, 4, 1), {
    widthPx: 22,
    heightPx: 3,
    tone: 'active',
  });
  assert.deepEqual(computeTurnTickGeometry(0, null, 1), {
    widthPx: 10,
    heightPx: 2,
    tone: 'base',
  });

  // Active turn resolution by scroll viewport anchor
  assert.equal(
    resolveActiveTurnId(
      [
        { id: 't1', top: -320, bottom: -40 },
        { id: 't2', top: -20, bottom: 260 },
        { id: 't3', top: 280, bottom: 600 },
      ],
      0,
      600,
    ),
    't2',
  );

  const store = new TranscriptStore();
  const turns: Turn[] = [
    {
      id: 'turn-1',
      status: 'completed',
      startedAt: 1000,
      completedAt: 2000,
      items: [{ id: 'u1', type: 'userMessage', text: 'First question about layout' }],
    },
    {
      id: 'turn-2',
      status: 'completed',
      startedAt: 3000,
      completedAt: 4000,
      items: [{ id: 'u2', type: 'userMessage', text: 'Second question about shortcuts' }],
    },
    {
      id: 'turn-3',
      status: 'completed',
      startedAt: 5000,
      completedAt: 6000,
      items: [{ id: 'u3', type: 'userMessage', text: 'Third question about badges' }],
    },
  ];
  store.reset(turns);
  const structure = store.getStructure();
  const nodes = extractTurnNavNodes(structure, store, (i) => `Turn ${i}`);
  assert.equal(nodes.length, 3);
  assert.equal(nodes[0]?.preview, 'First question about layout');
  assert.equal(nodes[2]?.displayIndex, 3);

  // Hidden when < 2 turns
  const singleHtml = renderToStaticMarkup(
    createElement(TurnNavRail, {
      structure: structure.slice(0, 1),
      store,
      activeTurnId: 'turn-1',
      onJumpToTurn: () => {},
    }),
  );
  assert.equal(singleHtml, '');

  // Rendered inside Transcript when >= 2 turns
  const transcriptHtml = renderToStaticMarkup(
    createElement(Transcript, {
      structure,
      store,
      approvals: [],
      approvalBusyId: null,
      onApprovalDecision: () => {},
      showActivity: false,
    }),
  );
  assert.match(transcriptHtml, /data-testid="turn-nav-rail"/);
  assert.match(transcriptHtml, /data-turn-nav-id="turn-1"/);
  assert.match(transcriptHtml, /data-turn-nav-id="turn-3"/);
  assert.match(transcriptHtml, /data-turn-id="turn-2"/);
});

test('AgentProviderBadge renders filled pill boxes and PaseoHostTree removes redundant idle green dots', () => {
  for (const [session, expectedId, expectedLabel, expectedOrigin] of [
    [makeSession('codex-1', { provider: 'codex' }), 'codex', 'Codex', undefined],
    [makeSession('agy:conv-1', { provider: 'agy' }), 'agy', 'AGY', undefined],
    [makeSession('claude:c1', { provider: 'claude-code' }), 'claude-code', 'Claude', undefined],
    [makeSession('paseo:p1', { provider: 'codex', source: 'paseo' }), 'codex', 'Codex', 'paseo'],
    [makeSession('paseo:p2', { provider: 'agy', source: 'paseo' }), 'agy', 'AGY', 'paseo'],
  ] as const) {
    assert.deepEqual(
      resolveAgentProvider(session),
      expectedOrigin
        ? { id: expectedId, label: expectedLabel, origin: expectedOrigin }
        : { id: expectedId, label: expectedLabel },
    );
    const badgeHtml = renderToStaticMarkup(
      createElement(AgentProviderBadge, { session, compact: true }),
    );
    assert.match(
      badgeHtml,
      new RegExp(`class="agent-badge agent-badge--${expectedId} agent-badge--compact agent-badge--icon-only"`),
    );
    assert.match(badgeHtml, new RegExp(`aria-label="${expectedLabel}"[^>]*role="img"><svg`));
    if (expectedOrigin) {
      assert.match(badgeHtml, /data-origin-source="paseo"/);
    }
  }

  assert.equal(tagToneIndex('Bug'), 0);
  assert.equal(tagToneIndex('重要'), 0);
  assert.equal(tagToneIndex('待跟进'), 1);

  const host: Host = {
    id: 'host-1',
    name: 'Local',
    kind: 'local',
    enabled: true,
    status: 'online',
    lastSeenAt: 1,
    error: null,
    serverVersion: null,
  };
  const wsKey = 'host-1::c:/projects/demo';
  const hostNodes: PaseoHostNode[] = [
    {
      host,
      workspaces: [
        {
          workspaceKey: wsKey,
          hostId: host.id,
          cwd: 'C:/Projects/demo',
          name: 'Demo',
          workspaceId: 'ws-1',
          logicalProjectId: 'proj-1',
          kind: 'checkout',
          branch: 'main',
          managed: true,
          sessions: [
            makeSession('idle-codex', {
              provider: 'codex',
              status: 'idle',
              tags: ['重要', 'Bug', '待跟进'],
            }),
            makeSession('run-agy', {
              provider: 'agy',
              status: 'running',
              markedUnread: true,
            }),
          ],
          status: {
            runningCount: 1,
            approvalCount: 0,
            unreadCount: 1,
            sessionCount: 2,
            latestUpdatedAt: 1_700_000_000_000,
          },
        },
      ],
      unmanaged: [],
      status: {
        runningCount: 1,
        approvalCount: 0,
        unreadCount: 1,
        sessionCount: 2,
        latestUpdatedAt: 1_700_000_000_000,
      },
    },
  ];

  const html = renderToStaticMarkup(
    createElement(PaseoHostTree, {
      hostNodes,
      selectedWorkspaceKey: wsKey,
      selectedHostId: host.id,
      selectedSessionId: 'idle-codex',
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

  // Uses filled agent-badge pills and never renders legacy idle session-mark--done dots
  assert.match(html, /agent-badge--codex/);
  assert.match(html, /agent-badge--agy/);
  assert.doesNotMatch(html, /session-mark--done/);
  assert.doesNotMatch(html, /session-mark--unknown/);
  // Running status dot renders only for the running session
  assert.equal((html.match(/paseo-session-row__status--running/g) ?? []).length, 1);
  // Session tags + overflow pill render cleanly
  assert.match(html, /session-tag--tone-0[^>]*>重要</);
  assert.match(html, /session-tag--tone-0[^>]*>Bug</);
  assert.match(html, /session-tag--more"[^>]*>\+1</);
  // Manually markedUnread session displays unread dot
  assert.match(html, /paseo-session-row__unread/);
});

test('44-turn-nav-rail.css and 45-agent-badges.css use zero literal colors and no static color transitions', () => {
  for (const rel of [
    'components/44-turn-nav-rail.css',
    'components/45-agent-badges.css',
  ]) {
    const raw = fs.readFileSync(path.join(stylesDir, rel), 'utf8');
    const lines = raw.split(/\r?\n/).length;
    assert.ok(lines <= 650, `${rel} must be <= 650 lines (got ${lines})`);

    const clean = raw.replace(/\/\*[\s\S]*?\*\//g, '');
    assert.equal(
      /#[0-9a-fA-F]{3,8}\b/.test(clean),
      false,
      `${rel} must not contain hex color literals`,
    );
    assert.equal(
      /\b(?:rgb|rgba|hsl|hsla)\s*\(/i.test(clean),
      false,
      `${rel} must not contain rgb/rgba/hsl/hsla color literals`,
    );
    assert.equal(
      /transition\s*:[^;]*(?:background|color|border-color)/i.test(clean),
      false,
      `${rel} must not transition static color/background properties`,
    );
  }
});
