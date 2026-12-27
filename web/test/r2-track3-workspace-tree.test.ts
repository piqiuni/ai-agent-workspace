import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Host, SessionSummary, TaskWorkspace } from '../src/lib/api';
import type { PaseoWorkspaceNode } from '../src/lib/projectGroups';
import {
  emptyWorkspaceModeStore,
  selectWorkspaceInMode,
} from '../src/lib/workspaceModeTabs';
import { taskWorkspaceKeyFor } from '../src/lib/workspaceContextMenu';
import { workspaceKeyFor } from '../src/lib/workspaceTabs';
import { setLocale } from '../src/i18n/store';

setLocale('zh-CN');
Object.assign(globalThis, { React });

const { WorkspaceRailCard } = await import('../src/views/workspace/WorkspaceRailCard');
const { TaskWorkspaceList } = await import('../src/views/workspace/TaskWorkspaceList');

const here = path.dirname(fileURLToPath(import.meta.url));
const stylesDir = path.resolve(here, '../src/styles/components');

function makeHost(id: string, name: string, kind: Host['kind'] = 'ssh'): Host {
  return {
    id,
    name,
    kind,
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
    provider: 'codex',
    archived: false,
    ...extra,
  } as SessionSummary;
}

function makeWsNode(
  hostId: string,
  name: string,
  cwd: string,
  sessions: SessionSummary[],
): PaseoWorkspaceNode {
  return {
    workspaceKey: workspaceKeyFor(hostId, cwd),
    hostId,
    cwd,
    name,
    workspaceId: `ws-${name}`,
    logicalProjectId: 'proj-1',
    kind: 'checkout',
    branch: 'main',
    managed: true,
    sessions,
    status: {
      runningCount: 0,
      waitingCount: 0,
      approvalCount: 0,
      unreadCount: 0,
      sessionCount: sessions.length,
      heartbeatActive: false,
      latestUpdatedAt: sessions[0]?.updatedAt ?? 0,
    },
  };
}

test('WorkspaceRailCard removes 标签页 badge, shows subtask count or deduplicated active session count, and aligns empty folders with spacer', () => {
  setLocale('zh-CN');
  const host = makeHost('h-zgca', 'ZGCA', 'ssh');

  // 1) Empty folder ("德伦的笔记本") renders chevron spacer for vertical alignment
  const emptyNode = makeWsNode(host.id, '德伦的笔记本', '/home/zgca/delun-notes', []);
  const emptyHtml = renderToStaticMarkup(
    createElement(WorkspaceRailCard, {
      ws: emptyNode,
      unmanaged: false,
      host,
      selected: false,
      selectedWorkspaceKey: null,
      openTabCounts: new Map([[emptyNode.workspaceKey, 4]]),
      childTasks: [],
      collapsed: true,
      onToggleCollapse: () => {},
      onSelectWorkspace: () => {},
      onNewSessionForWorkspace: () => {},
    }),
  );
  assert.match(emptyHtml, /ws-rail-card__chevron--spacer/);
  assert.doesNotMatch(emptyHtml, /标签页/);
  assert.doesNotMatch(emptyHtml, /0 个会话/);

  // 2) Workspace with duplicate + archived sessions counts deduplicated active sessions only
  const dedupNode = makeWsNode(host.id, 'AI创作', '/home/zgca/ai-studio', [
    makeSession(host.id, 's-1', '会话一', '/home/zgca/ai-studio'),
    makeSession(host.id, 's-1', '会话一重复', '/home/zgca/ai-studio'),
    makeSession(host.id, 's-2', '会话二', '/home/zgca/ai-studio'),
    makeSession(host.id, 's-arch', '已归档会话', '/home/zgca/ai-studio', { archived: true }),
  ]);
  const dedupHtml = renderToStaticMarkup(
    createElement(WorkspaceRailCard, {
      ws: dedupNode,
      unmanaged: false,
      host,
      selected: false,
      selectedWorkspaceKey: null,
      openTabCounts: new Map([[dedupNode.workspaceKey, 3]]),
      childTasks: [],
      collapsed: true,
      onToggleCollapse: () => {},
      onSelectWorkspace: () => {},
      onNewSessionForWorkspace: () => {},
    }),
  );
  assert.doesNotMatch(dedupHtml, /标签页/);
  assert.match(dedupHtml, /2 个会话/);
  assert.doesNotMatch(dedupHtml, /ws-rail-card__chevron--spacer/);

  // 3) Workspace with childTasks shows "{count} 个子任务" and never "{count} 标签页"
  const childTask: TaskWorkspace = {
    id: 'paseo:h-zgca:tw-1',
    userId: 'u1',
    hostId: host.id,
    projectCwd: '/home/zgca/ai-studio',
    title: '远程子任务',
    branchName: null,
    worktreePath: null,
    tags: [],
    archived: false,
    pinned: false,
    createdAt: 1000,
    updatedAt: 2000,
    sessions: [
      { workspaceId: 'paseo:h-zgca:tw-1', hostId: host.id, sessionId: 's-1', provider: 'codex', sortOrder: 0, addedAt: 1000 },
      { workspaceId: 'paseo:h-zgca:tw-1', hostId: host.id, sessionId: 's-1', provider: 'codex', sortOrder: 1, addedAt: 1001 },
      { workspaceId: 'paseo:h-zgca:tw-1', hostId: host.id, sessionId: 's-2', provider: 'codex', sortOrder: 2, addedAt: 1002 },
    ],
  };
  const twKey = taskWorkspaceKeyFor(host.id, childTask.id);
  const withChildHtml = renderToStaticMarkup(
    createElement(WorkspaceRailCard, {
      ws: dedupNode,
      unmanaged: false,
      host,
      selected: false,
      selectedWorkspaceKey: twKey,
      openTabCounts: new Map([
        [dedupNode.workspaceKey, 2],
        [twKey, 2],
      ]),
      childTasks: [childTask],
      collapsed: false,
      onToggleCollapse: () => {},
      onSelectWorkspace: () => {},
      onNewSessionForWorkspace: () => {},
    }),
  );
  assert.doesNotMatch(withChildHtml, /标签页/);
  assert.match(withChildHtml, /1 个子任务/);
  // TaskWorkspaceList deduplicates bound sessions too
  assert.match(withChildHtml, /2 个会话/);
  // Subtask is highlighted while parent folder stays unselected
  assert.match(withChildHtml, /class="task-ws-item is-selected"/);
  assert.doesNotMatch(withChildHtml, /class="ws-rail-card is-selected"/);

  const taskListHtml = renderToStaticMarkup(
    createElement(TaskWorkspaceList, {
      listKey: dedupNode.workspaceKey,
      items: [childTask],
      selectedWorkspaceKey: twKey,
      openTabCounts: new Map([[twKey, 5]]),
    }),
  );
  assert.doesNotMatch(taskListHtml, /标签页/);
  assert.match(taskListHtml, /2 个会话/);
});

