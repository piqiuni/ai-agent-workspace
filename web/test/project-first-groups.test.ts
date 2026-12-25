import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Host, LogicalProject, Workspace } from '../src/lib/api';
import { configureDesktopBridge, createBrowserDesktopBridge } from '../src/lib/desktop';
import { groupHostWorkspaces } from '../src/lib/projectGroups';
import { buildProjectFirstGroups } from '../src/lib/projectFirstGroups';
import {
  DEFAULT_APPEARANCE_STUDIO_PREFS,
  applyAppearanceStudioPrefs,
  loadAppearanceStudioPrefs,
  resetAppearanceStudioPrefs,
  setAppearanceStudioPrefs,
} from '../src/lib/uiAppearancePrefs';
import { setLocale } from '../src/i18n/store';
import '../src/i18n/settingsCatalogs';
import { loadCss } from './cssStyles';

Object.assign(globalThis, { React });
setLocale('en-US');

const { PaseoHostTree } = await import('../src/components/rail/PaseoHostTree');
const { WorkspaceOnlyRail } = await import('../src/views/workspace/WorkspaceOnlyRail');
const { AppearanceLayoutCard } = await import('../src/views/settings/AppearanceLayoutCard');

const testDir = path.dirname(fileURLToPath(import.meta.url));
const stylesDir = path.resolve(testDir, '../src/styles');

