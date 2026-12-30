import { useEffect, useMemo, useRef, useState } from 'react';
import type { Host, ServiceInfo, SessionSummary, Workspace } from '../../lib/api';
import {
  reconcileWorkspaceTabsStore,
  trustworthyLoadedHostIds,
} from '../../lib/workspaceTabsReconcile';
import {
  WORKSPACE_TABS_SAVE_DEBOUNCE_MS,
  activeWorkspaceTabId,
  bucketOfWorkspace,
  canonicalAgentTabId,
  emptyWorkspaceTabsStore,
  loadWorkspaceTabsStore,
  migrateV1WorkspaceTabs,
  reduceWorkspaceTabsStore,
  resolveWorkspaceKeyForSession,
  saveWorkspaceTabsStore,
  workspaceKeyFor,
  workspaceTabShortcut,
  workspaceTabValidityMap,
  workspaceTabViews,
  type WorkspaceTab,
  type WorkspaceTabShortcutAction,
  type WorkspaceTabValidityMap,
  type WorkspaceTabView,
  type WorkspaceTabsAction,
  type WorkspaceTabsState,
  type WorkspaceTabsStoreAction,
  type WorkspaceTabsStoreState,
} from '../../lib/workspaceTabs';

export interface UseWorkspaceTabsOptions {
  userId: string | null;
  hosts?: readonly Host[];
  sessions?: readonly SessionSummary[] | ReadonlyMap<string, readonly SessionSummary[]>;
  workspaces?: readonly Workspace[];
  services?: readonly ServiceInfo[];
  /** True once the initial session index response has settled. */
  sessionsLoaded?: boolean;
  /** `${hostId}:${sessionId}` keys confirmed non-existent via on-demand fetch. */
  confirmedMissingKeys?: ReadonlySet<string>;
  /** `${hostId}:${sessionId}` keys currently active/open that must not be auto-pruned. */
  protectedSessionKeys?: ReadonlySet<string>;
  /** Dialogs and command palettes suppress global tab shortcuts. */
  modalOpen?: boolean;
  /** Ctrl+T / Alt+N need an upstream session-creation flow. */
  onNewTab?: () => void;
  /**
   * A terminal tab owns a provider process. Closing it must stop that process
   * before the tab identity is removed, so callers can provide the owning
   * surface's stop action here.
   */
  stopTab?: (tab: WorkspaceTab) => void | Promise<void>;
  shortcuts?: boolean;
}

export interface WorkspaceTabsController {
  store: WorkspaceTabsStoreState;
  activeWorkspaceKey: string | null;
  state: WorkspaceTabsState;
  tabs: WorkspaceTabView[];
  closedTabs: WorkspaceTabView[];
  validity: WorkspaceTabValidityMap;
  activeId: string | null;
  activeTab: WorkspaceTabView | null;
  selectWorkspace: (
    workspaceKey: string | null,
    firstSession?: { hostId: string; sessionId: string } | null,
  ) => void;
  openAgent: (hostId: string, sessionId: string, workspaceKey?: string | null) => void;
  rebindAgent: (
    hostId: string,
    fromSessionId: string,
    toSessionId: string,
    workspaceKey?: string | null,
  ) => void;
  openTerminal: (hostId: string, sessionId: string, workspaceKey?: string | null) => void;
  openService: (hostId: string, serviceId: string, workspaceKey?: string | null) => void;
  select: (id: string) => void;
  close: (id?: string) => void;
  /** Hard-remove a ghost/missing tab without adding it to recently closed history. */
  pruneTab: (id: string) => void;
  cycle: (direction: 1 | -1) => void;
  reopen: (id?: string) => void;
  touch: (id: string) => void;
  deactivate: () => void;
  shortcut: (action: WorkspaceTabShortcutAction) => void;
}

function findSessionInSource(
  sessions: UseWorkspaceTabsOptions['sessions'],
  hostId: string,
  sessionId: string,
): SessionSummary | null {
  if (!sessions) return null;
  if (!Array.isArray(sessions)) {
    const map = sessions as ReadonlyMap<string, readonly SessionSummary[]>;
    return map.get(hostId)?.find((entry) => entry.id === sessionId) ?? null;
  }
  return (
    (sessions as readonly SessionSummary[]).find(
      (entry) => entry.hostId === hostId && entry.id === sessionId,
    ) ?? null
  );
}

function resolveTabWorkspaceKey(
  tab: WorkspaceTab,
  sessions: UseWorkspaceTabsOptions['sessions'],
  workspaces: readonly Workspace[],
): string {
  if (tab.kind === 'service') {
    return workspaceKeyFor(tab.hostId, null);
  }
  const matched = findSessionInSource(sessions, tab.hostId, tab.sessionId);
  return resolveWorkspaceKeyForSession(
    tab.hostId,
    matched?.cwd ?? null,
    workspaces,
    matched?.workspaceId,
  );
}

