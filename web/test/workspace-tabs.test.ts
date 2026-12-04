import assert from 'node:assert/strict';
import test from 'node:test';

import type { Host, ServiceInfo, SessionSummary, Workspace } from '../src/lib/api';
import {
  DEFAULT_WORKSPACE_KEY,
  UNGROUPED_WORKSPACE_CWD,
  WORKSPACE_TABS_MAX_CLOSED,
  WORKSPACE_TABS_MAX_SERVICE,
  WORKSPACE_TABS_MAX_TERMINAL,
  WORKSPACE_TABS_VERSION,
  activeWorkspaceTabId,
  bucketOfWorkspace,
  canonicalAgentTabId,
  canonicalServiceTabId,
  canonicalTerminalTabId,
  emptyWorkspaceTabsState,
  emptyWorkspaceTabsStore,
  migrateV1WorkspaceTabs,
  normalizeWorkspacePath,
  parseWorkspaceKey,
  parseWorkspaceTabId,
  parseWorkspaceTabs,
  parseWorkspaceTabsStore,
  parseWorkspaceTabsV1,
  reduceWorkspaceTabs,
  reduceWorkspaceTabsStore,
  resolveWorkspaceKeyForSession,
  serializeWorkspaceTabs,
  serializeWorkspaceTabsStore,
  workspaceKeyFor,
  workspaceTabShortcut,
  workspaceTabValidityMap,
  workspaceTabsStorageKey,
  workspaceTabsV1StorageKey,
  type WorkspaceTabsState,
} from '../src/lib/workspaceTabs';

function host(id: string, enabled = true): Host {
  return {
    id,
    name: id,
    kind: 'ssh',
    enabled,
    status: enabled ? 'online' : 'disabled',
    lastSeenAt: null,
    serverVersion: null,
    error: null,
  };
}

function session(
  hostId: string,
  id: string,
  archived = false,
  cwd: string | null = null,
): SessionSummary {
  return {
    id,
    hostId,
    title: id,
    cwd,
    nativeProjectId: null,
    projectId: null,
    source: null,
    updatedAt: 1,
    createdAt: 1,
    status: 'idle',
    model: null,
    reasoningEffort: null,
    preview: null,
    liveOwner: null,
    ownership: null,
    archived,
  } as SessionSummary;
}

function service(hostId: string, id: string): ServiceInfo {
  return {
    id,
    hostId,
    port: 3000,
    label: id,
    url: `https://${hostId}.example/${id}`,
    createdAt: 1,
    lastUsedAt: null,
  };
}

function workspace(id: string, hostId: string, cwd: string): Workspace {
  return {
    id,
    projectId: 'proj-1',
    hostId,
    cwd,
    branch: null,
    kind: 'checkout',
    parentWorkspaceId: null,
  };
}

function openAgent(
  state: WorkspaceTabsState,
  hostId: string,
  sessionId: string,
  at: number,
): WorkspaceTabsState {
  return reduceWorkspaceTabs(state, { type: 'openAgent', hostId, sessionId, at });
}

test('canonical IDs distinguish agent and terminal on one session', () => {
  const agent = canonicalAgentTabId('host:one', 'session/one');
  const terminal = canonicalTerminalTabId('host:one', 'session/one');
  const serviceTab = canonicalServiceTabId('host:one', 'web ui');

  assert.equal(agent, 'agent:host%3Aone:session%2Fone');
  assert.equal(terminal, 'terminal:host%3Aone:session%2Fone');
  assert.equal(serviceTab, 'service:host%3Aone:web%20ui');
  assert.deepEqual(parseWorkspaceTabId(agent), {
    kind: 'agent',
    hostId: 'host:one',
    entityId: 'session/one',
  });
  assert.equal(parseWorkspaceTabId('agent:not-canonical'), null);

  let state = openAgent(emptyWorkspaceTabsState(), 'host:one', 'session/one', 1);
  state = reduceWorkspaceTabs(state, {
    type: 'openTerminal',
    hostId: 'host:one',
    sessionId: 'session/one',
    at: 2,
  });
  assert.equal(state.tabs.length, 2);
  assert.deepEqual(state.tabs.map((tab) => tab.kind), ['agent', 'terminal']);

  state = openAgent(state, 'host:one', 'session/one', 3);
  assert.equal(state.tabs.length, 2);
  assert.equal(new Set(state.tabs.map((tab) => tab.id)).size, 2);
  assert.equal(state.activeId, agent);
});

