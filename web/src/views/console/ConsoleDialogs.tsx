import type { Dispatch, SetStateAction } from 'react';
import {
  type Host,
  type LogicalProject,
  type NewSessionResult,
  type PluginWorkflowPreset,
  type SessionSummary,
  type TaskWorkspace,
  type User,
  type Workspace,
} from '../../lib/api';
import { desktopBridge, type AttentionSnapshot } from '../../lib/desktop';
import { useT } from '../../i18n/store';
import '../../i18n/settingsCatalogs';
import { resolveWorkspaceKeyForSession } from '../../lib/workspaceTabs';
import { LazyPanel, preloadLazyPanel } from '../../components/LazyPanel';
import type { SettingsTargetRequest } from './useConsoleDialogs';

const loadSettingsDrawer = () =>
  Promise.all([
    import('../SettingsDrawer'),
    typeof document !== 'undefined'
      ? import('../../styles/components/12b-settings-pairing.css').catch(() => undefined)
      : Promise.resolve(),
  ]).then(([module]) => ({
    default: module.SettingsDrawer,
  }));

const loadHostDialog = () =>
  import('../HostDialog').then((module) => ({
    default: module.HostDialog,
  }));

const loadProjectWorkspaceSettings = () =>
  import('../ProjectWorkspaceSettings').then((module) => ({
    default: module.ProjectWorkspaceSettings,
  }));

/**
 * Warms heavy dialog module caches without mounting DOM or React state, so
 * opening Settings / HostDialog renders with zero Loading flash while closed
 * dialogs stay completely unmounted in WebView2.
 */
export function preloadConsoleDialogs(): Promise<void> {
  return Promise.all([
    preloadLazyPanel('dialog:settings', loadSettingsDrawer).catch(() => undefined),
    preloadLazyPanel('dialog:host', loadHostDialog).catch(() => undefined),
    preloadLazyPanel('dialog:project-workspace-settings', loadProjectWorkspaceSettings).catch(
      () => undefined,
    ),
  ]).then(() => undefined);
}

function preloadIdleDialogs(): Promise<void> {
  return preloadLazyPanel('dialog:host', loadHostDialog).then(() => undefined, () => undefined);
}

