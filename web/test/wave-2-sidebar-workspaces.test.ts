import assert from 'node:assert/strict';
import test from 'node:test';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

Object.assign(globalThis, { React });

import { setLocale } from '../src/i18n/store';
import { matchContextMenuShortcut } from '../src/lib/contextMenu';
import { resolveWorkspaceKeyboardAction } from '../src/lib/workspaceRailShortcuts';
import {
  formatWorkspacePathHint,
  WorkspaceRailCard,
} from '../src/views/workspace/WorkspaceRailCard';

test('formatWorkspacePathHint preserves path tail and avoids double ellipsis', () => {
  assert.equal(formatWorkspacePathHint('/home/alice/code/app'), '~/code/app');
  const longPath = '/home/alice/very/deep/nested/workspace/interactive-platform';
  const hint = formatWorkspacePathHint(longPath, 34);
  assert.ok(hint.endsWith('interactive-platform'), `expected tail preserved, got: ${hint}`);
  assert.equal(hint.includes('…/'), true);
  assert.equal((hint.match(/…/g) ?? []).length, 1);
  assert.ok(hint.length <= 34);
});

test('matchContextMenuShortcut and resolveWorkspaceKeyboardAction handle folder shortcuts safely', () => {
  assert.equal(
    matchContextMenuShortcut(
      { key: 'c', ctrlKey: true, metaKey: false, altKey: false, shiftKey: true },
      'Ctrl+Shift+C',
    ),
    true,
  );
  assert.equal(
    matchContextMenuShortcut(
      { key: 't', ctrlKey: false, metaKey: false, altKey: false, shiftKey: false },
      'T',
    ),
    true,
  );
  assert.equal(
    resolveWorkspaceKeyboardAction({
      key: 'Delete',
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      shiftKey: false,
    }),
    'toggle-archive',
  );
  assert.equal(
    resolveWorkspaceKeyboardAction({
      key: 'p',
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      shiftKey: false,
    }),
    'toggle-pin',
  );
});

test('WorkspaceRailCard expands remote SSH session-only workspaces and uses 标签页 copy', () => {
  setLocale('zh-CN');
  const ws = {
    workspaceKey: 'h-zgca::/data/interactive-platform',
    workspaceId: 'ws-zgca-1',
    hostId: 'h-zgca',
    name: 'interactive-platform',
    cwd: '/data/projects/team/interactive-platform',
    branch: 'main',
    logicalProjectId: null,
    kind: 'checkout' as const,
    pinned: false,
    archived: false,
    sessions: [
      {
        id: 'sess-1',
        title: 'Train eval run',
        cwd: '/data/projects/team/interactive-platform',
        nativeProjectId: null,
        projectId: null,
        source: null,
        updatedAt: Date.now() - 30_000,
        createdAt: Date.now() - 60_000,
        status: 'running' as const,
        model: null,
        reasoningEffort: null,
        preview: null,
        liveOwner: null,
        ownership: 'unknown' as const,
        rolloutPath: null,
        provider: 'codex' as const,
      },
    ],
    status: {
      sessionCount: 1,
      runningCount: 1,
      approvalCount: 0,
      unreadCount: 0,
    },
  };

  const html = renderToStaticMarkup(
    createElement(WorkspaceRailCard, {
      ws,
      unmanaged: false,
      host: {
        id: 'h-zgca',
        name: 'zgca',
        kind: 'ssh',
        baseUrl: null,
        sshTarget: 'user@zgca.test',
        status: 'online',
        hostReachable: true,
        enabled: true,
      },
      showHostBadge: true,
      selected: false,
      selectedWorkspaceKey: null,
      openTabCounts: new Map([[ws.workspaceKey, 2]]),
      childTasks: [],
      collapsed: false,
      onToggleCollapse: () => {},
      onSelectWorkspace: () => {},
      onNewSessionForWorkspace: () => {},
    }),
  );

  assert.match(html, /data-ws-card-toggle="h-zgca::\/data\/interactive-platform"/);
  assert.match(html, /data-ws-card-sessions="h-zgca::\/data\/interactive-platform"/);
  assert.match(html, /Train eval run/);
  assert.doesNotMatch(html, /2 标签页/);
});
