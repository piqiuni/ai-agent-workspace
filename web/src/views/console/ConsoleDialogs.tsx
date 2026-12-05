import type { Dispatch, SetStateAction } from 'react';
import {
  type Host,
  type LogicalProject,
  type NewSessionResult,
  type PluginWorkflowPreset,
  type SessionSummary,
  type User,
  type Workspace,
} from '../../lib/api';
import { desktopBridge, type AttentionSnapshot } from '../../lib/desktop';
import { useT } from '../../i18n/store';
import '../../i18n/settingsCatalogs';
import { resolveWorkspaceKeyForSession } from '../../lib/workspaceTabs';
import { LazyPanel } from '../../components/LazyPanel';

type Setter<T> = Dispatch<SetStateAction<T>>;

export interface ConsoleDialogsProps {
  user: User;
  hosts: Host[];
  logicalProjects: LogicalProject[];
  workspaces: Workspace[];
  provider: 'codex' | 'agy' | 'claude-code';
  session: SessionSummary | null;
  selectedHostId: string | null;
  selectedSessionId: string | null;
  selectedForkOrigin: {
    id: string;
    sourceProviderId: string;
    sourceHostId: string;
    sourceNativeId: string;
  } | null;
  attention: AttentionSnapshot | null;
  hostDialog: { host: Host | null; importOpen?: boolean } | null;
  newSessionOpen: boolean;
  newSessionProjectId: string | null;
  newSessionHostId?: string | null;
  newSessionCwd?: string | null;
  settingsOpen: boolean;
  projectImportOpen: boolean;
  inboxOpen: boolean;
  tasksOpen: boolean;
  delegationReview: { initialId: string | null } | null;
  delegationComposeOpen: boolean;
  delegationComposePreset?: PluginWorkflowPreset | null;
  servicesOpen: boolean;
  forkDialog:
    | { kind: 'create'; hostId: string; source: SessionSummary }
    | { kind: 'details'; forkId: string }
    | null;
  setHostDialog: Setter<{ host: Host | null; importOpen?: boolean } | null>;
  setNewSessionOpen: Setter<boolean>;
  setNewSessionProjectId: Setter<string | null>;
  setNewSessionHostId?: Setter<string | null>;
  setNewSessionCwd?: Setter<string | null>;
  setSettingsOpen: Setter<boolean>;
  setProjectImportOpen: Setter<boolean>;
  setInboxOpen: Setter<boolean>;
  setTasksOpen: Setter<boolean>;
  setDelegationReview: Setter<{ initialId: string | null } | null>;
  setDelegationComposeOpen: Setter<boolean>;
  setDelegationComposePreset?: Setter<PluginWorkflowPreset | null>;
  setServicesOpen: Setter<boolean>;
  setForkDialog: Setter<
    | { kind: 'create'; hostId: string; source: SessionSummary }
    | { kind: 'details'; forkId: string }
    | null
  >;
  setHosts: Setter<Host[]>;
  setLogicalProjects: Setter<LogicalProject[]>;
  setClaudeCapabilityReload: Setter<number>;
  setSelectedHostId: Setter<string | null>;
  setSelectedSessionId: Setter<string | null>;
  setProvider: Setter<'codex' | 'agy' | 'claude-code'>;
  setHostFilter: Setter<string>;
  setSession: Setter<SessionSummary | null>;
  setDrawerOpen: Setter<boolean>;
  setError: Setter<string>;
  setSessionsByHost: Setter<Map<string, SessionSummary[]>>;
  setAttention: Setter<AttentionSnapshot | null>;
  openNewSession: (projectId?: string | null) => void;
  refreshAfterProjectImport: () => void;
  setHostEnabled: (host: Host, enabled: boolean) => Promise<Host>;
  retrySessions: () => void;
  selectSession: (hostId: string, sessionId: string) => void;
  selectForkSource: (source: {
    sourceProviderId: string;
    sourceHostId: string;
    sourceNativeId: string;
  }) => void;
  handleForkCreated: (hostId: string, created: SessionSummary) => void;
  markIndexedSessionRead: (hostId: string, indexed: SessionSummary) => void;
  openAgent: (hostId: string, sessionId: string, workspaceKey?: string | null) => void;
  onSignedOut: () => void;
}

