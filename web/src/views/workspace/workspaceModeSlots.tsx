import type { ReactNode } from 'react';
import type { SessionSummary, TaskWorkspace } from '../../lib/api';
import { taskWorkspaceKeyFor } from '../../lib/workspaceContextMenu';
import type { RailProps } from '../../components/Rail';
import type { WorkspaceTabItem } from '../../components/WorkspaceTabBar';
import type { HistorySessionItem } from '../../components/WorkspaceHistoryMenu';
import type { SessionContextMenuHandlers } from '../../lib/sessionContextMenu';
import type { PaseoWorkspaceNode } from '../../lib/projectGroups';
import { WorkspaceOnlyRail } from './WorkspaceOnlyRail';
import { WorkspaceSessionTabBar } from './WorkspaceSessionTabBar';

export interface WorkspaceModeSlotsInput {
  railProps: RailProps;
  workspaceSessionsByHost?: Map<string, SessionSummary[]>;
  taskWorkspaces?: TaskWorkspace[];
  activeWorkspaceName: string;
  activeWorkspaceKey: string | null;
  openTabCounts: ReadonlyMap<string, number>;
  tabItems: WorkspaceTabItem[];
  activeTabId: string | null;
  compactHeader: boolean;
  workspaceSessions: readonly HistorySessionItem[];
  archivedSessions: readonly HistorySessionItem[];
  loadingArchived: boolean;
  openSessionKeys: ReadonlySet<string>;
  activeSessionKey: string | null;
  secondaryTabId: string | null;
  onSelectWorkspace: (node: PaseoWorkspaceNode) => void;
  onSelectSession?: (node: PaseoWorkspaceNode, session: SessionSummary) => void;
  onSelectTaskWorkspace?: (workspace: TaskWorkspace) => void;
  onNewSessionForTaskWorkspace?: (workspace: TaskWorkspace) => void;
  onCreateTaskWorkspace?: (input: {
    hostId: string;
    projectCwd: string;
    projectName: string;
    defaultWorktree?: boolean;
  }) => void;
  onRenameTaskWorkspace?: (workspace: TaskWorkspace) => void;
  onManageTaskWorkspaceTags?: (workspace: TaskWorkspace) => void;
  onToggleArchiveTaskWorkspace?: (workspace: TaskWorkspace, archived: boolean) => void;
  onOpenTaskWorkspaceFolder?: (workspace: TaskWorkspace) => void;
  onOpenProjectFolder?: (hostId: string, cwd: string) => void;
  standaloneActions?: {
    onCreate?: (hostId: string) => void;
    onTogglePin?: (node: PaseoWorkspaceNode, pinned: boolean) => void;
    onRequestArchive?: (node: PaseoWorkspaceNode) => void;
  };
  onSelectTab: (id: string) => void;
  onCloseTab: (id: string) => void;
  onCloseOtherTabs: (keepId: string) => void;
  onSelectWorkspaceSession: (hostId: string, sessionId: string, workspaceKey?: string | null) => void;
  onNewSession: () => void;
  onOpenTerminal: () => void;
  onOpenServices: () => void;
  onSplitTab?: (tabId: string) => void;
  onLoadArchived: () => void;
  onCloseDrawer: () => void;
  sessionContextHandlers?: SessionContextMenuHandlers;
}

export interface WorkspaceModeSlots {
  desktopRail: ReactNode;
  drawerRail: ReactNode;
  tabBar: ReactNode;
}

