import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '../src/i18n/store';
import '../src/i18n/settingsCatalogs';
import { configureDesktopBridge, createBrowserDesktopBridge } from '../src/lib/desktop';
import {
  extractExactCodeBlockSource,
  extractExactPromptSource,
  prepareQuotedCopyText,
  stripMarkdownQuotePrefixes,
} from '../src/lib/copyFidelity';
import {
  CLOSED_TAB_UNDO_MAX,
  buildWorkspaceSwitcherItems,
  loadRecentWorkspaces,
  popClosedTabUndo,
  pushClosedTabUndo,
  recordWorkspaceVisit,
  resolveWorkspaceSwitcherShortcut,
} from '../src/lib/recentWorkspaces';
import { resolveGlobalShortcut } from '../src/lib/shortcuts';
import { partitionWorkspaceNodes, sortWorkspaceNodesWithPins } from '../src/lib/standaloneWorkspaces';
import { TranscriptStore } from '../src/lib/transcriptStore';
import { computePreviewAnchorTop, extractTurnNavNodes } from '../src/lib/turnNavRail';
import { makeAgentTab } from '../src/lib/workspaceTabs';
import { BUILT_IN_ACTIVITIES } from '../src/views/shell/activityRegistry';
import type { Host, SessionSummary, TaskWorkspace, Turn, Workspace } from '../src/lib/api';
import type { PaseoWorkspaceNode } from '../src/lib/projectGroups';
import { loadCss } from './cssStyles';

Object.assign(globalThis, { React });
setLocale('en-US');

const { CommandPalette } = await import('../src/components/CommandPalette');
const { ArchivePreflightDialog } = await import('../src/components/ArchivePreflightDialog');
const { RecentWorkspaceSwitcher } = await import('../src/components/RecentWorkspaceSwitcher');
const { NoProjectWorkspaceGroup } = await import('../src/components/rail/NoProjectWorkspaceGroup');
const { PaseoHostTree } = await import('../src/components/rail/PaseoHostTree');
const { TurnNavRail } = await import('../src/components/TurnNavRail');
const { renderMarkdown } = await import('../src/lib/markdown');
const { buildWorkspaceVisitSignature } = await import('../src/views/console/usePaseoUxSuite');

function makeNode(id: string, overrides: Partial<PaseoWorkspaceNode> = {}): PaseoWorkspaceNode {
  return {
    workspaceKey: `h1::/work/${id}`,
    hostId: 'h1',
    cwd: `/work/${id}`,
    name: id,
    workspaceId: id,
    logicalProjectId: 'proj-1',
    kind: 'checkout',
    branch: 'main',
    managed: true,
    pinned: false,
    archived: false,
    archivedAt: null,
    sessions: [],
    status: { runningCount: 0, approvalCount: 0, unreadCount: 0, sessionCount: 0, latestUpdatedAt: 10 },
    ...overrides,
  };
}

function makeMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, value); },
    removeItem: (key: string) => { map.delete(key); },
  };
}

