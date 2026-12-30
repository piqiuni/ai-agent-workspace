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
  buildSessionAliasIndex,
  isSessionRowActive,
} from '../src/lib/workspaceTabsReconcile';
import { groupHostWorkspaces } from '../src/lib/projectGroups';
import { taskWorkspaceKeyFor } from '../src/lib/workspaceContextMenu';
import {
  matchTaskWorkspacesToHostNodes,
  resolveBoundTaskSessions,
} from '../src/views/workspace/taskWorkspaceMatch';
import { WorkspaceOnlyRail } from '../src/views/workspace/WorkspaceOnlyRail';
import { WorkspaceRailCard } from '../src/views/workspace/WorkspaceRailCard';
import { TaskWorkspaceList } from '../src/views/workspace/TaskWorkspaceList';
import { Rail } from '../src/components/Rail';

Object.assign(globalThis, { React });

const here = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(here, '..');
const repoRoot = path.resolve(webRoot, '..');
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
    serverVersion: '0.172.0',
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

test('isSessionRowActive matches hostId strictly plus native/paseo/agy/claude aliases', () => {
  const agySession = {
    id: 'agy:01a274ef-2d41-7760-b560-1a733d648121',
    nativeId: '01a274ef-2d41-7760-b560-1a733d648121',
    paseoAgentId: 'agent-zgca-99',
  };
  assert.equal(
    isSessionRowActive('h-win', agySession, 'h-win', '01a274ef-2d41-7760-b560-1a733d648121'),
    true,
  );
  assert.equal(
    isSessionRowActive('h-win', agySession, 'h-win', 'agy:01a274ef-2d41-7760-b560-1a733d648121'),
    true,
  );
  assert.equal(
    isSessionRowActive('h-win', agySession, 'h-win', 'paseo:agent-zgca-99'),
    true,
  );
  assert.equal(
    isSessionRowActive('h-win', { id: 'claude:abc-123' }, 'h-win', 'abc-123'),
    true,
  );
  assert.equal(
    isSessionRowActive('h-win', { id: 'abc-123' }, 'h-win', 'claude:abc-123'),
    true,
  );
  // Strict hostId boundary
  assert.equal(
    isSessionRowActive('h-zgca', agySession, 'h-win', '01a274ef-2d41-7760-b560-1a733d648121'),
    false,
  );
  assert.equal(
    isSessionRowActive('h-win', agySession, null, '01a274ef-2d41-7760-b560-1a733d648121'),
    false,
  );
});

test('matchTaskWorkspacesToHostNodes matches zgca /home/ldl vs /homes/250404017, hostRoot, and worktreePath prefix', () => {
  const zgca = makeHost('h-zgca', 'zgca', 'ssh');
  const wsNav: Workspace = {
    id: 'ws-nav',
    projectId: 'p-nav',
    hostId: zgca.id,
    cwd: '/homes/250404017/nav_agent',
    branch: 'main',
    kind: 'checkout',
    parentWorkspaceId: null,
  };
  const wsEval: Workspace = {
    id: 'ws-eval',
    projectId: 'p-eval',
    hostId: zgca.id,
    cwd: '/data/team/eval-suite',
    branch: 'main',
    kind: 'checkout',
    parentWorkspaceId: null,
    verification: {
      state: 'verified',
      hostRoot: '/mnt/shared/eval-suite',
      platform: 'posix',
      caseSensitivity: 'sensitive',
    } as Workspace['verification'],
  };
  const projects: LogicalProject[] = [
    { id: 'p-nav', name: 'nav_agent', workspaces: [wsNav] },
    { id: 'p-eval', name: 'eval-suite', workspaces: [wsEval] },
  ];
  const hostNodes = groupHostWorkspaces([zgca], new Map(), new Map(), projects, {
    workspaces: [wsNav, wsEval],
  });

  const taskWorkspaces: TaskWorkspace[] = [
    {
      id: 'tw-nav-1',
      userId: 'u1',
      hostId: zgca.id,
      projectCwd: '/home/ldl/nav_agent',
      title: '导航调参',
      branchName: null,
      worktreePath: null,
      tags: [],
      archived: false,
      pinned: false,
      createdAt: 1,
      updatedAt: 2,
      sessions: [],
    },
    {
      id: 'tw-eval-wt',
      userId: 'u1',
      hostId: zgca.id,
      projectCwd: '/mnt/shared/eval-suite',
      title: 'Eval 分支',
      branchName: 'feat/bench',
      worktreePath: '/mnt/shared/eval-suite/wt-bench',
      tags: [],
      archived: false,
      pinned: false,
      createdAt: 1,
      updatedAt: 3,
      sessions: [],
    },
  ];

  const match = matchTaskWorkspacesToHostNodes(taskWorkspaces, hostNodes, [wsNav, wsEval]);
  assert.equal(match.orphansByProjectKey.size, 0);
  assert.deepEqual(
    match.byWorkspaceKey.get('h-zgca::/homes/250404017/nav_agent')?.map((tw) => tw.id),
    ['tw-nav-1'],
  );
  assert.deepEqual(
    match.byWorkspaceKey.get('h-zgca::/data/team/eval-suite')?.map((tw) => tw.id),
    ['tw-eval-wt'],
  );
});

