import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { SessionSummary } from '../../lib/api';
import {
  findWorkspaceNode,
  type PaseoHostNode,
  type PaseoWorkspaceNode,
} from '../../lib/projectGroups';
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
import { parseWorkspaceTabId } from '../../lib/workspaceTabs';
import type { ChatLayoutMode } from '../shell/activityRegistry';
import type { WorkspaceTabsController } from './useWorkspaceTabs';

export interface UseWorkspaceChatModeOptions {
  userId: string;
  mode: ChatLayoutMode;
  hostNodes: readonly PaseoHostNode[];
  workspaceTabs: WorkspaceTabsController;
  selectedHostId: string | null;
  selectedSessionId: string | null;
  setSelectedHostId: (hostId: string | null) => void;
  setSelectedSessionId: (sessionId: string | null) => void;
  setSession: (session: SessionSummary | null) => void;
  setDrawerOpen: (open: boolean) => void;
  setArtifactOpen: (open: boolean) => void;
  selectSession: (hostId: string, sessionId: string) => void;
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

/**
 * Coordinates Paseo-style "Workspace Chat" mode on top of ConsoleView's shared
 * session/tab engine. Persists per-workspace open conversation tabs to
 * localStorage and restores (or auto-seeds 1-3 recent chats on first entry)
 * whenever the user switches workspaces.
 */
export function useWorkspaceChatMode({
  userId,
  mode,
  hostNodes,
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
      const candidates = node.sessions.map((session) => ({
        hostId: node.hostId,
        session,
      }));
      const nextStore = selectWorkspaceInMode(storeRef.current, node.workspaceKey, candidates);
      storeRef.current = nextStore;
      setStore(nextStore);
      syncBucketToWorkspaceTabs(node, nextStore);
      setDrawerOpen(false);
    },
    [syncBucketToWorkspaceTabs, setDrawerOpen],
  );

  // When entering Workspace Chat mode, ensure an active workspace is selected
  // and its tabs are synced into the workspace-mode store without flicker.
  const prevModeRef = useRef<ChatLayoutMode>(mode);
  useEffect(() => {
    const enteredWorkspaceMode = mode === 'workspace' && prevModeRef.current !== 'workspace';
    prevModeRef.current = mode;
    if (mode !== 'workspace') return;

    const currentActiveKey = workspaceTabs.activeWorkspaceKey;
    const currentNode = findWorkspaceNode(hostNodes, currentActiveKey);
    if (currentNode) {
      if (enteredWorkspaceMode || !storeRef.current.buckets[currentNode.workspaceKey]?.visited) {
        const existingOpen = workspaceTabs.tabs
          .filter((view) => view.tab.kind === 'agent' && !view.dormant)
          .map((view) => ({
            hostId: view.tab.hostId,
            sessionId: (view.tab as { sessionId: string }).sessionId,
          }));
        const candidates = currentNode.sessions.map((session) => ({
          hostId: currentNode.hostId,
          session,
        }));
        const nextStore = selectWorkspaceInMode(
          storeRef.current,
          currentNode.workspaceKey,
          candidates,
          { existingOpen },
        );
        storeRef.current = nextStore;
        setStore(nextStore);
        if (existingOpen.length === 0) {
          syncBucketToWorkspaceTabs(currentNode, nextStore);
        }
      }
      return;
    }

    const rememberedNode = findWorkspaceNode(hostNodes, storeRef.current.activeWorkspaceKey);
    const fallbackNode = rememberedNode ?? firstAvailableWorkspace(hostNodes);
    if (fallbackNode) {
      selectWorkspace(fallbackNode);
    }
  }, [mode, hostNodes, workspaceTabs.activeWorkspaceKey, selectWorkspace, syncBucketToWorkspaceTabs]);

  // Keep newly opened/created sessions recorded in the active workspace bucket.
  useEffect(() => {
    if (mode !== 'workspace') return;
    const activeKey = workspaceTabs.activeWorkspaceKey;
    if (!activeKey || !selectedHostId || !selectedSessionId) return;
    setStore((current) =>
      openSessionInWorkspaceMode(current, activeKey, selectedHostId, selectedSessionId),
    );
  }, [mode, workspaceTabs.activeWorkspaceKey, selectedHostId, selectedSessionId]);

  const openSession = useCallback(
    (hostId: string, sessionId: string) => {
      const targetKey = workspaceTabs.activeWorkspaceKey;
      if (targetKey) {
        setStore((current) =>
          openSessionInWorkspaceMode(current, targetKey, hostId, sessionId),
        );
        workspaceTabs.openAgent(hostId, sessionId, targetKey);
      }
      selectSession(hostId, sessionId);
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
    openSession,
    closeTab,
    closeOtherTabs,
  };
}