test('workspaceKey normalizes Windows/POSIX paths and distinguishes hosts & worktrees', () => {
  assert.equal(normalizeWorkspacePath('C:\\Projects\\Repo\\'), 'c:/projects/repo');
  assert.equal(normalizeWorkspacePath('c:/projects/repo///'), 'c:/projects/repo');
  assert.equal(normalizeWorkspacePath('/work/alpha/'), '/work/alpha');
  assert.equal(normalizeWorkspacePath('/'), '/');
  assert.equal(normalizeWorkspacePath('   '), '');

  const winKey = workspaceKeyFor('host-win', 'C:\\Projects\\Repo\\');
  const winSlashKey = workspaceKeyFor('host-win', 'c:/projects/repo');
  assert.equal(winKey, winSlashKey);
  assert.equal(winKey, 'host-win::c:/projects/repo');
  assert.notEqual(
    workspaceKeyFor('host-a', '/work/repo'),
    workspaceKeyFor('host-b', '/work/repo'),
  );
  assert.notEqual(
    workspaceKeyFor('host-a', '/work/repo'),
    workspaceKeyFor('host-a', '/work/repo-wt-41'),
  );
  assert.equal(
    workspaceKeyFor('host-a', null),
    `host-a::${UNGROUPED_WORKSPACE_CWD}`,
  );
  assert.equal(workspaceKeyFor('', '/work/repo'), DEFAULT_WORKSPACE_KEY);

  assert.deepEqual(parseWorkspaceKey('host-a::/work/repo'), {
    hostId: 'host-a',
    normalizedCwd: '/work/repo',
  });
  assert.deepEqual(parseWorkspaceKey(`host-a::${UNGROUPED_WORKSPACE_CWD}`), {
    hostId: 'host-a',
    normalizedCwd: null,
  });
  assert.equal(parseWorkspaceKey(DEFAULT_WORKSPACE_KEY), null);

  const managed = [
    workspace('ws-main', 'host-a', '/work/repo'),
    workspace('ws-sub', 'host-a', '/work/repo/packages/web'),
    workspace('ws-wt', 'host-a', '/work/repo-wt-41'),
  ];
  assert.equal(
    resolveWorkspaceKeyForSession('host-a', '/work/repo/packages/web/src', managed),
    'host-a::/work/repo/packages/web',
    'longest matching managed workspace root wins',
  );
  assert.equal(
    resolveWorkspaceKeyForSession('host-a', '/work/repo-wt-41/web', managed),
    'host-a::/work/repo-wt-41',
    'worktrees resolve into distinct buckets',
  );
  assert.equal(
    resolveWorkspaceKeyForSession('host-a', '/work/unmanaged', managed),
    'host-a::/work/unmanaged',
  );
});

test('select, close, and deactivate preserve the last-tab null contract', () => {
  let state = openAgent(emptyWorkspaceTabsState(), 'h1', 'a', 1);
  state = openAgent(state, 'h1', 'b', 2);
  const a = canonicalAgentTabId('h1', 'a');
  const b = canonicalAgentTabId('h1', 'b');

  state = reduceWorkspaceTabs(state, { type: 'select', id: a });
  assert.equal(state.activeId, a);
  state = reduceWorkspaceTabs(state, { type: 'close' });
  assert.equal(state.activeId, b);
  assert.deepEqual(state.closed.map((tab) => tab.id), [a]);

  state = reduceWorkspaceTabs(state, { type: 'close' });
  assert.equal(state.tabs.length, 0);
  assert.equal(state.activeId, null);
  state = reduceWorkspaceTabs(state, { type: 'deactivate' });
  assert.equal(state.activeId, null);
});