test('4-tier expansion reveals active session at sort_order=8 with aria-current and keeps unbound sessions visible in both rails', () => {
  setLocale('zh-CN');
  const zgca = makeHost('h-zgca', 'zgca', 'ssh');
  const cwd = '/homes/250404017/nav_agent';
  const ws: Workspace = {
    id: 'ws-nav',
    projectId: 'p-nav',
    hostId: zgca.id,
    cwd,
    branch: 'main',
    kind: 'checkout',
    parentWorkspaceId: null,
  };
  const projects: LogicalProject[] = [{ id: 'p-nav', name: 'nav_agent', workspaces: [ws] }];
  const targetId = '01a274ef-2d41-7760-b560-1a733d648121';
  const boundSessions: SessionSummary[] = Array.from({ length: 10 }, (_, idx) => {
    const sid = idx === 8 ? `agy:${targetId}` : `agy:session-${idx}`;
    return makeSession(
      zgca.id,
      sid,
      idx === 8 ? 'Target Session At Order 8' : `Bound Session ${idx}`,
      cwd,
      10_000 - idx * 100,
      { provider: 'agy', nativeId: idx === 8 ? targetId : `session-${idx}` },
    );
  });
  const unboundSession = makeSession(zgca.id, 'unbound-1', 'Unbound Live Chat', cwd, 20_000);
  const allSessions = [unboundSession, ...boundSessions];
  const sessionsByHost = new Map([[zgca.id, allSessions]]);
  const tw: TaskWorkspace = {
    id: 'wks_9b481a2da65fb844',
    userId: 'u1',
    hostId: zgca.id,
    projectCwd: '/home/ldl/nav_agent',
    title: '实验子任务',
    branchName: null,
    worktreePath: null,
    tags: [],
    archived: false,
    pinned: false,
    createdAt: 1,
    updatedAt: 2,
    sessions: boundSessions.map((session, sortOrder) => ({
      workspaceId: 'wks_9b481a2da65fb844',
      hostId: zgca.id,
      sessionId: session.id,
      provider: 'agy',
      sortOrder,
      addedAt: 100 + sortOrder,
    })),
  };

  // Alias index resolves all 10 bound sessions
  const aliasIndex = buildSessionAliasIndex(sessionsByHost);
  assert.equal(resolveBoundTaskSessions(tw, aliasIndex).length, 10);

  // 1) WorkspaceOnlyRail auto-expands parent workspace & subtask and never slices out index 8
  const wsRailHtml = renderToStaticMarkup(
    createElement(WorkspaceOnlyRail, {
      hosts: [zgca],
      sessionsByHost,
      projectsByHost: new Map(),
      logicalProjects: projects,
      workspaces: [ws],
      taskWorkspaces: [tw],
      loadingSessions: false,
      hostFilter: 'all',
      selectedWorkspaceKey: taskWorkspaceKeyFor(zgca.id, tw.id),
      selectedHostId: zgca.id,
      selectedSessionId: targetId,
      unread: new Set(),
      indexWarning: null,
      onHostFilter: () => {},
      onRetrySessions: () => {},
      onSelectWorkspace: () => {},
      onNewSessionForWorkspace: () => {},
      onImportProjects: () => {},
      onAddHost: () => {},
      onOpenSettings: () => {},
    }),
  );
  assert.match(wsRailHtml, /data-task-ws-toggle="wks_9b481a2da65fb844"/);
  assert.match(wsRailHtml, /data-task-ws-sessions="wks_9b481a2da65fb844"/);
  assert.match(wsRailHtml, /Target Session At Order 8/);
  assert.match(wsRailHtml, /data-task-ws-session="agy:01a274ef-2d41-7760-b560-1a733d648121"[^>]*aria-current="true"/);
  // Unbound session is grouped under the collapsed standalone toggle by default
  assert.match(wsRailHtml, /data-ws-standalone-label=/);

  // 2) Rail (View 1 "原生会话") renders uniform flat chronological list with ZERO workspace/subtask folders
  const nativeRailHtml = renderToStaticMarkup(
    createElement(Rail, {
      user: { id: 'u1', username: 'dev', role: 'member' } as never,
      hosts: [zgca],
      sessionsByHost,
      projectsByHost: new Map(),
      logicalProjects: projects,
      workspaces: [ws],
      taskWorkspaces: [tw],
      loadingSessions: false,
      hostFilter: 'all',
      providerFilter: 'all',
      statusFilter: 'all',
      projectFilter: 'all',
      search: '',
      selectedHostId: zgca.id,
      selectedSessionId: targetId,
      selectedWorkspaceKey: taskWorkspaceKeyFor(zgca.id, tw.id),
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
      onOpenWorkspace: () => {},
      onAddHost: () => {},
      onEditHost: () => {},
      onOpenSettings: () => {},
    }),
  );
  assert.doesNotMatch(nativeRailHtml, /实验子任务/);
  assert.match(nativeRailHtml, /data-testid="native-session-list"/);
  assert.match(nativeRailHtml, /Target Session At Order 8/);
  assert.match(nativeRailHtml, /Unbound Live Chat/);

  // 3) TaskWorkspaceList standalone marks ancestor active when another key is selected
  const standaloneHtml = renderToStaticMarkup(
    createElement(TaskWorkspaceList, {
      listKey: 'k',
      items: [tw],
      selectedWorkspaceKey: null,
      selectedHostId: zgca.id,
      selectedSessionId: targetId,
      sessionIndex: aliasIndex,
    }),
  );
  assert.match(standaloneHtml, /is-ancestor-active/);
  assert.match(standaloneHtml, /data-ancestor-active="true"/);

  // 4) WorkspaceRailCard renders collapsed standalone toggle when childTasks > 0
  const hostNode = groupHostWorkspaces([zgca], sessionsByHost, new Map(), projects, {
    workspaces: [ws],
  })[0]!;
  const cardHtml = renderToStaticMarkup(
    createElement(WorkspaceRailCard, {
      ws: hostNode.workspaces[0]!,
      unmanaged: false,
      host: zgca,
      selected: false,
      selectedWorkspaceKey: null,
      selectedHostId: zgca.id,
      selectedSessionId: targetId,
      sessionIndex: aliasIndex,
      childTasks: [tw],
      collapsed: false,
      onToggleCollapse: () => {},
      onSelectWorkspace: () => {},
      onNewSessionForWorkspace: () => {},
    }),
  );
  assert.match(cardHtml, /data-ws-standalone-label=/);
});

