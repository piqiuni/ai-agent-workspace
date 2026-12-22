import type { HostGroup, WorkspaceSummary } from '../../domain/types';
import { gatewayIdentityKey, type GatewayIdentity } from './gatewayIdentity';
import type { WorkGatewayEvent, WorkState } from './types';
import {
  MAX_ATTENTION,
  MAX_SESSIONS,
  parseWorkGatewaySnapshot,
} from './validation';

function sameId(left: string, right: string): boolean {
  return left === right;
}

function withDerivedCounts(workspace: WorkspaceSummary): WorkspaceSummary {
  return {
    ...workspace,
    runningCount: workspace.sessions.filter((session) => session.status === 'running').length,
    pendingCount: workspace.sessions.filter((session) => session.status === 'waiting').length,
  };
}

function updateHosts(
  hosts: readonly HostGroup[],
  update: (hosts: readonly HostGroup[]) => HostGroup[] | null,
): HostGroup[] | null {
  const next = update(hosts);
  return next ? next.map((host) => ({
    ...host,
    workspaces: host.workspaces.map(withDerivedCounts),
  })) : null;
}

function removeSession(
  hosts: readonly HostGroup[],
  sessionId: string,
): { readonly hosts: HostGroup[]; readonly removed: boolean } {
  let removed = false;
  const next = hosts.map((host) => ({
    ...host,
    workspaces: host.workspaces.map((workspace) => {
      const sessions = workspace.sessions.filter((session) => {
        if (!sameId(session.id, sessionId)) return true;
        removed = true;
        return false;
      });
      return sessions.length === workspace.sessions.length ? workspace : { ...workspace, sessions };
    }),
  }));
  return { hosts: next, removed };
}

export function applyWorkEvent(
  state: WorkState,
  event: WorkGatewayEvent,
): { readonly state: WorkState; readonly errorCode: WorkState['errorCode'] | null } {
  if (event.type === 'session.remove') {
    const removed = removeSession(state.hosts, event.sessionId);
    if (!removed.removed) {
      return { state, errorCode: 'event_target_missing' };
    }
    const hosts = updateHosts(state.hosts, () => removed.hosts);
    if (!hosts) return { state, errorCode: 'event_target_missing' };
    return {
      state: { ...state, hosts, revision: state.revision + 1, errorCode: null },
      errorCode: null,
    };
  }
  if (event.type === 'attention.upsert') {
    const exists = state.attention.some((item) => item.id === event.item.id);
    if (!exists && state.attention.length >= MAX_ATTENTION) {
      return { state, errorCode: 'event_invalid' };
    }
    const attention = exists
      ? state.attention.map((item) => (item.id === event.item.id ? event.item : item))
      : [...state.attention, event.item];
    return {
      state: {
        ...state,
        attention,
        revision: state.revision + 1,
        errorCode: null,
      },
      errorCode: null,
    };
  }
  if (event.type === 'attention.remove') {
    if (!state.attention.some((item) => item.id === event.attentionId)) {
      return { state, errorCode: 'event_target_missing' };
    }
    return {
      state: {
        ...state,
        attention: state.attention.filter((item) => item.id !== event.attentionId),
        revision: state.revision + 1,
        errorCode: null,
      },
      errorCode: null,
    };
  }

  const targetExists = state.hosts.some(
    (host) =>
      host.id === event.hostId &&
      host.workspaces.some((workspace) => workspace.id === event.workspaceId),
  );
  if (!targetExists) return { state, errorCode: 'event_target_missing' };
  const existsInTarget = state.hosts.some(
    (host) =>
      host.id === event.hostId &&
      host.workspaces.some(
        (workspace) =>
          workspace.id === event.workspaceId &&
          workspace.sessions.some((session) => session.id === event.session.id),
      ),
  );
  if (!existsInTarget) {
    const existsAnywhere = state.hosts.some((host) =>
      host.workspaces.some((workspace) =>
        workspace.sessions.some((session) => session.id === event.session.id),
      ),
    );
    const sessionCount = state.hosts.reduce(
      (total, host) =>
        total + host.workspaces.reduce(
          (hostTotal, workspace) => hostTotal + workspace.sessions.length,
          0,
        ),
      0,
    );
    if (!existsAnywhere && sessionCount >= MAX_SESSIONS) {
      return { state, errorCode: 'event_invalid' };
    }
  }
  if (existsInTarget) {
    const hosts = updateHosts(state.hosts, (current) =>
      current.map((host) => ({
        ...host,
        workspaces: host.workspaces.map((workspace) =>
          host.id === event.hostId && workspace.id === event.workspaceId
            ? {
                ...workspace,
                sessions: workspace.sessions.map((session) =>
                  session.id === event.session.id ? event.session : session,
                ),
              }
            : workspace,
        ),
      })),
    );
    if (!hosts) return { state, errorCode: 'event_target_missing' };
    return {
      state: { ...state, hosts, revision: state.revision + 1, errorCode: null },
      errorCode: null,
    };
  }
  const withoutPrevious = removeSession(state.hosts, event.session.id);
  const hosts = updateHosts(withoutPrevious.hosts, (current) => {
    const next = current.map((host) => {
      if (host.id !== event.hostId) return host;
      return {
        ...host,
        workspaces: host.workspaces.map((workspace) =>
          workspace.id === event.workspaceId
            ? { ...workspace, sessions: [...workspace.sessions, event.session] }
            : workspace,
        ),
      };
    });
    return next;
  });
  if (!hosts) return { state, errorCode: 'event_target_missing' };
  return {
    state: { ...state, hosts, revision: state.revision + 1, errorCode: null },
    errorCode: null,
  };
}

function isSafeId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= 256 &&
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}

export function isWorkCursor(value: unknown): value is WorkState['cursor'] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const cursor = value as { streamId?: unknown; epoch?: unknown; seq?: unknown };
  return (
    isSafeId(cursor.streamId) &&
    isSafeId(cursor.epoch) &&
    typeof cursor.seq === 'number' &&
    Number.isSafeInteger(cursor.seq) &&
    cursor.seq >= 0
  );
}

export function snapshotToState(
  value: unknown,
  identity: GatewayIdentity | null = null,
): WorkState | null {
  const snapshot = parseWorkGatewaySnapshot(value);
  if (!snapshot) return null;
  const hosts = snapshot.hosts.map((host) => ({
    ...host,
    workspaces: host.workspaces.map((workspace) =>
      withDerivedCounts({ ...workspace, sessions: [...workspace.sessions] }),
    ),
  }));
  const attention = snapshot.attention.map((item) => ({ ...item }));
  const hasContent = hosts.some((host) =>
    host.workspaces.some((workspace) => workspace.sessions.length > 0),
  );
  return Object.freeze({
    phase: hasContent ? 'ready' : 'empty',
    identity,
    scopeKey: gatewayIdentityKey(identity),
    hosts: Object.freeze(hosts),
    attention: Object.freeze(attention),
    cursor: Object.freeze({
      streamId: snapshot.streamId,
      epoch: snapshot.epoch,
      seq: snapshot.seq,
    }),
    errorCode: null,
    cached: false,
    revision: 1,
  });
}
