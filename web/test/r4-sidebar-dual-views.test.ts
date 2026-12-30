import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Host, LogicalProject, SessionSummary, TaskWorkspace, Workspace } from '../src/lib/api';
import { setLocale } from '../src/i18n/store';
import {
  WORKSPACE_TABS_MAX_AGENT,
  WORKSPACE_TABS_MAX_TOTAL,
  canonicalAgentTabId,
  emptyWorkspaceTabsState,
  reduceWorkspaceTabs,
} from '../src/lib/workspaceTabs';
import { Rail } from '../src/components/Rail';
import { NativeHostSessionList } from '../src/components/rail/NativeHostSessionList';
import {
  WorkspaceOnlyRail,
  filterWorkspaceHostNodes,
} from '../src/views/workspace/WorkspaceOnlyRail';
import { WorkspaceRailCard } from '../src/views/workspace/WorkspaceRailCard';
import { groupHostWorkspaces } from '../src/lib/projectGroups';
import { buildWorkspaceModeSlots } from '../src/views/workspace/workspaceModeSlots';

Object.assign(globalThis, { React });

const here = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(here, '..');
const stylesDir = path.join(webRoot, 'src/styles/components');

function makeHost(id: string, name: string, kind: 'local' | 'ssh' = 'local'): Host {
  return {
    id,
    name,
    kind,
    enabled: true,
    status: 'online',
    lastSeenAt: Date.now(),
    error: null,
    serverVersion: '0.175.0',
  };
}

function makeSession(
  hostId: string,
  id: string,
  title: string,
  cwd: string,
  updatedAt: number,
  extra: Partial<SessionSummary> = {},
): SessionSummary {
  return {
    id,
    hostId,
    title,
    cwd,
    updatedAt,
    createdAt: updatedAt - 1000,
    status: 'idle',
    provider: 'codex',
    archived: false,
    ...extra,
  } as SessionSummary;
}

test('R4 Item #3: workspaceTabs raises caps to 24/36 and evicts oldest LRU non-active tab instead of silently dropping', () => {
  assert.equal(WORKSPACE_TABS_MAX_AGENT, 24);
  assert.equal(WORKSPACE_TABS_MAX_TOTAL, 36);

  let state = emptyWorkspaceTabsState();
  for (let i = 0; i < WORKSPACE_TABS_MAX_AGENT; i += 1) {
    state = reduceWorkspaceTabs(state, {
      type: 'openAgent',
      hostId: 'win',
      sessionId: `s-${i}`,
      at: i === 0 ? 500 : 1000 + i, // s-0 has lowest lastActiveAt (500)
    });
  }
  // Keep s-0 active to prove active tab is never evicted
  const s0Id = canonicalAgentTabId('win', 's-0');
  state = reduceWorkspaceTabs(state, { type: 'select', id: s0Id });
  assert.equal(state.tabs.length, 24);
  assert.equal(state.activeId, s0Id);

  // Opening s-24 evicts s-1 (lowest non-active lastActiveAt = 1001), NOT s-0
  state = reduceWorkspaceTabs(state, {
    type: 'openAgent',
    hostId: 'win',
    sessionId: 's-24',
    at: 9999,
  });
  const s24Id = canonicalAgentTabId('win', 's-24');
  const s1Id = canonicalAgentTabId('win', 's-1');
  assert.equal(state.tabs.length, 24);
  assert.equal(state.activeId, s24Id);
  assert.equal(state.tabs.some((t) => t.id === s0Id), true);
  assert.equal(state.tabs.some((t) => t.id === s1Id), false);
  assert.equal(state.closed.at(-1)?.id, s1Id);
});