export function ConsoleDialogs(props: ConsoleDialogsProps) {
  const { t } = useT();
  const {
    user,
    hosts,
    logicalProjects,
    workspaces,
    provider,
    session,
    selectedHostId,
    selectedSessionId,
    selectedForkOrigin,
    attention,
    hostDialog,
    newSessionOpen,
    newSessionProjectId,
    newSessionHostId = null,
    newSessionCwd = null,
    settingsOpen,
    projectImportOpen,
    inboxOpen,
    tasksOpen,
    delegationReview,
    delegationComposeOpen,
    delegationComposePreset = null,
    servicesOpen,
    forkDialog,
    setHostDialog,
    setNewSessionOpen,
    setNewSessionProjectId,
    setNewSessionHostId,
    setNewSessionCwd,
    setSettingsOpen,
    setProjectImportOpen,
    setInboxOpen,
    setTasksOpen,
    setDelegationReview,
    setDelegationComposeOpen,
    setDelegationComposePreset,
    setServicesOpen,
    setForkDialog,
    setHosts,
    setLogicalProjects,
    setClaudeCapabilityReload,
    setSelectedHostId,
    setSelectedSessionId,
    setProvider,
    setHostFilter,
    setSession,
    setDrawerOpen,
    setError,
    setSessionsByHost,
    setAttention,
    openNewSession,
    refreshAfterProjectImport,
    setHostEnabled,
    retrySessions,
    selectSession,
    selectForkSource,
    handleForkCreated,
    markIndexedSessionRead,
    openAgent,
    onSignedOut,
  } = props;

  return (
    <>
      {hostDialog ? (
        <LazyPanel
          label={t('common.action.hostSettings')}
          onClose={() => setHostDialog(null)}
          load={() =>
            import('../HostDialog').then((module) => ({
              default: module.HostDialog,
            }))
          }
          render={(HostDialog) => (
            <HostDialog
              host={hostDialog.host}
              initialImportOpen={hostDialog.importOpen === true}
              onClose={() => setHostDialog(null)}
              onSaved={(saved: Host) => {
                setHosts((current) => {
                  const exists = current.some((entry) => entry.id === saved.id);
                  return exists
                    ? current.map((entry) => (entry.id === saved.id ? saved : entry))
                    : [...current, saved];
                });
                if (saved.id === selectedHostId && selectedSessionId?.startsWith('claude:')) {
                  setClaudeCapabilityReload((key) => key + 1);
                }
              }}
              onDeleted={(id: string) => {
                setHosts((current) => current.filter((entry) => entry.id !== id));
                if (selectedHostId === id) {
                  setSelectedHostId(null);
                  setSelectedSessionId(null);
                }
              }}
            />
          )}
        />
      ) : null}

      {newSessionOpen ? (
        <LazyPanel
          label={t('common.action.newSession')}
          onClose={() => {
            setNewSessionOpen(false);
            setNewSessionProjectId(null);
            setNewSessionHostId?.(null);
            setNewSessionCwd?.(null);
          }}
          load={() =>
            import('../NewSessionDialog').then((module) => ({
              default: module.NewSessionDialog,
            }))
          }
          render={(NewSessionDialog) => (
            <NewSessionDialog
              hosts={hosts}
              projects={logicalProjects}
              initialHostId={newSessionHostId ?? selectedHostId}
              initialProjectId={newSessionProjectId}
              initialProvider={provider === 'agy' ? 'agy' : 'codex'}
              initialCwd={newSessionCwd ?? session?.cwd ?? null}
              onClose={() => {
                setNewSessionOpen(false);
                setNewSessionProjectId(null);
                setNewSessionHostId?.(null);
                setNewSessionCwd?.(null);
              }}
              onCreated={(hostId: string, result: NewSessionResult) => {
                setProvider(result.provider);
                setHostFilter(hostId);
                setSelectedHostId(hostId);
                setSelectedSessionId(result.sessionId);
                const createdSession: SessionSummary = {
                  ...result.session,
                  provider: result.provider,
                  nativeId:
                    result.provider === 'agy'
                      ? result.session.conversationId ??
                        result.session.id.replace(/^agy:/, '')
                      : result.session.id,
                };
                setSession(createdSession);
                setNewSessionOpen(false);
                setNewSessionProjectId(null);
                setNewSessionHostId?.(null);
                setNewSessionCwd?.(null);
                setDrawerOpen(false);
                setError('');
                setSessionsByHost((current) => {
                  const next = new Map(current);
                  const existing = next.get(hostId) ?? [];
                  next.set(hostId, [
                    createdSession,
                    ...existing.filter((entry) => entry.id !== createdSession.id),
                  ]);
                  return next;
                });
                const managed = [
                  ...logicalProjects.flatMap((project) => project.workspaces),
                  ...workspaces,
                ];
                const workspaceKey = resolveWorkspaceKeyForSession(
                  hostId,
                  createdSession.cwd,
                  managed,
                  createdSession.workspaceId,
                );
                openAgent(hostId, createdSession.id, workspaceKey);
                markIndexedSessionRead(hostId, createdSession);
              }}
            />
          )}
        />
      ) : null}

      {settingsOpen ? (
        <LazyPanel
          label={t('common.label.settings')}
          onClose={() => setSettingsOpen(false)}
          load={() =>
            import('../SettingsDrawer').then((module) => ({
              default: module.SettingsDrawer,
            }))
          }
          render={(SettingsDrawer) => (
            <SettingsDrawer
              user={user}
              hosts={hosts}
              logicalProjects={logicalProjects}
              onLogicalProjectsChange={setLogicalProjects}
              onProjectsImported={refreshAfterProjectImport}
              onSetHostEnabled={setHostEnabled}
              onAddHost={() => {
                setSettingsOpen(false);
                setHostDialog({ host: null });
              }}
              onImportSshConfig={() => {
                setSettingsOpen(false);
                setHostDialog({ host: null, importOpen: true });
              }}
              onEditHost={(host: Host) => {
                setSettingsOpen(false);
                setHostDialog({ host });
              }}
              onClose={() => setSettingsOpen(false)}
              onAttentionMutedChange={(muted: boolean) => {
                void desktopBridge.setAttentionMuted(muted);
              }}
              onNewSession={(projectId: string | null) => openNewSession(projectId)}
              onSignedOut={onSignedOut}
              onDelegateTask={() => {
                setDelegationComposeOpen(true);
              }}
            />
          )}
        />
      ) : null}

      {projectImportOpen ? (
        <LazyPanel
          label={t('common.action.importProjects')}
          onClose={() => setProjectImportOpen(false)}
          load={() =>
            import('../ProjectImportDialog').then((module) => ({
              default: module.ProjectImportDialog,
            }))
          }
          render={(ProjectImportDialog) => (
            <ProjectImportDialog
              hosts={hosts}
              logicalProjects={logicalProjects}
              onClose={() => setProjectImportOpen(false)}
              onImported={refreshAfterProjectImport}
            />
          )}
        />
      ) : null}

      {inboxOpen ? (
        <LazyPanel
          label={t('common.label.approvalInbox')}
          onClose={() => setInboxOpen(false)}
          load={() =>
            import('../ApprovalInboxDialog').then((module) => ({
              default: module.ApprovalInboxDialog,
            }))
          }
          render={(ApprovalInboxDialog) => (
            <ApprovalInboxDialog
              hosts={hosts}
              attention={attention}
              onClose={() => setInboxOpen(false)}
              onOpenSession={(hostId: string, threadId: string) => {
                setInboxOpen(false);
                selectSession(hostId, threadId);
              }}
              onReviewDelegation={(delegationId: string) => {
                setInboxOpen(false);
                setDelegationReview({ initialId: delegationId });
              }}
              onHostRecovered={retrySessions}
              onAcknowledgeCompletions={
                desktopBridge.hasNativeShell
                  ? async () => {
                      const snapshot =
                        await desktopBridge.acknowledgeAttentionCompletions();
                      if (snapshot) setAttention(snapshot);
                    }
                  : undefined
              }
            />
          )}
        />
      ) : null}

      {tasksOpen ? (
        <LazyPanel
          label={t('console.action.tasks')}
          onClose={() => setTasksOpen(false)}
          load={() =>
            import('../TasksDialog').then((module) => ({
              default: module.TasksDialog,
            }))
          }
          render={(TasksDialog) => (
            <TasksDialog
              hosts={hosts}
              onClose={() => setTasksOpen(false)}
              onOpenApprovalInbox={() => {
                setTasksOpen(false);
                setInboxOpen(true);
              }}
            />
          )}
        />
      ) : null}

      {delegationReview ? (
        <LazyPanel
          label={t('common.action.review')}
          onClose={() => setDelegationReview(null)}
          load={() =>
            import('../DelegationReviewDialog').then((module) => ({
              default: module.DelegationReviewDialog,
            }))
          }
          render={(DelegationReviewDialog) => (
            <DelegationReviewDialog
              hosts={hosts}
              initialDelegationId={delegationReview.initialId}
              userId={user.id}
              onClose={() => setDelegationReview(null)}
            />
          )}
        />
      ) : null}

      {delegationComposeOpen ? (
        <LazyPanel
          label={t('settings.security.delegateTask')}
          onClose={() => {
            setDelegationComposeOpen(false);
            setDelegationComposePreset?.(null);
          }}
          load={() =>
            import('../DelegationComposeDialog').then((module) => ({
              default: module.DelegationComposeDialog,
            }))
          }
          render={(DelegationComposeDialog) => (
            <DelegationComposeDialog
              hosts={hosts}
              workspaces={workspaces}
              sessionHostId={selectedHostId}
              sessionProviderId={session?.provider ?? provider}
              sessionId={selectedSessionId}
              userId={user.id}
              initialPreset={delegationComposePreset}
              onClose={() => {
                setDelegationComposeOpen(false);
                setDelegationComposePreset?.(null);
              }}
              onCreated={(delegationId: string) => {
                setDelegationComposeOpen(false);
                setDelegationComposePreset?.(null);
                setDelegationReview({ initialId: delegationId });
              }}
            />
          )}
        />
      ) : null}

      {servicesOpen ? (
        <LazyPanel
          label={t('settings.section.webServices')}
          onClose={() => setServicesOpen(false)}
          load={() =>
            import('../ServicesDialog').then((module) => ({
              default: module.ServicesDialog,
            }))
          }
          render={(ServicesDialog) => (
            <ServicesDialog
              hosts={hosts}
              initialHostId={selectedHostId}
              onClose={() => setServicesOpen(false)}
            />
          )}
        />
      ) : null}

      {forkDialog?.kind === 'create' ? (
        <LazyPanel
          label={t('console.action.forkConversation')}
          onClose={() => setForkDialog(null)}
          load={() =>
            import('../ForkDialogs').then((module) => ({
              default: module.ForkSessionDialog,
            }))
          }
          render={(ForkSessionDialog) => (
            <ForkSessionDialog
              source={forkDialog.source}
              sourceHostId={forkDialog.hostId}
              hosts={hosts}
              onClose={() => setForkDialog(null)}
              onCreated={handleForkCreated}
              onOpenSource={() => {
                const source = sourceIdentityForDialog(forkDialog.source, forkDialog.hostId);
                if (source) selectForkSource(source);
              }}
            />
          )}
        />
      ) : forkDialog?.kind === 'details' ? (
        <LazyPanel
          label={t('console.action.forkDetails')}
          onClose={() => setForkDialog(null)}
          load={() =>
            import('../ForkDialogs').then((module) => ({
              default: module.ForkDetailsDialog,
            }))
          }
          render={(ForkDetailsDialog) => (
            <ForkDetailsDialog
              forkId={forkDialog.forkId}
              onClose={() => setForkDialog(null)}
              onOpenSource={() => {
                if (selectedForkOrigin) selectForkSource(selectedForkOrigin);
              }}
            />
          )}
        />
      ) : null}
    </>
  );
}

function sourceIdentityForDialog(
  source: SessionSummary,
  hostId: string,
): { sourceProviderId: 'codex' | 'agy'; sourceHostId: string; sourceNativeId: string } | null {
  const providerId = source.provider;
  if (providerId !== 'codex' && providerId !== 'agy') return null;
  const nativeId =
    source.nativeId ??
    source.conversationId ??
    (providerId === 'agy' ? source.id.replace(/^agy:/, '') : source.id);
  return nativeId
    ? { sourceProviderId: providerId, sourceHostId: hostId, sourceNativeId: nativeId }
    : null;
}
