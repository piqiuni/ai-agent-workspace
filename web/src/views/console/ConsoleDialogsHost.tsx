import type { Dispatch, SetStateAction } from 'react';
import type {
  Host,
  LogicalProject,
  SessionSummary,
  TaskWorkspace,
  User,
  Workspace,
} from '../../lib/api';
import type { AttentionSnapshot } from '../../lib/desktop';
import { ConsoleDialogs } from './ConsoleDialogs';
import { PmConsoleLayer } from './PmConsoleLayer';
import type { ChatSource } from '../plan/chatIntake';
import type { ConsoleDialogsController } from './useConsoleDialogs';
import type { ConsoleSelection } from './useConsoleSelection';

export function ConsoleDialogsHost({
  dialogs,
  selection,
  user,
  hosts,
  logicalProjects,
  workspaces,
  attention,
  setHosts,
  setLogicalProjects,
  setHostFilter,
  setDrawerOpen,
  setError,
  setSessionsByHost,
  setAttention,
  reloadClaudeCapability,
  refreshAfterProjectImport,
  setHostEnabled,
  retrySessions,
  markIndexedSessionRead,
  openAgent,
  onTaskWorkspaceCreated,
  onSignedOut,
  onOpenChatSource,
}: {
  dialogs: ConsoleDialogsController;
  selection: ConsoleSelection;
  user: User;
  hosts: Host[];
  logicalProjects: LogicalProject[];
  workspaces: Workspace[];
  attention: AttentionSnapshot | null;
  setHosts: Dispatch<SetStateAction<Host[]>>;
  setLogicalProjects: Dispatch<SetStateAction<LogicalProject[]>>;
  setHostFilter: Dispatch<SetStateAction<string>>;
  setDrawerOpen: Dispatch<SetStateAction<boolean>>;
  setError: Dispatch<SetStateAction<string>>;
  setSessionsByHost: Dispatch<SetStateAction<Map<string, SessionSummary[]>>>;
  setAttention: Dispatch<SetStateAction<AttentionSnapshot | null>>;
  reloadClaudeCapability: () => void;
  refreshAfterProjectImport: () => void;
  setHostEnabled: (host: Host, enabled: boolean) => Promise<Host>;
  retrySessions: () => void;
  markIndexedSessionRead: (hostId: string, indexed: SessionSummary) => void;
  openAgent: (hostId: string, sessionId: string, workspaceKey?: string | null) => void;
  onTaskWorkspaceCreated?: (workspace: TaskWorkspace) => void;
  onSignedOut: () => void;
  onOpenChatSource?: (source: ChatSource) => void;
}) {
  return (
    <>
      <PmConsoleLayer
        userId={user.id}
        logicalProjects={logicalProjects}
        workspaces={workspaces}
        onTaskWorkspaceCreated={onTaskWorkspaceCreated}
        onOpenChatSource={onOpenChatSource}
      />
      {dialogs.modalOpen ? (
        <ConsoleDialogs
          user={user}
          hosts={hosts}
          logicalProjects={logicalProjects}
          workspaces={workspaces}
          provider={selection.provider}
          session={selection.session}
          selectedHostId={selection.selectedHostId}
          selectedSessionId={selection.selectedSessionId}
          selectedForkOrigin={selection.selectedForkOrigin}
          attention={attention}
          hostDialog={dialogs.hostDialog}
          newSessionOpen={dialogs.newSessionOpen}
          newSessionProjectId={dialogs.newSessionProjectId}
          newSessionHostId={dialogs.newSessionHostId}
          newSessionCwd={dialogs.newSessionCwd}
          settingsOpen={dialogs.settingsOpen}
          settingsTarget={dialogs.settingsTarget}
          projectImportOpen={dialogs.projectImportOpen}
          inboxOpen={dialogs.inboxOpen}
          tasksOpen={dialogs.tasksOpen}
          delegationReview={dialogs.delegationReview}
          delegationComposeOpen={dialogs.delegationComposeOpen}
          delegationComposePreset={dialogs.delegationComposePreset}
          servicesOpen={dialogs.servicesOpen}
          forkDialog={dialogs.forkDialog}
          sideChatDialog={dialogs.sideChatDialog}
          setHostDialog={dialogs.setHostDialog}
          setNewSessionOpen={dialogs.setNewSessionOpen}
          setNewSessionProjectId={dialogs.setNewSessionProjectId}
          setNewSessionHostId={dialogs.setNewSessionHostId}
          setNewSessionCwd={dialogs.setNewSessionCwd}
          setSettingsOpen={dialogs.setSettingsOpen}
          setProjectImportOpen={dialogs.setProjectImportOpen}
          setInboxOpen={dialogs.setInboxOpen}
          setTasksOpen={dialogs.setTasksOpen}
          setDelegationReview={dialogs.setDelegationReview}
          setDelegationComposeOpen={dialogs.setDelegationComposeOpen}
          setDelegationComposePreset={dialogs.setDelegationComposePreset}
          setServicesOpen={dialogs.setServicesOpen}
          setForkDialog={dialogs.setForkDialog}
          setSideChatDialog={dialogs.setSideChatDialog}
          setHosts={setHosts}
          setLogicalProjects={setLogicalProjects}
          setClaudeCapabilityReload={reloadClaudeCapability}
          setSelectedHostId={selection.setSelectedHostId}
          setSelectedSessionId={selection.setSelectedSessionId}
          setProvider={selection.setProvider}
          setHostFilter={setHostFilter}
          setSession={selection.setSession}
          setDrawerOpen={setDrawerOpen}
          setError={setError}
          setSessionsByHost={setSessionsByHost}
          setAttention={setAttention}
          openNewSession={dialogs.openNewSession}
          refreshAfterProjectImport={refreshAfterProjectImport}
          setHostEnabled={setHostEnabled}
          retrySessions={retrySessions}
          selectSession={selection.selectSession}
          selectForkSource={selection.selectForkSource}
          handleForkCreated={selection.handleForkCreated}
          onTaskWorkspaceCreated={onTaskWorkspaceCreated}
          markIndexedSessionRead={markIndexedSessionRead}
          openAgent={openAgent}
          onSignedOut={onSignedOut}
        />
      ) : null}
    </>
  );
}