test('R4 Item #2: View 1 (Rail / NativeHostSessionList) renders uniform flat session list with no workspace/subtask folders and paginates at 40', () => {
  setLocale('zh-CN');
  const win = makeHost('h-win', 'win', 'local');
  const zgca = makeHost('h-zgca', 'zgca', 'ssh');
  const winSessions = Array.from({ length: 45 }, (_, idx) =>
    makeSession(
      win.id,
      `win-s-${idx}`,
      idx === 42 ? '<CONTEXT_SUMMARY>noise</CONTEXT_SUMMARY><USER_REQUEST>Deep Active Session</USER_REQUEST>' : `Win Chat ${idx}`,
      'C:/Projects/AI创作',
      100_000 - idx * 10,
      { provider: idx % 2 === 0 ? 'agy' : 'codex' },
    ),
  );
  const zgcaSessions = [
    makeSession(zgca.id, 'zgca-s-1', 'Remote Eval', '/home/ldl/nav_agent', 99_999, {
      provider: 'claude-code',
      status: 'running',
    }),
  ];
  const sessionsByHost = new Map([
    [win.id, winSessions],
    [zgca.id, zgcaSessions],
  ]);

  // Multi-host: groups ONLY by Host, NO workspace folders, NO subtask folders, active row #42 never sliced out
  const multiHtml = renderToStaticMarkup(
    createElement(Rail, {
      user: { id: 'u1', username: 'dev', role: 'admin' },
      hosts: [win, zgca],
      sessionsByHost,
      projectsByHost: new Map(),
      logicalProjects: [
        {
          id: 'p1',
          name: 'AI创作',
          workspaces: [
            { id: 'ws1', projectId: 'p1', hostId: win.id, cwd: 'C:/Projects/AI创作', branch: 'main', kind: 'checkout', parentWorkspaceId: null },
          ],
        },
      ],
      taskWorkspaces: [
        {
          id: 'tw-1', userId: 'u1', hostId: win.id, projectCwd: 'C:/Projects/AI创作',
          title: 'Secret Subtask Folder', branchName: null, worktreePath: null,
          tags: [], archived: false, pinned: false, createdAt: 1, updatedAt: 2, sessions: [],
        },
      ],
      loadingSessions: false,
      hostFilter: 'all',
      providerFilter: 'all',
      statusFilter: 'all',
      projectFilter: 'all',
      search: '',
      selectedHostId: win.id,
      selectedSessionId: 'win-s-42',
      unread: new Set([`${zgca.id}:zgca-s-1`]),
      runningStarts: new Map(),
      indexWarning: null,
      onSearch: () => {},
      onRetrySessions: () => {},
      onHostFilter: () => {},
      onProviderFilter: () => {},
      onStatusFilter: () => {},
      onProjectFilter: () => {},
      onSelectSession: () => {},
      onNewSession: () => {},
      onOpenWorkspace: () => {},
      onAddHost: () => {},
      onEditHost: () => {},
      onOpenSettings: () => {},
    }),
  );

  // Header shows MessageSquare title "原生会话" + total session count 46
  assert.match(multiHtml, /<span>原生会话<\/span>/);
  assert.match(multiHtml, /rail-title-count">46</);
  assert.match(multiHtml, /data-native-flat="by-host"/);
  assert.match(multiHtml, /paseo-session-row paseo-session-row--flat/);
  assert.match(multiHtml, /paseo-session-row__workspace[^>]*>AI创作</);
  assert.match(multiHtml, /Deep Active Session/);
  assert.doesNotMatch(multiHtml, /CONTEXT_SUMMARY/);
  assert.doesNotMatch(multiHtml, /Secret Subtask Folder/);
  assert.doesNotMatch(multiHtml, /paseo-workspace-sessions/);
  assert.match(multiHtml, /data-native-host-more="h-win"/);
  assert.match(multiHtml, /展开更多 \(2\)/); // 45 total, activeIdx=42 -> 43 shown -> 2 remaining

  // Single host: renders flat chronological list directly with no .paseo-host wrapper
  const singleHtml = renderToStaticMarkup(
    createElement(NativeHostSessionList, {
      hosts: [zgca],
      sessionsByHost,
      selectedHostId: null,
      selectedSessionId: null,
      unread: new Set(),
      collapsedHosts: new Set(),
      onToggleHost: () => {},
      onNewSessionForHost: () => {},
      onSelectSession: () => {},
    }),
  );
  assert.match(singleHtml, /data-native-flat="single-host"/);
  assert.doesNotMatch(singleHtml, /class="paseo-host"/);
  assert.match(singleHtml, /Remote Eval/);
  assert.match(singleHtml, /nav_agent/);
});

test('R4 Item #4: View 2 (WorkspaceOnlyRail & WorkspaceRailCard) displays standalone 1st-level chats alongside subtasks with total count & separate create buttons', () => {
  setLocale('zh-CN');
  const win = makeHost('h-win', 'win', 'local');
  const cwd = 'C:/Projects/AI创作';
  const ws: Workspace = {
    id: 'ws-ai', projectId: 'p-ai', hostId: win.id, cwd, branch: 'main', kind: 'checkout', parentWorkspaceId: null,
  };
  const projects: LogicalProject[] = [{ id: 'p-ai', name: 'AI创作', workspaces: [ws] }];
  const bound = makeSession(win.id, 'bound-1', 'Bound Subtask Chat', cwd, 1000);
  const standalone = Array.from({ length: 10 }, (_, idx) =>
    makeSession(
      win.id,
      `solo-${idx}`,
      idx === 0 ? '<USER_REQUEST>Standalone Alpha Chat</USER_REQUEST>' : `Standalone ${idx}`,
      cwd,
      5000 - idx * 10,
    ),
  );
  const orphanSolo = makeSession(win.id, 'orphan-solo', 'Orphan Standalone Thread', 'C:/Projects/OrphanRepo/sub', 900);
  const tw: TaskWorkspace = {
    id: 'tw-sub', userId: 'u1', hostId: win.id, projectCwd: cwd,
    title: '子任务 A', branchName: null, worktreePath: null, tags: [], archived: false, pinned: false,
    createdAt: 1, updatedAt: 2,
    sessions: [{ workspaceId: 'tw-sub', hostId: win.id, sessionId: 'bound-1', provider: 'codex', sortOrder: 0, addedAt: 1 }],
  };
  const orphanTw: TaskWorkspace = {
    id: 'tw-orphan', userId: 'u1', hostId: win.id, projectCwd: 'C:/Projects/OrphanRepo',
    title: 'Orphan Task', branchName: null, worktreePath: null, tags: [], archived: false, pinned: false,
    createdAt: 1, updatedAt: 2, sessions: [],
  };
  const sessionsByHost = new Map([[win.id, [bound, ...standalone, orphanSolo]]]);

  const wsRailHtml = renderToStaticMarkup(
    createElement(WorkspaceOnlyRail, {
      hosts: [win],
      sessionsByHost,
      projectsByHost: new Map(),
      logicalProjects: projects,
      workspaces: [ws],
      taskWorkspaces: [tw, orphanTw],
      loadingSessions: false,
      hostFilter: 'all',
      selectedWorkspaceKey: null,
      selectedHostId: null,
      selectedSessionId: null,
      unread: new Set(),
      indexWarning: null,
      onHostFilter: () => {},
      onRetrySessions: () => {},
      onSelectWorkspace: () => {},
      onNewSessionForWorkspace: () => {},
      onCreateTaskWorkspace: () => {},
      onImportProjects: () => {},
      onAddHost: () => {},
      onOpenSettings: () => {},
    }),
  );

  // Total active session count = 11 (1 bound + 10 standalone), NOT 1 subtask
  assert.match(wsRailHtml, /ws-rail-card__total-count[^>]*aria-label="11 个会话"[^>]*>11</);
  // Both subtasks AND collapsed standalone toggle render uniformly with "独立对话 · 10" label (Recent box lives above cards)
  assert.match(wsRailHtml, /data-testid="rail-recent-collapsible"/);
  const recentIdx = wsRailHtml.indexOf('data-testid="rail-recent-collapsible"');
  const recentEnd = wsRailHtml.indexOf('</section>', recentIdx);
  const wsCardsHtml = recentEnd >= 0 ? wsRailHtml.slice(recentEnd + '</section>'.length) : wsRailHtml;
  assert.match(wsCardsHtml, /子任务 A/);
  assert.match(wsCardsHtml, /aria-expanded="false" data-ws-standalone-label=[^>]*>.*独立对话 · 10/);
  assert.doesNotMatch(wsCardsHtml, /Standalone Alpha Chat/);
  // Separate + (standalone session) and FolderPlus (new subtask) buttons
  assert.match(wsRailHtml, /ws-rail-card__new-task[^>]*aria-label="在 AI创作 下新建子任务"/);
  assert.match(wsRailHtml, /ws-rail-card__new"[^>]*aria-label="在 AI创作 中新建会话"/);
  // Orphan project group also renders collapsed standalone toggle alongside Orphan Task
  assert.match(wsRailHtml, /Orphan Task/);
  assert.match(wsRailHtml, /data-ws-standalone-label=[^>]*>.*独立对话 · 1/);

  // filterWorkspaceHostNodes matches standalone 1st-level session titles
  const nodes = groupHostWorkspaces([win], sessionsByHost, new Map(), projects, { workspaces: [ws] });
  const hit = filterWorkspaceHostNodes(nodes, 'standalone alpha');
  assert.equal(hit.length, 1);
  assert.equal(hit[0]?.workspaces[0]?.name, 'AI创作');

  // workspaceModeSlots forwards workspaceSessionsByHost instead of View 1 filtered sessionsByHost
  const slots = buildWorkspaceModeSlots({
    railProps: {
      user: { id: 'u1', username: 'dev', role: 'admin' },
      hosts: [win],
      sessionsByHost: new Map([[win.id, []]]),
      loadingSessions: false,
      projectsByHost: new Map(),
      logicalProjects: projects,
      workspaces: [ws],
      hostFilter: 'all',
      providerFilter: 'codex',
      statusFilter: 'all',
      projectFilter: 'all',
      search: '',
      selectedSessionId: null,
      selectedHostId: null,
      unread: new Set(),
      runningStarts: new Map(),
      indexWarning: null,
      onSearch: () => {},
      onRetrySessions: () => {},
      onHostFilter: () => {},
      onProviderFilter: () => {},
      onStatusFilter: () => {},
      onProjectFilter: () => {},
      onSelectSession: () => {},
      onNewSession: () => {},
      onNewSessionForWorkspace: () => {},
      onOpenWorkspace: () => {},
      onAddHost: () => {},
      onEditHost: () => {},
      onOpenSettings: () => {},
    },
    workspaceSessionsByHost: sessionsByHost,
    taskWorkspaces: [tw],
    activeWorkspaceName: 'AI创作',
    activeWorkspaceKey: null,
    openTabCounts: new Map(),
    tabItems: [],
    activeTabId: null,
    compactHeader: false,
    workspaceSessions: [],
    archivedSessions: [],
    loadingArchived: false,
    openSessionKeys: new Set(),
    activeSessionKey: null,
    secondaryTabId: null,
    onSelectWorkspace: () => {},
    onSelectTab: () => {},
    onCloseTab: () => {},
    onCloseOtherTabs: () => {},
    onSelectWorkspaceSession: () => {},
    onNewSession: () => {},
    onOpenTerminal: () => {},
    onOpenServices: () => {},
    onLoadArchived: () => {},
    onCloseDrawer: () => {},
  });
  const slotHtml = renderToStaticMarkup(createElement(React.Fragment, null, slots.desktopRail));
  assert.match(slotHtml, /aria-expanded="false" data-ws-standalone-label=[^>]*>.*独立对话 · 10/);

  // WorkspaceRailCard renders standalone label only when childTasks > 0
  const noTaskCard = renderToStaticMarkup(
    createElement(WorkspaceRailCard, {
      ws: nodes[0]!.workspaces[0]!,
      unmanaged: false,
      host: win,
      selected: false,
      selectedWorkspaceKey: null,
      childTasks: [],
      collapsed: false,
      onToggleCollapse: () => {},
      onSelectWorkspace: () => {},
      onNewSessionForWorkspace: () => {},
    }),
  );
  assert.doesNotMatch(noTaskCard, /data-ws-standalone-label/);
});

test('R4 CSS hygiene: 04-rail-tree, 46-workspace-mode, and 53-task-workspaces stay within line limits and semantic tokens', () => {
  for (const name of ['04-rail-tree.css', '46-workspace-mode.css', '53-task-workspaces.css']) {
    const raw = fs.readFileSync(path.join(stylesDir, name), 'utf8');
    const lines = raw.split(/\r?\n/).length;
    assert.ok(lines <= 650, `${name} must be <= 650 lines (got ${lines})`);
    const clean = raw.replace(/\/\*[\s\S]*?\*\//g, '');
    assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(clean), false, `${name}: no hex`);
    assert.equal(/\b(?:rgb|rgba|hsl|hsla)\s*\(/i.test(clean), false, `${name}: no rgb/hsl`);
    assert.equal(/backdrop-filter/i.test(clean), false, `${name}: no backdrop-filter`);
    assert.equal(/\/\*[\s\S]*?#\d+[\s\S]*?\*\//.test(raw), false, `${name}: no #123 comments`);
  }
});