export function buildWorkspaceModeSlots(
  input: WorkspaceModeSlotsInput,
): WorkspaceModeSlots {
  const { railProps } = input;
  const sharedRail = {
    hosts: railProps.hosts,
    sessionsByHost: input.workspaceSessionsByHost ?? railProps.sessionsByHost,
    projectsByHost: railProps.projectsByHost,
    logicalProjects: railProps.logicalProjects,
    workspaces: railProps.workspaces,
    taskWorkspaces: input.taskWorkspaces,
    loadingSessions: railProps.loadingSessions,
    hostFilter: railProps.hostFilter,
    selectedWorkspaceKey: input.activeWorkspaceKey,
    selectedHostId: railProps.selectedHostId,
    selectedSessionId: railProps.selectedSessionId,
    unread: railProps.unread,
    approvalCounts: railProps.approvalCounts,
    openTabCounts: input.openTabCounts,
    indexWarning: railProps.indexWarning,
    onHostFilter: railProps.onHostFilter,
    onRetrySessions: railProps.onRetrySessions,
    onRetryHost: railProps.onRetryHost,
    onSelectWorkspace: input.onSelectWorkspace,
    onSelectSession: input.onSelectSession,
    onSelectTaskSession: (tw: TaskWorkspace, session: SessionSummary) => {
      input.onSelectTaskWorkspace?.(tw);
      input.onSelectWorkspaceSession(
        tw.hostId,
        session.id,
        taskWorkspaceKeyFor(tw.hostId, tw.id),
      );
    },
    onSelectTaskWorkspace: input.onSelectTaskWorkspace,
    onNewSessionForTaskWorkspace: input.onNewSessionForTaskWorkspace,
    onCreateTaskWorkspace: input.onCreateTaskWorkspace,
    onRenameTaskWorkspace: input.onRenameTaskWorkspace,
    onManageTaskWorkspaceTags: input.onManageTaskWorkspaceTags,
    onToggleArchiveTaskWorkspace: input.onToggleArchiveTaskWorkspace,
    onOpenTaskWorkspaceFolder: input.onOpenTaskWorkspaceFolder,
    onOpenProjectFolder: input.onOpenProjectFolder,
    onOpenWorkspaceTerminal: railProps.onOpenWorkspaceTerminal,
    onVerifyWorkspace: railProps.onVerifyWorkspace,
    sessionContextHandlers: input.sessionContextHandlers,
    standaloneActions: input.standaloneActions,
    onNewSessionForWorkspace: (node: PaseoWorkspaceNode) => {
      railProps.onNewSessionForWorkspace?.(node);
    },
    onManageWorkspace: railProps.onManageWorkspace,
    onImportProjects: () => railProps.onImportProjects?.(),
    onAddHost: railProps.onAddHost,
    onOpenSettings: railProps.onOpenSettings,
    onOpenProjectSettings: railProps.onOpenProjectSettings,
    onOpenUsage: railProps.onOpenUsage,
  };

  return {
    desktopRail: <WorkspaceOnlyRail {...sharedRail} />,
    drawerRail: (
      <WorkspaceOnlyRail {...sharedRail} drawer onCloseDrawer={input.onCloseDrawer} />
    ),
    tabBar: (
      <WorkspaceSessionTabBar
        workspaceName={input.activeWorkspaceName}
        workspaceKey={input.activeWorkspaceKey}
        items={input.tabItems}
        activeId={input.activeTabId}
        compact={input.compactHeader}
        workspaceSessions={input.workspaceSessions}
        archivedSessions={input.archivedSessions}
        loadingArchived={input.loadingArchived}
        openSessionKeys={input.openSessionKeys}
        activeSessionKey={input.activeSessionKey}
        unread={railProps.unread}
        secondaryTabId={input.secondaryTabId}
        onSelect={input.onSelectTab}
        onClose={input.onCloseTab}
        onCloseOthers={input.onCloseOtherTabs}
        onSelectWorkspaceSession={input.onSelectWorkspaceSession}
        onNewSession={input.onNewSession}
        onOpenTerminal={input.onOpenTerminal}
        onOpenServices={input.onOpenServices}
        onSplitTab={input.onSplitTab}
        onLoadArchived={input.onLoadArchived}
        sessionContextHandlers={input.sessionContextHandlers}
      />
    ),
  };
}
