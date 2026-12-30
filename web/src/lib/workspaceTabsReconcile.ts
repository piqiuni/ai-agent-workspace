import type { Host, SessionSummary } from './api';
import {
  makeAgentTab,
  makeTerminalTab,
  recentLiveTab,
  type WorkspaceTab,
  type WorkspaceTabsState,
  type WorkspaceTabsStoreState,
} from './workspaceTabs';
import {
  workspaceModeSessionKey,
  type WorkspaceModeBucket,
  type WorkspaceModeTabEntry,
  type WorkspaceModeTabsStore,
} from './workspaceModeTabs';

export type SessionIndexSource =
  | readonly SessionSummary[]
  | ReadonlyMap<string, readonly SessionSummary[]>;

export interface SessionAliasIndex {
  direct: Map<string, SessionSummary>;
  aliases: Map<string, string>;
}

function sessionIdCandidates(id: string): string[] {
  const clean = id.trim();
  if (!clean) return [];
  const out = new Set<string>([clean]);
  if (clean.startsWith('paseo:')) out.add(clean.slice('paseo:'.length));
  if (clean.startsWith('agy:')) out.add(clean.slice('agy:'.length));
  if (clean.startsWith('claude:')) out.add(clean.slice('claude:'.length));
  return [...out];
}

/**
 * Canonical session-row active matching across native, prefixed (`agy:`,
 * `claude:`, `paseo:`), and `paseoAgentId` identifiers scoped strictly to hostId.
 */
export function isSessionRowActive(
  rowHostId: string | null | undefined,
  session: Pick<SessionSummary, 'id' | 'nativeId' | 'conversationId' | 'paseoAgentId'>,
  selectedHostId: string | null | undefined,
  selectedSessionId: string | null | undefined,
): boolean {
  if (!rowHostId || !selectedHostId || !selectedSessionId) return false;
  if (rowHostId !== selectedHostId) return false;
  const targetCandidates = new Set(sessionIdCandidates(selectedSessionId));
  if (targetCandidates.size === 0) return false;

  const rowValues: string[] = [];
  if (session.id) rowValues.push(session.id);
  if (session.nativeId) rowValues.push(session.nativeId);
  if (session.conversationId) rowValues.push(session.conversationId);
  if (session.paseoAgentId) {
    const bare = session.paseoAgentId.replace(/^paseo:/, '').trim();
    if (bare) {
      rowValues.push(`paseo:${bare}`, bare);
    }
  }
  for (const val of rowValues) {
    for (const candidate of sessionIdCandidates(val)) {
      if (targetCandidates.has(candidate)) return true;
    }
  }
  return false;
}

export interface ReconcileTabsOptions {
  /** Host IDs whose session lists have finished loading and are trustworthy for pruning. */
  loadedHostIds?: ReadonlySet<string>;
  /** `${hostId}:${sessionId}` keys confirmed absent by an on-demand fetch. */
  confirmedMissingKeys?: ReadonlySet<string>;
  /** `${hostId}:${sessionId}` keys currently open/active that must not be pruned by loadedHostIds. */
  protectedSessionKeys?: ReadonlySet<string>;
  /** When true, unmatched tabs belonging to loadedHostIds are pruned as ghosts. */
  pruneUnmatchedLoaded?: boolean;
}

export interface ReconcileStoreResult<T> {
  store: T;
  changed: boolean;
  remappedCount: number;
  prunedCount: number;
}

export function buildSessionAliasIndex(
  sessions: SessionIndexSource | undefined,
): SessionAliasIndex {
  const direct = new Map<string, SessionSummary>();
  const aliases = new Map<string, string>();
  if (!sessions) return { direct, aliases };

  const register = (hostId: string, session: SessionSummary): void => {
    if (!hostId || !session.id) return;
    direct.set(`${hostId}:${session.id}`, session);

    if (session.paseoAgentId) {
      const bare = session.paseoAgentId.replace(/^paseo:/, '').trim();
      if (bare) {
        aliases.set(`${hostId}:paseo:${bare}`, session.id);
        aliases.set(`${hostId}:${bare}`, session.id);
      }
    }
    if (session.nativeId && session.nativeId !== session.id) {
      aliases.set(`${hostId}:${session.nativeId}`, session.id);
    }
    if (session.conversationId && session.conversationId !== session.id) {
      aliases.set(`${hostId}:${session.conversationId}`, session.id);
    }
    if (session.id.startsWith('agy:')) {
      const bareAgy = session.id.slice('agy:'.length);
      if (bareAgy) aliases.set(`${hostId}:${bareAgy}`, session.id);
    } else if (session.id.startsWith('claude:')) {
      const bareClaude = session.id.slice('claude:'.length);
      if (bareClaude) aliases.set(`${hostId}:${bareClaude}`, session.id);
    }
  };

  if (!Array.isArray(sessions)) {
    for (const [hostId, list] of sessions as ReadonlyMap<string, readonly SessionSummary[]>) {
      for (const session of list) register(hostId, session);
    }
  } else {
    for (const session of sessions as readonly SessionSummary[]) {
      if (session.hostId) register(session.hostId, session);
    }
  }

  return { direct, aliases };
}