test('cycle skips dormant tabs in both directions', () => {
  let state = openAgent(emptyWorkspaceTabsState(), 'h1', 'a', 1);
  state = openAgent(state, 'h1', 'b', 2);
  state = openAgent(state, 'h1', 'c', 3);
  const a = canonicalAgentTabId('h1', 'a');
  const b = canonicalAgentTabId('h1', 'b');
  const c = canonicalAgentTabId('h1', 'c');
  state = reduceWorkspaceTabs(state, { type: 'select', id: a });
  const validity = { [b]: 'archived' as const };

  state = reduceWorkspaceTabs(state, { type: 'cycle', direction: 1, at: 10 }, validity);
  assert.equal(state.activeId, c);
  state = reduceWorkspaceTabs(state, { type: 'cycle', direction: 1, at: 11 }, validity);
  assert.equal(state.activeId, a);
  state = reduceWorkspaceTabs(state, { type: 'cycle', direction: -1, at: 12 }, validity);
  assert.equal(state.activeId, c);
});

test('reopen restores the newest closed tab and the closed stack stays bounded', () => {
  let state = emptyWorkspaceTabsState();
  for (const [index, id] of ['s0', 's1', 's2'].entries()) {
    state = openAgent(state, 'h1', id, index + 1);
  }
  state = reduceWorkspaceTabs(state, { type: 'select', id: canonicalAgentTabId('h1', 's1') });
  state = reduceWorkspaceTabs(state, { type: 'close' });
  assert.equal(state.closed.at(-1)?.id, canonicalAgentTabId('h1', 's1'));

  state = reduceWorkspaceTabs(state, { type: 'reopen', at: 20 });
  assert.equal(state.activeId, canonicalAgentTabId('h1', 's1'));
  assert.equal(state.closed.length, 0);

  for (let index = 0; index < WORKSPACE_TABS_MAX_CLOSED + 3; index += 1) {
    state = openAgent(state, 'h1', `loop-${index}`, 30 + index);
    state = reduceWorkspaceTabs(state, { type: 'close' });
  }
  assert.equal(state.closed.length, WORKSPACE_TABS_MAX_CLOSED);
  assert.equal(state.closed[0]?.id, canonicalAgentTabId('h1', 'loop-3'));
});

test('terminal and service capacities reject new tabs instead of evicting live ones', () => {
  let state = emptyWorkspaceTabsState();
  for (let index = 0; index < WORKSPACE_TABS_MAX_TERMINAL + 1; index += 1) {
    state = reduceWorkspaceTabs(state, {
      type: 'openTerminal',
      hostId: 'h1',
      sessionId: `t${index}`,
      at: index,
    });
  }
  assert.equal(state.tabs.length, WORKSPACE_TABS_MAX_TERMINAL);

  for (let index = 0; index < WORKSPACE_TABS_MAX_SERVICE + 1; index += 1) {
    state = reduceWorkspaceTabs(state, {
      type: 'openService',
      hostId: 'h1',
      serviceId: `s${index}`,
      at: index,
    });
  }
  assert.equal(state.tabs.filter((tab) => tab.kind === 'service').length, WORKSPACE_TABS_MAX_SERVICE);
});

