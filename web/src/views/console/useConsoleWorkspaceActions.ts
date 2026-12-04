import type { ServiceInfo } from '../../lib/api';
import type { TerminalDraftHandoff } from '../../lib/terminalHandoff';
import type { WorkspaceTab } from '../../lib/workspaceTabs';
import type { WorkspaceTabsController } from './useWorkspaceTabs';

export function useConsoleWorkspaceActions({
  activeTab,
  selectedHostId,
  selectedSessionId,
  workspaceTabs,
  setTerminalHandoff,
  setDrawerOpen,
  setArtifactOpen,
}: {
  activeTab: WorkspaceTab | null;
  selectedHostId: string | null;
  selectedSessionId: string | null;
  workspaceTabs: WorkspaceTabsController;
  setTerminalHandoff: (
    handoff: (TerminalDraftHandoff & { hostId: string; sessionId: string }) | null,
  ) => void;
  setDrawerOpen: (open: boolean) => void;
  setArtifactOpen: (open: boolean) => void;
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
    openServiceTab,
    openTerminalTab,
    handoffDraftToTerminal,
  };
}