/**
 * Owns v2 workspace-scoped horizontal tab state for Paseo navigation.
 * Each workspaceKey (`${hostId}::${normalizedCwd}`) keeps its own isolated
 * `{ tabs, activeId, closed }` bucket and migrates legacy v1 flat payloads
 * losslessly once session metadata is available.
 */
export function useWorkspaceTabs(options: UseWorkspaceTabsOptions): WorkspaceTabsController {
  const userId = options.userId;
  const workspaces = options.workspaces ?? [];

  const initialLoaded = useRef<ReturnType<typeof loadWorkspaceTabsStore> | null>(null);
  if (initialLoaded.current === null) {
    initialLoaded.current = userId
      ? loadWorkspaceTabsStore(userId, (tab) =>
          resolveTabWorkspaceKey(tab, options.sessions, workspaces),
        )
      : { store: emptyWorkspaceTabsStore(), source: 'empty', rawV1: null };
  }

  const [store, setStore] = useState<WorkspaceTabsStoreState>(
    () => initialLoaded.current?.store ?? emptyWorkspaceTabsStore(),
  );
  const [explicitActive, setExplicitActive] = useState<{
    tabId: string;
    sessionKey: string | null;
  } | null>(null);
  const pendingV1Ref = useRef<WorkspaceTabsState | null>(
    initialLoaded.current?.source === 'v1' ? initialLoaded.current.rawV1 : null,
  );
  const loadedUserId = useRef(userId);
  const userInteractedRef = useRef(false);

  useEffect(() => {
    if (loadedUserId.current === userId) return;
    loadedUserId.current = userId;
    userInteractedRef.current = false;
    const loaded = userId
      ? loadWorkspaceTabsStore(userId, (tab) =>
          resolveTabWorkspaceKey(tab, options.sessions, workspaces),
        )
      : { store: emptyWorkspaceTabsStore(), source: 'empty' as const, rawV1: null };
    pendingV1Ref.current = loaded.source === 'v1' ? loaded.rawV1 : null;
    setStore(loaded.store);
  }, [userId]);

  // Complete deferred v1 -> v2 migration once session metadata arrives so each
  // legacy tab lands in its real `(hostId, normalizedCwd)` workspace bucket.
  useEffect(() => {
    const rawV1 = pendingV1Ref.current;
    if (!rawV1 || userInteractedRef.current) return;
    if (!options.sessionsLoaded) return;
    pendingV1Ref.current = null;
    setStore(
      migrateV1WorkspaceTabs(rawV1, (tab) =>
        resolveTabWorkspaceKey(tab, options.sessions, workspaces),
      ),
    );
  }, [options.sessionsLoaded, options.sessions, workspaces]);

  // Reconcile persisted tabs against discovered native sessions:
  // 1) Losslessly remap legacy `paseo:<id>` / bare native IDs to canonical sessionIds.
  // 2) Automatically prune ghost tabs for loaded online hosts or confirmed-missing sessions.
  useEffect(() => {
    if (!options.sessionsLoaded || !options.sessions) return;
    if (pendingV1Ref.current && !userInteractedRef.current) return;
    const loadedHostIds = trustworthyLoadedHostIds(options.hosts, options.sessions);
    const effectiveProtectedKeys = explicitActive?.sessionKey
      ? new Set([...(options.protectedSessionKeys ?? []), explicitActive.sessionKey])
      : options.protectedSessionKeys;
    setStore((current) => {
      const result = reconcileWorkspaceTabsStore(current, options.sessions, {
        loadedHostIds,
        confirmedMissingKeys: options.confirmedMissingKeys,
        protectedSessionKeys: effectiveProtectedKeys,
        pruneUnmatchedLoaded: loadedHostIds.size > 0,
      });
      return result.changed ? result.store : current;
    });
  }, [
    options.sessionsLoaded,
    options.sessions,
    options.hosts,
    options.confirmedMissingKeys,
    options.protectedSessionKeys,
    explicitActive?.sessionKey,
  ]);

  const latestStoreRef = useRef(store);
  latestStoreRef.current = store;

  // Debounce persistence to v2 storage. Hold off writing while waiting for a
  // deferred v1 migration so we never prematurely freeze tabs into __ungrouped__.
  useEffect(() => {
    if (!userId) return;
    if (pendingV1Ref.current && !userInteractedRef.current) return;
    const timer = window.setTimeout(
      () => saveWorkspaceTabsStore(userId, store),
      WORKSPACE_TABS_SAVE_DEBOUNCE_MS,
    );
    return () => window.clearTimeout(timer);
  }, [userId, store]);

  // Flush the latest open tabs immediately on app/window close so restarts
  // never lose tabs opened right before exit.
  useEffect(() => {
    if (!userId || typeof window === 'undefined') return;
    const flush = () => {
      if (pendingV1Ref.current && !userInteractedRef.current) return;
      saveWorkspaceTabsStore(userId, latestStoreRef.current);
    };
    window.addEventListener('pagehide', flush);
    window.addEventListener('beforeunload', flush);
    return () => {
      window.removeEventListener('pagehide', flush);
      window.removeEventListener('beforeunload', flush);
    };
  }, [userId]);

  const activeWorkspaceKey = store.activeWorkspaceKey;
  const state = useMemo(
    () => bucketOfWorkspace(store, activeWorkspaceKey),
    [store, activeWorkspaceKey],
  );

  const validity = useMemo(
    () =>
      workspaceTabValidityMap([...state.tabs, ...state.closed], {
        hosts: options.hosts,
        sessions: options.sessions,
        services: options.services,
      }),
    [state, options.hosts, options.sessions, options.services],
  );

  const allowDormantTabIds = useMemo(() => {
    const ids = new Set<string>();
    if (explicitActive?.tabId) ids.add(explicitActive.tabId);
    if (options.protectedSessionKeys) {
      for (const key of options.protectedSessionKeys) {
        const sep = key.indexOf(':');
        if (sep > 0 && sep < key.length - 1) {
          ids.add(canonicalAgentTabId(key.slice(0, sep), key.slice(sep + 1)));
        }
      }
    }
    return ids;
  }, [explicitActive?.tabId, options.protectedSessionKeys]);

  const activeId = activeWorkspaceTabId(state, validity, allowDormantTabIds);
  const tabs = workspaceTabViews(state.tabs, validity);
  const closedTabs = workspaceTabViews(state.closed, validity);
  const activeTab = tabs.find((tab) => tab.tab.id === activeId) ?? null;

  const dispatchStore = (action: WorkspaceTabsStoreAction) => {
    userInteractedRef.current = true;
    pendingV1Ref.current = null;
    setStore((current) => reduceWorkspaceTabsStore(current, action, validity));
  };

  const dispatchBucket = (action: WorkspaceTabsAction) => {
    dispatchStore({ type: 'bucket', action });
  };

  const resolveSessionWorkspaceKey = (hostId: string, sessionId: string): string => {
    const matched = findSessionInSource(options.sessions, hostId, sessionId);
    return resolveWorkspaceKeyForSession(
      hostId,
      matched?.cwd ?? null,
      workspaces,
      matched?.workspaceId,
    );
  };

  const selectWorkspace = (
    workspaceKey: string | null,
    firstSession?: { hostId: string; sessionId: string } | null,
  ) => {
    if (workspaceKey !== activeWorkspaceKey) setExplicitActive(null);
    dispatchStore({
      type: 'selectWorkspace',
      workspaceKey,
      autoOpenAgent: firstSession ?? null,
    });
  };

  const openAgent = (
    hostId: string,
    sessionId: string,
    explicitWorkspaceKey?: string | null,
  ) => {
    const workspaceKey =
      explicitWorkspaceKey || resolveSessionWorkspaceKey(hostId, sessionId);
    setExplicitActive({
      tabId: canonicalAgentTabId(hostId, sessionId),
      sessionKey: `${hostId}:${sessionId}`,
    });
    dispatchStore({ type: 'openAgent', workspaceKey, hostId, sessionId });
  };

  const rebindAgent = (
    hostId: string,
    fromSessionId: string,
    toSessionId: string,
    explicitWorkspaceKey?: string | null,
  ) => {
    const workspaceKey =
      explicitWorkspaceKey ||
      activeWorkspaceKey ||
      resolveSessionWorkspaceKey(hostId, toSessionId);
    setExplicitActive({
      tabId: canonicalAgentTabId(hostId, toSessionId),
      sessionKey: `${hostId}:${toSessionId}`,
    });
    dispatchStore({ type: 'rebindAgent', workspaceKey, hostId, fromSessionId, toSessionId });
  };

  const openTerminal = (
    hostId: string,
    sessionId: string,
    explicitWorkspaceKey?: string | null,
  ) => {
    const workspaceKey =
      explicitWorkspaceKey ||
      activeWorkspaceKey ||
      resolveSessionWorkspaceKey(hostId, sessionId);
    dispatchStore({ type: 'openTerminal', workspaceKey, hostId, sessionId });
  };

  const openService = (
    hostId: string,
    serviceId: string,
    explicitWorkspaceKey?: string | null,
  ) => {
    const workspaceKey =
      explicitWorkspaceKey || activeWorkspaceKey || workspaceKeyFor(hostId, null);
    dispatchStore({ type: 'openService', workspaceKey, hostId, serviceId });
  };

  const select = (id: string) => {
    userInteractedRef.current = true;
    pendingV1Ref.current = null;
    const matched = state.tabs.find((entry) => entry.id === id) ?? null;
    setExplicitActive({
      tabId: id,
      sessionKey:
        matched && matched.kind !== 'service'
          ? `${matched.hostId}:${matched.sessionId}`
          : null,
    });
    setStore((current) => {
      const selected = reduceWorkspaceTabsStore(
        current,
        { type: 'bucket', action: { type: 'select', id } },
        validity,
      );
      return reduceWorkspaceTabsStore(
        selected,
        { type: 'bucket', action: { type: 'touch', id } },
        validity,
      );
    });
  };

  const close = (id?: string) => {
    const target = id ?? activeId;
    if (!target) return;
    const tab = state.tabs.find((entry) => entry.id === target) ?? null;
    if (!tab) return;
    if (explicitActive?.tabId === target) setExplicitActive(null);
    const remove = () => dispatchBucket({ type: 'close', id: target });
    if (!options.stopTab) {
      remove();
      return;
    }
    void Promise.resolve(options.stopTab(tab))
      .catch(() => undefined)
      .finally(remove);
  };

  const pruneTab = (id: string) => {
    if (!id) return;
    if (explicitActive?.tabId === id) setExplicitActive(null);
    setStore((current) => {
      const key = current.activeWorkspaceKey;
      if (!key) return current;
      const bucket = current.buckets[key];
      if (!bucket) return current;
      const nextTabs = bucket.tabs.filter((entry) => entry.id !== id);
      const nextClosed = bucket.closed.filter((entry) => entry.id !== id);
      if (nextTabs.length === bucket.tabs.length && nextClosed.length === bucket.closed.length) {
        return current;
      }
      const nextActiveId =
        bucket.activeId === id
          ? (nextTabs.at(-1)?.id ?? null)
          : bucket.activeId;
      return {
        ...current,
        buckets: {
          ...current.buckets,
          [key]: {
            tabs: nextTabs,
            activeId: nextActiveId,
            closed: nextClosed,
          },
        },
      };
    });
  };

  const cycle = (direction: 1 | -1) => dispatchBucket({ type: 'cycle', direction });
  const reopen = (id?: string) => dispatchBucket({ type: 'reopen', id });
  const touch = (id: string) => dispatchBucket({ type: 'touch', id });
  const deactivate = () => {
    setExplicitActive(null);
    dispatchBucket({ type: 'deactivate' });
  };

  const shortcut = (action: WorkspaceTabShortcutAction) => {
    if (action === 'cycle-next') cycle(1);
    else if (action === 'cycle-prev') cycle(-1);
    else if (action === 'close') close();
    else if (action === 'open-agent') options.onNewTab?.();
    else if (action === 'reopen') reopen();
  };

  useEffect(() => {
    if (options.shortcuts === false) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat) return;
      const action = workspaceTabShortcut({
        key: event.key,
        ctrlKey: event.ctrlKey,
        metaKey: event.metaKey,
        shiftKey: event.shiftKey,
        altKey: event.altKey,
        modalOpen: options.modalOpen,
      });
      if (!action) return;
      event.preventDefault();
      if (action === 'cycle-next') {
        userInteractedRef.current = true;
        pendingV1Ref.current = null;
        setStore((current) =>
          reduceWorkspaceTabsStore(
            current,
            { type: 'bucket', action: { type: 'cycle', direction: 1 } },
            validity,
          ),
        );
      } else if (action === 'cycle-prev') {
        userInteractedRef.current = true;
        pendingV1Ref.current = null;
        setStore((current) =>
          reduceWorkspaceTabsStore(
            current,
            { type: 'bucket', action: { type: 'cycle', direction: -1 } },
            validity,
          ),
        );
      } else if (action === 'close') {
        close();
      } else if (action === 'reopen') {
        userInteractedRef.current = true;
        pendingV1Ref.current = null;
        setStore((current) =>
          reduceWorkspaceTabsStore(
            current,
            { type: 'bucket', action: { type: 'reopen' } },
            validity,
          ),
        );
      } else {
        options.onNewTab?.();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    options.modalOpen,
    options.onNewTab,
    options.shortcuts,
    options.stopTab,
    validity,
    activeId,
    state.tabs,
  ]);

  return {
    store,
    activeWorkspaceKey,
    state,
    tabs,
    closedTabs,
    validity,
    activeId,
    activeTab,
    selectWorkspace,
    openAgent,
    rebindAgent,
    openTerminal,
    openService,
    select,
    close,
    pruneTab,
    cycle,
    reopen,
    touch,
    deactivate,
    shortcut,
  };
}