test('v2 bucketed store isolates tabs per workspaceKey and auto-opens only on pristine entry', () => {
  const wsAlpha = workspaceKeyFor('h1', '/work/alpha');
  const wsBeta = workspaceKeyFor('h1', '/work/beta');
  let store = emptyWorkspaceTabsStore();

  store = reduceWorkspaceTabsStore(store, {
    type: 'selectWorkspace',
    workspaceKey: wsAlpha,
    autoOpenAgent: { hostId: 'h1', sessionId: 'a1', at: 10 },
  });
  assert.equal(store.activeWorkspaceKey, wsAlpha);
  assert.deepEqual(
    bucketOfWorkspace(store, wsAlpha).tabs.map((tab) => tab.id),
    [canonicalAgentTabId('h1', 'a1')],
  );

  store = reduceWorkspaceTabsStore(store, {
    type: 'openAgent',
    workspaceKey: wsAlpha,
    hostId: 'h1',
    sessionId: 'a2',
    at: 20,
  });
  store = reduceWorkspaceTabsStore(store, {
    type: 'selectWorkspace',
    workspaceKey: wsBeta,
    autoOpenAgent: { hostId: 'h1', sessionId: 'b1', at: 30 },
  });
  assert.equal(store.activeWorkspaceKey, wsBeta);
  assert.deepEqual(
    bucketOfWorkspace(store, wsBeta).tabs.map((tab) => tab.id),
    [canonicalAgentTabId('h1', 'b1')],
    'beta bucket sees only beta tabs',
  );

  // Switching back to alpha restores both alpha tabs with a2 still active.
  store = reduceWorkspaceTabsStore(store, {
    type: 'selectWorkspace',
    workspaceKey: wsAlpha,
    autoOpenAgent: { hostId: 'h1', sessionId: 'a1', at: 40 },
  });
  assert.equal(bucketOfWorkspace(store, wsAlpha).tabs.length, 2);
  assert.equal(
    bucketOfWorkspace(store, wsAlpha).activeId,
    canonicalAgentTabId('h1', 'a2'),
  );

  // Closing the only tab in beta records closed history so re-entering beta does not auto-reopen it.
  store = reduceWorkspaceTabsStore(store, {
    type: 'selectWorkspace',
    workspaceKey: wsBeta,
  });
  store = reduceWorkspaceTabsStore(store, {
    type: 'bucket',
    action: { type: 'close' },
  });
  assert.equal(bucketOfWorkspace(store, wsBeta).tabs.length, 0);
  store = reduceWorkspaceTabsStore(store, {
    type: 'selectWorkspace',
    workspaceKey: wsBeta,
    autoOpenAgent: { hostId: 'h1', sessionId: 'b1', at: 50 },
  });
  assert.equal(
    bucketOfWorkspace(store, wsBeta).tabs.length,
    0,
    'explicitly emptied workspace must not auto-reopen closed tabs',
  );
});

test('v1 -> v2 migration buckets tabs losslessly and preserves fallback buckets', () => {
  const userId = 'user-1';
  const tabAlpha = canonicalAgentTabId('h1', 'alpha-1');
  const tabBeta = canonicalAgentTabId('h2', 'beta-1');
  const tabOrphan = canonicalAgentTabId('h1', 'orphan-1');
  const tabSvc = canonicalServiceTabId('h1', 'svc-1');
  const tabClosed = canonicalAgentTabId('h1', 'closed-alpha');

  const rawV1 = JSON.stringify({
    version: 1,
    userId,
    activeId: tabBeta,
    tabs: [
      { id: tabAlpha, kind: 'agent', hostId: 'h1', sessionId: 'alpha-1', lastActiveAt: 10 },
      { id: tabBeta, kind: 'agent', hostId: 'h2', sessionId: 'beta-1', lastActiveAt: 20 },
      { id: tabOrphan, kind: 'agent', hostId: 'h1', sessionId: 'orphan-1', lastActiveAt: 15 },
      { id: tabSvc, kind: 'service', hostId: 'h1', serviceId: 'svc-1', lastActiveAt: 12 },
    ],
    closed: [
      { id: tabClosed, kind: 'agent', hostId: 'h1', sessionId: 'closed-alpha', lastActiveAt: 5 },
    ],
  });

  const parsedV1 = parseWorkspaceTabsV1(rawV1, userId);
  assert.equal(parsedV1.tabs.length, 4);
  assert.equal(parsedV1.closed.length, 1);

  const cwdIndex = new Map<string, string>([
    ['h1:alpha-1', 'C:\\Projects\\Alpha\\'],
    ['h1:closed-alpha', 'C:/Projects/Alpha'],
    ['h2:beta-1', '/srv/beta'],
  ]);
  const migrated = migrateV1WorkspaceTabs(parsedV1, (tab) => {
    if (tab.kind === 'service') return null;
    const cwd = cwdIndex.get(`${tab.hostId}:${tab.sessionId}`);
    return cwd ? workspaceKeyFor(tab.hostId, cwd) : null;
  });

  assert.equal(migrated.activeWorkspaceKey, 'h2::/srv/beta');
  assert.deepEqual(
    migrated.buckets['h1::c:/projects/alpha']?.tabs.map((tab) => tab.id),
    [tabAlpha],
  );
  assert.deepEqual(
    migrated.buckets['h1::c:/projects/alpha']?.closed.map((tab) => tab.id),
    [tabClosed],
  );
  assert.deepEqual(
    migrated.buckets['h2::/srv/beta']?.tabs.map((tab) => tab.id),
    [tabBeta],
  );
  assert.equal(migrated.buckets['h2::/srv/beta']?.activeId, tabBeta);
  assert.deepEqual(
    migrated.buckets[`h1::${UNGROUPED_WORKSPACE_CWD}`]?.tabs.map((tab) => tab.id),
    [tabOrphan, tabSvc],
    'unattributable sessions and standalone services fall back to host ungrouped bucket',
  );

  // Round-trip through v2 serializer/parser preserves every bucket losslessly.
  const serialized = serializeWorkspaceTabsStore(migrated, userId);
  const restored = parseWorkspaceTabsStore(serialized, userId);
  assert.equal(restored.activeWorkspaceKey, 'h2::/srv/beta');
  assert.deepEqual(Object.keys(restored.buckets).sort(), [
    `h1::${UNGROUPED_WORKSPACE_CWD}`,
    'h1::c:/projects/alpha',
    'h2::/srv/beta',
  ]);
  assert.equal(workspaceTabsStorageKey(userId), 'codex.prefs.workspaceTabs.v2.user-1');
  assert.equal(workspaceTabsV1StorageKey(userId), 'codex.prefs.workspaceTabs.v1.user-1');
});

