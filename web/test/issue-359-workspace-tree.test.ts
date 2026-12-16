import assert from 'node:assert/strict';
import test from 'node:test';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import type { Host, SessionSummary, Workspace } from '../src/lib/api';
import type { KeyValueStore } from '../src/lib/desktop';
import { groupHostWorkspaces } from '../src/lib/projectGroups';
import { setLocale } from '../src/i18n/store';
import {
  isWorkspaceWarningIgnored,
  loadIgnoredWorkspaceWarnings,
  setWorkspaceWarningIgnored,
  workspaceWarningKey,
} from '../src/lib/workspaceWarningPrefs';

Object.assign(globalThis, { React });
setLocale('en-US');

const { PaseoHostTree } = await import('../src/components/rail/PaseoHostTree');
const { WorkspaceDirectoryPreview } = await import(
  '../src/components/rail/WorkspaceDirectoryPreview'
);
const { SessionOpenNotice } = await import(
  '../src/views/console/SessionOpenNotice'
);
const { shouldAutoExpandWorkspace } = await import(
  '../src/components/rail/useRailReveal'
);

function host(id: string, name: string): Host {
  return {
    id,
    name,
    kind: 'ssh',
    enabled: true,
    status: 'online',
    lastSeenAt: 1,
    error: null,
    serverVersion: null,
  };
}

function session(id: string, cwd: string): SessionSummary {
  return {
    id,
    title: id,
    cwd,
    nativeProjectId: null,
    projectId: null,
    source: null,
    updatedAt: 10,
    createdAt: 1,
    status: 'idle',
    model: null,
    reasoningEffort: null,
    preview: null,
    liveOwner: null,
    ownership: 'unknown',
  };
}

function workspace(
  id: string,
  hostId: string,
  cwd: string,
  state: 'verified' | 'unverified' | 'failed',
): Workspace {
  return {
    id,
    projectId: null,
    hostId,
    cwd,
    branch: null,
    kind: 'checkout',
    parentWorkspaceId: null,
    verification: {
      id: `mapping-${id}`,
      hostId,
      workspaceId: id,
      localRoot: null,
      hostRoot: state === 'verified' ? cwd : null,
      state,
      platform: 'posix',
      caseSensitivity: 'sensitive',
      homePath: '/home/dev',
      verifiedAt: state === 'verified' ? 1 : null,
      errorCode: state === 'verified' ? null : 'path_unverified',
      error: state === 'verified' ? null : 'fixture path is not verified',
    },
  };
}

function renderTree(
  hosts: Host[],
  sessionsByHost: Map<string, SessionSummary[]>,
  workspaces: Workspace[],
  expanded: Set<string>,
) {
  const hostNodes = groupHostWorkspaces(hosts, sessionsByHost, new Map(), [], {
    workspaces,
  });
  return renderToStaticMarkup(
    createElement(PaseoHostTree, {
      hostNodes,
      selectedWorkspaceKey: null,
      collapsedHosts: new Set(),
      expandedUnmanaged: new Set(),
      expandedWorkspaces: expanded,
      onToggleHost: () => {},
      onToggleUnmanaged: () => {},
      onToggleWorkspace: () => {},
      onSelectWorkspace: () => {},
      onSelectSession: () => {},
      onAddWorkspace: () => {},
      onNewSessionForWorkspace: () => {},
    }),
  );
}

const hostA = host('host-a', 'Host A');
const hostB = host('host-b', 'Host B');
const sameCwd = '/srv/shared';
const workspaceA = workspace('workspace-a', hostA.id, sameCwd, 'verified');
const workspaceB = workspace('workspace-b', hostB.id, sameCwd, 'unverified');
const sessions = new Map<string, SessionSummary[]>([
  [hostA.id, [session('session-a', sameCwd)]],
  [hostB.id, [session('session-b', sameCwd)]],
]);

