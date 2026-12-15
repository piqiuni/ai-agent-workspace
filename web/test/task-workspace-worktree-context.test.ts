import assert from 'node:assert/strict';
import test from 'node:test';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { TaskWorkspace } from '../src/lib/api';
import { TaskWorkspaceGitLine } from '../src/views/workspace/TaskWorkspaceWorktree';
import { setLocale } from '../src/i18n/store';

Object.assign(globalThis, { React });
setLocale('en-US');
const workspace: TaskWorkspace = {
  id: 'one', userId: 'owner', hostId: 'local', projectCwd: '/repo', title: 'Task',
  branchName: 'old-branch', worktreePath: '/tree', tags: [], archived: false, pinned: false,
  createdAt: 1, updatedAt: 1, sessions: [],
};
test('shared list/detail context renders current state, path and detached branch without stale metadata', () => {
  for (const state of ['clean', 'dirty', 'unknown', 'unsupported', 'unbound'] as const) {
    const html = renderToStaticMarkup(React.createElement(TaskWorkspaceGitLine, {
      workspace, context: { state, branch: null, path: '/current/tree', changed: null },
    }));
    assert.match(html, new RegExp(`data-git-state="${state}"`));
    assert.match(html, /No branch/);
    assert.match(html, /\/current\/tree/);
    assert.doesNotMatch(html, /old-branch/);
    assert.match(html, /title=/, 'full context is available on hover');
  }
  const html = renderToStaticMarkup(React.createElement(TaskWorkspaceGitLine, {
    workspace: { ...workspace, branchName: null, worktreePath: null },
  }));
  assert.match(html, /data-git-state="unbound"/);
});
