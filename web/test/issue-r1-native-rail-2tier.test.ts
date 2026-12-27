import assert from 'node:assert/strict';
import test from 'node:test';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '../src/i18n/store';
import { PaseoHostTree } from '../src/components/rail/PaseoHostTree';
import type { Host, SessionSummary, TaskWorkspace } from '../src/lib/api';
import type { PaseoHostNode, PaseoWorkspaceNode } from '../src/lib/projectGroups';

Object.assign(globalThis, { React });
setLocale('en-US');

const host: Host = {
  id: 'h1', name: 'win', kind: 'local', status: 'online',
  lastSeenAt: null, error: null, serverVersion: null,
};

function session(id: string, cwd: string): SessionSummary {
  return {
    id, hostId: 'h1', title: `chat ${id}`, cwd, nativeProjectId: null, projectId: null,
    source: null, updatedAt: Date.now(), createdAt: Date.now(), status: 'idle', model: null,
    reasoningEffort: null, preview: null,
  } as SessionSummary;
}

function node(cwd: string, name: string, managed: boolean, ids: string[]): PaseoWorkspaceNode {
  const sessions = ids.map((id) => session(id, cwd));
  return {
    workspaceKey: `h1:${cwd}`, hostId: 'h1', cwd, name, workspaceId: managed ? `ws-${name}` : null,
    logicalProjectId: null, kind: null, branch: null, managed, sessions,
    status: { runningCount: 0, approvalCount: 0, unreadCount: 0, sessionCount: sessions.length, latestUpdatedAt: 0 },
  };
}

const hostNodes: PaseoHostNode[] = [
  {
    host,
    workspaces: [node('/p/AI', 'AI创作', true, ['s1', 's2'])],
    unmanaged: [node('/p/stm32', 'stm32', false, ['s3']), node('/p/empty', 'empty', false, [])],
    status: { runningCount: 0, approvalCount: 0, unreadCount: 0, sessionCount: 3, latestUpdatedAt: 0 },
  },
];

const task: TaskWorkspace = {
  id: 'tw1', userId: 'u1', hostId: 'h1', projectCwd: '/p/AI', title: 'Sub', branchName: null,
  worktreePath: null, tags: [], archived: false, pinned: false, createdAt: 1, updatedAt: 2, sessions: [],
};

function render(extra: Record<string, unknown>): string {
  return renderToStaticMarkup(
    createElement(PaseoHostTree, {
      hostNodes,
      selectedWorkspaceKey: null,
      collapsedHosts: new Set<string>(),
      expandedUnmanaged: new Set<string>(),
      expandedWorkspaces: new Set(['h1:/p/AI', 'h1:/p/stm32']),
      onToggleHost: () => {},
      onToggleUnmanaged: () => {},
      onSelectWorkspace: () => {},
      onAddWorkspace: () => {},
      onNewSessionForWorkspace: () => {},
      ...extra,
    } as never),
  );
}

const count = (html: string, needle: string) => html.split(needle).length - 1;

test('View 1 two-tier: Host -> Folder -> Sessions, no subtasks, no unmanaged wrapper', () => {
  const html = render({
    taskWorkspaces: [task], showSubtasks: false, flattenUnmanaged: true, hideAddWorkspace: true,
  });
  assert.equal(count(html, 'data-task-workspace-list'), 0);
  assert.equal(count(html, 'paseo-unmanaged'), 0);
  assert.equal(count(html, 'class="paseo-host"'), 1);
  assert.ok(html.includes('data-workspace-key="h1:/p/AI"') && html.includes('data-workspace-key="h1:/p/stm32"'));
  assert.ok(html.includes('AI创作') && html.includes('stm32'));
  assert.ok(!html.includes('h1:/p/empty'), 'empty unmanaged folder is not rendered');
  assert.equal(count(html, 'data-context-type="session"'), 3);
  assert.equal(count(html, 'paseo-host__add'), 0);
});

test('View 2 default keeps TaskWorkspaceList and unmanaged wrapper', () => {
  const html = render({ taskWorkspaces: [task] });
  assert.ok(html.includes('data-task-workspace-list'));
  assert.ok(html.includes('paseo-unmanaged'));
  assert.ok(html.includes('paseo-host__add'));
});