test('persistence is user-bound and rejects malformed, duplicate, long, and extra data', () => {
  const userId = 'user-1';
  const agent = canonicalAgentTabId('h1', 'a');
  const serviceTab = canonicalServiceTabId('h1', 'svc');
  const rawV1 = JSON.stringify({
    version: 1,
    userId,
    activeId: agent,
    tabs: [
      {
        id: agent,
        kind: 'agent',
        hostId: 'h1',
        sessionId: 'a',
        lastActiveAt: 3,
        previewUrl: 'https://secret.example',
        token: 'secret',
        cwd: '/secret',
        model: 'secret',
        draft: 'secret',
        scroll: 42,
      },
      {
        id: agent,
        kind: 'agent',
        hostId: 'h1',
        sessionId: 'a',
        lastActiveAt: 4,
      },
      { id: 'bad', kind: 'agent', hostId: 'h1' },
      { id: serviceTab, kind: 'service', hostId: 'h1', serviceId: 'x'.repeat(200) },
      { id: serviceTab, kind: 'service', hostId: 'h1', serviceId: 'svc' },
      { id: 'spoofed', kind: 'agent', hostId: 'h1', sessionId: 'b' },
    ],
    closed: [{ kind: 'agent', hostId: 'h1', sessionId: 'c' }],
    arbitrary: { nested: true },
  });

  const state = parseWorkspaceTabs(rawV1, userId);
  assert.deepEqual(state.tabs.map((tab) => tab.id), [agent, serviceTab]);
  assert.equal(state.activeId, agent);
  assert.equal(parseWorkspaceTabs(rawV1, 'other-user').tabs.length, 0);
  assert.deepEqual(parseWorkspaceTabs('{not json', userId), emptyWorkspaceTabsState());

  const saved = serializeWorkspaceTabs(openAgent(state, 'h1', 'b', 8), userId);
  const persisted = JSON.parse(saved) as Record<string, unknown>;
  assert.equal(persisted.version, WORKSPACE_TABS_VERSION);
  assert.equal(persisted.userId, userId);
  assert.equal(saved.includes('previewUrl'), false);
  assert.equal(saved.includes('token'), false);
  assert.equal(saved.includes('cwd'), false);
  assert.equal(saved.includes('scroll'), false);
  assert.equal(saved.length < 4_000, true);
  assert.equal(workspaceTabsStorageKey(userId), 'codex.prefs.workspaceTabs.v2.user-1');

  const overflow = JSON.parse(saved) as {
    version: number;
    userId: string;
    activeWorkspaceKey: string;
    buckets: Record<string, { activeId: string | null; tabs: unknown[]; closed: unknown[] }>;
  };
  overflow.buckets[DEFAULT_WORKSPACE_KEY].closed = Array.from({ length: 20 }, (_, index) => {
    const sessionId = `closed-${index}`;
    return {
      id: canonicalAgentTabId('h1', sessionId),
      kind: 'agent',
      hostId: 'h1',
      sessionId,
      lastActiveAt: 1,
    };
  });
  assert.equal(
    parseWorkspaceTabs(JSON.stringify(overflow), userId).closed.length,
    WORKSPACE_TABS_MAX_CLOSED,
  );
});

