import { useCallback, useEffect, useState, type Dispatch, type SetStateAction } from 'react';
import { Folder, FolderInput, History, Monitor } from 'lucide-react';
import {
  api,
  type AcpConfigOption,
  type AcpUsage,
  type AgySwarmSnapshot,
  type ApprovalDecision,
  type ApprovalEvent,
  type CrossAgentHandoffResponse,
  type Host,
  type LogicalProject,
  type MediaRef,
  type ServiceInfo,
  type SessionSummary,
  type Workspace,
} from '../../lib/api';
import {
  resolveLatestOutputMetrics,
  type LiveSessionSpeedSample,
} from '../../lib/sessionUsage';
import type { DraftSessionState } from '../../lib/draftSession';
import type { NotificationTarget } from '../../lib/desktop';
import type {
  ClaudeTerminalReadiness,
} from '../../lib/claudeTerminalReadiness';
import { resolveAgyConversationId, resolveEffectiveSessionProvider } from '../../lib/sessionStream';
import type { TerminalDraftHandoff } from '../../lib/terminalHandoff';
import type { SessionOpenProgress } from '../../lib/sessionOpenLifecycle';
import { TranscriptStore, type TurnView } from '../../lib/transcriptStore';
import type { WorkspaceTab, WorkspaceTabKind } from '../../lib/workspaceTabs';
import { Composer } from '../../components/Composer';
import { DraftSessionView } from '../../components/DraftSessionView';
import { TurnLinkChainBar, useTurnLinkChain } from '../../components/HandoffProviderBar';
import { LazyPanel } from '../../components/LazyPanel';
import { SessionUsageMetrics } from '../../components/SessionUsageMetrics';
import { SwarmStatusBanner } from '../../components/swarm/SwarmStatusBanner';
import { Transcript } from '../../components/Transcript';
import { Spinner } from '../../components/ui';
import type { WorkspaceQuickResumeItem } from '../../components/WorkspaceOnboardingCard';
import {
  createExternalBusyNotice,
  reconcileExternalBusyNotice,
  sessionInteractionMode,
  type ExternalBusyNoticeState,
} from '../../lib/readonlySession';
import { useClaudeResumeMode } from '../../lib/claudeMode';
import {
  ExternalBusyFooter,
  ReadonlySessionBanner,
  ReadonlySessionFooter,
} from './ReadonlySessionFooter';
import { SessionOpenNotice } from './SessionOpenNotice';
import { useT } from '../../i18n/store';

