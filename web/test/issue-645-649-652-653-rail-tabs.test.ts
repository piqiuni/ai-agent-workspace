import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { build as esbuild } from 'esbuild';
import { chromium } from 'playwright-core';
import { setLocale, tNow } from '../src/i18n/store';
import { loadCss } from './cssStyles';
import type { Host, LogicalProject, SessionSummary, TaskWorkspace, Workspace } from '../src/lib/api';
import { buildWorkspaceContextMenuItems, taskWorkspaceKeyFor } from '../src/lib/workspaceContextMenu';
import { groupHostWorkspaces } from '../src/lib/projectGroups';
import { desktopBridge } from '../src/lib/desktop';
import { EXPANDED_UNMANAGED_KEY, saveCollapsedSet } from '../src/components/rail/railTreeStorage';
import { computeHeaderTooltipPosition } from '../src/components/HeaderTooltipHost';
import {
  computeTabOverflowLayout,
  partitionTabsWithOverflow,
} from '../src/components/WorkspaceTabOverflow';
import { WorkspaceHeader } from '../src/components/WorkspaceHeader';
import { Rail } from '../src/components/Rail';
import { PaseoHostTree } from '../src/components/rail/PaseoHostTree';
import { TaskWorkspaceList } from '../src/views/workspace/TaskWorkspaceList';
import { WorkspaceRailCard } from '../src/views/workspace/WorkspaceRailCard';
import { buildWorkspaceSessionContextMenuItems } from '../src/views/workspace/useWorkspaceRailContextMenu';
import { resolveTaskWorkspaceTabEntries } from '../src/views/console/useWorkspaceChatMode';

Object.assign(globalThis, { React });

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');

function makeStorageBridge() {
  const map = new Map<string, string>();
  const orig = desktopBridge.storage;
  Object.defineProperty(desktopBridge, 'storage', {
    configurable: true,
    value: {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => { map.set(k, v); },
      removeItem: (k: string) => { map.delete(k); },
    },
  });
  return () => {
    Object.defineProperty(desktopBridge, 'storage', { configurable: true, value: orig });
  };
}

function makeHost(id = 'h1', name = 'win', kind: Host['kind'] = 'local'): Host {
  return {
    id,
    name,
    kind,
    status: 'online',
    lastSeenAt: null,
    error: null,
    serverVersion: null,
  };
}

function makeSession(
  hostId: string,
  id: string,
  title: string,
  cwd: string,
  updatedAt = 1000,
  extra: Partial<SessionSummary> = {},
): SessionSummary {
  return {
    id,
    hostId,
    title,
    cwd,
    provider: 'codex',
    status: 'idle',
    createdAt: updatedAt - 100,
    updatedAt,
    preview: title,
    nativeProjectId: null,
    projectId: null,
    source: null,
    model: null,
    reasoningEffort: null,
    ...extra,
  } as SessionSummary;
}

test('#645: Rail restores default-collapsed .paseo-unmanaged group and honors persisted expansion', () => {
  const restore = makeStorageBridge();
  try {
    setLocale('zh-CN');
    const host = makeHost('win', 'win', 'local');
    const managedCwd = 'C:/Projects/Managed';
    const unmanagedCwd = 'C:/Projects/Unmanaged';
    const ws: Workspace = {
      id: 'ws-m',
      projectId: 'p-m',
      hostId: host.id,
      cwd: managedCwd,
      branch: 'main',
      kind: 'checkout',
      parentWorkspaceId: null,
    };
    const projects: LogicalProject[] = [{ id: 'p-m', name: 'Managed', workspaces: [ws] }];
    const sessionsByHost = new Map([
      [
        host.id,
        [
          makeSession(host.id, 's1', 'Managed chat', managedCwd, 2000),
          makeSession(host.id, 's2', 'Unmanaged chat', unmanagedCwd, 1900),
        ],
      ],
    ]);

    const renderRail = () =>
      renderToStaticMarkup(
        createElement(Rail, {
          user: { id: 'u1', username: 'dev', role: 'member' } as never,
          hosts: [host],
          sessionsByHost,
          projectsByHost: new Map(),
          logicalProjects: projects,
          workspaces: [ws],
          loadingSessions: false,
          hostFilter: 'all',
          providerFilter: 'all',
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
          onOpenWorkspace: () => {},
          onAddHost: () => {},
          onEditHost: () => {},
          onOpenSettings: () => {},
        }),
      );

    const collapsedHtml = renderRail();
    assert.match(collapsedHtml, /class="paseo-unmanaged"/);
    assert.match(collapsedHtml, /aria-expanded="false"[^>]*data-unmanaged-toggle="win"/);
    assert.doesNotMatch(collapsedHtml, /class="paseo-unmanaged__list"/);
    assert.doesNotMatch(collapsedHtml, /data-workspace-key="win::c:\/projects\/unmanaged"/);

    saveCollapsedSet(EXPANDED_UNMANAGED_KEY, new Set(['win']));
    const expandedHtml = renderRail();
    assert.match(expandedHtml, /aria-expanded="true"[^>]*data-unmanaged-toggle="win"/);
    assert.match(expandedHtml, /class="paseo-unmanaged__list"/);
    assert.match(expandedHtml, /data-workspace-key="win::c:\/projects\/unmanaged"/);
  } finally {
    restore();
  }
});