test('validity maps disabled hosts, missing sessions/services, and archived sessions', () => {
  let state = openAgent(emptyWorkspaceTabsState(), 'h1', 'a', 1);
  state = openAgent(state, 'h2', 'b', 2);
  state = reduceWorkspaceTabs(state, { type: 'openService', hostId: 'h1', serviceId: 'svc', at: 3 });

  const validity = workspaceTabValidityMap(state.tabs, {
    hosts: [host('h1'), host('h2', false)],
    sessions: [session('h1', 'a', true)],
    services: [service('h2', 'other')],
  });
  assert.equal(validity[canonicalAgentTabId('h1', 'a')], 'archived');
  assert.equal(validity[canonicalAgentTabId('h2', 'b')], 'host_disabled');
  assert.equal(validity[canonicalServiceTabId('h1', 'svc')], 'service_missing');

  state = reduceWorkspaceTabs(state, { type: 'select', id: canonicalAgentTabId('h2', 'b') });
  assert.equal(activeWorkspaceTabId(state, validity), null);
});

test('active fallback chooses the most recently touched live tab', () => {
  let state = openAgent(emptyWorkspaceTabsState(), 'h1', 'a', 10);
  state = openAgent(state, 'h1', 'b', 20);
  state = openAgent(state, 'h1', 'c', 30);
  const a = canonicalAgentTabId('h1', 'a');
  const b = canonicalAgentTabId('h1', 'b');
  const c = canonicalAgentTabId('h1', 'c');
  state = reduceWorkspaceTabs(state, { type: 'touch', id: b, at: 100 });
  state = reduceWorkspaceTabs(state, { type: 'select', id: c });
  assert.equal(activeWorkspaceTabId(state, { [c]: 'missing' }), b);
  assert.equal(activeWorkspaceTabId(state, { [b]: 'missing', [c]: 'missing' }), a);
});

test('shortcut mapping covers Ctrl paths, Alt fallbacks, and modal suppression', () => {
  assert.equal(workspaceTabShortcut({ key: 'Tab', ctrlKey: true }), 'cycle-next');
  assert.equal(
    workspaceTabShortcut({ key: 'Tab', ctrlKey: true, shiftKey: true }),
    'cycle-prev',
  );
  assert.equal(workspaceTabShortcut({ key: 'w', ctrlKey: true }), 'close');
  assert.equal(workspaceTabShortcut({ key: 't', metaKey: true }), 'open-agent');
  assert.equal(
    workspaceTabShortcut({ key: 't', ctrlKey: true, shiftKey: true }),
    'reopen',
  );

  assert.equal(workspaceTabShortcut({ key: ']', altKey: true }), 'cycle-next');
  assert.equal(workspaceTabShortcut({ key: '[', altKey: true }), 'cycle-prev');
  assert.equal(workspaceTabShortcut({ key: 'W', altKey: true }), 'close');
  assert.equal(workspaceTabShortcut({ key: 'n', altKey: true }), 'open-agent');
  assert.equal(
    workspaceTabShortcut({ key: 'T', altKey: true, shiftKey: true }),
    'reopen',
  );
  assert.equal(
    workspaceTabShortcut({ key: 'Tab', ctrlKey: true, modalOpen: true }),
    null,
  );
  assert.equal(workspaceTabShortcut({ key: 'w' }), null);
});