test('standalone "No project" partitioning sorts pinned first and excludes archived', () => {
  const nodes = [
    makeNode('proj-a', { logicalProjectId: 'p1', status: { runningCount: 0, approvalCount: 0, unreadCount: 0, sessionCount: 0, latestUpdatedAt: 20 } }),
    makeNode('solo-old', { logicalProjectId: null, status: { runningCount: 0, approvalCount: 0, unreadCount: 0, sessionCount: 0, latestUpdatedAt: 5 } }),
    makeNode('solo-pinned', { logicalProjectId: null, pinned: true, status: { runningCount: 0, approvalCount: 0, unreadCount: 0, sessionCount: 0, latestUpdatedAt: 1 } }),
    makeNode('solo-archived', { logicalProjectId: null, archived: true, archivedAt: 500 }),
  ];

  const partitioned = partitionWorkspaceNodes(nodes);
  assert.deepEqual(partitioned.projectWorkspaces.map((n) => n.workspaceId), ['proj-a']);
  assert.deepEqual(partitioned.standaloneWorkspaces.map((n) => n.workspaceId), ['solo-pinned', 'solo-old']);
  assert.deepEqual(partitioned.archivedWorkspaces.map((n) => n.workspaceId), ['solo-archived']);
  assert.deepEqual(sortWorkspaceNodesWithPins(partitioned.standaloneWorkspaces).map((n) => n.workspaceId), ['solo-pinned', 'solo-old']);

  setLocale('zh-CN');
  const zhHtml = renderToStaticMarkup(
    createElement(NoProjectWorkspaceGroup, {
      hostId: 'h1',
      items: partitioned.standaloneWorkspaces,
      selectedWorkspaceKey: null,
      onSelectWorkspace: () => {},
      onCreateStandalone: () => {},
    }),
  );
  assert.match(zhHtml, /无项目/);
  assert.match(zhHtml, /data-no-project-group="h1"/);
  assert.match(zhHtml, /data-pinned="true"/);

  setLocale('en-US');
  const enHtml = renderToStaticMarkup(
    createElement(NoProjectWorkspaceGroup, {
      hostId: 'h1',
      items: partitioned.standaloneWorkspaces,
      selectedWorkspaceKey: null,
      onSelectWorkspace: () => {},
    }),
  );
  assert.match(enHtml, /No project/);

  // Regression: PaseoHostTree standalone workspaces keep session expansion & verify in both modes,
  // hiding the redundant host badge in by-host mode and showing it inline in by-project mode.
  const host: Host = {
    id: 'h1', name: 'Win Host', kind: 'local', status: 'online', enabled: true, lastSeenAt: 1, error: null, serverVersion: '1',
  };
  const soloWithSession = makeNode('ws-solo', {
    logicalProjectId: null,
    pinned: true,
    verification: { state: 'unverified', errorCode: null, error: null },
    sessions: [{ id: 'sess-solo-1', hostId: 'h1', title: 'Solo Chat', cwd: '/work/ws-solo', nativeProjectId: null, projectId: null, source: null, updatedAt: 10, createdAt: 1, status: 'idle', model: null, reasoningEffort: null, preview: null, liveOwner: null, ownership: null } as SessionSummary],
    status: { runningCount: 0, approvalCount: 0, unreadCount: 0, sessionCount: 1, latestUpdatedAt: 10 },
  });
  const byHostHtml = renderToStaticMarkup(
    createElement(PaseoHostTree, {
      hostNodes: [{ host, workspaces: [soloWithSession], unmanaged: [], status: soloWithSession.status }],
      sidebarGrouping: 'by-host',
      selectedWorkspaceKey: soloWithSession.workspaceKey,
      collapsedHosts: new Set(),
      expandedUnmanaged: new Set(),
      expandedWorkspaces: new Set([soloWithSession.workspaceKey]),
      onToggleHost: () => {},
      onToggleUnmanaged: () => {},
      onSelectWorkspace: () => {},
      onAddWorkspace: () => {},
      onNewSessionForWorkspace: () => {},
    }),
  );
  assert.match(byHostHtml, /data-sidebar-grouping="by-host"/);
  assert.doesNotMatch(byHostHtml, /data-no-project-group=/);
  assert.match(byHostHtml, /data-standalone="true"/);
  assert.match(byHostHtml, /data-pinned="true"/);
  assert.match(byHostHtml, /data-session-id="sess-solo-1"/);
  assert.match(byHostHtml, /data-workspace-host="h1"/);
  assert.doesNotMatch(byHostHtml, /class="paseo-workspace__host"/);
  assert.match(byHostHtml, /data-workspace-verify="ws-solo"/);

  const byProjectHtml = renderToStaticMarkup(
    createElement(PaseoHostTree, {
      hostNodes: [{ host, workspaces: [soloWithSession], unmanaged: [], status: soloWithSession.status }],
      sidebarGrouping: 'by-project',
      selectedWorkspaceKey: soloWithSession.workspaceKey,
      collapsedHosts: new Set(),
      expandedUnmanaged: new Set(),
      expandedWorkspaces: new Set([soloWithSession.workspaceKey]),
      onToggleHost: () => {},
      onToggleUnmanaged: () => {},
      onSelectWorkspace: () => {},
      onAddWorkspace: () => {},
      onNewSessionForWorkspace: () => {},
    }),
  );
  assert.match(byProjectHtml, /data-sidebar-grouping="by-project"/);
  assert.doesNotMatch(byProjectHtml, /data-no-project-group=/);
  assert.match(byProjectHtml, /data-standalone="true"/);
  assert.match(byProjectHtml, /data-pinned="true"/);
  assert.match(byProjectHtml, /data-session-id="sess-solo-1"/);
  assert.match(byProjectHtml, /class="paseo-workspace__host" data-workspace-host-badge="h1"/);
  assert.match(byProjectHtml, /data-workspace-verify="ws-solo"/);
});

