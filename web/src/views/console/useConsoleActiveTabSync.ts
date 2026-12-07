import { useEffect } from 'react';
import type { ProviderId, SessionSummary } from '../../lib/api';
import { attachActivityOpen } from '../../lib/activityOpen';
import { desktopBridge } from '../../lib/desktop';
import { sessionProviderFor } from '../../lib/sessionStream';
import type { WorkspaceTab } from '../../lib/workspaceTabs';

export interface ConsoleActiveTabSyncOptions {
  activeTab: WorkspaceTab | null;
  activeTabKind: WorkspaceTab['kind'] | null;
  tabCount: number;
  selectedHostId: string | null;
  selectedSessionId: string | null;
  sessionsByHost: Map<string, SessionSummary[]>;
  tabSessionsByHost: Map<string, SessionSummary[]>;
  setSelectedHostId: (hostId: string | null) => void;
  setSelectedSessionId: (sessionId: string | null) => void;
  setSession: (session: SessionSummary | null) => void;
  setProvider?: (provider: ProviderId) => void;
  setArtifactOpen: (open: boolean) => void;
  setDrawerOpen: (open: boolean) => void;
  setInboxOpen: (open: boolean) => void;
}

/**
 * Keeps the active workspace tab as the single source of truth for selected
 * session state, and bridges the desktop native Activity menu into the inbox.
 */
export function useConsoleActiveTabSync({
  activeTab,
  activeTabKind,
  tabCount,
  selectedHostId,
  selectedSessionId,
  sessionsByHost,
  tabSessionsByHost,
  setSelectedHostId,
  setSelectedSessionId,
  setSession,
  setProvider,
  setArtifactOpen,
  setDrawerOpen,
  setInboxOpen,
}: ConsoleActiveTabSyncOptions): void {
  // The native Activity menu is a navigation command, not a write action. It
  // opens the same read-only inbox dialog that already owns session routing.
  useEffect(() => {
    let unsubscribe: (() => void) | null = null;
    let closed = false;
    const openActivity = () => {
      if (closed) return;
      setDrawerOpen(false);
      setInboxOpen(true);
    };
    void attachActivityOpen(desktopBridge, openActivity, () => closed).then(
      (unlisten) => {
        if (closed) unlisten();
        else unsubscribe = unlisten;
      },
    );
    return () => {
      closed = true;
      unsubscribe?.();
      unsubscribe = null;
    };
  }, []);

  // A tab is the single source of truth for the open surface. Invalid tabs are
  // intentionally ignored here; activeWorkspaceTabId already fell back to the
  // newest live tab, so no SSE stream is opened for an archived or missing one.
  useEffect(() => {
    if (!activeTab) {
      if (tabCount === 0 && (selectedHostId || selectedSessionId)) {
        setSelectedHostId(null);
        setSelectedSessionId(null);
        setSession(null);
        setArtifactOpen(false);
      }
      return;
    }
    if (activeTab.kind === 'service') {
      if (selectedHostId !== null || selectedSessionId !== null) {
        setSelectedHostId(null);
        setSelectedSessionId(null);
        setSession(null);
      }
      setArtifactOpen(false);
      return;
    }
    if (
      activeTab.hostId === selectedHostId &&
      activeTab.sessionId === selectedSessionId
    ) {
      return;
    }
    const indexed =
      tabSessionsByHost.get(activeTab.hostId)?.find(
        (entry) => entry.id === activeTab.sessionId,
      ) ?? null;
    setProvider?.(sessionProviderFor(activeTab.sessionId, indexed));
    setSelectedHostId(activeTab.hostId);
    setSelectedSessionId(activeTab.sessionId);
    setSession(indexed);
  }, [
    activeTab,
    activeTabKind,
    selectedHostId,
    selectedSessionId,
    sessionsByHost,
    tabCount,
  ]);
}