test('selectWorkspaceInMode does not lock visited: true with empty tabs while sessionsLoaded is false', () => {
  const wsKey = workspaceKeyFor('h1', '/srv/project');
  const initial = emptyWorkspaceModeStore();

  const unloaded = selectWorkspaceInMode(initial, wsKey, [], {
    sessionsLoaded: false,
    now: 1000,
  });
  assert.equal(unloaded.activeWorkspaceKey, wsKey);
  assert.equal(unloaded.buckets[wsKey]?.visited, false);
  assert.deepEqual(unloaded.buckets[wsKey]?.tabs, []);

  // Once sessions arrive and sessionsLoaded is true, auto-seeding succeeds
  const seeded = selectWorkspaceInMode(
    unloaded,
    wsKey,
    [{ hostId: 'h1', session: makeSession('h1', 's-1', 'First', '/srv/project') }],
    { sessionsLoaded: true, now: 2000 },
  );
  assert.equal(seeded.buckets[wsKey]?.visited, true);
  assert.deepEqual(
    seeded.buckets[wsKey]?.tabs.map((entry) => entry.sessionId),
    ['s-1'],
  );

  // When sessionsLoaded is true and workspace is genuinely empty, visited locks cleanly
  const emptyLoaded = selectWorkspaceInMode(initial, wsKey, [], {
    sessionsLoaded: true,
    now: 3000,
  });
  assert.equal(emptyLoaded.buckets[wsKey]?.visited, true);
  assert.deepEqual(emptyLoaded.buckets[wsKey]?.tabs, []);
});

test('sidebar CSS keeps 2-line nowrap card layout, spacer alignment, project indent, and zero color literals', () => {
  for (const filename of ['46-workspace-mode.css', '82-sidebar-grouping.css', '89-visual-evolution.css']) {
    const raw = fs.readFileSync(path.join(stylesDir, filename), 'utf8');
    const clean = raw.replace(/\/\*[\s\S]*?\*\//g, '');
    assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(clean), false, `${filename}: no hex literals`);
    assert.equal(/\b(?:rgb|rgba|hsl|hsla)\s*\(/i.test(clean), false, `${filename}: no rgb/hsl literals`);
    assert.equal(/\bbackdrop-filter\s*:/i.test(clean), false, `${filename}: no backdrop-filter`);
  }

  const evo = fs.readFileSync(path.join(stylesDir, '89-visual-evolution.css'), 'utf8');
  assert.match(evo, /\.rail\s+\.ws-rail-card__identity\s*\{[^}]*flex-wrap:\s*nowrap/);
  assert.match(evo, /\.rail\s+\.ws-rail-card__meta\s*\{[^}]*flex-wrap:\s*nowrap/);
  assert.match(evo, /\.rail\s+\.ws-rail-card__path\s*\{[^}]*flex:\s*1\s+1\s+0%/);
  assert.doesNotMatch(evo.slice(evo.indexOf('/* 9. Wave 2')), /\.rail\s+\.ws-rail-card__meta\s*\{[^}]*flex-wrap:\s*wrap/);

  const grouping = fs.readFileSync(path.join(stylesDir, '82-sidebar-grouping.css'), 'utf8');
  assert.doesNotMatch(grouping, /\.paseo-project\s*>\s*\.ws-rail-host__cards\s*\{[^}]*padding-left:\s*10px/);
  assert.match(grouping, /\.ws-rail-card__chevron--spacer\s*\{[^}]*visibility:\s*hidden/);
  assert.match(grouping, /\.ws-rail-card__chevron--spacer\s*\{[^}]*pointer-events:\s*none/);
});
