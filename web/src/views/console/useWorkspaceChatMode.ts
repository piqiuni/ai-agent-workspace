import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Host, SessionSummary, TaskWorkspace } from '../../lib/api';
import {
  findWorkspaceNode,
  type PaseoHostNode,
  type PaseoWorkspaceNode,
} from '../../lib/projectGroups';
import { parseTaskWorkspaceKey, taskWorkspaceKeyFor } from '../../lib/workspaceContextMenu';
import {
  buildSessionAliasIndex,
  reconcileWorkspaceModeStore,
  trustworthyLoadedHostIds,
} from '../../lib/workspaceTabsReconcile';
import {
  buildBoundSessionKeySet,
  isSessionBoundToAnyTask,
  matchTaskWorkspacesToHostNodes,
} from '../workspace/taskWorkspaceMatch';
import {
  closeOtherSessionsInWorkspaceMode,
  closeSessionInWorkspaceMode,
  emptyWorkspaceModeStore,
  loadWorkspaceModeStore,
  openSessionInWorkspaceMode,
  openTabCountsByWorkspace,
  saveWorkspaceModeStore,
  selectWorkspaceInMode,
  workspaceModeTabId,
  type WorkspaceModeTabsStore,
} from '../../lib/workspaceModeTabs';
import { normalizeWorkspacePath, parseWorkspaceTabId } from '../../lib/workspaceTabs';
import type { ChatLayoutMode } from '../shell/activityRegistry';
import type { WorkspaceTabsController } from './useWorkspaceTabs';

export interface UseWorkspaceChatModeOptions {
  userId: string;
  mode: ChatLayoutMode;
  hosts?: readonly Host[];
  sessionsByHost?: ReadonlyMap<string, readonly SessionSummary[]>;
  sessionsLoaded?: boolean;
  confirmedMissingKeys?: ReadonlySet<string>;
  protectedSessionKeys?: ReadonlySet<string>;
  hostNodes: readonly PaseoHostNode[];
  taskWorkspaces?: readonly TaskWorkspace[];
  workspaceTabs: WorkspaceTabsController;
  selectedHostId: string | null;
  selectedSessionId: string | null;
  setSelectedHostId: (hostId: string | null) => void;
  setSelectedSessionId: (sessionId: string | null) => void;
  setSession: (session: SessionSummary | null) => void;
  setDrawerOpen: (open: boolean) => void;
  setArtifactOpen: (open: boolean) => void;
  selectSession: (hostId: string, sessionId: string, workspaceKey?: string | null) => void;
  closeWorkspaceTab: (tabId: string) => void;
}

function firstAvailableWorkspace(hostNodes: readonly PaseoHostNode[]): PaseoWorkspaceNode | null {
  for (const hostNode of hostNodes) {
    if (hostNode.workspaces.length > 0) return hostNode.workspaces[0] ?? null;
  }
  for (const hostNode of hostNodes) {
    if (hostNode.unmanaged.length > 0) return hostNode.unmanaged[0] ?? null;
  }
  return null;
}

function workspaceSeedCandidates(
  node: PaseoWorkspaceNode,
  taskWorkspaces: readonly TaskWorkspace[],
  sessionsByHost?: ReadonlyMap<string, readonly SessionSummary[]>,
): Array<{ hostId: string; session: SessionSummary }> {
  const activeTasks = taskWorkspaces.filter((tw) => !tw.archived && tw.hostId === node.hostId);
  if (activeTasks.length > 0) {
    const aliasIndex = buildSessionAliasIndex(sessionsByHost);
    const boundKeys = buildBoundSessionKeySet(activeTasks, aliasIndex);
    const unbound = node.sessions.filter(
      (session) =>
        session.archived !== true && !isSessionBoundToAnyTask(node.hostId, session, boundKeys),
    );
    if (unbound.length > 0) {
      return unbound.map((session) => ({ hostId: node.hostId, session }));
    }
  }
  return node.sessions.map((session) => ({ hostId: node.hostId, session }));
}