/**
 * Returns the set of online, enabled host IDs whose session lists have been
 * indexed (so pruning ghost tabs never wipes tabs for offline/disconnected hosts).
 */
export function trustworthyLoadedHostIds(
  hosts: readonly Host[] | undefined,
  sessions: SessionIndexSource | undefined,
): Set<string> {
  const ids = new Set<string>();
  if (!hosts || !sessions) return ids;
  const hostMap = new Map(hosts.map((host) => [host.id, host]));

  const hasEntry = (hostId: string): boolean => {
    if (!Array.isArray(sessions)) {
      return (sessions as ReadonlyMap<string, readonly SessionSummary[]>).has(hostId);
    }
    return (sessions as readonly SessionSummary[]).some((s) => s.hostId === hostId);
  };

  for (const [hostId, host] of hostMap) {
    if (host.enabled === false) continue;
    if (host.status === 'offline' || host.status === 'auth-required') continue;
    if (hasEntry(hostId)) ids.add(hostId);
  }
  return ids;
}

function resolveRemappedSessionId(
  hostId: string,
  sessionId: string,
  index: SessionAliasIndex,
): { status: 'direct' | 'remapped' | 'missing'; sessionId: string } {
  const key = `${hostId}:${sessionId}`;
  if (index.direct.has(key)) {
    return { status: 'direct', sessionId };
  }
  const remapped = index.aliases.get(key);
  if (remapped && index.direct.has(`${hostId}:${remapped}`)) {
    return { status: 'remapped', sessionId: remapped };
  }
  return { status: 'missing', sessionId };
}

function reconcileTabList(
  tabs: readonly WorkspaceTab[],
  index: SessionAliasIndex,
  options: ReconcileTabsOptions,
  idMap: Map<string, string>,
): { tabs: WorkspaceTab[]; changed: boolean; remappedCount: number; prunedCount: number } {
  const seen = new Set<string>();
  const next: WorkspaceTab[] = [];
  let changed = false;
  let remappedCount = 0;
  let prunedCount = 0;

  for (const tab of tabs) {
    if (tab.kind === 'service') {
      if (!seen.has(tab.id)) {
        seen.add(tab.id);
        next.push(tab);
      }
      continue;
    }

    const key = `${tab.hostId}:${tab.sessionId}`;
    const resolved = resolveRemappedSessionId(tab.hostId, tab.sessionId, index);
    if (resolved.status === 'remapped') {
      const replacement =
        tab.kind === 'agent'
          ? makeAgentTab(tab.hostId, resolved.sessionId, tab.lastActiveAt)
          : makeTerminalTab(tab.hostId, resolved.sessionId, tab.lastActiveAt);
      if (replacement) {
        idMap.set(tab.id, replacement.id);
        changed = true;
        remappedCount += 1;
        if (!seen.has(replacement.id)) {
          seen.add(replacement.id);
          next.push(replacement);
        }
        continue;
      }
    }

    if (resolved.status === 'missing') {
      const confirmed = options.confirmedMissingKeys?.has(key) === true;
      const isProtected = options.protectedSessionKeys?.has(key) === true;
      const shouldPruneLoaded =
        !isProtected &&
        options.pruneUnmatchedLoaded === true &&
        options.loadedHostIds?.has(tab.hostId) === true;
      if (confirmed || shouldPruneLoaded) {
        changed = true;
        prunedCount += 1;
        continue;
      }
    }

    if (!seen.has(tab.id)) {
      seen.add(tab.id);
      next.push(tab);
    } else {
      changed = true;
    }
  }

  return { tabs: next, changed, remappedCount, prunedCount };
}

/**
 * Reconciles persisted v2 WorkspaceTabsStoreState against discovered native
 * sessions: remaps legacy `paseo:*` / bare IDs losslessly and prunes ghost
 * tabs that would otherwise render as unclickable "Untitled session" entries.
 */