test('CommandPalette Archived tab lists archived workspaces & sessions and Ctrl+Y resolves outside editable fields', () => {
  assert.deepEqual(resolveGlobalShortcut({ key: 'y', ctrlKey: true }), { type: 'open-archived-palette' });
  assert.deepEqual(resolveGlobalShortcut({ key: 'Y', metaKey: true }), { type: 'open-archived-palette' });
  assert.equal(resolveGlobalShortcut({ key: 'y', ctrlKey: true, target: { tagName: 'TEXTAREA' } as unknown as EventTarget }), null);
  assert.equal(resolveGlobalShortcut({ key: 'y', ctrlKey: true, isComposing: true }), null);

  const hosts: Host[] = [{
    id: 'h1', name: 'Dev', kind: 'local', status: 'online', enabled: true, lastSeenAt: 1, error: null, serverVersion: '1',
  }];
  const archivedWs: Workspace = {
    id: 'ws-arch', projectId: null, hostId: 'h1', cwd: '/tmp/old-scratch', branch: null, kind: 'checkout', parentWorkspaceId: null, archived: true,
  };
  const archivedTw: TaskWorkspace = {
    id: 'tw-arch', userId: 'u1', hostId: 'h1', projectCwd: '/repo/app', title: 'Archived Fix', branchName: null, worktreePath: null, tags: [], archived: true, pinned: false, createdAt: 1, updatedAt: 2, sessions: [],
  };
  const sessionsByHost = new Map<string, SessionSummary[]>([
    ['h1', [{ id: 's-arch', hostId: 'h1', title: 'Old Investigation', cwd: '/repo/app', nativeProjectId: null, projectId: null, source: null, updatedAt: 10, createdAt: 1, status: 'idle', model: null, reasoningEffort: null, preview: null, liveOwner: null, ownership: null, archived: true } as SessionSummary]],
  ]);

  const html = renderToStaticMarkup(
    createElement(CommandPalette, {
      open: true,
      initialTab: 'archived',
      onClose: () => {},
      activities: BUILT_IN_ACTIVITIES,
      activeActivity: 'sessions',
      hosts,
      sessionsByHost,
      workspaces: [archivedWs],
      taskWorkspaces: [archivedTw],
      onSelectActivity: () => {},
      onSelectSession: () => {},
      onRestoreSession: () => {},
      onRestoreWorkspace: () => {},
      onRestoreTaskWorkspace: () => {},
      onNewSession: () => {},
      onToggleRail: () => {},
      onOpenTerminal: () => {},
      onOpenSettings: () => {},
    }),
  );

  assert.match(html, /data-testid="cmd-palette-tab-archived"/);
  assert.match(html, /old-scratch/);
  assert.match(html, /Archived Fix/);
  assert.match(html, /Old Investigation/);
  assert.equal((html.match(/data-testid="cmd-palette-restore"/g) ?? []).length, 3);

  const preflightHtml = renderToStaticMarkup(
    createElement(ArchivePreflightDialog, {
      open: true,
      targetName: 'Repo Dirty',
      loading: false,
      busy: false,
      preflight: {
        targetType: 'workspace',
        targetId: 'ws-1',
        safeToArchive: false,
        requiresConfirm: true,
        warnings: [
          { code: 'uncommitted_changes', message: 'dirty', count: 3 },
          { code: 'active_agents', message: 'busy', count: 1 },
        ],
        git: { status: 'dirty', isGitRepo: true, dirty: true, stagedCount: 1, unstagedCount: 2, untrackedCount: 0, totalChanged: 3, branch: 'main', error: null },
        activeAgents: [{ source: 'turn_lease', hostId: 'h1', sessionId: 's1', status: 'running', workspaceId: 'ws-1' }],
        workspacesChecked: 1,
        checkedAt: 1,
      },
      onCancel: () => {},
      onConfirm: () => {},
    }),
  );
  assert.match(preflightHtml, /3 uncommitted Git change/);
  assert.match(preflightHtml, /1 active agent run/);
  assert.match(preflightHtml, /Archive anyway/);
});