test('#649: SessionActions statically imports SessionActionsMenu and tooltip positioning clamps within viewport', () => {
  const source = fs.readFileSync(
    path.join(repoRoot, 'web', 'src', 'views', 'console', 'SessionActions.tsx'),
    'utf8',
  );
  assert.match(source, /import\s*\{\s*SessionActionsMenu\s*\}\s*from\s*'\.\/SessionActionsMenu'/);
  assert.doesNotMatch(source, /LazyPanel/);
  assert.match(source, /data-header-tooltip=/);

  const clamped = computeHeaderTooltipPosition({
    anchorLeft: 1260,
    anchorRight: 1286,
    anchorBottom: 40,
    tooltipWidth: 160,
    viewportWidth: 1280,
  });
  assert.equal(clamped.top, 46);
  assert.equal(clamped.left, 1112);
});

test('#652: TaskWorkspaceList removes inline worktree gear and context menus expose full session & manage-worktree actions', () => {
  setLocale('zh-CN');
  const host = makeHost('h1', 'win', 'local');
  const cwd = 'C:/Projects/App';
  const tw: TaskWorkspace = {
    id: 'tw-1',
    userId: 'u1',
    hostId: host.id,
    projectCwd: cwd,
    title: 'Feature Task',
    branchName: 'feat/wt',
    worktreePath: 'C:/Projects/App-wt',
    tags: [],
    archived: false,
    pinned: false,
    createdAt: 1,
    updatedAt: 2,
    sessions: [],
  };
  const listHtml = renderToStaticMarkup(
    createElement(TaskWorkspaceList, {
      listKey: 'ws1',
      items: [tw],
      hostName: 'win',
      projectName: 'App',
      selectedWorkspaceKey: null,
    }),
  );
  assert.doesNotMatch(listHtml, /task-ws-worktree-control/);
  assert.match(listHtml, /已绑定独立 Git worktree（分支：feat\/wt，分支图标）/);

  const twMenu = buildWorkspaceContextMenuItems({
    handlers: {
      onNewChat: () => {},
      onManageWorktree: () => {},
      onRename: () => {},
      onToggleArchive: () => {},
    },
    t: tNow,
  });
  const manageItem = twMenu.find((item) => item.kind !== 'separator' && item.id === 'workspace-manage-worktree');
  assert.ok(manageItem && manageItem.kind !== 'separator');
  assert.equal(manageItem.label, '管理 worktree…');

  const session = makeSession(host.id, 's1', 'Debug bug', cwd);
  const sessionMenu = buildWorkspaceSessionContextMenuItems({
    hostId: host.id,
    session,
    unread: new Set(),
    sessionContextHandlers: {
      onOpenSession: () => {},
      onOpenSessionInSplit: () => {},
      onToggleUnread: () => {},
      onRenameSession: () => {},
      onManageTags: () => {},
      onForkSession: () => {},
      onToggleArchive: () => {},
    },
    t: tNow,
  });
  const actionIds = sessionMenu
    .filter((item) => item.kind !== 'separator')
    .map((item) => item.id);
  assert.ok(actionIds.length >= 6, `expected full session context menu, got ${actionIds.join(', ')}`);
  assert.ok(actionIds.includes('session-open'));
  assert.ok(actionIds.includes('session-open-split'));
  assert.ok(actionIds.includes('session-rename'));
  assert.ok(actionIds.includes('session-manage-tags'));
  assert.ok(actionIds.includes('session-fork'));
  assert.ok(actionIds.includes('session-toggle-archive'));
});

