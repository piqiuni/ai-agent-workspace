import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Host, LogicalProject, SessionSummary, TaskWorkspace } from '../src/lib/api';
import {
  canonicalAgentTabId,
  makeAgentTab,
  workspaceKeyFor,
  type WorkspaceTabsStoreState,
} from '../src/lib/workspaceTabs';
import type { WorkspaceModeTabsStore } from '../src/lib/workspaceModeTabs';
import {
  reconcileWorkspaceModeStore,
  reconcileWorkspaceTabsStore,
  trustworthyLoadedHostIds,
} from '../src/lib/workspaceTabsReconcile';
import {
  buildWorkspaceContextMenuItems,
  parseTaskWorkspaceKey,
  taskWorkspaceKeyFor,
} from '../src/lib/workspaceContextMenu';
import { SOVREL_FORK_SESSION_EVENT } from '../src/lib/sessionContextMenu';
import { setLocale, tNow } from '../src/i18n/store';

setLocale('zh-CN');
Object.assign(globalThis, { React });

const { WorkspaceOnlyRail } = await import('../src/views/workspace/WorkspaceOnlyRail');
const { SessionForkDialog, suggestForkBranchName } = await import(
  '../src/components/SessionForkDialog'
);

const here = path.dirname(fileURLToPath(import.meta.url));
const stylesDir = path.resolve(here, '../src/styles');

function makeHost(id: string, name: string, kind: Host['kind'] = 'local', status: Host['status'] = 'online'): Host {
  return {
    id,
    name,
    kind,
    enabled: true,
    status,
    lastSeenAt: 1000,
    error: null,
    serverVersion: '0.172.0',
  };
}

function makeSession(
  hostId: string,
  id: string,
  title: string,
  cwd: string,
  extra: Partial<SessionSummary> = {},
): SessionSummary {
  return {
    id,
    hostId,
    title,
    cwd,
    updatedAt: 5000,
    createdAt: 4000,
    status: 'idle',
    provider: 'agy',
    archived: false,
    ...extra,
  } as SessionSummary;
}

