import type { Host, ServiceInfo, SessionSummary } from '../../lib/api';
import type { PaseoWorkspaceNode } from '../../lib/projectGroups';
import type { TerminalDraftHandoff } from '../../lib/terminalHandoff';
import type { WorkspaceTab } from '../../lib/workspaceTabs';
import type { WorkspaceTabsController } from './useWorkspaceTabs';

export function useConsoleWorkspaceActions({
  activeTab,
  selectedHostId,
  selectedSessionId,
  workspaceTabs,
  tabSessionsByHost,
  setTerminalHandoff,
  setDrawerOpen,
  setArtifactOpen,
  onOpenSessionsActivity,
  onFilterHost,
  onOpenNewSession,
}: {
  activeTab: WorkspaceTab | null;
  selectedHostId: string | null;
  selectedSessionId: string | null;
  workspaceTabs: WorkspaceTabsController;
  tabSessionsByHost?: Map<string, SessionSummary[]>;
  setTerminalHandoff: (
    handoff: (TerminalDraftHandoff & { hostId: string; sessionId: string }) | null,
  ) => void;
  setDrawerOpen: (open: boolean) => void;
  setArtifactOpen: (open: boolean) => void;
  onOpenSessionsActivity?: () => void;
  onFilterHost?: (hostId: string) => void;
  onOpenNewSession?: () => void;
}) {
  const openClaudeTerminal = () => {
    if (selectedHostId && selectedSessionId) {
      workspaceTabs.openTerminal(selectedHostId, selectedSessionId);
    }
  };

  const openServiceTab = (service: ServiceInfo) => {
    workspaceTabs.openService(service.hostId, service.id);
    setArtifactOpen(false);
  };

  const openTerminalTab = () => {
    const target =
      activeTab && activeTab.kind !== 'service'
        ? activeTab
        : workspaceTabs.tabs
            .filter((view) => view.tab.kind !== 'service' && !view.dormant)
            .sort((left, right) => right.tab.lastActiveAt - left.tab.lastActiveAt)[0]
            ?.tab ?? null;
    if (target && target.kind !== 'service') {
      workspaceTabs.openTerminal(target.hostId, target.sessionId);
    }
  };

  const openHostTerminal = (host: Host) => {
    onOpenSessionsActivity?.();
    setDrawerOpen(false);
    setArtifactOpen(false);
    const existingTab = workspaceTabs.tabs
      .filter(
        (view) =>
          view.tab.kind !== 'service' &&
          view.tab.hostId === host.id &&
          !view.dormant,
      )
      .sort((left, right) => right.tab.lastActiveAt - left.tab.lastActiveAt)[0]
      ?.tab;
    if (existingTab && existingTab.kind !== 'service') {
      workspaceTabs.openTerminal(host.id, existingTab.sessionId);
      return;
    }
    const hostSessions = tabSessionsByHost?.get(host.id) ?? [];
    const candidate =
      hostSessions.find((entry) => !entry.id.startsWith('agy:')) ??
      hostSessions[0] ??
      null;
    if (candidate) {
      workspaceTabs.openTerminal(host.id, candidate.id);
      return;
    }
    onFilterHost?.(host.id);
    onOpenNewSession?.();
  };

  const openWorkspaceTerminal = (node: PaseoWorkspaceNode, hosts: readonly Host[]) => {
    onOpenSessionsActivity?.();
    setDrawerOpen(false);
    setArtifactOpen(false);
    const candidate =
      node.sessions.find((entry) => !entry.archived && !entry.id.startsWith('agy:')) ??
      node.sessions.find((entry) => !entry.archived) ??
      node.sessions[0] ??
      null;
    if (candidate) {
      workspaceTabs.openTerminal(node.hostId, candidate.id, node.workspaceKey);
      return;
    }
    const host = hosts.find((entry) => entry.id === node.hostId);
    if (host) openHostTerminal(host);
  };

  const handoffDraftToTerminal = (draft: string) => {
    if (!selectedHostId || !selectedSessionId) return;
    setTerminalHandoff({
      id: globalThis.crypto.randomUUID(),
      hostId: selectedHostId,
      sessionId: selectedSessionId,
      text: draft,
    });
    workspaceTabs.openTerminal(selectedHostId, selectedSessionId);
    setDrawerOpen(false);
    setArtifactOpen(false);
  };

  return {
    openClaudeTerminal,
    openHostTerminal,
    openWorkspaceTerminal,
    openServiceTab,
    openTerminalTab,
    handoffDraftToTerminal,
  };
}