export function reconcileWorkspaceTabsStore(
  store: WorkspaceTabsStoreState,
  sessions: SessionIndexSource | undefined,
  options: ReconcileTabsOptions = {},
): ReconcileStoreResult<WorkspaceTabsStoreState> {
  const index = buildSessionAliasIndex(sessions);
  let changed = false;
  let remappedCount = 0;
  let prunedCount = 0;
  const nextBuckets: Record<string, WorkspaceTabsState> = {};

  for (const [bucketKey, bucket] of Object.entries(store.buckets)) {
    const idMap = new Map<string, string>();
    const openResult = reconcileTabList(bucket.tabs, index, options, idMap);
    const openIds = new Set(openResult.tabs.map((entry) => entry.id));
    const closedResult = reconcileTabList(bucket.closed, index, options, new Map());
    const filteredClosed = closedResult.tabs.filter((entry) => !openIds.has(entry.id));

    let nextActiveId = bucket.activeId;
    if (nextActiveId && idMap.has(nextActiveId)) {
      nextActiveId = idMap.get(nextActiveId) ?? null;
    }
    if (nextActiveId && !openIds.has(nextActiveId)) {
      nextActiveId = recentLiveTab(openResult.tabs, {})?.id ?? null;
    }

    const bucketChanged =
      openResult.changed ||
      closedResult.changed ||
      filteredClosed.length !== closedResult.tabs.length ||
      nextActiveId !== bucket.activeId;

    if (bucketChanged) {
      changed = true;
      remappedCount += openResult.remappedCount + closedResult.remappedCount;
      prunedCount += openResult.prunedCount + closedResult.prunedCount;
      nextBuckets[bucketKey] = {
        tabs: openResult.tabs,
        activeId: nextActiveId,
        closed: filteredClosed,
      };
    } else {
      nextBuckets[bucketKey] = bucket;
    }
  }

  if (!changed) {
    return { store, changed: false, remappedCount: 0, prunedCount: 0 };
  }
  return {
    store: {
      activeWorkspaceKey: store.activeWorkspaceKey,
      buckets: nextBuckets,
    },
    changed: true,
    remappedCount,
    prunedCount,
  };
}

/**
 * Reconciles persisted WorkspaceModeTabsStore (`sovrel.workspaceModeTabs.v1`)
 * so Workspace Chat mode never restores stale `paseo:*` or deleted ghost tabs.
 */
export function reconcileWorkspaceModeStore(
  store: WorkspaceModeTabsStore,
  sessions: SessionIndexSource | undefined,
  options: ReconcileTabsOptions = {},
): ReconcileStoreResult<WorkspaceModeTabsStore> {
  const index = buildSessionAliasIndex(sessions);
  let changed = false;
  let remappedCount = 0;
  let prunedCount = 0;
  const nextBuckets: Record<string, WorkspaceModeBucket> = {};

  for (const [bucketKey, bucket] of Object.entries(store.buckets)) {
    const keyMap = new Map<string, string>();
    const seen = new Set<string>();
    const nextTabs: WorkspaceModeTabEntry[] = [];
    let bucketChanged = false;

    for (const entry of bucket.tabs) {
      const oldKey = workspaceModeSessionKey(entry.hostId, entry.sessionId);
      const resolved = resolveRemappedSessionId(entry.hostId, entry.sessionId, index);
      if (resolved.status === 'remapped') {
        const nextKey = workspaceModeSessionKey(entry.hostId, resolved.sessionId);
        keyMap.set(oldKey, nextKey);
        bucketChanged = true;
        remappedCount += 1;
        if (!seen.has(nextKey)) {
          seen.add(nextKey);
          nextTabs.push({
            hostId: entry.hostId,
            sessionId: resolved.sessionId,
            openedAt: entry.openedAt,
          });
        }
        continue;
      }

      if (resolved.status === 'missing') {
        const confirmed = options.confirmedMissingKeys?.has(oldKey) === true;
        const isProtected = options.protectedSessionKeys?.has(oldKey) === true;
        const shouldPruneLoaded =
          !isProtected &&
          options.pruneUnmatchedLoaded === true &&
          options.loadedHostIds?.has(entry.hostId) === true;
        if (confirmed || shouldPruneLoaded) {
          bucketChanged = true;
          prunedCount += 1;
          continue;
        }
      }

      if (!seen.has(oldKey)) {
        seen.add(oldKey);
        nextTabs.push(entry);
      } else {
        bucketChanged = true;
      }
    }

    let nextActiveKey = bucket.activeSessionKey;
    if (nextActiveKey && keyMap.has(nextActiveKey)) {
      nextActiveKey = keyMap.get(nextActiveKey) ?? null;
    }
    if (
      nextActiveKey &&
      !nextTabs.some(
        (entry) => workspaceModeSessionKey(entry.hostId, entry.sessionId) === nextActiveKey,
      )
    ) {
      const fallback = nextTabs[0];
      nextActiveKey = fallback
        ? workspaceModeSessionKey(fallback.hostId, fallback.sessionId)
        : null;
    }

    if (bucketChanged || nextActiveKey !== bucket.activeSessionKey) {
      changed = true;
      nextBuckets[bucketKey] = {
        ...bucket,
        tabs: nextTabs,
        activeSessionKey: nextActiveKey,
      };
    } else {
      nextBuckets[bucketKey] = bucket;
    }
  }

  if (!changed) {
    return { store, changed: false, remappedCount: 0, prunedCount: 0 };
  }
  return {
    store: {
      activeWorkspaceKey: store.activeWorkspaceKey,
      buckets: nextBuckets,
    },
    changed: true,
    remappedCount,
    prunedCount,
  };
}