test('reconcileWorkspaceTabsStore and reconcileWorkspaceModeStore remap legacy paseo:* tabs and prune ghost untitled tabs', () => {
  const localHost = makeHost('local-1', 'Local');
  const offlineHost = makeHost('remote-off', 'Offline SSH', 'ssh', 'offline');
  const wsKey = workspaceKeyFor(localHost.id, 'C:/ldl/ZGCA');
  const offlineKey = workspaceKeyFor(offlineHost.id, '/srv/app');

  const sessionsByHost = new Map<string, SessionSummary[]>([
    [
      localHost.id,
      [
        makeSession(localHost.id, 'agy:conv-real-1', '查看', 'C:/ldl/ZGCA', {
          provider: 'agy',
          nativeId: 'conv-real-1',
          paseoAgentId: 'paseo-agent-abc',
        }),
        makeSession(localHost.id, 'codex-real-2', '修复脚本', 'C:/ldl/ZGCA', {
          provider: 'codex',
          nativeId: 'codex-real-2',
        }),
      ],
    ],
    [offlineHost.id, []],
  ]);

  const loadedHosts = trustworthyLoadedHostIds([localHost, offlineHost], sessionsByHost);
  assert.equal(loadedHosts.has(localHost.id), true);
  assert.equal(loadedHosts.has(offlineHost.id), false);

  // v2 WorkspaceTabsStore with:
  // 1) legacy `paseo:paseo-agent-abc` -> should remap cleanly to `agy:conv-real-1`
  // 2) ghost `paseo:deleted-ghost-99` -> should be pruned automatically
  // 3) offline host tab -> must be preserved (never wiped while offline)
  const legacyTab = makeAgentTab(localHost.id, 'paseo:paseo-agent-abc', 100)!;
  const ghostTab = makeAgentTab(localHost.id, 'paseo:deleted-ghost-99', 90)!;
  const offlineTab = makeAgentTab(offlineHost.id, 'offline-session-1', 80)!;

  const initialV2: WorkspaceTabsStoreState = {
    activeWorkspaceKey: wsKey,
    buckets: {
      [wsKey]: {
        tabs: [legacyTab, ghostTab],
        activeId: legacyTab.id,
        closed: [makeAgentTab(localHost.id, 'ghost-closed-1', 50)!],
      },
      [offlineKey]: {
        tabs: [offlineTab],
        activeId: offlineTab.id,
        closed: [],
      },
    },
  };

  const reconciledV2 = reconcileWorkspaceTabsStore(initialV2, sessionsByHost, {
    loadedHostIds: loadedHosts,
    pruneUnmatchedLoaded: true,
  });

  assert.equal(reconciledV2.changed, true);
  assert.equal(reconciledV2.remappedCount, 1);
  assert.equal(reconciledV2.prunedCount, 2);
  assert.deepEqual(
    reconciledV2.store.buckets[wsKey]?.tabs.map((tab) => (tab.kind === 'agent' ? tab.sessionId : '')),
    ['agy:conv-real-1'],
  );
  assert.equal(
    reconciledV2.store.buckets[wsKey]?.activeId,
    canonicalAgentTabId(localHost.id, 'agy:conv-real-1'),
  );
  assert.equal(reconciledV2.store.buckets[wsKey]?.closed.length, 0);
  // Offline host tab untouched
  assert.equal(reconciledV2.store.buckets[offlineKey]?.tabs.length, 1);

  // WorkspaceModeTabsStore reconciliation mirrors the same remap + ghost cleanup
  const initialMode: WorkspaceModeTabsStore = {
    activeWorkspaceKey: wsKey,
    buckets: {
      [wsKey]: {
        tabs: [
          { hostId: localHost.id, sessionId: 'paseo:paseo-agent-abc', openedAt: 100 },
          { hostId: localHost.id, sessionId: 'ghost-untitled-1', openedAt: 95 },
          { hostId: localHost.id, sessionId: 'codex-real-2', openedAt: 90 },
        ],
        activeSessionKey: `${localHost.id}:paseo:paseo-agent-abc`,
        visited: true,
        updatedAt: 100,
      },
    },
  };

  const reconciledMode = reconcileWorkspaceModeStore(initialMode, sessionsByHost, {
    loadedHostIds: loadedHosts,
    pruneUnmatchedLoaded: true,
  });
  assert.equal(reconciledMode.changed, true);
  assert.deepEqual(
    reconciledMode.store.buckets[wsKey]?.tabs.map((entry) => entry.sessionId),
    ['agy:conv-real-1', 'codex-real-2'],
  );
  assert.equal(
    reconciledMode.store.buckets[wsKey]?.activeSessionKey,
    `${localHost.id}:agy:conv-real-1`,
  );
});