function makeHost(id: string, name: string, kind: Host['kind'] = 'ssh'): Host {
  return {
    id,
    name,
    kind,
    status: 'online',
    enabled: true,
    lastSeenAt: 1,
    error: null,
    serverVersion: '1',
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

test('buildProjectFirstGroups merges multi-host logical projects, pins standalone first, excludes archived, and collects unmanaged', () => {
  const win = makeHost('win', 'win', 'local');
  const zgca = makeHost('zgca', 'zgca', 'ssh');
  const sharedWin = makeWorkspace('ws-win', 'win', 'C:\\Projects\\Sovrel', {
    projectId: 'proj-sovrel',
  });
  const sharedZgca = makeWorkspace('ws-zgca', 'zgca', '/srv/Sovrel', {
    projectId: 'proj-sovrel',
  });
  const soloOld = makeWorkspace('ws-solo-old', 'win', 'C:\\Scratch\\Old', {
    projectId: null,
  });
  const soloPinned = makeWorkspace('ws-solo-pin', 'zgca', '/tmp/pinned', {
    projectId: null,
    pinned: true,
  });
  const archivedWs = makeWorkspace('ws-arch', 'win', 'C:\\Old\\Arch', {
    projectId: 'proj-sovrel',
    archived: true,
  });

  const logicalProjects: LogicalProject[] = [
    {
      id: 'proj-sovrel',
      name: 'Sovrel',
      workspaces: [sharedWin, sharedZgca, archivedWs],
    },
  ];

  const sessionsByHost = new Map([
    [
      'win',
      [
        {
          id: 's-win',
          hostId: 'win',
          title: 'Win session',
          cwd: 'C:\\Projects\\Sovrel',
          nativeProjectId: null,
          projectId: null,
          source: null,
          updatedAt: 200,
          createdAt: 1,
          status: 'running' as const,
          model: null,
          reasoningEffort: null,
          preview: null,
          liveOwner: null,
          ownership: null,
        },
        {
          id: 's-unmanaged-win',
          hostId: 'win',
          title: 'Loose win dir',
          cwd: 'C:\\Loose\\Notes',
          nativeProjectId: null,
          projectId: null,
          source: null,
          updatedAt: 50,
          createdAt: 1,
          status: 'idle' as const,
          model: null,
          reasoningEffort: null,
          preview: null,
          liveOwner: null,
          ownership: null,
        },
      ],
    ],
    [
      'zgca',
      [
        {
          id: 's-zgca',
          hostId: 'zgca',
          title: 'ZGCA session',
          cwd: '/srv/Sovrel',
          nativeProjectId: null,
          projectId: null,
          source: null,
          updatedAt: 500,
          createdAt: 1,
          status: 'idle' as const,
          model: null,
          reasoningEffort: null,
          preview: null,
          liveOwner: null,
          ownership: null,
          waitingCount: 2,
          heartbeatActive: true,
        },
        {
          id: 's-unmanaged-zgca',
          hostId: 'zgca',
          title: 'Loose zgca dir',
          cwd: '/opt/extra',
          nativeProjectId: null,
          projectId: null,
          source: null,
          updatedAt: 150,
          createdAt: 1,
          status: 'idle' as const,
          model: null,
          reasoningEffort: null,
          preview: null,
          liveOwner: null,
          ownership: null,
        },
      ],
    ],
  ]);

  const hostNodes = groupHostWorkspaces([win, zgca], sessionsByHost, new Map(), logicalProjects, {
    workspaces: [sharedWin, sharedZgca, soloOld, soloPinned, archivedWs],
  });

  const model = buildProjectFirstGroups(hostNodes, logicalProjects);
  assert.equal(model.projects.length, 1);
  assert.equal(model.projects[0]?.projectId, 'proj-sovrel');
  assert.equal(model.projects[0]?.name, 'Sovrel');
  assert.deepEqual(
    model.projects[0]?.workspaces.map((entry) => entry.host.id),
    ['zgca', 'win'],
  );
  assert.deepEqual(
    model.projects[0]?.hosts.map((entry) => entry.id),
    ['zgca', 'win'],
  );
  assert.equal(model.projects[0]?.status.sessionCount, 2);
  assert.equal(model.projects[0]?.status.runningCount, 1);
  assert.equal(model.projects[0]?.status.waitingCount, 2);
  assert.equal(model.projects[0]?.status.heartbeatActive, true);
  assert.equal(model.projects[0]?.latestUpdatedAt, 500);

  assert.deepEqual(
    model.standalone.map((entry) => entry.node.workspaceId),
    ['ws-solo-pin', 'ws-solo-old'],
  );
  assert.deepEqual(
    model.unmanaged.map((entry) => entry.host.id),
    ['zgca', 'win'],
  );

  // Fallback name resolution when logicalProjects array is omitted
  const fallbackModel = buildProjectFirstGroups(hostNodes);
  assert.equal(fallbackModel.projects[0]?.name, 'Sovrel');
});

test('sidebarGrouping persists under sovrel.ui.sidebarGrouping and renders segmented controls in both locales', () => {
  const prevWindow = (globalThis as Record<string, unknown>).window;
  const prevDocument = (globalThis as Record<string, unknown>).document;
  const store = new Map<string, string>();
  const dataset: Record<string, string | undefined> = {};

  (globalThis as Record<string, unknown>).window = {
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
      removeItem: (k: string) => store.delete(k),
    },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    dispatchEvent: () => true,
  };
  (globalThis as Record<string, unknown>).document = {
    querySelector: () => null,
    documentElement: {
      dataset,
      style: { setProperty: () => {} },
    },
  };
  configureDesktopBridge(createBrowserDesktopBridge());

  try {
    assert.equal(DEFAULT_APPEARANCE_STUDIO_PREFS.sidebarGrouping, 'by-host');
    assert.equal(loadAppearanceStudioPrefs().sidebarGrouping, 'by-host');

    setAppearanceStudioPrefs({ sidebarGrouping: 'by-project' });
    assert.equal(store.get('sovrel.ui.sidebarGrouping'), 'by-project');
    assert.equal(dataset.sidebarGrouping, 'by-project');
    assert.equal(loadAppearanceStudioPrefs().sidebarGrouping, 'by-project');

    store.set('sovrel.ui.sidebarGrouping', 'invalid-value');
    assert.equal(loadAppearanceStudioPrefs().sidebarGrouping, 'by-host');

    resetAppearanceStudioPrefs();
    assert.equal(store.get('sovrel.ui.sidebarGrouping'), 'by-host');
    assert.equal(dataset.sidebarGrouping, 'by-host');

    setLocale('zh-CN');
    const zhHtml = renderToStaticMarkup(createElement(AppearanceLayoutCard));
    assert.match(zhHtml, /data-testid="settings-sidebar-grouping"/);
    assert.match(zhHtml, /data-sidebar-grouping-option="by-host"[^>]*>按机器</);
    assert.match(zhHtml, /data-sidebar-grouping-option="by-project"[^>]*>按项目</);

    setLocale('en-US');
    const enHtml = renderToStaticMarkup(createElement(AppearanceLayoutCard));
    assert.match(enHtml, /data-sidebar-grouping-option="by-host"[^>]*>By host</);
    assert.match(enHtml, /data-sidebar-grouping-option="by-project"[^>]*>By project</);
  } finally {
    if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window;
    else (globalThis as Record<string, unknown>).window = prevWindow;
    if (prevDocument === undefined) delete (globalThis as Record<string, unknown>).document;
    else (globalThis as Record<string, unknown>).document = prevDocument;
    configureDesktopBridge(createBrowserDesktopBridge());
    applyAppearanceStudioPrefs(DEFAULT_APPEARANCE_STUDIO_PREFS);
  }
});

test('PaseoHostTree and WorkspaceOnlyRail render merged projects with inline host badges in by-project mode', () => {
  const win = makeHost('win', 'win', 'local');
  const zgca = makeHost('zgca', 'zgca', 'ssh');
  const wsWin = makeWorkspace('ws-win', 'win', 'C:\\Projects\\App', { projectId: 'proj-app' });
  const wsZgca = makeWorkspace('ws-zgca', 'zgca', '/srv/App', { projectId: 'proj-app' });
  const logicalProjects: LogicalProject[] = [
    { id: 'proj-app', name: 'App', workspaces: [wsWin, wsZgca] },
  ];
  const hostNodes = groupHostWorkspaces([win, zgca], new Map(), new Map(), logicalProjects, {
    workspaces: [wsWin, wsZgca],
  });

  const treeByProject = renderToStaticMarkup(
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
  assert.match(treeByProject, /data-sidebar-grouping="by-project"/);
  assert.equal((treeByProject.match(/data-project-group="proj-app"/g) ?? []).length, 1);
  assert.match(treeByProject, /data-workspace-host-badge="win"/);
  assert.match(treeByProject, /data-workspace-host-badge="zgca"/);

  const railByHost = renderToStaticMarkup(
    createElement(WorkspaceOnlyRail, {
      hosts: [win, zgca],
      sessionsByHost: new Map(),
      projectsByHost: new Map(),
      logicalProjects,
      workspaces: [wsWin, wsZgca],
      loadingSessions: false,
      hostFilter: 'all',
      selectedWorkspaceKey: null,
      unread: new Set(),
      indexWarning: null,
      sidebarGrouping: 'by-host',
      onHostFilter: () => {},
      onRetrySessions: () => {},
      onSelectWorkspace: () => {},
      onNewSessionForWorkspace: () => {},
      onImportProjects: () => {},
      onAddHost: () => {},
      onOpenSettings: () => {},
    }),
  );
  assert.match(railByHost, /data-sidebar-grouping="by-host"/);
  assert.doesNotMatch(railByHost, /data-workspace-host-badge=/);

  const railByProject = renderToStaticMarkup(
    createElement(WorkspaceOnlyRail, {
      hosts: [win, zgca],
      sessionsByHost: new Map(),
      projectsByHost: new Map(),
      logicalProjects,
      workspaces: [wsWin, wsZgca],
      loadingSessions: false,
      hostFilter: 'all',
      selectedWorkspaceKey: null,
      unread: new Set(),
      indexWarning: null,
      sidebarGrouping: 'by-project',
      onHostFilter: () => {},
      onRetrySessions: () => {},
      onSelectWorkspace: () => {},
      onNewSessionForWorkspace: () => {},
      onImportProjects: () => {},
      onAddHost: () => {},
      onOpenSettings: () => {},
    }),
  );
  assert.match(railByProject, /data-sidebar-grouping="by-project"/);
  assert.equal((railByProject.match(/data-project-group="proj-app"/g) ?? []).length, 1);
  assert.match(railByProject, /data-workspace-host-badge="win"/);
  assert.match(railByProject, /data-workspace-host-badge="zgca"/);
});

test('82-sidebar-grouping.css obeys CSS token hygiene', () => {
  const raw = loadCss('components/82-sidebar-grouping.css').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.doesNotMatch(raw, /#[0-9a-fA-F]{3,8}\b/, 'no hex literals');
  assert.doesNotMatch(raw, /\b(?:rgb|rgba|hsl|hsla)\s*\(/i, 'no rgb/hsl literals');
  assert.doesNotMatch(raw, /backdrop-filter\s*:\s*blur\(/i, 'no backdrop-filter blur');
  assert.doesNotMatch(
    raw,
    /transition\s*:[^;]*(?:background|color|border-color)/i,
    'no static color transitions',
  );

  const themeRaw = fs.readFileSync(path.join(stylesDir, 'theme.css'), 'utf8');
  const definedVars = new Set(Array.from(themeRaw.matchAll(/(--[a-z0-9-]+)\s*:/gi), (m) => m[1]));
  const usedVars = Array.from(raw.matchAll(/var\(\s*(--[a-z0-9-]+)/gi), (m) => m[1]);
  assert.deepEqual(
    usedVars.filter((v) => !definedVars.has(v)),
    [],
    'all vars in 82-sidebar-grouping.css must exist in theme.css',
  );

  // Guard specificity overrides against 04-rail-tree.css so rows stay single-line inside .rail
  assert.match(raw, /\.rail \.paseo-workspace__main[\s\S]*?flex-wrap:\s*nowrap/);
  assert.match(raw, /\.rail \.paseo-workspace__main[\s\S]*?min-height:\s*28px/);
  assert.match(raw, /\.rail \.paseo-workspace__copy[\s\S]*?display:\s*flex/);
  assert.match(raw, /\.rail \.paseo-workspace__badges[\s\S]*?flex-wrap:\s*nowrap/);
  assert.match(raw, /@media\s*\(hover:\s*none\),\s*\(pointer:\s*coarse\)[\s\S]*?\.rail \.rail-list \.paseo-workspace__main[\s\S]*?min-height:\s*44px/);
  assert.match(raw, /\.paseo-workspace__actions[\s\S]*?pointer-events:\s*none/);
  assert.match(raw, /\.paseo-workspace:hover \.paseo-workspace__actions[\s\S]*?pointer-events:\s*auto/);
  assert.match(raw, /\.paseo-workspace\.is-selected:hover \.paseo-workspace__actions[\s\S]*?background:\s*var\(--surface-selected-hover\)/);
});