/**
 * Resolves all tab entries to surface in the top bar when a subtask is
 * selected (Issue #653): bound sessions of the subtask appear first in order,
 * followed by all other active sessions belonging to the parent workspace
 * (sorted most recent first) so the tab bar displays all relevant sessions.
 */
export function resolveTaskWorkspaceTabEntries(
  tw: TaskWorkspace,
  hostNodes: readonly PaseoHostNode[],
  sessionsByHost?: ReadonlyMap<string, readonly SessionSummary[]>,
): Array<{ hostId: string; sessionId: string }> {
  const aliasIndex = buildSessionAliasIndex(sessionsByHost);
  const archivedBySessionKey = new Set<string>();
  if (!tw.archived && sessionsByHost) {
    for (const [hostId, list] of sessionsByHost.entries()) {
      for (const item of list) {
        if (item.archived === true) {
          archivedBySessionKey.add(`${hostId}:${item.id}`);
          if (item.nativeId) archivedBySessionKey.add(`${hostId}:${item.nativeId}`);
        }
      }
    }
  }
  const resolvedEntries: Array<{ hostId: string; sessionId: string }> = [];
  const seen = new Set<string>();
  const pushUnique = (hostId: string, rawSessionId: string) => {
    const directKey = `${hostId}:${rawSessionId}`;
    const mappedId = aliasIndex.direct.has(directKey)
      ? rawSessionId
      : aliasIndex.aliases.get(directKey) ?? rawSessionId;
    const finalKey = `${hostId}:${mappedId}`;
    if (
      !tw.archived &&
      (archivedBySessionKey.has(directKey) || archivedBySessionKey.has(finalKey))
    ) {
      return;
    }
    if (seen.has(finalKey)) return;
    seen.add(finalKey);
    resolvedEntries.push({ hostId, sessionId: mappedId });
  };

  for (const bound of tw.sessions) {
    pushUnique(bound.hostId, bound.sessionId);
  }

  const matched = matchTaskWorkspacesToHostNodes([tw], hostNodes, [], aliasIndex);
  const parentKey = matched.parentWorkspaceKeyByTaskId.get(tw.id);
  const parentNode = parentKey ? findWorkspaceNode(hostNodes, parentKey) : null;
  if (parentNode) {
    const siblings = parentNode.sessions
      .filter((item) => tw.archived || item.archived !== true)
      .slice()
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    for (const item of siblings) {
      pushUnique(item.hostId ?? parentNode.hostId, item.id);
    }
  } else if (sessionsByHost) {
    const normProject = normalizeWorkspacePath(tw.projectCwd);
    const normWorktree = normalizeWorkspacePath(tw.worktreePath);
    const hostSessions = (sessionsByHost.get(tw.hostId) ?? [])
      .filter((item) => {
        if (!tw.archived && item.archived === true) return false;
        const sc = normalizeWorkspacePath(item.cwd);
        if (!sc) return false;
        const matchProj = Boolean(normProject && (sc === normProject || sc.startsWith(`${normProject}/`)));
        const matchWt = Boolean(normWorktree && (sc === normWorktree || sc.startsWith(`${normWorktree}/`)));
        return matchProj || matchWt;
      })
      .slice()
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    for (const item of hostSessions) {
      pushUnique(item.hostId ?? tw.hostId, item.id);
    }
  }

  return resolvedEntries;
}

/**
 * Coordinates Paseo-style "Workspace Chat" mode on top of ConsoleView's shared
 * session/tab engine. Persists per-workspace open conversation tabs to
 * localStorage and restores (or auto-seeds 1-3 recent chats on first entry)
 * whenever the user switches workspaces.
 */