test('WorkspaceOnlyRail renders Project -> Task Workspaces hierarchy with tags, branches, and archive toggle without nested session rows', () => {
  setLocale('zh-CN');
  const host = makeHost('h1', '本机');
  const cwd = 'C:\\ldl\\北京中关村学院 ZGCA';
  const projects: LogicalProject[] = [
    {
      id: 'proj-zgca',
      name: '北京中关村学院 ZGCA',
      workspaces: [
        {
          id: 'ws-zgca',
          projectId: 'proj-zgca',
          hostId: host.id,
          cwd,
          branch: 'main',
          kind: 'checkout',
          parentWorkspaceId: null,
        },
      ],
    },
  ];
  const taskWorkspaces: TaskWorkspace[] = [
    {
      id: 'paseo:wks_view',
      userId: 'u1',
      hostId: host.id,
      projectCwd: cwd,
      title: '查看',
      branchName: null,
      worktreePath: null,
      tags: ['重要'],
      archived: false,
      pinned: false,
      createdAt: 1000,
      updatedAt: 2000,
      sessions: [
        { workspaceId: 'paseo:wks_view', hostId: host.id, sessionId: 'agy:c1', provider: 'agy', sortOrder: 0, addedAt: 1000 },
        { workspaceId: 'paseo:wks_view', hostId: host.id, sessionId: 'agy:c2', provider: 'agy', sortOrder: 1, addedAt: 1500 },
      ],
    },
    {
      id: 'tw-wt-1',
      userId: 'u1',
      hostId: host.id,
      projectCwd: cwd,
      title: '独立分支修复',
      branchName: 'feat/fix-166',
      worktreePath: 'C:\\ldl\\zgca-wt-fix',
      tags: [],
      archived: false,
      pinned: false,
      createdAt: 1200,
      updatedAt: 2200,
      sessions: [],
    },
    {
      id: 'tw-archived',
      userId: 'u1',
      hostId: host.id,
      projectCwd: cwd,
      title: '已归档工作区',
      branchName: null,
      worktreePath: null,
      tags: [],
      archived: true,
      pinned: false,
      createdAt: 500,
      updatedAt: 600,
      sessions: [],
    },
  ];

  const selectedKey = taskWorkspaceKeyFor(host.id, 'paseo:wks_view');
  assert.deepEqual(parseTaskWorkspaceKey(selectedKey), {
    hostId: host.id,
    taskWorkspaceId: 'paseo:wks_view',
  });

  const html = renderToStaticMarkup(
    createElement(WorkspaceOnlyRail, {
      hosts: [host],
      sessionsByHost: new Map([
        [host.id, [makeSession(host.id, 'agy:c1', '秘密底层会话标题', cwd)]],
      ]),
      projectsByHost: new Map(),
      logicalProjects: projects,
      workspaces: projects.flatMap((p) => p.workspaces),
      taskWorkspaces,
      loadingSessions: false,
      hostFilter: 'all',
      selectedWorkspaceKey: selectedKey,
      unread: new Set(),
      indexWarning: null,
      onHostFilter: () => {},
      onRetrySessions: () => {},
      onSelectWorkspace: () => {},
      onNewSessionForWorkspace: () => {},
      onSelectTaskWorkspace: () => {},
      onNewSessionForTaskWorkspace: () => {},
      onCreateTaskWorkspace: () => {},
      onImportProjects: () => {},
      onAddHost: () => {},
      onOpenSettings: () => {},
    }),
  );

  assert.match(html, /北京中关村学院 ZGCA/);
  assert.match(html, /data-task-workspace-id="paseo:wks_view"/);
  assert.match(html, /data-context-type="task-workspace"/);
  assert.match(html, /查看/);
  assert.match(html, /独立分支修复/);
  assert.match(html, /2 个会话/);
  assert.match(html, /task-ws-archive-toggle/);
  // Archived task workspace is hidden from active list by default
  assert.doesNotMatch(html, /已归档工作区/);
  // Raw nested session rows are never rendered inside WorkspaceOnlyRail cards (collapsible Recent box lives above cards)
  assert.match(html, /data-testid="rail-recent-collapsible"/);
  const recentIdx = html.indexOf('data-testid="rail-recent-collapsible"');
  const recentEnd = html.indexOf('</section>', recentIdx);
  const cardsHtml = recentEnd >= 0 ? html.slice(recentEnd + '</section>'.length) : html;
  assert.doesNotMatch(cardsHtml, /paseo-session-row/);
  assert.doesNotMatch(cardsHtml, /秘密底层会话标题/);
});

