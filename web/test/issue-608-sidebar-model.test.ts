import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Host, LogicalProject, SessionSummary, TaskWorkspace, Workspace } from '../src/lib/api';
import { configureDesktopBridge, createBrowserDesktopBridge } from '../src/lib/desktop';
import {
  buildProjectWorkspaceContextMenuItems,
  resolveWorkspaceContextCapabilities,
} from '../src/lib/workspaceContextMenu';
import { groupHostWorkspaces, type PaseoWorkspaceNode } from '../src/lib/projectGroups';
import { buildProjectFirstGroups } from '../src/lib/projectFirstGroups';
import {
  canonicalWorkspacePath,
  dedupeWorkspaces,
  mergeManagedWorkspaces,
} from '../src/lib/workspaceIdentity';
import { normalizeWorkspacePath } from '../src/lib/workspaceTabs';
import { newSessionScope } from '../src/lib/newSessionScope';
import {
  HIDDEN_UNMANAGED_DIRS_STORAGE_KEY,
  hideUnmanagedDir,
  isUnmanagedDirHidden,
  loadHiddenUnmanagedDirs,
  restoreHiddenUnmanagedDirs,
} from '../src/lib/hiddenUnmanagedPrefs';
import {
  COLLAPSED_WS_CARDS_KEY,
  saveCollapsedSet,
} from '../src/components/rail/railTreeStorage';
import { setLocale, tNow } from '../src/i18n/store';
import '../src/i18n/dialogCatalogs';

Object.assign(globalThis, { React });
setLocale('en-US');

const { HostStatusDot } = await import('../src/components/HostStatusDot');
const { HostBadge } = await import('../src/components/rail/HostBadge');
const { PaseoHostTree } = await import('../src/components/rail/PaseoHostTree');
const { Rail } = await import('../src/components/Rail');
const { WorkspaceOnlyRail } = await import('../src/views/workspace/WorkspaceOnlyRail');
const { DraftSessionView } = await import('../src/components/DraftSessionView');
const { NewSessionDialog } = await import('../src/views/NewSessionDialog');

const here = path.dirname(fileURLToPath(import.meta.url));
const stylesDir = path.resolve(here, '../src/styles');

function makeHost(
  id: string,
  name: string,
  kind: Host['kind'] = 'local',
  status: Host['status'] = 'online',
): Host {
  return {
    id,
    name,
    kind,
    status,
    enabled: true,
    lastSeenAt: 1000,
    error: null,
    serverVersion: '0.176.0',
  };
}

function makeWorkspace(
  id: string,
  hostId: string,
  cwd: string,
  overrides: Partial<Workspace> = {},
): Workspace {
  return {
    id,
    projectId: null,
    hostId,
    cwd,
    branch: 'main',
    kind: 'checkout',
    parentWorkspaceId: null,
    pinned: false,
    archived: false,
    ...overrides,
  };
}

function makeSession(
  hostId: string,
  id: string,
  title: string,
  cwd: string,
  updatedAt = 100,
): SessionSummary {
  return {
    id,
    hostId,
    title,
    cwd,
    updatedAt,
    createdAt: 1,
    status: 'idle',
    provider: 'codex',
    archived: false,
  } as SessionSummary;
}

function makeStorageBridge() {
  const store = new Map<string, string>();
  configureDesktopBridge(
    createBrowserDesktopBridge({
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => {
          store.set(key, value);
        },
        removeItem: (key: string) => {
          store.delete(key);
        },
      },
    } as unknown as Window),
  );
  return store;
}