export function useWorkspaceChatMode({
  userId,
  mode,
  hosts,
  sessionsByHost,
  sessionsLoaded = false,
  confirmedMissingKeys,
  protectedSessionKeys,
  hostNodes,
  taskWorkspaces = [],
  workspaceTabs,
  selectedHostId,
  selectedSessionId,
  setSelectedHostId,
  setSelectedSessionId,
  setSession,
  setDrawerOpen,
  setArtifactOpen,
  selectSession,
  closeWorkspaceTab,
}: UseWorkspaceChatModeOptions) {
  const [store, setStore] = useState<WorkspaceModeTabsStore>(() =>
    userId ? loadWorkspaceModeStore(userId) : emptyWorkspaceModeStore(),
  );
  const loadedUserRef = useRef(userId);
  const storeRef = useRef(store);
  storeRef.current = store;

  useEffect(() => {
    if (loadedUserRef.current === userId) return;
    loadedUserRef.current = userId;
    setStore(userId ? loadWorkspaceModeStore(userId) : emptyWorkspaceModeStore());
  }, [userId]);

  useEffect(() => {
    if (!userId) return;
    const timer = window.setTimeout(() => {
      saveWorkspaceModeStore(userId, store);
    }, 120);
    return () => window.clearTimeout(timer);
  }, [userId, store]);

  useEffect(() => {
    if (!userId || typeof window === 'undefined') return;
    const flush = () => saveWorkspaceModeStore(userId, storeRef.current);
    window.addEventListener('pagehide', flush);
    window.addEventListener('beforeunload', flush);
    return () => {
      window.removeEventListener('pagehide', flush);
      window.removeEventListener('beforeunload', flush);
    };
  }, [userId]);

  useEffect(() => {
    if (!sessionsLoaded || !sessionsByHost) return;
    const loadedHostIds = trustworthyLoadedHostIds(hosts, sessionsByHost);
    setStore((current) => {
      const reconciled = reconcileWorkspaceModeStore(current, sessionsByHost, {
        loadedHostIds,
        confirmedMissingKeys,
        protectedSessionKeys,
        pruneUnmatchedLoaded: loadedHostIds.size > 0,
      });
      if (!reconciled.changed) return current;
      storeRef.current = reconciled.store;
      return reconciled.store;
    });
  }, [sessionsLoaded, sessionsByHost, hosts, confirmedMissingKeys, protectedSessionKeys]);

  const syncBucketToWorkspaceTabs = useCallback(
    (node: PaseoWorkspaceNode, nextStore: WorkspaceModeTabsStore) => {
      const bucket = nextStore.buckets[node.workspaceKey];
      const tabs = bucket?.tabs ?? [];
      if (tabs.length === 0) {
        workspaceTabs.selectWorkspace(node.workspaceKey, null);
        setSelectedHostId(node.hostId);
        setSelectedSessionId(null);
        setSession(null);
        setArtifactOpen(false);
        return;
      }

      workspaceTabs.selectWorkspace(node.workspaceKey, null);
      for (const entry of tabs) {
        workspaceTabs.openAgent(entry.hostId, entry.sessionId, node.workspaceKey);
      }
      const activeKey = bucket?.activeSessionKey;
      const activeEntry =
        tabs.find((entry) => `${entry.hostId}:${entry.sessionId}` === activeKey) ?? tabs[0];
      if (activeEntry) {
        workspaceTabs.select(workspaceModeTabId(activeEntry.hostId, activeEntry.sessionId));
      }
    },
    [workspaceTabs, setSelectedHostId, setSelectedSessionId, setSession, setArtifactOpen],
  );

  const selectWorkspace = useCallback(
    (node: PaseoWorkspaceNode) => {
      const candidates = workspaceSeedCandidates(node, taskWorkspaces, sessionsByHost);
      const nextStore = selectWorkspaceInMode(storeRef.current, node.workspaceKey, candidates, {
        sessionsLoaded,
      });
      storeRef.current = nextStore;
      setStore(nextStore);
      syncBucketToWorkspaceTabs(node, nextStore);
      setDrawerOpen(false);
    },
    [taskWorkspaces, sessionsByHost, sessionsLoaded, syncBucketToWorkspaceTabs, setDrawerOpen],
  );

  const selectTaskWorkspace = useCallback(
    (tw: TaskWorkspace) => {
      const key = taskWorkspaceKeyFor(tw.hostId, tw.id);
      const resolvedEntries = resolveTaskWorkspaceTabEntries(tw, hostNodes, sessionsByHost);

      const nextStore = selectWorkspaceInMode(storeRef.current, key, [], {
        existingOpen: resolvedEntries,
        maxAutoSeed: 0,
      });
      // Ensure any newly bound or sibling workspace sessions appear as tabs.
      let syncedStore = nextStore;
      for (const entry of resolvedEntries) {
        if (
          !syncedStore.buckets[key]?.tabs.some(
            (tab) => tab.hostId === entry.hostId && tab.sessionId === entry.sessionId,
          )
        ) {
          syncedStore = openSessionInWorkspaceMode(
            syncedStore,
            key,
            entry.hostId,
            entry.sessionId,
          );
        }
      }
      storeRef.current = syncedStore;
      setStore(syncedStore);

      const tabs = syncedStore.buckets[key]?.tabs ?? [];
      workspaceTabs.selectWorkspace(key, null);
      if (tabs.length === 0) {
        setSelectedHostId(tw.hostId);
        setSelectedSessionId(null);
        setSession(null);
        setArtifactOpen(false);
      } else {
        for (const entry of tabs) {
          workspaceTabs.openAgent(entry.hostId, entry.sessionId, key);
        }
        const activeKey = syncedStore.buckets[key]?.activeSessionKey;
        const activeEntry =
          tabs.find((entry) => `${entry.hostId}:${entry.sessionId}` === activeKey) ?? tabs[0];
        if (activeEntry) {
          workspaceTabs.select(workspaceModeTabId(activeEntry.hostId, activeEntry.sessionId));
        }
      }
      setDrawerOpen(false);
    },
    [
      hostNodes,
      sessionsByHost,
      workspaceTabs,
      setSelectedHostId,
      setSelectedSessionId,
      setSession,
      setArtifactOpen,
      setDrawerOpen,
    ],
  );

  // When entering Workspace Chat mode, ensure an active workspace is selected
  // and its tabs are synced into the workspace-mode store without flicker.
  const prevModeRef = useRef<ChatLayoutMode>(mode);
  useEffect(() => {
    const enteredWorkspaceMode = mode === 'workspace' && prevModeRef.current !== 'workspace';
    prevModeRef.current = mode;
    if (mode !== 'workspace') return;

    const currentActiveKey = workspaceTabs.activeWorkspaceKey;
    const currentTaskKey = parseTaskWorkspaceKey(currentActiveKey);
    if (
      currentTaskKey &&
      taskWorkspaces.some(
        (tw) => tw.hostId === currentTaskKey.hostId && tw.id === currentTaskKey.taskWorkspaceId,
      )
    ) {
      return;
    }
    const currentNode = findWorkspaceNode(hostNodes, currentActiveKey);
    if (currentNode) {
      if (enteredWorkspaceMode || !storeRef.current.buckets[currentNode.workspaceKey]?.visited) {
        const existingOpen = workspaceTabs.tabs
          .filter((view) => view.tab.kind === 'agent' && !view.dormant)
          .map((view) => ({
            hostId: view.tab.hostId,
            sessionId: (view.tab as { sessionId: string }).sessionId,
          }));
        const candidates = workspaceSeedCandidates(currentNode, taskWorkspaces, sessionsByHost);
        if (!sessionsLoaded && existingOpen.length === 0 && candidates.length === 0) {
          return;
        }
        const nextStore = selectWorkspaceInMode(
          storeRef.current,
          currentNode.workspaceKey,
          candidates,
          { existingOpen, sessionsLoaded },
        );
        storeRef.current = nextStore;
        setStore(nextStore);
        if (existingOpen.length === 0) {
          syncBucketToWorkspaceTabs(currentNode, nextStore);
        }
      }
      return;
    }

    const rememberedTaskKey = parseTaskWorkspaceKey(storeRef.current.activeWorkspaceKey);
    if (rememberedTaskKey) {
      const rememberedTask = taskWorkspaces.find(
        (tw) =>
          tw.hostId === rememberedTaskKey.hostId && tw.id === rememberedTaskKey.taskWorkspaceId,
      );
      if (rememberedTask) {
        selectTaskWorkspace(rememberedTask);
        return;
      }
    }

    const rememberedNode = findWorkspaceNode(hostNodes, storeRef.current.activeWorkspaceKey);
    const fallbackNode = rememberedNode ?? firstAvailableWorkspace(hostNodes);
    if (fallbackNode) {
      selectWorkspace(fallbackNode);
    }
  }, [
    mode,
    hostNodes,
    taskWorkspaces,
    sessionsLoaded,
    workspaceTabs.activeWorkspaceKey,
    selectWorkspace,
    selectTaskWorkspace,
    syncBucketToWorkspaceTabs,
  ]);

  // Keep newly opened/created sessions recorded in the active workspace bucket
  // only when the active tab already belongs to that workspace bucket.
  useEffect(() => {
    if (mode !== 'workspace') return;
    const activeKey = workspaceTabs.activeWorkspaceKey;
    const activeTab = workspaceTabs.activeTab?.tab;
    if (!activeKey || !selectedHostId || !selectedSessionId || !activeTab) return;
    if (
      activeTab.kind !== 'agent' ||
      activeTab.hostId !== selectedHostId ||
      activeTab.sessionId !== selectedSessionId
    ) {
      return;
    }
    const activeBucket = workspaceTabs.store.buckets[activeKey];
    if (!activeBucket?.tabs.some((tab) => tab.id === activeTab.id)) return;
    setStore((current) =>
      openSessionInWorkspaceMode(current, activeKey, selectedHostId, selectedSessionId),
    );
  }, [
    mode,
    workspaceTabs.activeWorkspaceKey,
    workspaceTabs.activeTab,
    workspaceTabs.store.buckets,
    selectedHostId,
    selectedSessionId,
  ]);

  const openSession = useCallback(
    (hostId: string, sessionId: string, explicitWorkspaceKey?: string | null) => {
      const targetKey = explicitWorkspaceKey || workspaceTabs.activeWorkspaceKey;
      if (targetKey) {
        setStore((current) =>
          openSessionInWorkspaceMode(current, targetKey, hostId, sessionId),
        );
        workspaceTabs.openAgent(hostId, sessionId, targetKey);
      }
      selectSession(hostId, sessionId, targetKey);
    },
    [workspaceTabs, selectSession],
  );

  const closeTab = useCallback(
    (tabId: string) => {
      const activeKey = workspaceTabs.activeWorkspaceKey;
      const parsed = parseWorkspaceTabId(tabId);
      if (activeKey && parsed && parsed.kind === 'agent') {
        setStore((current) =>
          closeSessionInWorkspaceMode(current, activeKey, parsed.hostId, parsed.entityId),
        );
      }
      closeWorkspaceTab(tabId);
    },
    [workspaceTabs.activeWorkspaceKey, closeWorkspaceTab],
  );

  const closeOtherTabs = useCallback(
    (keepId: string, allTabIds: readonly string[]) => {
      const activeKey = workspaceTabs.activeWorkspaceKey;
      const parsed = parseWorkspaceTabId(keepId);
      if (activeKey && parsed && parsed.kind === 'agent') {
        setStore((current) =>
          closeOtherSessionsInWorkspaceMode(current, activeKey, parsed.hostId, parsed.entityId),
        );
      }
      for (const id of allTabIds) {
        if (id !== keepId) closeWorkspaceTab(id);
      }
    },
    [workspaceTabs.activeWorkspaceKey, closeWorkspaceTab],
  );

  const openTabCounts = useMemo(() => openTabCountsByWorkspace(store), [store]);

  return {
    store,
    openTabCounts,
    selectWorkspace,
    selectTaskWorkspace,
    openSession,
    closeTab,
    closeOtherTabs,
  };
}