test('Tab Undo stack and Arc-style RecentWorkspaceSwitcher persist MRU order and shortcuts', () => {
  const storage = makeMemoryStorage();
  configureDesktopBridge(createBrowserDesktopBridge({ localStorage: storage } as unknown as Window));

  // Closed-tab undo stack bounded & deduped
  let stack = [] as ReturnType<typeof pushClosedTabUndo>;
  for (let i = 0; i < CLOSED_TAB_UNDO_MAX + 4; i += 1) {
    const tab = makeAgentTab('h1', `s-${i}`, i)!;
    stack = pushClosedTabUndo(stack, { id: `u-${i}`, workspaceKey: 'h1::/a', tab, title: `Tab ${i}`, closedAt: i });
  }
  assert.equal(stack.length, CLOSED_TAB_UNDO_MAX);
  const popped = popClosedTabUndo(stack);
  assert.equal(popped.entry?.title, `Tab ${CLOSED_TAB_UNDO_MAX + 3}`);
  assert.equal(popped.nextStack.length, CLOSED_TAB_UNDO_MAX - 1);

  // Recent workspace MRU order per device
  recordWorkspaceVisit({ workspaceKey: 'h1::/alpha', hostId: 'h1', label: 'Alpha' }, storage, 100);
  recordWorkspaceVisit({ workspaceKey: 'h1::/beta', hostId: 'h1', label: 'Beta' }, storage, 200);
  recordWorkspaceVisit({ workspaceKey: 'h1::/alpha', hostId: 'h1', label: 'Alpha' }, storage, 300);
  const loaded = loadRecentWorkspaces(storage);
  assert.deepEqual(loaded.map((e) => e.workspaceKey), ['h1::/alpha', 'h1::/beta']);

  const merged = buildWorkspaceSwitcherItems(loaded, [
    { workspaceKey: 'h1::/alpha', hostId: 'h1', label: 'Alpha', pinned: true },
    { workspaceKey: 'h1::/beta', hostId: 'h1', label: 'Beta', archived: true },
    { workspaceKey: 'h1::/gamma', hostId: 'h1', label: 'Gamma' },
  ]);
  assert.deepEqual(merged.map((e) => e.workspaceKey), ['h1::/alpha', 'h1::/gamma']);

  assert.equal(resolveWorkspaceSwitcherShortcut({ key: 'Tab', ctrlKey: true }), 'next');
  assert.equal(resolveWorkspaceSwitcherShortcut({ key: 'Tab', ctrlKey: true, shiftKey: true }), 'prev');
  assert.equal(resolveWorkspaceSwitcherShortcut({ key: '`', code: 'Backquote', altKey: true }), 'next');
  assert.equal(resolveWorkspaceSwitcherShortcut({ key: '~', code: 'Backquote', altKey: true, shiftKey: true }), 'prev');
  assert.equal(resolveWorkspaceSwitcherShortcut({ key: 'Tab', ctrlKey: true }, { modalOpen: true }), null);
  assert.equal(resolveWorkspaceSwitcherShortcut({ key: 'Tab', ctrlKey: true, isComposing: true }), null);

  const switcherHtml = renderToStaticMarkup(
    createElement(RecentWorkspaceSwitcher, {
      open: true,
      items: merged,
      activeIndex: 0,
      onHighlight: () => {},
      onSelect: () => {},
      onClose: () => {},
    }),
  );
  assert.match(switcherHtml, /data-testid="recent-workspace-switcher"/);
  assert.match(switcherHtml, /Alpha/);
  assert.match(switcherHtml, /Gamma/);
});

test('TurnNavRail outline clamping & exact-source Markdown copy fidelity preserve original text', () => {
  // Clamps near top and bottom so preview cards never clip
  assert.equal(computePreviewAnchorTop(2, 400, 120, 12), 72);
  assert.equal(computePreviewAnchorTop(398, 400, 120, 12), 328);
  assert.equal(computePreviewAnchorTop(200, 400, 120, 12), 200);

  // Copy fidelity helpers
  assert.equal(
    stripMarkdownQuotePrefixes('> line 1\r\n>   indented\n>line 3'),
    'line 1\n  indented\nline 3',
  );
  assert.equal(
    stripMarkdownQuotePrefixes('>> nested\n> single', { allLevels: true }),
    'nested\nsingle',
  );
  assert.equal(prepareQuotedCopyText('plain text'), 'plain text');
  assert.equal(extractExactCodeBlockSource(['const a = 1;', '  return a;']), 'const a = 1;\n  return a;');
  assert.equal(extractExactPromptSource('Check `src/a.ts`\r\n> quoted'), 'Check `src/a.ts`\n> quoted');

  // TurnNavRail preserves rawPrompt alongside sanitized preview
  const store = new TranscriptStore();
  const turns: Turn[] = [
    { id: 't1', status: 'completed', startedAt: 1, completedAt: 2, items: [{ id: 'u1', type: 'userMessage', text: '### Explain `foo.ts`\n```ts\nconst x = 1;\n```' }] },
    { id: 't2', status: 'completed', startedAt: 3, completedAt: 4, items: [{ id: 'u2', type: 'userMessage', text: 'Fix bug' }] },
  ];
  store.reset(turns);
  const nodes = extractTurnNavNodes(store.getStructure(), store, (i) => `Turn ${i}`);
  assert.equal(nodes[0]?.rawPrompt, '### Explain `foo.ts`\n```ts\nconst x = 1;\n```');
  assert.equal(nodes[0]?.isUserPrompt, true);

  const railHtml = renderToStaticMarkup(
    createElement(TurnNavRail, {
      structure: store.getStructure(),
      store,
      activeTurnId: 't1',
      paneKey: 'session-1',
      onJumpToTurn: () => {},
    }),
  );
  assert.match(railHtml, /data-testid="turn-nav-outline-toggle"/);

  // Markdown renders exact-source copy buttons on code fences and blockquotes
  const mdHtml = renderToStaticMarkup(
    createElement('div', null, renderMarkdown('```ts\nconst ok = true;\n```\n\n> quoted line')),
  );
  assert.match(mdHtml, /data-testid="md-copy-code"/);
  assert.match(mdHtml, /data-testid="md-copy-quote"/);
});

