import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Host, LogicalProject, SessionSummary } from '../src/lib/api';
import type { KeyValueStore } from '../src/lib/desktop';
import { groupHostWorkspaces } from '../src/lib/projectGroups';
import { workspaceKeyFor } from '../src/lib/workspaceTabs';
import {
  WORKSPACE_MODE_DEFAULT_AUTO_SEED,
  closeOtherSessionsInWorkspaceMode,
  closeSessionInWorkspaceMode,
  emptyWorkspaceModeStore,
  loadWorkspaceModeStore,
  openSessionInWorkspaceMode,
  openTabCountsByWorkspace,
  saveWorkspaceModeStore,
  selectWorkspaceInMode,
  workspaceModeStorageKey,
} from '../src/lib/workspaceModeTabs';
import { setLocale } from '../src/i18n/store';

setLocale('en-US');
Object.assign(globalThis, { React });

const {
  BUILT_IN_ACTIVITIES,
  BUILT_IN_ACTIVITY_IDS,
  chatLayoutModeForActivity,
  isChatActivityId,
} = await import('../src/views/shell/activityRegistry');
const { ActivityBar, formatActivityShortcut } = await import(
  '../src/views/shell/ActivityBar'
);
const { ActivityShell } = await import('../src/views/shell/ActivityShell');
const { CommandPalette } = await import('../src/components/CommandPalette');
const { WorkspaceOnlyRail, filterWorkspaceHostNodes } = await import(
  '../src/views/workspace/WorkspaceOnlyRail'
);
const {
  WorkspaceSessionTabBar,
  filterWorkspacePickerSessions,
} = await import('../src/views/workspace/WorkspaceSessionTabBar');

const here = path.dirname(fileURLToPath(import.meta.url));
const stylesDir = path.resolve(here, '../src/styles');

function makeStorage(): KeyValueStore & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
}