test('#653: WorkspaceHeader removes fixed title block, tab overflow math keeps active tab visible, tooltips & subtask tab sync follow hierarchy naming', () => {
  setLocale('zh-CN');
  const headerWithTabs = renderToStaticMarkup(
    createElement(WorkspaceHeader, {
      title: 'Hidden Project Title',
      contextLabel: 'Hidden Host',
      railCollapsed: false,
      onToggleRail: () => {},
      inspector: 'changes',
      inspectorOpen: false,
      onInspector: () => {},
      tabs: createElement('div', { className: 'tabs-stub' }, 'Tabs'),
    }),
  );
  assert.doesNotMatch(headerWithTabs, /workspace-header__title/);
  assert.doesNotMatch(headerWithTabs, /Hidden Project Title/);
  assert.match(headerWithTabs, /class="workspace-header__tabs"/);

  // Overflow math: 10 tabs at min 88px in 520px width -> reserve +n trigger
  const layout = computeTabOverflowLayout(10, 520);
  assert.ok(layout.visibleCount >= 1 && layout.visibleCount < 10);
  assert.equal(layout.visibleCount + layout.overflowCount, 10);
  const allFit = computeTabOverflowLayout(3, 520);
  assert.deepEqual(allFit, { visibleCount: 3, overflowCount: 0 });

  const tabs = Array.from({ length: 10 }, (_, idx) => ({ id: `t-${idx}`, label: `Tab ${idx}` }));
  const partitioned = partitionTabsWithOverflow(tabs, 't-9', 4);
  assert.equal(partitioned.visible.length, 4);
  assert.equal(partitioned.overflow.length, 6);
  assert.ok(partitioned.visible.some((item) => item.id === 't-9'), 'active tab stays visible');
  assert.ok(!partitioned.overflow.some((item) => item.id === 't-9'));

  // Hierarchy naming & worktree explanation tooltips in zh-CN & en-US
  const host = makeHost('h1', 'ZGCA', 'ssh');
  const cwd = '/home/ldl/nav_agent';
  const ws: Workspace = {
    id: 'ws-1',
    projectId: 'p-1',
    hostId: host.id,
    cwd,
    branch: 'main',
    kind: 'worktree',
    parentWorkspaceId: null,
  };
  const projects: LogicalProject[] = [{ id: 'p-1', name: 'nav_agent', workspaces: [ws] }];
  const s1 = makeSession(host.id, 's1', 'Run eval', cwd, 3000);
  const s2 = makeSession(host.id, 's2', 'Fix parser', cwd, 2000);
  const sArchived = makeSession(host.id, 's3', 'Old chat', cwd, 1000, { archived: true });
  const sessionsByHost = new Map([[host.id, [s1, s2, sArchived]]]);
  const hostNodes = groupHostWorkspaces([host], sessionsByHost, new Map(), projects, { workspaces: [ws] });
  const twUnbound: TaskWorkspace = {
    id: 'tw-std',
    userId: 'u1',
    hostId: host.id,
    projectCwd: cwd,
    title: 'Eval Subtask',
    branchName: null,
    worktreePath: null,
    tags: [],
    archived: false,
    pinned: false,
    createdAt: 1,
    updatedAt: 2,
    sessions: [{ workspaceId: 'tw-std', hostId: host.id, sessionId: 's1', provider: 'codex', sortOrder: 0, addedAt: 1 }],
  };

  const nativeTreeHtml = renderToStaticMarkup(
    createElement(PaseoHostTree, {
      hostNodes,
      selectedWorkspaceKey: null,
      collapsedHosts: new Set(),
      expandedUnmanaged: new Set(),
      expandedWorkspaces: new Set([hostNodes[0]!.workspaces[0]!.workspaceKey]),
      onToggleHost: () => {},
      onToggleUnmanaged: () => {},
      onSelectWorkspace: () => {},
      onAddWorkspace: () => {},
      onNewSessionForWorkspace: () => {},
    }),
  );
  assert.match(nativeTreeHtml, /原生会话：ZGCA - nav_agent - Run eval/);
  assert.match(nativeTreeHtml, /Git worktree 目录（分支图标）/);

  const cardHtml = renderToStaticMarkup(
    createElement(WorkspaceRailCard, {
      ws: hostNodes[0]!.workspaces[0]!,
      unmanaged: false,
      host,
      selected: false,
      selectedWorkspaceKey: taskWorkspaceKeyFor(host.id, twUnbound.id),
      selectedHostId: host.id,
      selectedSessionId: 's1',
      childTasks: [twUnbound],
      collapsed: false,
      onToggleCollapse: () => {},
      onSelectWorkspace: () => {},
      onNewSessionForWorkspace: () => {},
    }),
  );
  assert.match(cardHtml, /项目：ZGCA - nav_agent/);
  assert.match(cardHtml, /子任务：ZGCA - nav_agent - Eval Subtask/);
  assert.match(cardHtml, /普通子任务（未绑定 worktree，共享项目目录，层叠图标）/);

  // Clicking a subtask surfaces bound session first AND sibling active sessions (not archived)
  const resolvedTabs = resolveTaskWorkspaceTabEntries(twUnbound, hostNodes, sessionsByHost);
  assert.deepEqual(resolvedTabs, [
    { hostId: 'h1', sessionId: 's1' },
    { hostId: 'h1', sessionId: 's2' },
  ]);

  // useRailActiveReveal must not auto-expand subtasks
  const revealSource = fs.readFileSync(
    path.join(repoRoot, 'web', 'src', 'views', 'workspace', 'useRailActiveReveal.ts'),
    'utf8',
  );
  assert.doesNotMatch(revealSource, /onRevealTasks\s*\(/);
});

test('Playwright E2E: 0px tab shift on SessionActions open, low-latency header tooltips, +n tab overflow popover, and WorkspaceOnlyRail full session/worktree menus', async (context) => {
  let browser;
  try {
    browser = await chromium.launch({
      channel: process.env.PLAYWRIGHT_CHANNEL || 'msedge',
    });
  } catch {
    context.skip('Chromium/Edge unavailable');
    return;
  }

  const entrySource = `
    import React, { useState } from 'react';
    import { createRoot } from 'react-dom/client';
    import { setLocale } from './web/src/i18n/store';
    import { WorkspaceHeader } from './web/src/components/WorkspaceHeader';
    import { WorkspaceTabBar } from './web/src/components/WorkspaceTabBar';
    import { SessionActions } from './web/src/views/console/SessionActions';
    import { WorkspaceOnlyRail } from './web/src/views/workspace/WorkspaceOnlyRail';
    import { DesktopContextMenuHost } from './web/src/components/ContextMenu';
    setLocale('zh-CN');
    const host = { id: 'h1', name: 'win', kind: 'local', status: 'online', lastSeenAt: null, error: null, serverVersion: null };
    const cwd = 'C:/Projects/Demo';
    const ws = { id: 'ws-1', projectId: 'p-1', hostId: 'h1', cwd, branch: 'main', kind: 'checkout', parentWorkspaceId: null };
    const projects = [{ id: 'p-1', name: 'Demo', workspaces: [ws] }];
    const sessions = Array.from({ length: 10 }, (_, idx) => ({
      id: 's-' + idx,
      hostId: 'h1',
      title: '对话会话标题 ' + (idx + 1) + ' 排查布局问题',
      cwd,
      provider: idx % 2 === 0 ? 'agy' : 'codex',
      status: idx === 0 ? 'running' : 'idle',
      createdAt: 1000 + idx,
      updatedAt: 5000 - idx * 10,
      preview: 'preview ' + idx,
    }));
    const tw = {
      id: 'tw-1',
      userId: 'u1',
      hostId: 'h1',
      projectCwd: cwd,
      title: '子任务修复',
      branchName: 'feat/fix-ui',
      worktreePath: 'C:/Projects/Demo-wt',
      tags: ['P1'],
      archived: false,
      pinned: false,
      createdAt: 1,
      updatedAt: 2,
      sessions: [{ workspaceId: 'tw-1', hostId: 'h1', sessionId: 's-0', provider: 'agy', sortOrder: 0, addedAt: 1 }],
    };
    const sessionsByHost = new Map([['h1', sessions]]);
    const handlers = {
      onOpenSession: () => {},
      onOpenSessionInSplit: () => {},
      onToggleUnread: () => {},
      onRenameSession: () => {},
      onManageTags: () => {},
      onForkSession: () => {},
      onToggleArchive: () => {},
    };
    function App() {
      const [activeId, setActiveId] = useState('s-0');
      const [tabs, setTabs] = useState(sessions.map((s) => ({
        id: s.id, kind: 'agent', title: s.title, running: s.status === 'running', approval: false, dormant: false, hostId: 'h1', session: s,
      })));
      return (
        <div className="console" style={{ '--rail-width': '290px', height: '100vh', display: 'grid', gridTemplateColumns: '290px minmax(0, 1fr)' }}>
          <WorkspaceOnlyRail
            hosts={[host]}
            sessionsByHost={sessionsByHost}
            projectsByHost={new Map()}
            logicalProjects={projects}
            workspaces={[ws]}
            taskWorkspaces={[tw]}
            loadingSessions={false}
            hostFilter="all"
            selectedWorkspaceKey="h1::task:tw-1"
            selectedHostId="h1"
            selectedSessionId="s-0"
            unread={new Set()}
            indexWarning={null}
            sessionContextHandlers={handlers}
            onHostFilter={() => {}}
            onRetrySessions={() => {}}
            onSelectWorkspace={() => {}}
            onNewSessionForWorkspace={() => {}}
            onImportProjects={() => {}}
            onAddHost={() => {}}
            onOpenSettings={() => {}}
          />
          <main className="workbench" style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
            <WorkspaceHeader
              title="MUST_NOT_APPEAR"
              contextLabel="win"
              railCollapsed={false}
              onToggleRail={() => {}}
              inspector="changes"
              inspectorOpen={false}
              onInspector={() => {}}
              onToggleSplit={() => {}}
              sessionActions={
                <SessionActions
                  visible={true}
                  provider="agy"
                  selectedClaude={false}
                  selectedHostId="h1"
                  selectedSessionId="s-0"
                  forkId={null}
                  showActivity={false}
                  onForkDetails={() => {}}
                  onForkConversation={() => {}}
                  onSideChat={() => {}}
                  onOpenServices={() => {}}
                  onToggleActivity={() => {}}
                />
              }
              tabs={
                <WorkspaceTabBar
                  items={tabs}
                  activeId={activeId}
                  compact={false}
                  onSelect={(id) => setActiveId(id)}
                  onClose={(id) => setTabs((cur) => cur.filter((t) => t.id !== id))}
                  onNewSession={() => {}}
                  onOpenTerminal={() => {}}
                />
              }
            />
            <div style={{ flex: 1, padding: '24px', color: 'var(--muted)' }}>Preview body</div>
          </main>
          <DesktopContextMenuHost />
        </div>
      );
    }
    createRoot(document.getElementById('root')).render(<App />);
  `;

  try {
    const bundled = await esbuild({
      stdin: { contents: entrySource, resolveDir: repoRoot, loader: 'tsx' },
      bundle: true,
      write: false,
      format: 'iife',
      platform: 'browser',
      logOverride: { 'empty-import-meta': 'silent' },
      define: { 'process.env.NODE_ENV': '"production"' },
      plugins: [
        {
          name: 'ignore-css',
          setup(build) {
            build.onLoad({ filter: /\.css$/ }, () => ({ contents: '', loader: 'js' }));
          },
        },
      ],
    });
    const js = bundled.outputFiles[0]!.text;
    const css = loadCss('theme.css', 'components.css');

    const page = await browser.newPage({ viewport: { width: 1100, height: 640 } });
    await page.setContent(`<!doctype html><html data-theme="dark"><head><style>${css}</style></head><body><div id="root"></div></body></html>`);
    await page.addScriptTag({ content: js });
    await page.waitForSelector('.workspace-header__tabs');

    // #653: fixed project block removed
    assert.equal(await page.locator('.workspace-header__title').count(), 0);

    // #649: clicking #session-actions-trigger causes exact 0px shift on .workspace-header__tabs
    const before = await page.locator('.workspace-header__tabs').evaluate((el) => {
      const r = el.getBoundingClientRect();
      return { left: r.left, width: r.width };
    });
    await page.click('#session-actions-trigger');
    await page.waitForSelector('#session-actions-menu');
    const after = await page.locator('.workspace-header__tabs').evaluate((el) => {
      const r = el.getBoundingClientRect();
      return { left: r.left, width: r.width };
    });
    assert.equal(after.left, before.left, 'tab bar left must not shift');
    assert.equal(after.width, before.width, 'tab bar width must not shift');
    await page.keyboard.press('Escape');

    // #649: low-latency hover tooltip appears outside drag-region header
    await page.hover('[data-testid="workspace-header-more"]');
    await page.waitForSelector('[data-testid="header-tooltip"]');
    const tooltipText = await page.locator('[data-testid="header-tooltip"]').innerText();
    assert.match(tooltipText, /更多工具/);

    // #653: +n overflow appears with 10 tabs in 1100px window and opens popover
    await page.waitForSelector('[data-testid="workspace-tabs-overflow-trigger"]');
    const overflowLabel = await page.locator('[data-testid="workspace-tabs-overflow-trigger"]').innerText();
    assert.match(overflowLabel, /^\+\d+$/);
    await page.click('[data-testid="workspace-tabs-overflow-trigger"]');
    await page.waitForSelector('[data-testid="workspace-tabs-overflow-popover"]');
    assert.ok((await page.locator('.workspace-tabs__overflow-row').count()) >= 1);

    // Close overflow popover before testing rail right-click menus
    await page.keyboard.press('Escape');

    // #652: inline worktree gear removed from TaskWorkspaceList
    assert.equal(await page.locator('.task-ws-worktree-control').count(), 0);

    // #652: right-click 3rd-level subtask session shows full session menu (>2 items)
    await page.click('[data-task-ws-session="s-0"]', { button: 'right' });
    await page.waitForSelector('[data-testid="desktop-context-menu"]');
    const sessionMenuCount = await page.locator('[data-testid="desktop-context-menu"] [role="menuitem"]').count();
    assert.ok(sessionMenuCount >= 6, `expected >= 6 session menu items, got ${sessionMenuCount}`);
    await page.keyboard.press('Escape');

    // #652: right-click standalone 3rd-level session shows full session menu (>2 items)
    const soloToggle = page.locator('[data-ws-standalone-label]').first();
    if (await soloToggle.count()) await soloToggle.click();
    await page.click('[data-ws-card-session="s-1"]', { button: 'right' });
    await page.waitForSelector('[data-testid="desktop-context-menu"]');
    const soloMenuCount = await page.locator('[data-testid="desktop-context-menu"] [role="menuitem"]').count();
    assert.ok(soloMenuCount >= 6, `expected >= 6 standalone session menu items, got ${soloMenuCount}`);
    await page.keyboard.press('Escape');

    // #652: right-click subtask shows "管理 worktree…" and opens dialog
    await page.click('[data-task-workspace-id="tw-1"] .task-ws-item__main', { button: 'right' });
    await page.waitForSelector('[data-context-action="workspace-manage-worktree"]');
    await page.click('[data-context-action="workspace-manage-worktree"]');
    await page.waitForSelector('[role="dialog"][aria-label="管理 worktree"]');
    await page.keyboard.press('Escape');

    // Optional screenshot export when SCREENSHOT_PATH is set
    if (process.env.SCREENSHOT_PATH) {
      await page.click('[data-testid="workspace-tabs-overflow-trigger"]');
      await page.waitForSelector('[data-testid="workspace-tabs-overflow-popover"]');
      await page.waitForTimeout(150);
      assert.equal(
        await page.locator('[data-testid="header-tooltip"]').count(),
        0,
        'header tooltip must hide while overflow popover is open',
      );
      await page.screenshot({ path: process.env.SCREENSHOT_PATH });
    }
  } finally {
    await browser.close();
  }
});