test('80-paseo-ux-suite.css uses zero literal colors, zero blur, and zero static color transitions', () => {
  const raw = loadCss('components/80-paseo-ux-suite.css').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.doesNotMatch(raw, /#[0-9a-fA-F]{3,8}\b/, '80-paseo-ux-suite.css must not contain hex colors');
  assert.doesNotMatch(raw, /\b(?:rgb|rgba|hsl|hsla)\s*\(/i, '80-paseo-ux-suite.css must not contain rgb/hsl literals');
  assert.doesNotMatch(raw, /backdrop-filter\s*:\s*blur\(/i, '80-paseo-ux-suite.css must not use backdrop-filter blur');
  assert.doesNotMatch(raw, /transition\s*:[^;]*(?:background|color|border-color)/i, '80-paseo-ux-suite.css must not transition static colors');
});

test('buildWorkspaceVisitSignature deduplicates identical metadata and tracks scalar changes', () => {
  const base = {
    workspaceKey: 'h1::/repo',
    hostId: 'h1',
    label: 'repo',
    hostName: 'Local',
    cwd: '/repo',
    kind: 'checkout' as const,
  };
  const sig = buildWorkspaceVisitSignature(base);
  assert.equal(buildWorkspaceVisitSignature({ ...base }), sig);
  assert.notEqual(buildWorkspaceVisitSignature({ ...base, workspaceKey: 'h1::/other' }), sig);
  assert.notEqual(buildWorkspaceVisitSignature({ ...base, hostId: 'h2' }), sig);
  assert.notEqual(buildWorkspaceVisitSignature({ ...base, label: 'other' }), sig);
  assert.notEqual(buildWorkspaceVisitSignature({ ...base, hostName: 'Remote' }), sig);
  assert.notEqual(buildWorkspaceVisitSignature({ ...base, cwd: '/other' }), sig);
  assert.notEqual(buildWorkspaceVisitSignature({ ...base, kind: 'worktree' }), sig);
});

test('ConsoleView memoizes visibleHosts and usePaseoUxSuite guards MRU visit writes', () => {
  const consoleSrc = readFileSync(
    join(import.meta.dirname, '..', 'src', 'views', 'ConsoleView.tsx'),
    'utf8',
  );
  assert.match(
    consoleSrc,
    /const\s+visibleHosts\s*=\s*useMemo\(\s*\(\)\s*=>\s*hosts\.filter\(/,
    'ConsoleView must memoize visibleHosts to avoid invalidating downstream hooks every render',
  );

  const suiteSrc = readFileSync(
    join(import.meta.dirname, '..', 'src', 'views', 'console', 'usePaseoUxSuite.ts'),
    'utf8',
  );
  assert.match(
    suiteSrc,
    /if\s*\(lastVisitSignatureRef\.current\s*===\s*signature\)\s*return;/,
    'usePaseoUxSuite must skip repeated recordWorkspaceVisit writes for identical workspace metadata',
  );
  const effectMatch = suiteSrc.match(/lastVisitSignatureRef\.current\s*=\s*signature;[\s\S]*?\]\);/);
  assert.ok(effectMatch, 'MRU visit useEffect dependency array must be present');
  assert.doesNotMatch(
    effectMatch[0],
    /\bhostNames\b/,
    'MRU visit useEffect must depend on primitive activeHostName instead of the hostNames Map',
  );
});
