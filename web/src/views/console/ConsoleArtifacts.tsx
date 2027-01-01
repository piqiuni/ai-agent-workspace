import { useState, type PointerEvent as ReactPointerEvent } from 'react';
import {
  type AcpUsage,
  type AgySwarmSnapshot,
  type AgySwarmUpdateEvent,
  type ApprovalDecision,
  type ApprovalEvent,
  type Host,
  type MediaRef,
  type ServiceInfo,
  type SessionSummary,
  type UsageTrustedTpsMetrics,
} from '../../lib/api';
import {
  extractAgyConversationId,
  isAgySession,
  liveSwarmCount,
} from '../../lib/agySwarmModel';
import type { TerminalDraftHandoff } from '../../lib/terminalHandoff';
import { TranscriptStore, type TurnView } from '../../lib/transcriptStore';
import type { InspectorMode } from '../../components/WorkspaceHeader';
import type { WorkspaceTab } from '../../lib/workspaceTabs';
import { LazyPanel } from '../../components/LazyPanel';
import { useT } from '../../i18n/store';

if ((import.meta as ImportMeta & { env?: Record<string, unknown> }).env) {
  void import('../../styles/components/15-agy-swarm.css');
}

export interface ConsoleArtifactsProps {
  artifactOpen: boolean;
  panelMode: InspectorMode;
  resizing: 'rail' | 'artifact' | null;
  startResize: (
    side: 'rail' | 'artifact',
    event: ReactPointerEvent<HTMLElement>,
  ) => void;
  services: ServiceInfo[];
  hosts: Host[];
  activeTab: WorkspaceTab | null;
  openServiceTab: (service: ServiceInfo) => void;
  setArtifactOpen: (open: boolean) => void;
  selectedHostId: string | null;
  selectedSessionId: string | null;
  session: SessionSummary | null;
  activeCwd?: string | null;
  selectedHost: Host | null;
  selectedClaude: boolean;
  preview: MediaRef | null;
  setPreview: (preview: MediaRef | null) => void;
  openMedia: (media: MediaRef) => void;
  openMediaTabs?: MediaRef[];
  activeMediaTabId?: string | null;
  fileOpenError?: string;
  onDismissFileOpenError?: () => void;
  onSelectMediaTab?: (tabId: string) => void;
  onCloseMediaTab?: (tabId: string) => void;
  onCloseOtherMediaTabs?: (keepTabId: string) => void;
  onRevealFile?: (tab: MediaRef) => void;
  onOpenDefault?: (tab: MediaRef) => void;
  onCopyPath?: (tab: MediaRef) => void;
  onDownloadFile?: (tab: MediaRef) => void;
  structure: TurnView[];
  store: TranscriptStore;
  approvals: ApprovalEvent[];
  approvalBusyId: string | null;
  decideApproval: (
    approval: ApprovalEvent,
    decision: ApprovalDecision,
  ) => Promise<void>;
  selectSession: (hostId: string, sessionId: string) => void;
  swarmSnapshot?: AgySwarmSnapshot | null;
  swarmEvent?: AgySwarmUpdateEvent | null;
  hostSessions?: readonly SessionSummary[];
  liveUsage?: AcpUsage | null;
  trustedTps?: UsageTrustedTpsMetrics | null;
  terminalHandoff:
    | (TerminalDraftHandoff & { hostId: string; sessionId: string })
    | null;
  onHandoffPasted: () => void;
}