export interface ConsoleMainProps {
  userId: string;
  activeTab: WorkspaceTab | null;
  activeTabKind: WorkspaceTabKind | null;
  currentService: ServiceInfo | null;
  services?: readonly ServiceInfo[];
  onSwitchService?: (service: ServiceInfo) => void;
  hosts: Host[];
  visibleHosts: Host[];
  hostsLoading: boolean;
  hostsLoadError: string;
  loadHosts: () => Promise<void>;
  localSetupBusy: boolean;
  setUpLocalHost: () => Promise<void>;
  logicalProjects: LogicalProject[];
  scopeHostName: string;
  visibleSessionCount: number;
  cliProbe: { status: 'unknown' | 'ready' | 'missing' | 'checking'; detail: string };
  recentSessions?: readonly WorkspaceQuickResumeItem[];
  onSelectSession?: (hostId: string, sessionId: string) => void;
  checkCli: () => Promise<void>;
  openNewSession: (projectId?: string | null) => void;
  openProjectImport: () => void;
  setHostDialog: Dispatch<
    SetStateAction<{ host: Host | null; importOpen?: boolean } | null>
  >;
  closeTab: (id: string) => void;
  selectedHostId: string | null;
  selectedSessionId: string | null;
  session: SessionSummary | null;
  selectedHost: Host | null;
  selectedClaude: boolean;
  provider: 'codex' | 'agy' | 'claude-code';
  sessionLoading: boolean;
  sessionOpen?: SessionOpenProgress | null;
  onRetrySession?: () => void;
  hasServerOlder?: boolean;
  loadingOlderHistory?: boolean;
  onLoadServerHistory?: () => void;
  structure: TurnView[];
  store: TranscriptStore;
  approvals: ApprovalEvent[];
  approvalBusyId: string | null;
  notificationTarget?: NotificationTarget | null;
  decideApproval: (
    approval: ApprovalEvent,
    decision: ApprovalDecision,
  ) => Promise<void>;
  showActivity: boolean;
  openLocalFile: (path: string) => void;
  openMedia: (media: MediaRef) => void;
  swarmSnapshot?: AgySwarmSnapshot | null;
  onOpenSwarm?: () => void;
  acpUsage: AcpUsage | null;
  acpConfigOptions: AcpConfigOption[];
  acpConfigBusy: boolean;
  updateAcpConfig: (configId: string, value: string | boolean) => Promise<void>;
  claudeReadiness: ClaudeTerminalReadiness | null;
  claudeWorkspaceBusy: boolean;
  claudeWorkspaceError: string;
  openClaudeTerminal: () => void;
  onOpenHostSettings: () => void;
  prepareClaudeWorkspace: () => Promise<void>;
  activeTurnId: string | null;
  onNativeTerminalHandoff: (draft: string) => void;
  terminalHandoff:
    | (TerminalDraftHandoff & { hostId: string; sessionId: string })
    | null;
  onHandoffPasted: () => void;
  continueReadonlyBusy?: boolean;
  continueReadonlyError?: string;
  onContinueReadonlyInSovrel?: (contextSummary: string) => void;
  draftSession?: DraftSessionState | null;
  workspaces?: Workspace[];
  onChangeDraft?: (next: DraftSessionState) => void;
  onDraftSessionCreated?: (hostId: string, session: SessionSummary) => void;
  onOpenHostTerminal?: (host: Host) => void;
  onSessionRechecked?: (hostId: string, session: SessionSummary) => void;
  onForkConversation?: (
    turnId?: string,
    options?: { contextOnly?: boolean },
  ) => void;
  missingTabNotice?: { tabId: string; sessionId: string; hostId: string } | null;
  onDismissMissingTab?: (tabId: string) => void;
  onHandoffComplete?: (result: CrossAgentHandoffResponse) => void;
}