test('buildWorkspaceContextMenuItems provides complete right-click menu with shortcuts and remote host guards', () => {
  setLocale('zh-CN');
  const localItems = buildWorkspaceContextMenuItems({
    archived: false,
    canOpenFolder: true,
    canCreateWorktree: true,
    t: tNow,
    handlers: {
      onNewChat: () => {},
      onOpenFolder: () => {},
      onRename: () => {},
      onManageTags: () => {},
      onCreateWorktree: () => {},
      onToggleArchive: () => {},
    },
  });

  const actionIds = localItems
    .filter((item) => item.kind !== 'separator')
    .map((item) => item.id);
  assert.deepEqual(actionIds, [
    'workspace-new-chat',
    'workspace-open-folder',
    'workspace-rename',
    'workspace-manage-tags',
    'workspace-create-worktree',
    'workspace-toggle-archive',
  ]);
  const openFolder = localItems.find((i) => i.id === 'workspace-open-folder');
  assert.ok(openFolder && openFolder.kind !== 'separator' && !openFolder.disabled);

  // Remote host disables open-folder and worktree creation, archived item flips label
  const remoteArchived = buildWorkspaceContextMenuItems({
    archived: true,
    canOpenFolder: false,
    canCreateWorktree: false,
    t: tNow,
    handlers: {
      onOpenFolder: () => {},
      onCreateWorktree: () => {},
      onToggleArchive: () => {},
    },
  });
  const remoteOpen = remoteArchived.find((i) => i.id === 'workspace-open-folder');
  const remoteArchive = remoteArchived.find((i) => i.id === 'workspace-toggle-archive');
  assert.ok(remoteOpen && remoteOpen.kind !== 'separator' && remoteOpen.disabled === true);
  assert.ok(remoteArchive && remoteArchive.kind !== 'separator' && remoteArchive.label === '取消归档');
});

test('SessionForkDialog renders dual standard vs Git Worktree branch options and honors custom fork event contract', () => {
  setLocale('zh-CN');
  assert.equal(SOVREL_FORK_SESSION_EVENT, 'sovrel:fork-session');
  assert.equal(suggestForkBranchName('Fix Login Auth 166'), 'fork/fix-login-auth-166');

  const localHost = makeHost('local-1', 'Local');
  const source = makeSession('local-1', 'agy:conv-1', '专利分析', 'C:/ldl/ZGCA');

  const standardHtml = renderToStaticMarkup(
    createElement(SessionForkDialog, {
      source,
      sourceHostId: localHost.id,
      hosts: [localHost],
      initialMode: 'standard',
      onClose: () => {},
      onCreated: () => {},
    }),
  );
  assert.match(standardHtml, /data-testid="session-fork-dialog"/);
  assert.match(standardHtml, /aria-checked="true"[^>]*data-fork-mode="standard"/);
  assert.match(standardHtml, /data-fork-mode="worktree"/);
  assert.match(standardHtml, /普通对话分支（同目录）/);
  assert.match(standardHtml, /工作树分支（独立 Git Worktree）/);

  const worktreeHtml = renderToStaticMarkup(
    createElement(SessionForkDialog, {
      source,
      sourceHostId: localHost.id,
      hosts: [localHost],
      initialMode: 'worktree',
      onClose: () => {},
      onCreated: () => {},
    }),
  );
  assert.match(worktreeHtml, /data-fork-branch-input="true"/);
  assert.match(worktreeHtml, /同时归入新任务工作区/);
  assert.match(worktreeHtml, /创建工作树分支/);
});

test('53-task-workspaces.css uses only theme.css semantic variables with zero color literals and zero static transitions', () => {
  const themeCss = fs.readFileSync(path.join(stylesDir, 'theme.css'), 'utf8');
  const darkBlock = themeCss.match(/:root\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';
  const definedVars = new Set(
    [...darkBlock.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)].map((match) => match[1]),
  );

  const raw = fs.readFileSync(path.join(stylesDir, 'components/53-task-workspaces.css'), 'utf8');
  const clean = raw.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(clean), false, 'no hex literals');
  assert.equal(/\b(?:rgb|rgba|hsl|hsla)\s*\(/i.test(clean), false, 'no rgb/hsl literals');
  assert.equal(/\btransition\s*:/i.test(clean), false, 'no static transitions');

  const usedVars = [
    ...new Set([...clean.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)].map((m) => m[1])),
  ];
  const undefinedVars = usedVars.filter((name) => !definedVars.has(name));
  assert.deepEqual(undefinedVars, [], 'all variables must exist in theme.css');
});