test('remotePaseoSessions passes homePath as argv[1] to discover script and 4-tier CSS obeys mathematical indent & token hygiene', async () => {
  const remoteMod = await import('../../server/src/sessions/remotePaseoSessions.js');
  remoteMod.clearRemotePaseoCache();
  let capturedCmd: string[] = [];
  const snap = await remoteMod.fetchRemotePaseoSnapshot(
    {
      name: 'zgca',
      kind: 'ssh',
      sshTarget: 'ldl@zgca.test',
      homePath: '/home/ldl',
    },
    {
      runRemoteAsync: async (_cfg, cmd) => {
        capturedCmd = cmd;
        return {
          ok: true,
          code: 0,
          timedOut: false,
          stderr: '',
          stdout: JSON.stringify({ present: false, projects: [], workspaces: [], agents: [] }),
        };
      },
    },
  );
  assert.equal(snap.workspaces.length, 0);
  assert.equal(capturedCmd[0], 'python3');
  assert.equal(capturedCmd[1], '-c');
  assert.equal(capturedCmd[3], '/home/ldl');

  // Verify taskWorkspaces.ts awaits remote SSH sync on 0-row host & stamps cooldown after success
  const routeSrc = fs.readFileSync(path.join(repoRoot, 'server/src/routes/taskWorkspaces.ts'), 'utf8');
  assert.match(routeSrc, /getPathMappingForWorkspace/);
  assert.match(routeSrc, /req\.query\.awaitRemote === "1"/);
  assert.match(routeSrc, /REMOTE_SYNC_AWAIT_TIMEOUT_MS = 4_000/);
  assert.match(routeSrc, /fetchRemotePaseoSnapshot\(host\.config\);\s*\n\s*lastPaseoSyncByHost\.set/);

  // Verify mathematical indentation and borderless typography tokens in CSS
  const css53 = fs.readFileSync(path.join(stylesDir, '53-task-workspaces.css'), 'utf8');
  const css82 = fs.readFileSync(path.join(stylesDir, '82-sidebar-grouping.css'), 'utf8');
  const css46 = fs.readFileSync(path.join(stylesDir, '46-workspace-mode.css'), 'utf8');
  const css89 = fs.readFileSync(path.join(stylesDir, '89-visual-evolution.css'), 'utf8');
  const css04 = fs.readFileSync(path.join(stylesDir, '04-rail-tree.css'), 'utf8');

  assert.match(css82, /\.paseo-project\s*>\s*\.ws-rail-host__cards\s*\{[^}]*padding-left:\s*0;/);
  assert.match(css53, /\.task-ws-list\s*\{[^}]*margin-left:\s*13px;[^}]*padding-left:\s*9px;/);
  assert.match(css53, /\.task-ws-sessions\s*\{[^}]*margin-left:\s*13px;[^}]*padding-left:\s*9px;/);
  assert.match(css89, /\.ws-card-sessions\s*\{[^}]*margin:\s*0 0 4px 13px;[^}]*padding-left:\s*9px;/);
  assert.match(css53, /\.task-ws-item\s*\{[^}]*height:\s*26px;[^}]*border:\s*0;/);
  assert.match(css53, /\.task-ws-session-row\s*\{[^}]*height:\s*24px;/);
  assert.match(css46, /\.ws-rail-card\s*\{[^}]*height:\s*28px;/);
  assert.match(css04, /\.rail \.rail-search input\s*\{[^}]*font-size:\s*12\.5px;/);

  for (const [name, raw] of [
    ['04-rail-tree.css', css04],
    ['46-workspace-mode.css', css46],
    ['53-task-workspaces.css', css53],
    ['82-sidebar-grouping.css', css82],
    ['89-visual-evolution.css', css89],
  ] as const) {
    const clean = raw.replace(/\/\*[\s\S]*?\*\//g, '');
    assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(clean), false, `${name}: no hex`);
    assert.equal(/\b(?:rgb|rgba|hsl|hsla)\s*\(/i.test(clean), false, `${name}: no rgb/hsl`);
    assert.equal(/backdrop-filter/i.test(clean), false, `${name}: no backdrop-filter`);
    assert.equal(/\/\*[\s\S]*?#\d+[\s\S]*?\*\//.test(raw), false, `${name}: no #123 comments`);
  }

  // Verify 46-workspace-mode.css <= 650 lines
  assert.ok(css46.split(/\r?\n/).length <= 650);
});