export function ConsoleMain(props: ConsoleMainProps) {
  const { t } = useT();
  const {
    userId,
    activeTab, activeTabKind, currentService, services = [], onSwitchService, hosts, visibleHosts,
    hostsLoading, hostsLoadError, loadHosts, localSetupBusy, setUpLocalHost,
    logicalProjects, scopeHostName, visibleSessionCount, cliProbe,
    recentSessions = [], onSelectSession, checkCli, openNewSession,
    openProjectImport, setHostDialog, closeTab, selectedHostId, selectedSessionId,
    session, selectedHost, selectedClaude, provider, sessionLoading,
    sessionOpen = null, onRetrySession,
    hasServerOlder = false, loadingOlderHistory = false, onLoadServerHistory,
    structure, store, approvals, approvalBusyId, notificationTarget = null,
    decideApproval, showActivity,
    openLocalFile, openMedia, swarmSnapshot = null, onOpenSwarm, acpUsage,
    acpConfigOptions, acpConfigBusy, updateAcpConfig, claudeReadiness,
    claudeWorkspaceBusy, claudeWorkspaceError, openClaudeTerminal,
    onOpenHostSettings, prepareClaudeWorkspace, activeTurnId,
    onNativeTerminalHandoff, terminalHandoff, onHandoffPasted,
    continueReadonlyBusy = false, continueReadonlyError = '',
    onContinueReadonlyInSovrel, draftSession = null, workspaces = [],
    onChangeDraft, onDraftSessionCreated, onOpenHostTerminal,
    onSessionRechecked, onForkConversation, missingTabNotice = null,
    onDismissMissingTab, onHandoffComplete,
  } = props;

  const handleApprovalDecision = useCallback(
    (approval: ApprovalEvent, decision: ApprovalDecision) => {
      void decideApproval(approval, decision);
    },
    [decideApproval],
  );

  const [claudeResumeMode] = useClaudeResumeMode();
  const [externalBusyNotice, setExternalBusyNotice] =
    useState<ExternalBusyNoticeState | null>(null);
  const [recheckingExternalBusy, setRecheckingExternalBusy] = useState(false);
  const [liveSpeed, setLiveSpeed] = useState<LiveSessionSpeedSample | null>(null);
  const handoffChain = useTurnLinkChain(
    activeTabKind === 'agent' ? selectedHostId : null,
    activeTabKind === 'agent' ? selectedSessionId : null,
  );
  const [checkpointsOpen, setCheckpointsOpen] = useState(false);

  useEffect(() => {
    setExternalBusyNotice(null);
    setRecheckingExternalBusy(false);
    setCheckpointsOpen(false);
  }, [selectedHostId, selectedSessionId]);

  useEffect(() => {
    setExternalBusyNotice((current) => reconcileExternalBusyNotice(current, session));
  }, [session?.id, session?.status, session?.liveOwner, session?.externalBusy]);

  useEffect(() => {
    if (!externalBusyNotice) return;
    const delay = Math.max(0, externalBusyNotice.evidence.expiresAt - Date.now());
    const timer = window.setTimeout(() => {
      setExternalBusyNotice((current) =>
        current?.sessionId === externalBusyNotice.sessionId &&
        current.evidence.expiresAt <= Date.now()
          ? null
          : current,
      );
    }, delay + 20);
    return () => window.clearTimeout(timer);
  }, [externalBusyNotice]);

  const handleRecheckExternalBusy = async () => {
    if (!selectedHostId || !selectedSessionId || recheckingExternalBusy) return;
    setRecheckingExternalBusy(true);
    try {
      const refreshed = selectedSessionId.startsWith('agy:')
        ? (await api.agySession(selectedHostId, selectedSessionId.slice(4))).session
        : (await api.session(selectedHostId, selectedSessionId, { turns: 1, fresh: true }))
            .session;
      onSessionRechecked?.(selectedHostId, refreshed);
      setExternalBusyNotice((current) =>
        reconcileExternalBusyNotice(current, refreshed, { confirmedIdle: true }),
      );
    } catch {
      // Keep the current notice if recheck failed; user can retry.
    } finally {
      setRecheckingExternalBusy(false);
    }
  };

  const effectiveSession =
    session &&
    externalBusyNotice &&
    externalBusyNotice.sessionId === selectedSessionId
      ? {
          ...session,
          status: 'running' as const,
          liveOwner: 'external' as const,
          externalBusy: true,
          externalActivity: externalBusyNotice.evidence,
        }
      : session;

  const running = effectiveSession?.status === 'running';
  const effectiveProvider = resolveEffectiveSessionProvider({
    sessionId: selectedSessionId, session: effectiveSession, provider, selectedClaude,
  });
  const effectiveClaude = effectiveProvider === 'claude-code';
  const agyConversationId = resolveAgyConversationId(selectedSessionId, effectiveSession, effectiveProvider);
  const interactionMode = sessionInteractionMode(selectedSessionId, effectiveSession);
  const readonlyMirror = interactionMode === 'paseo-mirror';
  const externalBusy = interactionMode === 'external-busy';
  const latestMetrics = resolveLatestOutputMetrics({
    usage: acpUsage,
    turns: structure,
    liveSpeed,
    running,
  });
  const showCheckpointTrigger = Boolean(
    !draftSession &&
      activeTabKind === 'agent' &&
      selectedHostId &&
      selectedSessionId &&
      !readonlyMirror,
  );
  const hasUsageBar = Boolean(
    !draftSession &&
      activeTabKind === 'agent' &&
      (acpUsage ||
        latestMetrics.inputTokens !== null ||
        latestMetrics.outputTokens !== null ||
        latestMetrics.cacheHitRate !== null ||
        latestMetrics.tokensPerSecond !== null ||
        latestMetrics.durationMs !== null),
  );

  useEffect(() => {
    if (!running || !selectedHostId || !selectedSessionId || activeTabKind !== 'agent') {
      setLiveSpeed(null);
      return;
    }
    let cancelled = false;
    let timer: number | null = null;
    const poll = async () => {
      if (cancelled || document.hidden) return;
      try {
        const snapshot = await api.usageSpeed();
        if (cancelled) return;
        const hit = snapshot.activeSessions.find(
          (entry) =>
            entry.hostId === selectedHostId && entry.sessionId === selectedSessionId,
        );
        setLiveSpeed(
          hit
            ? {
                active: hit.active,
                currentTps: hit.currentTps,
                outputTokens60s: hit.outputTokens60s,
              }
            : null,
        );
      } catch {
        /* best-effort live speed indicator */
      }
      if (!cancelled) {
        timer = window.setTimeout(() => void poll(), 1_500);
      }
    };
    void poll();
    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [running, selectedHostId, selectedSessionId, activeTabKind]);

  if (draftSession && onChangeDraft && onDraftSessionCreated) {
    return (
      <DraftSessionView
        userId={userId}
        draft={draftSession}
        hosts={hosts}
        workspaces={workspaces}
        claudeResumeMode={claudeResumeMode}
        onChangeDraft={onChangeDraft}
        onSessionCreated={onDraftSessionCreated}
        onOpenTerminal={onOpenHostTerminal}
      />
    );
  }

  return (
    <>
      {missingTabNotice ? (
        <div className="workbench-empty" data-testid="missing-session-tab-notice">
          <section className="workbench-start" aria-label={t('workspace.missingSession.title')}>
            <h1>{t('workspace.missingSession.title')}</h1>
            <p className="workbench-start__detail">{t('workspace.missingSession.detail')}</p>
            <button
              type="button"
              className="button button--small button--accent"
              data-testid="missing-session-close-btn"
              onClick={() => (onDismissMissingTab ?? closeTab)(missingTabNotice.tabId)}
            >
              {t('workspace.missingSession.closeAction')}
            </button>
          </section>
        </div>
      ) : !activeTab ? (
        <div className="workbench-empty">
          {hostsLoading ? (
            <span className="session-loading">
              <Spinner />
              {t('console.start.loadingHosts')}
            </span>
          ) : hostsLoadError && hosts.length === 0 ? (
            <section
              className="workbench-start"
              aria-label={t('console.start.hostsUnavailable')}
            >
              <p className="workbench-start__scope">
                <Folder size={13} aria-hidden="true" />
                <span>{t('common.label.projects')}</span>
                <span aria-hidden="true">·</span>
                <Monitor size={13} aria-hidden="true" />
                <span>{t('console.start.hostsUnavailable')}</span>
              </p>
              <h1>{t('console.start.hostsUnavailable')}</h1>
              <p className="workbench-start__detail">
                {t('console.start.hostsUnavailableDetail')}
              </p>
              <button
                type="button"
                className="button button--small button--accent"
                onClick={() => void loadHosts()}
              >
                {t('common.action.retry')}
              </button>
            </section>
          ) : visibleHosts.length === 0 ? (
            <section
              className="workbench-start"
              aria-label={t('console.start.workspaceOverview')}
            >
              <p className="workbench-start__scope">
                <Folder size={13} aria-hidden="true" />
                <span>{t('common.label.projects')}</span>
                <span aria-hidden="true">·</span>
                <Monitor size={13} aria-hidden="true" />
                <span>
                  {hosts.length === 0 ? t('console.start.noHost') : scopeHostName}
                </span>
              </p>
              <h1>
                {hosts.length === 0
                  ? t('console.start.noHostsConfigured')
                  : t('console.start.noActiveHosts')}
              </h1>
              <p className="workbench-start__detail">
                {hosts.length === 0
                  ? t('console.start.detailLocal')
                  : t('console.start.detailEnable')}
              </p>
              <button
                type="button"
                className="button button--small button--accent"
                disabled={localSetupBusy}
                onClick={() => void setUpLocalHost()}
              >
                {localSetupBusy ? <Spinner /> : null}
                {t('console.start.setupLocal')}
              </button>
            </section>
          ) : logicalProjects.length === 0 ? (
            <section
              className="workbench-start"
              aria-label={t('console.start.importTitle')}
            >
              <p className="workbench-start__scope">
                <Folder size={13} aria-hidden="true" />
                <span>{t('common.label.projects')}</span>
                <span aria-hidden="true">·</span>
                <Monitor size={13} aria-hidden="true" />
                <span>{scopeHostName}</span>
              </p>
              <h1>{t('console.start.importTitle')}</h1>
              <p className="workbench-start__detail">
                {t('console.start.importDetail')}
              </p>
              <button
                type="button"
                className="button button--small button--accent"
                onClick={openProjectImport}
              >
                <FolderInput size={12} aria-hidden="true" />
                {t('common.action.importProjects')}
              </button>
            </section>
          ) : (
            <LazyPanel
              key="onboarding-card"
              cacheKey="onboarding-card"
              label={t('console.start.workspaceOverview')}
              load={() =>
                import('../../components/WorkspaceOnboardingCard').then(
                  (module) => ({
                    default: module.WorkspaceOnboardingCard,
                  }),
                )
              }
              render={(WorkspaceOnboardingCard) => (
                <WorkspaceOnboardingCard
                  scopeHostName={scopeHostName}
                  hostCount={hosts.length}
                  visibleSessionCount={visibleSessionCount}
                  cliProbe={cliProbe}
                  recentSessions={recentSessions}
                  onSelectSession={onSelectSession}
                  onCheckCli={() => void checkCli()}
                  onAddHost={() => setHostDialog({ host: null })}
                  onNewSession={() => openNewSession()}
                />
              )}
            />
          )}
        </div>
      ) : activeTabKind === 'service' ? (
        currentService ? (
          // Keep the memoized lazy chunk tied to the surface it was loaded for.
          <LazyPanel
            key={`service:${activeTab.id}`}
            label={t('console.title.servicePreview')}
            load={() =>
              import('../../components/ServiceTabView').then((module) => ({
                default: module.ServiceTabView,
              }))
            }
            render={(ServiceTabView) => (
              <ServiceTabView
                service={currentService}
                host={
                  hosts.find((entry) => entry.id === currentService.hostId) ?? null
                }
                existingServices={services}
                onSwitchService={onSwitchService}
                onClose={() => closeTab(activeTab.id)}
              />
            )}
          />
        ) : (
          <div className="workbench-empty">
            <section
              className="workbench-start"
              aria-label={t('console.start.serviceUnavailable')}
            >
              <h1>{t('console.start.serviceUnavailable')}</h1>
              <p className="workbench-start__detail">
                {t('console.start.serviceDetail')}
              </p>
              <button
                type="button"
                className="button button--small"
                onClick={() => closeTab(activeTab.id)}
              >
                {t('console.start.closeTab')}
              </button>
            </section>
          </div>
        )
      ) : activeTabKind === 'terminal' &&
        selectedHostId &&
        selectedSessionId ? (
        <LazyPanel
          key={`terminal:${activeTab.id}`}
          label={t('console.terminal.title')}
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
              provider={effectiveProvider}
              handoff={
                terminalHandoff?.hostId === selectedHostId &&
                terminalHandoff.sessionId === selectedSessionId
                  ? terminalHandoff
                  : null
              }
              onHandoffPasted={onHandoffPasted}
              onClose={() => closeTab(activeTab.id)}
            />
          )}
        />
      ) : sessionOpen &&
        (sessionOpen.phase !== 'ready') &&
        structure.length === 0 ? (
        <SessionOpenNotice
          progress={sessionOpen}
          onRetry={onRetrySession}
          onCancel={() => closeTab(activeTab.id)}
        />
      ) : sessionLoading && structure.length === 0 ? (
        <div className="workbench-empty">
          <span className="session-loading">
            <Spinner />
            {t('console.start.openingSession')}
          </span>
        </div>
      ) : (
        <>
          {interactionMode ? (
            <ReadonlySessionBanner sessionId={selectedSessionId} session={effectiveSession} />
          ) : null}
          <TurnLinkChainBar
            links={handoffChain.links}
            currentSessionId={selectedSessionId}
            onSelectLink={(link) => onSelectSession?.(link.hostId, link.sessionId)}
          />
          {showActivity && !effectiveClaude && !readonlyMirror ? (
            <LazyPanel
              key="codex-observer"
              cacheKey="codex-observer"
              label={t('console.action.showActivity')}
              load={() =>
                import('../../components/CodexObserverPanel').then((module) => ({
                  default: module.CodexObserverPanel,
                }))
              }
              render={(CodexObserverPanel) => (
                <CodexObserverPanel
                  hostId={selectedHostId ?? ''}
                  threadId={selectedSessionId ?? ''}
                  enabled={effectiveProvider === 'codex'}
                />
              )}
            />
          ) : null}
          <Transcript
            hostId={selectedHostId}
            sessionId={selectedSessionId}
            structure={structure}
            store={store}
            approvals={approvals}
            approvalBusyId={approvalBusyId}
            focusApprovalId={
              notificationTarget?.kind === 'approval' &&
              notificationTarget.hostId === selectedHostId &&
              notificationTarget.sessionId === selectedSessionId
                ? notificationTarget.requestId
                : null
            }
            onApprovalDecision={handleApprovalDecision}
            showActivity={showActivity && !effectiveClaude && !readonlyMirror}
            onOpenFile={openLocalFile}
            onOpenMedia={openMedia}
            onOpenSwarm={onOpenSwarm}
            onForkTurn={onForkConversation}
            latestUsage={acpUsage}
            hasServerOlder={hasServerOlder}
            loadingOlderHistory={loadingOlderHistory}
            onLoadServerHistory={onLoadServerHistory}
            linkedSegments={handoffChain.segments}
            onSelectLinkedSegment={(link) => onSelectSession?.(link.hostId, link.sessionId)}
          />
        </>
      )}

      {effectiveProvider === 'agy' &&
        activeTabKind === 'agent' &&
        onOpenSwarm &&
        (swarmSnapshot || session?.swarmSummary) ? (
        <SwarmStatusBanner
          snapshot={swarmSnapshot}
          summary={session?.swarmSummary ?? null}
          sessionStatus={session?.status}
          onOpenInspector={onOpenSwarm}
        />
      ) : null}

      {hasUsageBar || showCheckpointTrigger ? (
        <div
          className="acp-usage"
          role="status"
          aria-label={
            effectiveProvider === 'agy'
              ? t('console.acp.status')
              : effectiveProvider === 'claude-code'
                ? t('console.acp.claudeStatus')
                : t('console.acp.codexStatus')
          }
        >
          <div className="acp-usage__inner">
            {hasUsageBar ? (
              <SessionUsageMetrics
                usage={acpUsage}
                turns={structure}
                liveSpeed={liveSpeed}
                running={running}
              />
            ) : null}
            {acpUsage?.cost ? (
              <span className="acp-usage__metric">
                {t('console.acp.cost', {
                  amount: acpUsage.cost.amount,
                  currency: acpUsage.cost.currency,
                })}
              </span>
            ) : null}
            {effectiveProvider === 'agy'
              ? acpConfigOptions
                  .filter(
                    (option) =>
                      option.type === 'select' &&
                      ['thought_level', 'model', 'speed', 'model_config'].includes(
                        option.category ?? '',
                      ),
                  )
                  .map((option) => (
                    <label className="acp-usage__config" key={option.id}>
                      <span>{option.name}</span>
                      <select
                        value={String(option.currentValue)}
                        disabled={acpConfigBusy}
                        onChange={(event) =>
                          void updateAcpConfig(option.id, event.target.value)
                        }
                      >
                        {(option.options ?? []).map((entry) => (
                          <option value={entry.value} key={entry.value}>
                            {entry.name}
                          </option>
                        ))}
                      </select>
                    </label>
                  ))
              : null}
            {showCheckpointTrigger ? (
              <button
                type="button"
                className="checkpoint-trigger"
                data-testid="checkpoint-trigger"
                onClick={() => setCheckpointsOpen(true)}
              >
                <History size={13} aria-hidden="true" />
                <span>{t('checkpoints.action.open')}</span>
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      {checkpointsOpen && selectedHostId && selectedSessionId ? (
        <LazyPanel
          key={`checkpoints:${selectedHostId}:${selectedSessionId}`}
          cacheKey="checkpoint-drawer"
          label={t('checkpoints.title')}
          load={() =>
            import('../../components/CheckpointDrawer').then((module) => ({
              default: module.CheckpointDrawer,
            }))
          }
          render={(CheckpointDrawer) => (
            <CheckpointDrawer
              open={checkpointsOpen}
              hostId={selectedHostId}
              sessionId={selectedSessionId}
              cwd={effectiveSession?.cwd ?? null}
              provider={effectiveProvider}
              latestTurnId={activeTurnId ?? structure.at(-1)?.id ?? null}
              onClose={() => setCheckpointsOpen(false)}
            />
          )}
        />
      ) : null}

      {readonlyMirror && activeTabKind === 'agent' ? (
        <ReadonlySessionFooter
          sessionId={selectedSessionId}
          session={effectiveSession}
          structure={structure}
          store={store}
          continueBusy={continueReadonlyBusy}
          continueError={continueReadonlyError}
          onContinueInSovrel={onContinueReadonlyInSovrel}
        />
      ) : externalBusy && activeTabKind === 'agent' ? (
        <ExternalBusyFooter
          session={effectiveSession}
          notice={
            externalBusyNotice?.sessionId === selectedSessionId
              ? externalBusyNotice.message
              : undefined
          }
          rechecking={recheckingExternalBusy}
          onRecheck={() => void handleRecheckExternalBusy()}
          onBranchToNewConversation={() =>
            onForkConversation?.(undefined, { contextOnly: true })
          }
        />
      ) : effectiveClaude && claudeResumeMode === 'pty-only' && activeTabKind === 'agent' ? (
        <LazyPanel
          key="claude-notice"
          cacheKey="claude-notice"
          label={t('console.claude.checkingCapability')}
          load={() =>
            import('./ClaudeComposerNotice').then((module) => ({
              default: module.ClaudeComposerNotice,
            }))
          }
          render={(ClaudeComposerNotice) => (
            <ClaudeComposerNotice
              readiness={claudeReadiness}
              workspaceBusy={claudeWorkspaceBusy}
              workspaceError={claudeWorkspaceError}
              sessionLoading={sessionLoading}
              onOpenTerminal={openClaudeTerminal}
              onOpenHostSettings={onOpenHostSettings}
              onPrepareWorkspace={() => void prepareClaudeWorkspace()}
            />
          )}
        />
      ) : activeTabKind === 'agent' &&
        selectedHostId &&
        selectedSessionId ? (
        <Composer
          userId={userId}
          hostId={selectedHostId}
          sessionId={selectedSessionId}
          provider={effectiveProvider}
          agyConversationId={agyConversationId}
          running={running}
          activeTurnId={activeTurnId}
          sessionModel={effectiveSession?.model ?? null}
          sessionEffort={effectiveSession?.reasoningEffort ?? null}
          usage={acpUsage}
          cwd={effectiveSession?.cwd ?? null}
          onNativeTerminalHandoff={onNativeTerminalHandoff}
          onHandoffComplete={(result) => {
            handoffChain.applyLinks(result.links, result.groupId);
            if (onHandoffComplete) {
              onHandoffComplete(result);
            } else if (selectedHostId && result.targetSessionId !== selectedSessionId) {
              onSelectSession?.(selectedHostId, result.targetSessionId);
            }
          }}
          onExternalBusy={(message) => {
            if (selectedSessionId) {
              setExternalBusyNotice(
                createExternalBusyNotice(selectedSessionId, message, session),
              );
            }
          }}
        />
      ) : null}
    </>
  );
}
