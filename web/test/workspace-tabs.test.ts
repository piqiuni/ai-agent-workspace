import assert from 'node:assert/strict';
import test from 'node:test';

import type { Host, ServiceInfo, SessionSummary } from '../src/lib/api';
import {
  WORKSPACE_TABS_MAX_CLOSED,
  WORKSPACE_TABS_MAX_SERVICE,
  WORKSPACE_TABS_MAX_TERMINAL,
  activeWorkspaceTabId,
  canonicalAgentTabId,
  canonicalServiceTabId,
  canonicalTerminalTabId,
  emptyWorkspaceTabsState,
  parseWorkspaceTabId,
  parseWorkspaceTabs,
  reduceWorkspaceTabs,
  serializeWorkspaceTabs,
  workspaceTabShortcut,
  workspaceTabValidityMap,
  workspaceTabsStorageKey,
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

function session(hostId: string, id: string, archived = false): SessionSummary {
  return {
    id,
    hostId,
    title: id,
    cwd: null,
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
  const service = canonicalServiceTabId('host:one', 'web ui');

  assert.equal(agent, 'agent:host%3Aone:session%2Fone');
  assert.equal(terminal, 'terminal:host%3Aone:session%2Fone');
  assert.equal(service, 'service:host%3Aone:web%20ui');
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
  const validity = { [b]: 'archived' };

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

test('persistence is user-bound and rejects malformed, duplicate, long, and extra data', () => {
  const userId = 'user-1';
  const agent = canonicalAgentTabId('h1', 'a');
  const service = canonicalServiceTabId('h1', 'svc');
  const raw = JSON.stringify({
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
      { id: service, kind: 'service', hostId: 'h1', serviceId: 'x'.repeat(200) },
      { id: service, kind: 'service', hostId: 'h1', serviceId: 'svc' },
      { id: 'spoofed', kind: 'agent', hostId: 'h1', sessionId: 'b' },
    ],
    closed: [{ kind: 'agent', hostId: 'h1', sessionId: 'c' }],
    arbitrary: { nested: true },
  });

  const state = parseWorkspaceTabs(raw, userId);
  assert.deepEqual(state.tabs.map((tab) => tab.id), [agent, service]);
  assert.equal(state.activeId, agent);
  assert.equal(parseWorkspaceTabs(raw, 'other-user').tabs.length, 0);
  assert.deepEqual(parseWorkspaceTabs('{not json', userId), emptyWorkspaceTabsState());

  const saved = serializeWorkspaceTabs(openAgent(state, 'h1', 'b', 8), userId);
  const persisted = JSON.parse(saved) as Record<string, unknown>;
  assert.equal(persisted.version, 1);
  assert.equal(persisted.userId, userId);
  assert.equal(saved.includes('previewUrl'), false);
  assert.equal(saved.includes('token'), false);
  assert.equal(saved.includes('cwd'), false);
  assert.equal(saved.includes('scroll'), false);
  assert.equal(saved.length < 4_000, true);
  assert.equal(workspaceTabsStorageKey(userId), 'codex.prefs.workspaceTabs.v1.user-1');

  const overflow = JSON.parse(saved) as Record<string, unknown>;
  overflow.closed = Array.from({ length: 20 }, (_, index) => {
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

  const validity = workspaceTabValidityMap(
    state.tabs,
    {
      hosts: [host('h1'), host('h2', false)],
      sessions: [session('h1', 'a', true)],
      services: [],
    },
  );
  assert.equal(validity[canonicalAgentTabId('h1', 'a')], 'archived');
  assert.equal(validity[canonicalAgentTabId('h2', 'b')], 'host_disabled');
  assert.equal(validity[canonicalServiceTabId('h1', 'svc')], 'service_missing');

  state = reduceWorkspaceTabs(state, { type: 'select', id: canonicalAgentTabId('h2', 'b') });
  assert.equal(
    activeWorkspaceTabId(state, validity),
    null,
  );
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