test('workspace expansion is keyed per Host and can collapse and expand', () => {
  const tree = groupHostWorkspaces(
    [hostA, hostB],
    sessions,
    new Map(),
    [],
    { workspaces: [workspaceA, workspaceB] },
  );
  assert.notEqual(
    tree[0]?.workspaces[0]?.workspaceKey,
    tree[1]?.workspaces[0]?.workspaceKey,
  );
  assert.match(tree[0]!.workspaces[0]!.workspaceKey, /^host-a::/);
  assert.match(tree[1]!.workspaces[0]!.workspaceKey, /^host-b::/);

  const collapsed = renderTree(
    [hostA, hostB],
    sessions,
    [workspaceA, workspaceB],
    new Set(),
  );
  assert.equal(
    (collapsed.match(/data-context-type="session"/g) ?? []).length,
    0,
  );
  assert.equal(
    (collapsed.match(/paseo-workspace-node is-expanded/g) ?? []).length,
    0,
  );

  const expandedA = renderTree(
    [hostA, hostB],
    sessions,
    [workspaceA, workspaceB],
    new Set([tree[0]!.workspaces[0]!.workspaceKey]),
  );
  assert.match(expandedA, /data-session-id="session-a"/);
  assert.doesNotMatch(expandedA, /data-session-id="session-b"/);
  assert.equal(
    (expandedA.match(/paseo-workspace-node is-expanded/g) ?? []).length,
    1,
  );

  const expandedBoth = renderTree(
    [hostA, hostB],
    sessions,
    [workspaceA, workspaceB],
    new Set([
      tree[0]!.workspaces[0]!.workspaceKey,
      tree[1]!.workspaces[0]!.workspaceKey,
    ]),
  );
  assert.match(expandedBoth, /data-session-id="session-a"/);
  assert.match(expandedBoth, /data-session-id="session-b"/);
  assert.match(expandedBoth, /data-workspace-preview="workspace-b"/);
  assert.doesNotMatch(expandedBoth, /data-workspace-preview="workspace-a"/);
});

test('selection transitions auto-expand without overriding a manual collapse', () => {
  assert.equal(shouldAutoExpandWorkspace(null, 'host-a::/repo'), true);
  assert.equal(shouldAutoExpandWorkspace('host-a::/repo', 'host-a::/repo'), false);
  assert.equal(shouldAutoExpandWorkspace('host-a::/repo', 'host-b::/repo'), true);
  assert.equal(shouldAutoExpandWorkspace('host-a::/repo', null), false);
});

function storage(): KeyValueStore & { map: Map<string, string> } {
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

test('unverified warning ignore is persisted per Host + Workspace and can be undone', () => {
  const store = storage();
  assert.equal(isWorkspaceWarningIgnored('host-a', 'workspace-a', store), false);

  setWorkspaceWarningIgnored('host-a', 'workspace-a', true, store);
  assert.equal(isWorkspaceWarningIgnored('host-a', 'workspace-a', store), true);
  assert.equal(isWorkspaceWarningIgnored('host-b', 'workspace-a', store), false);
  assert.equal(loadIgnoredWorkspaceWarnings(store).size, 1);

  setWorkspaceWarningIgnored('host-a', 'workspace-a', false, store);
  assert.equal(isWorkspaceWarningIgnored('host-a', 'workspace-a', store), false);
  assert.equal(loadIgnoredWorkspaceWarnings(store).size, 0);

  store.setItem('codex.rail.ignoredWorkspaceWarnings', '{');
  assert.equal(loadIgnoredWorkspaceWarnings(store).size, 0);
  assert.equal(workspaceWarningKey('', 'workspace-a'), null);
});

test('preview and retry surfaces expose explicit read-only and recovery actions', () => {
  const preview = renderToStaticMarkup(
    createElement(WorkspaceDirectoryPreview, {
      workspaceId: 'workspace-b',
      hostId: 'host-b',
      cwd: '/srv/shared',
      autoLoad: false,
      verificationState: 'unverified',
      warningIgnored: false,
      onToggleWarning: () => {},
    }),
  );
  assert.match(preview, /data-workspace-preview="workspace-b"/);
  assert.match(preview, /Read-only preview/);
  assert.match(preview, /Path not verified/);
  assert.match(preview, /Ignore warning/);
  assert.match(preview, /Load preview/);

  const retrying = renderToStaticMarkup(
    createElement(SessionOpenNotice, {
      progress: {
        phase: 'retrying',
        startedAt: 1,
        attempt: 2,
        detail: 'Stream HTTP 502',
        finishedAt: null,
      },
      onRetry: () => {},
      onCancel: () => {},
    }),
  );
  assert.match(retrying, /data-testid="session-open-retry"/);
  assert.match(retrying, /data-testid="session-open-cancel"/);
  assert.match(retrying, /Stream HTTP 502/);
  assert.match(retrying, /Retrying \(2\)/);
});