export function ConsoleArtifacts(props: ConsoleArtifactsProps) {
  const { t } = useT();
  const {
    artifactOpen,
    panelMode,
    resizing,
    startResize,
    services,
    hosts,
    activeTab,
    openServiceTab,
    setArtifactOpen,
    selectedHostId,
    selectedSessionId,
    session,
    activeCwd = null,
    selectedHost,
    selectedClaude,
    preview,
    setPreview,
    openMedia,
    openMediaTabs,
    activeMediaTabId,
    fileOpenError,
    onDismissFileOpenError,
    onSelectMediaTab,
    onCloseMediaTab,
    onCloseOtherMediaTabs,
    onRevealFile,
    onOpenDefault,
    onCopyPath,
    onDownloadFile,
    structure,
    store,
    approvals,
    approvalBusyId,
    decideApproval,
    selectSession,
    swarmSnapshot = null,
    swarmEvent = null,
    hostSessions = [],
    liveUsage = null,
    trustedTps = null,
    terminalHandoff,
    onHandoffPasted,
  } = props;

  const agyConversationId = extractAgyConversationId(selectedSessionId, session);
  const hasSwarm = Boolean(
    session?.swarmSummary?.hasSwarm ||
      swarmEvent?.summary?.hasSwarm ||
      swarmSnapshot?.summary?.hasSwarm,
  );
  const defaultOrchestrationTab: 'swarm' | 'worker' =
    hasSwarm || isAgySession(selectedSessionId, session) ? 'swarm' : 'worker';
  const sessionScopeKey = `${selectedHostId ?? ''}:${selectedSessionId ?? ''}`;
  const [orchestrationChoice, setOrchestrationChoice] = useState<{
    scope: string;
    tab: 'swarm' | 'worker';
  } | null>(null);
  const activeOrchestrationTab: 'swarm' | 'worker' =
    orchestrationChoice && orchestrationChoice.scope === sessionScopeKey
      ? orchestrationChoice.tab
      : defaultOrchestrationTab;
  const swarmActiveCount = liveSwarmCount(
    swarmEvent?.summary?.activeCount ??
      swarmSnapshot?.summary?.activeCount ??
      session?.swarmSummary?.activeCount ??
      0,
    session?.status,
  );

  if (
    !artifactOpen ||
    !(
      panelMode === 'preview' ||
      panelMode === 'worker' ||
      panelMode === 'git' ||
      (session && (!selectedClaude || panelMode === 'terminal'))
    )
  ) {
    return null;
  }

  const gitCwd = session?.cwd ?? activeCwd ?? null;

  return (
    <>
      <div
        className={`pane-splitter pane-splitter--artifact${
          resizing === 'artifact' ? ' pane-splitter--active' : ''
        }`}
        role="separator"
        aria-label={t('console.action.resizeArtifact')}
        onPointerDown={(event) => startResize('artifact', event)}
      />
      {panelMode === 'worker' ? (
        <div className="orchestration-inspector">
          <div
            className="orchestration-switch"
            role="tablist"
            aria-label={t('swarm.panel.switcherLabel')}
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeOrchestrationTab === 'swarm'}
              className={`orchestration-switch__tab${
                activeOrchestrationTab === 'swarm' ? ' is-active' : ''
              }`}
              onClick={() =>
                setOrchestrationChoice({ scope: sessionScopeKey, tab: 'swarm' })
              }
            >
              <span>{t('swarm.panel.tabSwarm')}</span>
              {swarmActiveCount > 0 ? (
                <span className="orchestration-switch__badge">{swarmActiveCount}</span>
              ) : null}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeOrchestrationTab === 'worker'}
              className={`orchestration-switch__tab${
                activeOrchestrationTab === 'worker' ? ' is-active' : ''
              }`}
              onClick={() =>
                setOrchestrationChoice({ scope: sessionScopeKey, tab: 'worker' })
              }
            >
              <span>{t('swarm.panel.tabWorker')}</span>
            </button>
          </div>
          {activeOrchestrationTab === 'swarm' ? (
            <LazyPanel
              key="orchestration-swarm"
              cacheKey="orchestration-swarm"
              label={t('swarm.panel.title')}
              onClose={() => setArtifactOpen(false)}
              load={() =>
                import('../../components/swarm/AgySwarmPanel').then((module) => ({
                  default: module.AgySwarmPanel,
                }))
              }
              render={(AgySwarmPanel) => (
                <AgySwarmPanel
                  hostId={selectedHostId}
                  conversationId={agyConversationId}
                  initialSnapshot={swarmSnapshot}
                  liveUpdate={swarmEvent}
                  hostSessions={hostSessions}
                  currentSessionId={selectedSessionId}
                  sessionStatus={session?.status}
                  onOpenSession={selectSession}
                  onClose={() => setArtifactOpen(false)}
                />
              )}
            />
          ) : (
            <LazyPanel
              key="orchestration-worker"
              cacheKey="orchestration-worker"
              label={t('worker.title')}
              onClose={() => setArtifactOpen(false)}
              load={() =>
                import('../../components/CodexWorkerPanel').then((module) => ({
                  default: module.CodexWorkerPanel,
                }))
              }
              render={(CodexWorkerPanel) => (
                <CodexWorkerPanel
                  onClose={() => setArtifactOpen(false)}
                  activeHostId={selectedHostId}
                  activeSessionId={selectedSessionId}
                  activeIdentityKey={session?.identityKey ?? null}
                  onOpenSession={selectSession}
                />
              )}
            />
          )}
        </div>
      ) : panelMode === 'git' ? (
        <LazyPanel
          key="inspector-git"
          cacheKey="inspector-git"
          label={t('git.panel.title')}
          onClose={() => setArtifactOpen(false)}
          load={() =>
            import('../../components/GitDiffPanel').then((module) => ({
              default: module.GitDiffPanel,
            }))
          }
          render={(GitDiffPanel) => (
            <GitDiffPanel
              hostId={selectedHostId}
              cwd={gitCwd}
              hostKind={selectedHost?.kind ?? null}
              onClose={() => setArtifactOpen(false)}
            />
          )}
        />
      ) : panelMode === 'preview' ? (
        <LazyPanel
          key="inspector-preview"
          cacheKey="inspector-preview"
          label={t('console.title.servicePreview')}
          onClose={() => setArtifactOpen(false)}
          load={() =>
            import('../../components/ServicePanel').then((module) => ({
              default: module.ServicePanel,
            }))
          }
          render={(ServicePanel) => (
            <ServicePanel
              services={services}
              hosts={hosts}
              activeServiceId={
                activeTab?.kind === 'service' ? activeTab.serviceId : null
              }
              onOpenService={openServiceTab}
              onClose={() => setArtifactOpen(false)}
            />
          )}
        />
      ) : panelMode === 'terminal' ? (
        <LazyPanel
          key="inspector-terminal"
          cacheKey="inspector-terminal"
          label={t('console.terminal.title')}
          onClose={() => setArtifactOpen(false)}
          load={() =>
            import('../../components/TerminalPanel').then((module) => ({
              default: module.TerminalPanel,
            }))
          }
          render={(TerminalPanel) => (
            <TerminalPanel
              hostId={selectedHostId}
              sessionId={selectedSessionId}
              cwd={session?.cwd ?? null}
              hostKind={selectedHost?.kind ?? null}
              provider={
                selectedClaude
                  ? 'claude-code'
                  : isAgySession(selectedSessionId, session)
                    ? 'agy'
                    : 'codex'
              }
              handoff={
                terminalHandoff?.hostId === selectedHostId &&
                terminalHandoff.sessionId === selectedSessionId
                  ? terminalHandoff
                  : null
              }
              onHandoffPasted={onHandoffPasted}
              onClose={() => setArtifactOpen(false)}
            />
          )}
        />
      ) : session ? (
        <LazyPanel
          key="inspector-artifact"
          cacheKey="inspector-artifact"
          label={t('console.action.openArtifact')}
          onClose={() => setArtifactOpen(false)}
          load={() =>
            import('../../components/ArtifactPanel').then((module) => ({
              default: module.ArtifactPanel,
            }))
          }
          render={(ArtifactPanel) => (
            <ArtifactPanel
              session={session}
              hostId={selectedHostId}
              hostKind={selectedHost?.kind ?? null}
              preview={preview}
              onClearPreview={() => setPreview(null)}
              onOpenMedia={openMedia}
              openMediaTabs={openMediaTabs}
              activeMediaTabId={activeMediaTabId}
              fileOpenError={fileOpenError}
              onDismissFileOpenError={onDismissFileOpenError}
              onSelectMediaTab={onSelectMediaTab}
              onCloseMediaTab={onCloseMediaTab}
              onCloseOtherMediaTabs={onCloseOtherMediaTabs}
              onRevealFile={onRevealFile}
              onOpenDefault={onOpenDefault}
              onCopyPath={onCopyPath}
              onDownloadFile={onDownloadFile}
              structure={structure}
              store={store}
              approvals={approvals}
              approvalBusyId={approvalBusyId}
              onApprovalDecision={(approval: ApprovalEvent, decision: ApprovalDecision) =>
                void decideApproval(approval, decision)
              }
              onOpenSession={selectSession}
              liveUsage={liveUsage}
              trustedTps={trustedTps}
              onClose={() => setArtifactOpen(false)}
            />
          )}
        />
      ) : null}
    </>
  );
}