function makeHost(id: string, name: string): Host {
  return {
    id,
    name,
    kind: 'local',
    enabled: true,
    status: 'online',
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
  updatedAt: number,
  extra: Partial<SessionSummary> = {},
): SessionSummary {
  return {
    id,
    hostId,
    title,
    cwd,
    updatedAt,
    createdAt: updatedAt - 10,
    status: 'idle',
    provider: 'codex',
    archived: false,
    ...extra,
  } as SessionSummary;
}

test('workspaceModeTabs remembers per-workspace open tabs, auto-seeds 1-3 recent chats on first entry, and persists to storage', () => {
  const hostId = 'local-dev';
  const aiKey = workspaceKeyFor(hostId, 'C:/Projects/AI创作');
  const printKey = workspaceKeyFor(hostId, 'C:/Projects/3DPrint');
  const emptyKey = workspaceKeyFor(hostId, 'C:/Projects/Empty');

  const aiSessions = [
    { hostId, session: makeSession(hostId, 'ai-1', 'AI Draft 1', 'C:/Projects/AI创作', 100) },
    { hostId, session: makeSession(hostId, 'ai-2', 'AI Draft 2', 'C:/Projects/AI创作', 400) },
    { hostId, session: makeSession(hostId, 'ai-3', 'AI Draft 3', 'C:/Projects/AI创作', 300) },
    { hostId, session: makeSession(hostId, 'ai-4', 'AI Draft 4', 'C:/Projects/AI创作', 200) },
    {
      hostId,
      session: makeSession(hostId, 'ai-arch', 'Archived AI', 'C:/Projects/AI创作', 999, {
        archived: true,
      }),
    },
  ];
  const printSessions = [
    { hostId, session: makeSession(hostId, 'p-1', 'Slicer config', 'C:/Projects/3DPrint', 500) },
    { hostId, session: makeSession(hostId, 'p-2', 'Mesh repair', 'C:/Projects/3DPrint', 600) },
  ];

  // First entry into AI创作 auto-seeds top 3 non-archived sessions newest-first
  assert.equal(WORKSPACE_MODE_DEFAULT_AUTO_SEED, 3);
  let store = selectWorkspaceInMode(emptyWorkspaceModeStore(), aiKey, aiSessions, { now: 1000 });
  assert.equal(store.activeWorkspaceKey, aiKey);
  assert.deepEqual(
    store.buckets[aiKey]?.tabs.map((entry) => entry.sessionId),
    ['ai-2', 'ai-3', 'ai-4'],
  );
  assert.equal(store.buckets[aiKey]?.activeSessionKey, `${hostId}:ai-2`);

  // Close ai-3 and open ai-1 explicitly in AI创作
  store = closeSessionInWorkspaceMode(store, aiKey, hostId, 'ai-3', 1010);
  store = openSessionInWorkspaceMode(store, aiKey, hostId, 'ai-1', 1020);
  assert.deepEqual(
    store.buckets[aiKey]?.tabs.map((entry) => entry.sessionId),
    ['ai-2', 'ai-4', 'ai-1'],
  );
  assert.equal(store.buckets[aiKey]?.activeSessionKey, `${hostId}:ai-1`);

  // Switch to 3DPrint -> auto-seeds p-2 and p-1
  store = selectWorkspaceInMode(store, printKey, printSessions, { now: 2000 });
  assert.equal(store.activeWorkspaceKey, printKey);
  assert.deepEqual(
    store.buckets[printKey]?.tabs.map((entry) => entry.sessionId),
    ['p-2', 'p-1'],
  );
  assert.equal(store.buckets[printKey]?.activeSessionKey, `${hostId}:p-2`);

  // Switch back to AI创作 -> exact remembered tabs and active session restored
  store = selectWorkspaceInMode(store, aiKey, aiSessions, { now: 3000 });
  assert.equal(store.activeWorkspaceKey, aiKey);
  assert.deepEqual(
    store.buckets[aiKey]?.tabs.map((entry) => entry.sessionId),
    ['ai-2', 'ai-4', 'ai-1'],
  );
  assert.equal(store.buckets[aiKey]?.activeSessionKey, `${hostId}:ai-1`);

  // Close all tabs in 3DPrint -> revisiting 3DPrint respects empty visited state
  store = closeSessionInWorkspaceMode(store, printKey, hostId, 'p-2', 3010);
  store = closeSessionInWorkspaceMode(store, printKey, hostId, 'p-1', 3020);
  assert.equal(store.buckets[printKey]?.tabs.length, 0);
  store = selectWorkspaceInMode(store, printKey, printSessions, { now: 3030 });
  assert.equal(store.buckets[printKey]?.tabs.length, 0);

  // Empty workspace first entry remains empty
  store = selectWorkspaceInMode(store, emptyKey, [], { now: 3040 });
  assert.equal(store.buckets[emptyKey]?.tabs.length, 0);
  assert.equal(store.buckets[emptyKey]?.visited, true);

  // Close other tabs in AI创作 keeps only ai-1
  store = closeOtherSessionsInWorkspaceMode(store, aiKey, hostId, 'ai-1', 3050);
  assert.deepEqual(
    store.buckets[aiKey]?.tabs.map((entry) => entry.sessionId),
    ['ai-1'],
  );

  // Counts map reports only workspaces with open tabs
  const counts = openTabCountsByWorkspace(store);
  assert.equal(counts.get(aiKey), 1);
  assert.equal(counts.has(printKey), false);

  // Persistence round-trip + user isolation
  const storage = makeStorage();
  saveWorkspaceModeStore('user-42', store, storage);
  assert.ok(storage.map.has(workspaceModeStorageKey('user-42')));
  const restored = loadWorkspaceModeStore('user-42', storage);
  assert.equal(restored.activeWorkspaceKey, store.activeWorkspaceKey);
  assert.deepEqual(
    restored.buckets[aiKey]?.tabs.map((entry) => entry.sessionId),
    ['ai-1'],
  );
  assert.deepEqual(loadWorkspaceModeStore('other-user', storage), emptyWorkspaceModeStore());
});

test('ActivityBar, ActivityShell, GlobalTopBar, and CommandPalette route workspaces domain at Alt+2 with keep-alive surface', () => {
  assert.deepEqual([...BUILT_IN_ACTIVITY_IDS], [
    'sessions',
    'workspaces',
    'plan',
    'orchestrate',
    'nodes',
    'extensions',
    'usage',
    'schedules',
    'recap',
    'image-studio',
    'models',
  ]);
  assert.equal(isChatActivityId('sessions'), true);
  assert.equal(isChatActivityId('workspaces'), true);
  assert.equal(isChatActivityId('orchestrate'), false);
  assert.equal(chatLayoutModeForActivity('workspaces'), 'workspace');
  assert.equal(chatLayoutModeForActivity('sessions'), 'native');
  assert.equal(formatActivityShortcut(1), 'Alt+2');

  setLocale('zh-CN');
  const barHtml = renderToStaticMarkup(
    createElement(ActivityBar, {
      activities: BUILT_IN_ACTIVITIES,
      activeActivity: 'workspaces',
      onSelectActivity: () => {},
      attentionCount: 0,
      inboxLabel: '审批收件箱',
      onOpenInbox: () => {},
      onOpenSettings: () => {},
    }),
  );
  assert.match(
    barHtml,
    /data-activity-id="workspaces"[^>]*data-shortcut="Alt\+2"[^>]*aria-label="工作区会话"[^>]*aria-current="page"/,
  );
  assert.match(barHtml, /data-testid="activity-bar-more"/);
  assert.doesNotMatch(barHtml, /data-activity-id="orchestrate"/);
  assert.doesNotMatch(barHtml, /data-activity-id="usage"/);

  const shellHtml = renderToStaticMarkup(
    createElement(ActivityShell, {
      activities: BUILT_IN_ACTIVITIES,
      activeActivity: 'workspaces',
      onSelectActivity: () => {},
      attentionCount: 0,
      inboxLabel: '审批收件箱',
      onOpenInbox: () => {},
      onOpenSettings: () => {},
      contextLabel: 'AI创作',
      sessionsSurface: createElement(
        'div',
        { 'data-testid': 'shared-chat-surface' },
        'Shared Chat Surface',
      ),
    }),
  );
  assert.match(shellHtml, /data-active-activity="workspaces"/);
  assert.match(shellHtml, /class="activity-shell__sessions"[^>]*data-sessions-keepalive="true"/);
  assert.doesNotMatch(shellHtml, /activity-shell__sessions is-hidden/);
  assert.match(shellHtml, /data-testid="shared-chat-surface"/);
  assert.match(shellHtml, /global-top-bar__domain"[^>]*>工作区会话</);
  assert.match(shellHtml, /global-top-bar__context"[^>]*>AI创作</);

  const paletteHtml = renderToStaticMarkup(
    createElement(CommandPalette, {
      open: true,
      onClose: () => {},
      activities: BUILT_IN_ACTIVITIES,
      activeActivity: 'workspaces',
      hosts: [],
      sessionsByHost: new Map(),
      onSelectActivity: () => {},
      onSelectSession: () => {},
      onNewSession: () => {},
      onToggleRail: () => {},
      onOpenTerminal: () => {},
      onOpenSettings: () => {},
    }),
  );
  assert.match(paletteHtml, /工作区会话/);
  assert.match(paletteHtml, /Alt\+2/);
  assert.match(paletteHtml, /Alt\+6/);
  setLocale('en-US');
});

test('WorkspaceOnlyRail renders workspace cards with metrics, filters by keyword, and never expands nested sessions', () => {
  setLocale('en-US');
  const host = makeHost('h1', 'Mac Studio');
  const projects: LogicalProject[] = [
    {
      id: 'proj-ai',
      name: 'AI Studio',
      workspaces: [
        {
          id: 'ws-ai',
          projectId: 'proj-ai',
          hostId: host.id,
          cwd: '/repos/ai-studio',
          branch: 'feat/tabs',
          kind: 'checkout',
          parentWorkspaceId: null,
        },
      ],
    },
    {
      id: 'proj-3d',
      name: '3DPrint',
      workspaces: [
        {
          id: 'ws-3d',
          projectId: 'proj-3d',
          hostId: host.id,
          cwd: '/repos/3d-print',
          branch: 'main',
          kind: 'checkout',
          parentWorkspaceId: null,
        },
      ],
    },
  ];
  const sessionsByHost = new Map<string, SessionSummary[]>([
    [
      host.id,
      [
        makeSession(host.id, 's1', 'Nested Session Secret Title', '/repos/ai-studio', 500, {
          status: 'running',
        }),
        makeSession(host.id, 's2', 'Another AI Chat', '/repos/ai-studio', 400),
        makeSession(host.id, 's3', 'Print Bed Calibration', '/repos/3d-print', 300),
      ],
    ],
  ]);

  const aiKey = workspaceKeyFor(host.id, '/repos/ai-studio');
  const printKey = workspaceKeyFor(host.id, '/repos/3d-print');

  const html = renderToStaticMarkup(
    createElement(WorkspaceOnlyRail, {
      hosts: [host],
      sessionsByHost,
      projectsByHost: new Map(),
      logicalProjects: projects,
      workspaces: projects.flatMap((project) => project.workspaces),
      loadingSessions: false,
      hostFilter: 'all',
      selectedWorkspaceKey: aiKey,
      unread: new Set([`${host.id}:s3`]),
      openTabCounts: new Map([[aiKey, 2]]),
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

  assert.match(html, /data-testid="workspace-only-rail"/);
  assert.match(html, new RegExp(`data-workspace-card="${aiKey}"`));
  assert.match(html, new RegExp(`data-workspace-card="${printKey}"`));
  assert.match(html, /AI Studio/);
  assert.match(html, /3DPrint/);
  assert.match(html, /feat\/tabs/);
  assert.match(html, /aria-label="1 running"[^>]*>1</);
  assert.doesNotMatch(html, /2 tabs/);
  assert.match(html, /class="ws-rail-card__total-count"[^>]*aria-label="2 chats"[^>]*>2</);
  assert.match(html, /ws-rail-card__unread/);
  assert.match(html, /aria-label="Add or import workspace"/);

  // Collapsible Recent box lives above cards; cards use compact ws-card-sessions (not View 1 paseo-workspace-sessions / paseo-session-row)
  assert.match(html, /data-testid="rail-recent-collapsible"/);
  const recentIdx = html.indexOf('data-testid="rail-recent-collapsible"');
  const recentEnd = html.indexOf('</section>', recentIdx);
  const cardsHtml = recentEnd >= 0 ? html.slice(recentEnd + '</section>'.length) : html;
  assert.doesNotMatch(cardsHtml, /paseo-workspace-sessions/);
  assert.doesNotMatch(cardsHtml, /paseo-session-row/);
  assert.match(cardsHtml, /ws-card-sessions/);
  assert.match(cardsHtml, /Nested Session Secret Title/);
  assert.match(cardsHtml, /Print Bed Calibration/);

  // Keyword filter matches by name, path, branch, or host
  const hostNodes = groupHostWorkspaces([host], sessionsByHost, new Map(), projects, {
    workspaces: projects.flatMap((project) => project.workspaces),
  });
  const byName = filterWorkspaceHostNodes(hostNodes, '3dprint');
  assert.equal(byName.length, 1);
  assert.deepEqual(
    byName[0]?.workspaces.map((ws) => ws.name),
    ['3DPrint'],
  );
  const byBranch = filterWorkspaceHostNodes(hostNodes, 'feat/tabs');
  assert.deepEqual(
    byBranch[0]?.workspaces.map((ws) => ws.name),
    ['AI Studio'],
  );
  const noMatch = filterWorkspaceHostNodes(hostNodes, 'non-existent-repo');
  assert.equal(noMatch.length, 0);
});

test('WorkspaceSessionTabBar renders workspace-scoped tabs, empty state, and searchable workspace session picker', () => {
  setLocale('zh-CN');
  const hostId = 'h1';
  const wsKey = workspaceKeyFor(hostId, '/repos/ai-studio');
  const s1 = makeSession(hostId, 's1', '设计工作区模式', '/repos/ai-studio', Date.now() - 60_000, {
    provider: 'codex',
    status: 'running',
  });
  const s2 = makeSession(hostId, 's2', '排查样式变量', '/repos/ai-studio', Date.now() - 300_000, {
    provider: 'claude-code',
  });
  const s3 = makeSession(hostId, 's3', 'AGY 多代理联调', '/repos/ai-studio', Date.now() - 600_000, {
    provider: 'agy',
  });

  const historyItems = [
    { hostId, hostName: 'Mac Studio', session: s1 },
    { hostId, hostName: 'Mac Studio', session: s2 },
    { hostId, hostName: 'Mac Studio', session: s3 },
  ];

  const html = renderToStaticMarkup(
    createElement(WorkspaceSessionTabBar, {
      workspaceName: 'AI创作',
      workspaceKey: wsKey,
      items: [
        {
          id: 'agent:h1:s1',
          kind: 'agent',
          title: '设计工作区模式',
          running: true,
          approval: false,
          dormant: false,
        },
        {
          id: 'agent:h1:s2',
          kind: 'agent',
          title: '排查样式变量',
          running: false,
          approval: false,
          dormant: false,
        },
      ],
      activeId: 'agent:h1:s1',
      compact: false,
      workspaceSessions: historyItems,
      openSessionKeys: new Set(['h1:s1', 'h1:s2']),
      activeSessionKey: 'h1:s1',
      defaultPickerOpen: true,
      onSelect: () => {},
      onClose: () => {},
      onSelectWorkspaceSession: () => {},
      onNewSession: () => {},
      onOpenTerminal: () => {},
      onOpenServices: () => {},
      onSplitTab: () => {},
    }),
  );

  assert.match(html, /data-testid="workspace-session-tabbar"/);
  assert.match(html, /data-tab-id="agent:h1:s1"/);
  assert.match(html, /data-tab-id="agent:h1:s2"/);
  assert.match(html, /data-workspace-sessions-trigger="true"/);
  assert.match(html, /工作区会话 \(3\)/);
  assert.match(html, /data-workspace-sessions-popover="true"/);
  assert.match(html, /AGY 多代理联调/);
  assert.match(html, /agent-badge--codex[^>]*aria-label="Codex"/);
  assert.match(html, /agent-badge--claude-code[^>]*aria-label="Claude"/);
  assert.match(html, /agent-badge--agy[^>]*aria-label="AGY"/);
  assert.match(html, /workspace-history__open-tag[^>]*>已打开</);
  assert.match(html, /aria-label="在当前工作区新建会话"/);
  assert.doesNotMatch(html, /aria-label="分屏查看当前对话"/);
  assert.doesNotMatch(html, /aria-label="打开终端"/);
  assert.doesNotMatch(html, /aria-label="打开服务预览"/);

  // Empty tab strip renders concise empty hint + quick New Chat button
  const emptyHtml = renderToStaticMarkup(
    createElement(WorkspaceSessionTabBar, {
      workspaceName: 'Empty Repo',
      workspaceKey: workspaceKeyFor(hostId, '/repos/empty'),
      items: [],
      activeId: null,
      compact: false,
      workspaceSessions: [],
      onSelect: () => {},
      onClose: () => {},
      onSelectWorkspaceSession: () => {},
      onNewSession: () => {},
      onOpenTerminal: () => {},
    }),
  );
  assert.match(emptyHtml, /没有打开的标签/);
  assert.doesNotMatch(emptyHtml, /ws-mode-tabs__empty-cta/);

  // Picker search filters by title or provider badge
  assert.deepEqual(
    filterWorkspacePickerSessions(historyItems, 'claude').map((entry) => entry.session.id),
    ['s2'],
  );
  assert.deepEqual(
    filterWorkspacePickerSessions(historyItems, '多代理').map((entry) => entry.session.id),
    ['s3'],
  );
  setLocale('en-US');
});

test('46-workspace-mode.css stays <= 650 lines with zero color literals, zero static transitions, and valid theme tokens', () => {
  const themeCss = fs.readFileSync(path.join(stylesDir, 'theme.css'), 'utf8');
  const darkBlock = themeCss.match(/:root\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';
  const definedVars = new Set(
    [...darkBlock.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)].map((match) => match[1]),
  );

  const raw = fs.readFileSync(path.join(stylesDir, 'components/46-workspace-mode.css'), 'utf8');
  const lines = raw.split(/\r?\n/).length;
  assert.ok(lines <= 650, `46-workspace-mode.css must stay <= 650 lines (got ${lines})`);

  const clean = raw.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal(
    /#[0-9a-fA-F]{3,8}\b/.test(clean),
    false,
    '46-workspace-mode.css must not contain hex color literals',
  );
  assert.equal(
    /\b(?:rgb|rgba|hsl|hsla)\s*\(/i.test(clean),
    false,
    '46-workspace-mode.css must not contain rgb/rgba/hsl/hsla color literals',
  );
  assert.equal(
    /\btransition\s*:/i.test(clean),
    false,
    '46-workspace-mode.css must not declare static transitions for instant theme switching',
  );

  const usedVars = [
    ...new Set([...clean.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)].map((m) => m[1])),
  ];
  const undefinedVars = usedVars.filter((name) => !definedVars.has(name));
  assert.deepEqual(undefinedVars, [], '46-workspace-mode.css must only use theme.css variables');
});