function luminance(hex: string): number {
  const match = hex.trim().match(/^#([0-9a-f]{6})$/i);
  assert.ok(match, `expected 6-digit hex color, got ${hex}`);
  const channels = [0, 2, 4].map((offset) => {
    const channel = Number.parseInt(match[1]!.slice(offset, offset + 2), 16) / 255;
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return channels[0]! * 0.2126 + channels[1]! * 0.7152 + channels[2]! * 0.0722;
}

function contrastRatio(fg: string, bg: string): number {
  const a = luminance(fg);
  const b = luminance(bg);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

test('Issue 608 #1: Rich folder context menu exposes all 7 folder actions and respects remote capability gates', () => {
  setLocale('zh-CN');
  const localHost = makeHost('win', 'win', 'local', 'online');
  const sshOnline = makeHost('zgca', 'zgca', 'ssh', 'online');
  const sshOffline = makeHost('zgca-off', 'zgca-off', 'ssh', 'offline');
  const wsHost = makeHost('ws-1', 'ws-1', 'ws', 'online');

  const wsNode: PaseoWorkspaceNode = {
    workspaceKey: 'win::c:/projects/app',
    hostId: 'win',
    cwd: 'C:\\Projects\\App',
    name: 'App',
    workspaceId: 'ws-1',
    logicalProjectId: 'proj-1',
    kind: 'checkout',
    branch: 'main',
    managed: true,
    pinned: false,
    archived: false,
    sessions: [],
    status: {
      runningCount: 0,
      waitingCount: 0,
      approvalCount: 0,
      unreadCount: 0,
      sessionCount: 0,
      heartbeatActive: false,
      latestUpdatedAt: 10,
    },
  };

  const triggered: string[] = [];
  const localItems = buildProjectWorkspaceContextMenuItems(
    localHost,
    wsNode,
    {
      onNewChat: () => triggered.push('chat'),
      onNewTaskWorkspace: () => triggered.push('task'),
      onNewTerminal: () => triggered.push('terminal'),
      onOpenFolder: () => triggered.push('folder'),
      onCopyPath: () => triggered.push('copy'),
      onVerifyPath: () => triggered.push('verify'),
      onTogglePin: () => triggered.push('pin'),
      onManageInSettings: () => triggered.push('settings'),
      onCreateWorktree: () => triggered.push('worktree'),
      onRequestArchive: () => triggered.push('archive'),
    },
    tNow,
  );

  const ids = localItems.filter((item) => item.kind !== 'separator').map((item) => item.id);
  assert.deepEqual(ids, [
    'workspace-new-chat',
    'workspace-new-task-workspace',
    'workspace-new-terminal',
    'workspace-open-folder',
    'workspace-copy-path',
    'workspace-verify-path',
    'workspace-toggle-pin',
    'workspace-manage-settings',
    'workspace-create-worktree',
    'workspace-toggle-archive',
  ]);
  for (const item of localItems) {
    if (item.kind !== 'separator') {
      assert.notEqual(item.disabled, true, `${item.id} should be enabled on local online host`);
    }
  }

  // Pinned node flips pin label to unpin
  const pinnedItems = buildProjectWorkspaceContextMenuItems(
    localHost,
    { ...wsNode, pinned: true },
    { onNewChat: () => {}, onTogglePin: () => {} },
    tNow,
  );
  const pinItem = pinnedItems.find((entry) => entry.id === 'workspace-toggle-pin');
  assert.ok(pinItem && pinItem.kind !== 'separator' && pinItem.label === '取消置顶');

  // Remote SSH online: open folder & worktree disabled; terminal & verify & copy enabled
  assert.deepEqual(resolveWorkspaceContextCapabilities(sshOnline, wsNode), {
    canOpenFolder: false,
    canCreateWorktree: false,
    canOpenTerminal: true,
    canVerifyPath: true,
    canCopyPath: true,
  });

  // Remote SSH offline: terminal & verify disabled; copy still enabled
  assert.deepEqual(resolveWorkspaceContextCapabilities(sshOffline, wsNode), {
    canOpenFolder: false,
    canCreateWorktree: false,
    canOpenTerminal: false,
    canVerifyPath: false,
    canCopyPath: true,
  });

  // WS host: terminal & verify disabled
  assert.deepEqual(resolveWorkspaceContextCapabilities(wsHost, wsNode), {
    canOpenFolder: false,
    canCreateWorktree: false,
    canOpenTerminal: false,
    canVerifyPath: false,
    canCopyPath: true,
  });
});

test('Issue 608 #2: No "No project" shell around standalone workspaces; unmanaged directories have hint, Manage, and persisted Hide', () => {
  const store = makeStorageBridge();
  const win = makeHost('win', 'win', 'local', 'online');
  const standaloneWs = makeWorkspace('ws-solo', 'win', 'C:\\Projects\\Solo', { projectId: null });
  const sessions = new Map<string, SessionSummary[]>([
    ['win', [makeSession('win', 's-u1', 'CLI Chat', 'C:\\Legacy\\CliDir', 200)]],
  ]);
  const hostNodes = groupHostWorkspaces([win], sessions, new Map(), [], {
    workspaces: [standaloneWs],
  });

  setLocale('zh-CN');
  const expandedHtml = renderToStaticMarkup(
    createElement(PaseoHostTree, {
      hostNodes,
      sidebarGrouping: 'by-host',
      selectedWorkspaceKey: null,
      collapsedHosts: new Set(),
      expandedUnmanaged: new Set(['win']),
      onToggleHost: () => {},
      onToggleUnmanaged: () => {},
      onSelectWorkspace: () => {},
      onAddWorkspace: () => {},
      onNewSessionForWorkspace: () => {},
      onManageWorkspace: () => {},
    }),
  );
  assert.doesNotMatch(expandedHtml, /data-no-project-group=/);
  assert.doesNotMatch(expandedHtml, /无项目/);
  assert.match(expandedHtml, /data-standalone="true"/);
  assert.match(expandedHtml, /历史会话中发现的未纳管目录/);
  assert.match(expandedHtml, /纳入管理/);
  assert.match(expandedHtml, /data-unmanaged-hide="win::c:\/legacy\/clidir"/);
  assert.match(expandedHtml, />隐藏</);

  // Persisted hide & restore
  const hiddenAfter = hideUnmanagedDir('win', 'C:\\Legacy\\CliDir');
  assert.equal(isUnmanagedDirHidden(hiddenAfter, 'win', 'c:/legacy/clidir/'), true);
  assert.ok(store.get(HIDDEN_UNMANAGED_DIRS_STORAGE_KEY));
  assert.equal(loadHiddenUnmanagedDirs().has('win::c:/legacy/clidir'), true);

  const hiddenRendered = renderToStaticMarkup(
    createElement(PaseoHostTree, {
      hostNodes,
      sidebarGrouping: 'by-host',
      selectedWorkspaceKey: null,
      collapsedHosts: new Set(),
      expandedUnmanaged: new Set(['win']),
      onToggleHost: () => {},
      onToggleUnmanaged: () => {},
      onSelectWorkspace: () => {},
      onAddWorkspace: () => {},
      onNewSessionForWorkspace: () => {},
      onManageWorkspace: () => {},
    }),
  );
  assert.doesNotMatch(hiddenRendered, /data-unmanaged-hide="win::c:\/legacy\/clidir"/);
  assert.match(hiddenRendered, /data-unmanaged-restore="win"/);

  restoreHiddenUnmanagedDirs('win');
  assert.equal(loadHiddenUnmanagedDirs().size, 0);
});

test('Issue 608 #3: Single-workspace projects flatten in by-project mode while multi-workspace projects keep header, and HostBadge meets WCAG AA across all 8 skins', () => {
  setLocale('en-US');
  const win = makeHost('win', 'win', 'local', 'online');
  const zgca = makeHost('zgca', 'zgca', 'ssh', 'auth-required');

  const singleWs = makeWorkspace('ws-3d', 'zgca', '/srv/3DPrint', { projectId: 'proj-3dprint' });
  const multiWin = makeWorkspace('ws-m-win', 'win', 'C:\\Projects\\Sovrel', { projectId: 'proj-sovrel' });
  const multiZgca = makeWorkspace('ws-m-zgca', 'zgca', '/srv/Sovrel', { projectId: 'proj-sovrel' });

  const logicalProjects: LogicalProject[] = [
    { id: 'proj-3dprint', name: '3DPrint', workspaces: [singleWs] },
    { id: 'proj-sovrel', name: 'Sovrel', workspaces: [multiWin, multiZgca] },
  ];

  const hostNodes = groupHostWorkspaces([win, zgca], new Map(), new Map(), logicalProjects, {
    workspaces: [singleWs, multiWin, multiZgca],
  });
  const model = buildProjectFirstGroups(hostNodes, logicalProjects);
  assert.equal(model.topLevel.length, 2);
  const flattened = model.topLevel.find((item) => item.kind === 'workspace' && item.projectId === 'proj-3dprint');
  const grouped = model.topLevel.find((item) => item.kind === 'project' && item.group.projectId === 'proj-sovrel');
  assert.ok(flattened, 'single-workspace project must flatten to topLevel workspace');
  assert.ok(grouped, 'multi-workspace project must stay grouped');

  const treeHtml = renderToStaticMarkup(
    createElement(PaseoHostTree, {
      hostNodes,
      logicalProjects,
      sidebarGrouping: 'by-project',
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
  assert.doesNotMatch(treeHtml, /data-project-group="proj-3dprint"/);
  assert.match(treeHtml, /data-flattened-project="proj-3dprint"/);
  assert.match(treeHtml, /data-project-group="proj-sovrel"/);
  assert.match(treeHtml, /data-host-badge="zgca"/);
  assert.match(treeHtml, /data-host-status="auth_required"/);

  // Verify WCAG AA >= 4.5:1 contrast for HostBadge (--accent-text on --accent-surface) across all 8 skins in dark & light
  const themeCss = fs.readFileSync(path.join(stylesDir, 'theme.css'), 'utf8');
  const skinsCss = fs.readFileSync(path.join(stylesDir, 'skins.css'), 'utf8');
  const extractToken = (block: string, token: string) =>
    block.match(new RegExp(`${token}:\\s*(#[0-9a-f]{6})`, 'i'))?.[1] ?? '';

  const darkDefault = themeCss.match(/:root\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';
  const lightDefault = themeCss.match(/:root\[data-theme="light"\]\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';
  const skinIds = [
    'obsidian-slate',
    'graphite-mono',
    'warm-paper',
    'nordic-frost',
    'emerald-forest',
    'rose-pine',
    'tokyo-night',
  ];

  const blocks: Array<{ name: string; block: string }> = [
    { name: 'sovrel-cyan dark', block: darkDefault },
    { name: 'sovrel-cyan light', block: lightDefault },
  ];
  for (const skin of skinIds) {
    const darkBlock = skinsCss.match(new RegExp(`:root\\[data-skin="${skin}"\\]\\s*\\{([\\s\\S]*?)\\n\\}`))?.[1] ?? '';
    const lightBlock = skinsCss.match(new RegExp(`:root\\[data-theme="light"\\]\\[data-skin="${skin}"\\]\\s*\\{([\\s\\S]*?)\\n\\}`))?.[1] ?? '';
    blocks.push({ name: `${skin} dark`, block: darkBlock });
    blocks.push({ name: `${skin} light`, block: lightBlock });
  }
  assert.equal(blocks.length, 16, 'must check all 8 skins in dark and light');
  for (const { name, block } of blocks) {
    const fg = extractToken(block, '--accent-text');
    const bg = extractToken(block, '--accent-surface');
    assert.ok(fg && bg, `missing tokens for ${name}`);
    const ratio = contrastRatio(fg, bg);
    assert.ok(ratio >= 4.5, `${name} HostBadge contrast ${ratio.toFixed(2)}:1 < 4.5:1`);
  }
});

test('Issue 608 #14: Windows drive-letter case and slash variations deduplicate strictly across managed, session, and picker sources', () => {
  assert.equal(normalizeWorkspacePath('C:\\Projects\\Foo'), 'c:/projects/foo');
  assert.equal(normalizeWorkspacePath('c:/Projects/Foo/'), 'c:/projects/foo');
  assert.equal(normalizeWorkspacePath('C:\\Projects\\\\Foo\\\\'), 'c:/projects/foo');
  assert.equal(canonicalWorkspacePath('C:\\'), canonicalWorkspacePath('c:/'));
  assert.equal(normalizeWorkspacePath('\\\\Server\\Share\\App\\'), '//server/share/app');
  assert.equal(normalizeWorkspacePath('//SERVER/share/app'), '//server/share/app');
  assert.notEqual(normalizeWorkspacePath('/srv/App'), normalizeWorkspacePath('/srv/app'));

  const win = makeHost('win', 'win', 'local', 'online');
  const dupA = makeWorkspace('ws-a', 'win', 'C:\\Projects\\Foo', { projectId: 'proj-foo' });
  const dupB = makeWorkspace('ws-b', 'win', 'c:/Projects/Foo/', {
    projectId: null,
    verification: {
      id: 'm1',
      hostId: 'win',
      workspaceId: 'ws-b',
      localRoot: 'C:\\Projects\\Foo',
      hostRoot: 'C:\\Projects\\Foo',
      state: 'verified',
      platform: 'win32',
      caseSensitivity: 'insensitive',
      homePath: null,
      verifiedAt: 1,
      errorCode: null,
      error: null,
    },
  });
  const projects: LogicalProject[] = [{ id: 'proj-foo', name: 'Foo', workspaces: [dupA] }];

  const merged = mergeManagedWorkspaces(projects, [dupB]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0]?.id, 'ws-b');
  assert.equal(merged[0]?.projectId, 'proj-foo');

  const sessions = new Map<string, SessionSummary[]>([
    [
      'win',
      [
        makeSession('win', 's1', 'Upper', 'C:\\Projects\\Foo', 100),
        makeSession('win', 's2', 'Lower slash', 'c:/Projects/Foo/', 200),
        makeSession('win', 's3', 'Unmanaged A', 'C:\\Temp\\Scratch\\', 50),
        makeSession('win', 's4', 'Unmanaged B', 'c:/temp/scratch', 60),
      ],
    ],
  ]);

  const hostNodes = groupHostWorkspaces([win], sessions, new Map(), projects, {
    workspaces: [dupA, dupB],
  });
  assert.equal(hostNodes[0]?.workspaces.length, 1);
  assert.equal(hostNodes[0]?.workspaces[0]?.sessions.length, 2);
  assert.equal(hostNodes[0]?.unmanaged.length, 1);
  assert.equal(hostNodes[0]?.unmanaged[0]?.sessions.length, 2);

  // ProjectFirstGroups deduplicates even if given duplicate raw nodes
  const pf = buildProjectFirstGroups(hostNodes, projects);
  assert.equal(pf.topLevel.length, 1);
  assert.equal(pf.unmanaged.length, 1);

  // NewSessionScope & DraftSessionView pickers deduplicate Windows paths
  const scope = newSessionScope(projects, null, [win], [dupA, dupB]);
  assert.equal(scope.workspaces.length, 1);
  assert.equal(dedupeWorkspaces([dupA, dupB]).length, 1);

  const draftHtml = renderToStaticMarkup(
    createElement(DraftSessionView, {
      draft: {
        id: 'd1',
        hostId: 'win',
        workspaceId: 'ws-b',
        cwd: 'C:\\Projects\\Foo',
        workspaceKey: 'win::c:/projects/foo',
        provider: 'codex',
        model: '',
        effort: '',
        permission: 'default',
        initialText: '',
        lockWorkspace: false,
        sourceLabel: null,
      },
      hosts: [win],
      workspaces: [dupA, dupB],
      onChangeDraft: () => {},
      onSessionCreated: () => {},
    }),
  );
  assert.equal((draftHtml.match(/<option[^>]*value="ws-/g) ?? []).length, 1);
  assert.match(draftHtml, /value="ws-b"/);
  assert.doesNotMatch(draftHtml, /value="ws-a"/);
});

test('Issue 608 #15: Unified HostStatusDot renders next to every host name across sidebar, badges, and pickers', () => {
  setLocale('en-US');
  for (const [raw, expected] of [
    ['online', 'online'],
    ['offline', 'offline'],
    ['auth-required', 'auth_required'],
    ['unknown', 'unknown'],
  ] as const) {
    const dotHtml = renderToStaticMarkup(
      createElement(HostStatusDot, { status: raw, hostName: 'zgca' }),
    );
    assert.match(dotHtml, new RegExp(`data-host-status="${expected}"`));
    assert.match(dotHtml, /aria-label="zgca: /);
  }

  const zgca = makeHost('zgca', 'zgca', 'ssh', 'offline');
  const badgeHtml = renderToStaticMarkup(createElement(HostBadge, { host: zgca }));
  assert.match(badgeHtml, /data-host-badge="zgca"/);
  assert.match(badgeHtml, /data-testid="host-status-dot"/);
  assert.match(badgeHtml, /data-host-status="offline"/);

  const railHtml = renderToStaticMarkup(
    createElement(Rail, {
      user: { id: 'u1', username: 'dev', role: 'admin' },
      hosts: [zgca],
      sessionsByHost: new Map(),
      loadingSessions: false,
      projectsByHost: new Map(),
      logicalProjects: [],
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
  assert.ok((railHtml.match(/data-testid="host-status-dot"/g) ?? []).length >= 2);

  const dialogHtml = renderToStaticMarkup(
    createElement(NewSessionDialog, {
      hosts: [zgca],
      projects: [],
      initialHostId: zgca.id,
      initialProvider: 'codex',
      initialCwd: '/srv/app',
      onClose: () => {},
      onCreated: () => {},
    }),
  );
  assert.match(dialogHtml, /class="host-select-with-dot"/);
  assert.match(dialogHtml, /data-testid="host-status-dot"/);
});

test('Issue 608 #16: WorkspaceOnlyRail renders per-workspace collapse chevron and global collapse/expand all controls backed by localStorage', () => {
  makeStorageBridge();
  setLocale('zh-CN');
  const win = makeHost('win', 'win', 'local', 'online');
  const cwd = 'C:\\Projects\\Sovrel';
  const ws = makeWorkspace('ws-1', 'win', cwd, { projectId: 'proj-1' });
  const projects: LogicalProject[] = [{ id: 'proj-1', name: 'Sovrel', workspaces: [ws] }];
  const taskWorkspaces: TaskWorkspace[] = [
    {
      id: 'tw-1',
      userId: 'u1',
      hostId: 'win',
      projectCwd: cwd,
      title: 'Subtask Alpha',
      branchName: null,
      worktreePath: null,
      tags: [],
      archived: false,
      pinned: false,
      createdAt: 1,
      updatedAt: 2,
      sessions: [],
    },
  ];

  const renderRail = () =>
    renderToStaticMarkup(
      createElement(WorkspaceOnlyRail, {
        hosts: [win],
        sessionsByHost: new Map(),
        projectsByHost: new Map(),
        logicalProjects: projects,
        workspaces: [ws],
        taskWorkspaces,
        loadingSessions: false,
        hostFilter: 'all',
        selectedWorkspaceKey: null,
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

  // Default expanded: shows chevron toggle, collapse/expand all buttons, and child TaskWorkspaceList
  const expandedHtml = renderRail();
  assert.match(expandedHtml, /data-testid="ws-rail-collapse-all"/);
  assert.match(expandedHtml, /data-testid="ws-rail-expand-all"/);
  assert.match(expandedHtml, /data-ws-card-toggle="win::c:\/projects\/sovrel"/);
  assert.match(expandedHtml, /aria-expanded="true"[^>]*data-ws-card-toggle="win::c:\/projects\/sovrel"/);
  assert.match(expandedHtml, /Subtask Alpha/);

  // Persisted collapsed state hides TaskWorkspaceList and flips aria-expanded to false
  saveCollapsedSet(COLLAPSED_WS_CARDS_KEY, new Set(['win::c:/projects/sovrel']));
  const collapsedHtml = renderRail();
  assert.match(collapsedHtml, /aria-expanded="false"[^>]*data-ws-card-toggle="win::c:\/projects\/sovrel"/);
  assert.doesNotMatch(collapsedHtml, /Subtask Alpha/);

  // Clean up persisted state
  saveCollapsedSet(COLLAPSED_WS_CARDS_KEY, new Set());
});

test('Issue 608 #14 regression: mergeManagedWorkspaces preserves fresher same-ID server truth while preferring verified on distinct-ID collisions', () => {
  const staleVerified = makeWorkspace('ws-same', 'win', 'C:\\Projects\\Live', {
    projectId: 'proj-live',
    pinned: false,
    archived: false,
    verification: {
      id: 'map-1',
      hostId: 'win',
      workspaceId: 'ws-same',
      localRoot: 'C:\\Projects\\Live',
      hostRoot: 'C:\\Projects\\Live',
      state: 'verified',
      platform: 'win32',
      caseSensitivity: 'insensitive',
      homePath: null,
      verifiedAt: 100,
      errorCode: null,
      error: null,
    },
  });
  const freshFailed = makeWorkspace('ws-same', 'win', 'c:/Projects/Live/', {
    projectId: null,
    pinned: true,
    archived: true,
    archivedAt: 999,
    verification: {
      id: 'map-1',
      hostId: 'win',
      workspaceId: 'ws-same',
      localRoot: null,
      hostRoot: null,
      state: 'failed',
      platform: 'win32',
      caseSensitivity: 'insensitive',
      homePath: null,
      verifiedAt: null,
      errorCode: 'path_unverified',
      error: 'missing',
    },
  });

  const projects: LogicalProject[] = [
    { id: 'proj-live', name: 'Live', workspaces: [staleVerified] },
  ];

  // Same-ID fresher record from workspaces MUST overwrite stale verified snapshot and lifecycle flags
  const mergedSameId = mergeManagedWorkspaces(projects, [freshFailed]);
  assert.equal(mergedSameId.length, 1);
  assert.equal(mergedSameId[0]?.id, 'ws-same');
  assert.equal(mergedSameId[0]?.projectId, 'proj-live');
  assert.equal(mergedSameId[0]?.verification?.state, 'failed');
  assert.equal(mergedSameId[0]?.pinned, true);
  assert.equal(mergedSameId[0]?.archived, true);
  assert.equal(mergedSameId[0]?.archivedAt, 999);

  // Distinct-ID collision on same (hostId, canonicalWorkspacePath) still prefers verified row
  const distinctUnverified = makeWorkspace('ws-other', 'win', 'c:/projects/live/', {
    projectId: null,
    verification: null,
  });
  const mergedDistinct = mergeManagedWorkspaces(projects, [distinctUnverified]);
  assert.equal(mergedDistinct.length, 1);
  assert.equal(mergedDistinct[0]?.id, 'ws-same');
  assert.equal(mergedDistinct[0]?.verification?.state, 'verified');
  assert.equal(mergedDistinct[0]?.projectId, 'proj-live');
});