/** Schedules idle prewarming of heavy dialog chunks using requestIdleCallback. */
export function scheduleIdleDialogPreload(fallbackDelayMs = 1500): () => void {
  // Only the light HostDialog chunk is prewarmed on idle; Settings and the
  // project settings chunks load on first click to keep idle JS heap lean.
  if (typeof window === 'undefined') return () => {};
  const win = window as Window & {
    requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
    cancelIdleCallback?: (id: number) => void;
  };
  if (typeof win.requestIdleCallback === 'function') {
    const id = win.requestIdleCallback(() => {
      void preloadIdleDialogs();
    }, { timeout: fallbackDelayMs + 1000 });
    return () => {
      win.cancelIdleCallback?.(id);
    };
  }
  const timer = window.setTimeout(() => {
    void preloadIdleDialogs();
  }, fallbackDelayMs);
  return () => {
    window.clearTimeout(timer);
  };
}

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
  selectedForkOrigin?: {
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
  settingsTarget?: SettingsTargetRequest | null;
  projectImportOpen: boolean;
  inboxOpen: boolean;
  tasksOpen: boolean;
  delegationReview: { initialId: string | null } | null;
  delegationComposeOpen: boolean;
  delegationComposePreset?: PluginWorkflowPreset | null;
  servicesOpen: boolean;
  forkDialog:
    | {
        kind: 'create';
        hostId: string;
        source: SessionSummary;
        contextOnly?: boolean;
      }
    | { kind: 'details'; forkId: string }
    | null;
  sideChatDialog: {
    hostId: string;
    source: SessionSummary;
  } | null;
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
    | {
        kind: 'create';
        hostId: string;
        source: SessionSummary;
        contextOnly?: boolean;
      }
    | { kind: 'details'; forkId: string }
    | null
  >;
  setSideChatDialog: Setter<{
    hostId: string;
    source: SessionSummary;
  } | null>;
  setHosts: Setter<Host[]>;
  setLogicalProjects: Setter<LogicalProject[]>;
  setClaudeCapabilityReload: Setter<number>;
  setSelectedHostId: (value: string | null) => void;
  setSelectedSessionId: (value: string | null) => void;
  setProvider: (value: 'codex' | 'agy' | 'claude-code') => void;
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
  onTaskWorkspaceCreated?: (workspace: TaskWorkspace) => void;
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
    settingsTarget = null,
    projectImportOpen,
    inboxOpen,
    tasksOpen,
    delegationReview,
    delegationComposeOpen,
    delegationComposePreset = null,
    servicesOpen,
    forkDialog,
    sideChatDialog,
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
    setSideChatDialog,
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
    onTaskWorkspaceCreated,
    markIndexedSessionRead,
    openAgent,
    onSignedOut,
  } = props;

  return (
    <>
      {settingsOpen ? (
        <LazyPanel
          cacheKey="dialog:settings"
          label={t('common.label.settings')}
          onClose={() => setSettingsOpen(false)}
          load={loadSettingsDrawer}
          render={(SettingsDrawer) => (
            <SettingsDrawer
              user={user}
              hosts={hosts}
              logicalProjects={logicalProjects}
              onLogicalProjectsChange={setLogicalProjects}
              onProjectsImported={refreshAfterProjectImport}
              onSetHostEnabled={setHostEnabled}
              onAddHost={() => setHostDialog({ host: null })}
              onImportSshConfig={() => setHostDialog({ host: null, importOpen: true })}
              onEditHost={(host: Host) => setHostDialog({ host })}
              onClose={() => setSettingsOpen(false)}
              onAttentionMutedChange={(muted: boolean) => {
                void desktopBridge.setAttentionMuted(muted);
              }}
              onNewSession={(projectId: string | null) => openNewSession(projectId)}
              onSignedOut={onSignedOut}
              onDelegateTask={() => {
                setDelegationComposeOpen(true);
              }}
              initialGroup={settingsTarget?.group}
              initialSection={settingsTarget?.section}
              settingsTargetRevision={settingsTarget?.revision}
            />
          )}
        />
      ) : null}

      {hostDialog ? (
        <LazyPanel
          cacheKey="dialog:host"
          label={t('common.action.hostSettings')}
          onClose={() => setHostDialog(null)}
          load={loadHostDialog}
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
          cacheKey="dialog:new-session"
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

      {projectImportOpen ? (
        <LazyPanel
          cacheKey="dialog:project-import"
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
              onPaseoImported={refreshAfterProjectImport}
            />
          )}
        />
      ) : null}

      {inboxOpen ? (
        <LazyPanel
          cacheKey="dialog:approval-inbox"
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
          cacheKey="dialog:tasks"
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
          cacheKey="dialog:delegation-review"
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
          cacheKey="dialog:delegation-compose"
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
          cacheKey="dialog:services"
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
          cacheKey="dialog:fork-create"
          label={t('console.action.forkConversation')}
          onClose={() => setForkDialog(null)}
          load={() =>
            import('../../components/SessionForkDialog').then((module) => ({
              default: module.SessionForkDialog,
            }))
          }
          render={(SessionForkDialog) => (
            <SessionForkDialog
              source={forkDialog.source}
              sourceHostId={forkDialog.hostId}
              hosts={hosts}
              contextOnly={forkDialog.contextOnly === true}
              onClose={() => setForkDialog(null)}
              onCreated={handleForkCreated}
              onTaskWorkspaceCreated={onTaskWorkspaceCreated}
            />
          )}
        />
      ) : forkDialog?.kind === 'details' ? (
        <LazyPanel
          cacheKey="dialog:fork-details"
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

      {sideChatDialog ? (
        <LazyPanel
          cacheKey="dialog:side-chat"
          label={t('console.action.sideChat')}
          onClose={() => setSideChatDialog(null)}
          load={() =>
            import('../../components/SideChatDialog').then((module) => ({
              default: module.SideChatDialog,
            }))
          }
          render={(SideChatDialog) => (
            <SideChatDialog
              source={sideChatDialog.source}
              sourceHostId={sideChatDialog.hostId}
              hosts={hosts}
              onClose={() => setSideChatDialog(null)}
              onCreated={handleForkCreated}
            />
          )}
        />
      ) : null}
    </>
  );
}
