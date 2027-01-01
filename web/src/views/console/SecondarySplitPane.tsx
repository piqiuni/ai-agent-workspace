import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';
import {
  type AcpUsage,
  type AgySwarmSnapshot,
  type AgySwarmSummary,
  type AgySwarmUpdateEvent,
  type ApprovalDecision,
  type ApprovalEvent,
  type Host,
  type MediaRef,
  type ServiceInfo,
  type SessionStatus,
  type SessionSummary,
  type UsageTrustedTpsMetrics,
} from '../../lib/api';
import {
  resolveSessionStream,
  sessionProviderFor,
} from '../../lib/sessionStream';
import { TranscriptStore, type TurnView } from '../../lib/transcriptStore';
import type { SessionOpenProgress } from '../../lib/sessionOpenLifecycle';
import type { WorkspaceTab } from '../../lib/workspaceTabs';
import { LazyPanel } from '../../components/LazyPanel';
import { ComposerContextIndicator } from '../../components/ComposerContextIndicator';
import { Transcript } from '../../components/Transcript';
import { resolveConcreteModel } from '../../lib/cliModelCatalog';
import { useT } from '../../i18n/store';
import { useSessionActions } from './useSessionActions';
import { useSessionStream } from './useSessionStream';
import { SessionOpenNotice } from './SessionOpenNotice';
import {
  useConsoleSplitPane,
  type ConsoleSplitPaneController,
} from './useConsoleSplitPane';
import type { WorkspaceTabsController } from './useWorkspaceTabs';
import type { WorkspaceTabItem } from '../../components/WorkspaceTabBar';

export interface UseSecondarySplitSessionOptions {
  userId?: string | null;
  secondaryTab: WorkspaceTab | null;
  hosts: Host[];
  services: ServiceInfo[];
  tabSessionsByHost: Map<string, SessionSummary[]>;
  streamRetryKey: number;
  markReadSession: (key: string) => void;
  markIndexedSessionRead: (hostId: string, indexed: SessionSummary) => void;
  patchSessionSummary: (
    hostId: string,
    sessionId: string,
    next: SessionSummary,
  ) => void;
  patchSessionStatus: (
    hostId: string,
    sessionId: string,
    status: SessionStatus,
  ) => void;
  patchSessionSwarmSummary?: (
    hostId: string,
    sessionId: string,
    swarmSummary: AgySwarmSummary | null,
  ) => void;
  setRunningStarts: Dispatch<SetStateAction<Map<string, number | null>>>;
  setError: Dispatch<SetStateAction<string>>;
}

export interface SecondarySplitSessionState {
  tab: WorkspaceTab | null;
  hostId: string | null;
  sessionId: string | null;
  host: Host | null;
  session: SessionSummary | null;
  service: ServiceInfo | null;
  selectedClaude: boolean;
  store: TranscriptStore;
  structure: TurnView[];
  approvals: ApprovalEvent[];
  acpUsage: AcpUsage | null;
  trustedTps: UsageTrustedTpsMetrics | null;
  swarmEvent: AgySwarmUpdateEvent | null;
  swarmSnapshot: AgySwarmSnapshot | null;
  sessionLoading: boolean;
  sessionOpen: SessionOpenProgress;
  hasServerOlder: boolean;
  loadingOlderHistory: boolean;
  loadFullHistory: () => Promise<void>;
  approvalBusyId: string | null;
  decideApproval: (
    approval: ApprovalEvent,
    decision: ApprovalDecision,
  ) => Promise<void>;
}

/**
 * Maintains an isolated TranscriptStore and live session stream for the
 * secondary split pane so it never interferes with the primary pane's stream.
 */
export function useSecondarySplitSession({
  userId = null,
  secondaryTab,
  hosts,
  services,
  tabSessionsByHost,
  streamRetryKey,
  markReadSession,
  markIndexedSessionRead,
  patchSessionSummary,
  patchSessionStatus,
  patchSessionSwarmSummary,
  setRunningStarts,
  setError,
}: UseSecondarySplitSessionOptions): SecondarySplitSessionState {
  const store = useRef(new TranscriptStore()).current;
  const hostId =
    secondaryTab && secondaryTab.kind !== 'service' ? secondaryTab.hostId : null;
  const sessionId =
    secondaryTab && secondaryTab.kind !== 'service'
      ? secondaryTab.sessionId
      : null;
  const selectedClaude = sessionProviderFor(sessionId) === 'claude-code';
  const host = hosts.find((entry) => entry.id === hostId) ?? null;
  const service =
    secondaryTab?.kind === 'service'
      ? services.find(
          (entry) =>
            entry.hostId === secondaryTab.hostId &&
            entry.id === secondaryTab.serviceId,
        ) ?? null
      : null;

  const indexedSession = useMemo(
    () =>
      hostId && sessionId
        ? tabSessionsByHost
            .get(hostId)
            ?.find((entry) => entry.id === sessionId) ?? null
        : null,
    [hostId, sessionId, tabSessionsByHost],
  );
  const [session, setSession] = useState<SessionSummary | null>(indexedSession);

  useEffect(() => {
    setSession(indexedSession);
  }, [hostId, sessionId, indexedSession]);

  const streamRef = useMemo(
    () =>
      secondaryTab?.kind === 'agent'
        ? resolveSessionStream({
            hostId,
            sessionId,
            provider: sessionProviderFor(sessionId),
            surface: 'agent',
          })
        : null,
    [hostId, secondaryTab?.kind, sessionId],
  );

  const stream = useSessionStream({
    userId,
    store,
    streamRef,
    tabSessionsByHost,
    selectedHostId: hostId,
    selectedClaude,
    streamRetryKey,
    markReadSession,
    markIndexedSessionRead,
    patchSessionSummary,
    patchSessionStatus,
    patchSessionSwarmSummary,
    setSession,
    setRunningStarts,
    setError,
  });

  const { approvalBusyId, decideApproval } = useSessionActions({
    hostId,
    sessionId,
    onApprovalResolved: stream.removeApproval,
    onConfigOptions: stream.setAcpConfigOptions,
    onError: setError,
  });

  return {
    tab: secondaryTab,
    hostId,
    sessionId,
    host,
    session,
    service,
    selectedClaude,
    store,
    structure: stream.structure,
    approvals: stream.approvals,
    acpUsage: stream.acpUsage,
    trustedTps: stream.trustedTps,
    swarmEvent: stream.swarmEvent,
    swarmSnapshot: stream.swarmSnapshot,
    sessionLoading: stream.sessionLoading,
    sessionOpen: stream.sessionOpen,
    hasServerOlder: stream.hasServerOlder,
    loadingOlderHistory: stream.loadingOlderHistory,
    loadFullHistory: stream.loadFullHistory,
    approvalBusyId,
    decideApproval,
  };
}

export interface SecondarySplitPaneProps {
  secondary: SecondarySplitSessionState;
  hosts: Host[];
  showActivity: boolean;
  openLocalFile: (path: string) => void;
  openMedia: (media: MediaRef) => void;
  onOpenSwarm?: () => void;
  onCloseTab: (tabId: string) => void;
  onRetrySession?: () => void;
}

/**
 * Renders any non-primary Agent, Terminal, or Service tab in the secondary pane.
 */
export function SecondarySplitPane({
  secondary,
  hosts,
  showActivity,
  openLocalFile,
  openMedia,
  onOpenSwarm,
  onCloseTab,
  onRetrySession,
}: SecondarySplitPaneProps) {
  const { t } = useT();
  const { tab } = secondary;
  if (!tab) return null;

  if (tab.kind === 'service') {
    if (secondary.service) {
      return (
        <LazyPanel
          key={`split-service:${tab.id}`}
          label={t('console.title.servicePreview')}
          load={() =>
            import('../../components/ServiceTabView').then((module) => ({
              default: module.ServiceTabView,
            }))
          }
          render={(ServiceTabView) => (
            <ServiceTabView
              service={secondary.service!}
              host={hosts.find((entry) => entry.id === secondary.service!.hostId) ?? null}
              onClose={() => onCloseTab(tab.id)}
            />
          )}
        />
      );
    }
    return (
      <div className="workbench-empty">
        <section
          className="workbench-start"
          aria-label={t('console.start.serviceUnavailable')}
        >
          <h1>{t('console.start.serviceUnavailable')}</h1>
          <p className="workbench-start__detail">{t('console.start.serviceDetail')}</p>
          <button
            type="button"
            className="button button--small"
            onClick={() => onCloseTab(tab.id)}
          >
            {t('console.start.closeTab')}
          </button>
        </section>
      </div>
    );
  }

  if (tab.kind === 'terminal' && secondary.hostId && secondary.sessionId) {
    return (
      <LazyPanel
        key={`split-terminal:${tab.id}`}
        label={t('console.terminal.title')}
        load={() =>
          import('../../components/TerminalPanel').then((module) => ({
            default: module.TerminalPanel,
          }))
        }
        render={(TerminalPanel) => (
          <TerminalPanel
            hostId={secondary.hostId!}
            sessionId={secondary.sessionId!}
            cwd={secondary.session?.cwd ?? null}
            hostKind={secondary.host?.kind ?? null}
            provider={
              secondary.selectedClaude
                ? 'claude-code'
                : secondary.sessionId?.startsWith('agy:') ||
                    secondary.session?.provider === 'agy'
                  ? 'agy'
                  : 'codex'
            }
            handoff={null}
            onHandoffPasted={() => {}}
            onClose={() => onCloseTab(tab.id)}
          />
        )}
      />
    );
  }

  if (
    secondary.sessionOpen.phase !== 'ready' &&
    secondary.structure.length === 0
  ) {
    return (
      <SessionOpenNotice
        progress={secondary.sessionOpen}
        onRetry={onRetrySession}
        onCancel={() => onCloseTab(tab.id)}
      />
    );
  }

  const secondaryProvider = secondary.selectedClaude
    ? 'claude-code'
    : secondary.sessionId?.startsWith('agy:') || secondary.session?.provider === 'agy'
      ? 'agy'
      : 'codex';
  const secondaryModel = resolveConcreteModel({
    provider: secondaryProvider,
    sessionModel: secondary.session?.model ?? null,
  });

  return (
    <>
      <Transcript
        sessionId={secondary.sessionId}
        structure={secondary.structure}
        store={secondary.store}
        approvals={secondary.approvals}
        approvalBusyId={secondary.approvalBusyId}
        onApprovalDecision={(approval, decision) =>
          void secondary.decideApproval(approval, decision)
        }
        showActivity={showActivity && !secondary.selectedClaude}
        onOpenFile={openLocalFile}
        onOpenMedia={openMedia}
        onOpenSwarm={onOpenSwarm}
        hasServerOlder={secondary.hasServerOlder}
        loadingOlderHistory={secondary.loadingOlderHistory}
        onLoadServerHistory={() => {
          void secondary.loadFullHistory();
        }}
      />
      <div className="split-pane__context-bar">
        <ComposerContextIndicator
          usage={secondary.acpUsage}
          model={secondaryModel.id}
          provider={secondaryProvider}
          telemetryUnavailable={secondary.structure.length > 0 && !secondary.acpUsage}
        />
      </div>
    </>
  );
}

export interface UseConsoleSplitStageOptions {
  userId: string;
  workspaceTabs: WorkspaceTabsController;
  tabItems: WorkspaceTabItem[];
  hosts: Host[];
  services: ServiceInfo[];
  tabSessionsByHost: Map<string, SessionSummary[]>;
  streamRetryKey: number;
  modalOpen: boolean;
  shortcutsEnabled: boolean;
  markReadSession: (key: string) => void;
  markIndexedSessionRead: (hostId: string, indexed: SessionSummary) => void;
  patchSessionSummary: (
    hostId: string,
    sessionId: string,
    next: SessionSummary,
  ) => void;
  patchSessionStatus: (
    hostId: string,
    sessionId: string,
    status: SessionStatus,
  ) => void;
  patchSessionSwarmSummary?: (
    hostId: string,
    sessionId: string,
    swarmSummary: AgySwarmSummary | null,
  ) => void;
  setRunningStarts: Dispatch<SetStateAction<Map<string, number | null>>>;
  setError: Dispatch<SetStateAction<string>>;
}

export interface ConsoleSplitStageController {
  splitPane: ConsoleSplitPaneController;
  secondaryTab: WorkspaceTab | null;
  secondaryTitle: string;
  secondarySplit: SecondarySplitSessionState;
  inspectorFollowsSecondary: boolean;
  selectWorkspaceTab: (id: string) => void;
  closeWorkspaceTab: (id?: string) => void;
  swapPanes: () => void;
}

/**
 * Coordinates ConsoleView's 2-pane split controller, secondary session stream,
 * tab selection/close promotion, and Inspector focus synchronization.
 */
export function useConsoleSplitStage({
  userId,
  workspaceTabs,
  tabItems,
  hosts,
  services,
  tabSessionsByHost,
  streamRetryKey,
  modalOpen,
  shortcutsEnabled,
  markReadSession,
  markIndexedSessionRead,
  patchSessionSummary,
  patchSessionStatus,
  patchSessionSwarmSummary,
  setRunningStarts,
  setError,
}: UseConsoleSplitStageOptions): ConsoleSplitStageController {
  const liveTabIds = useMemo(
    () => workspaceTabs.tabs.filter((entry) => !entry.dormant).map((entry) => entry.tab.id),
    [workspaceTabs.tabs],
  );
  const splitPane = useConsoleSplitPane({
    userId,
    workspaceKey: workspaceTabs.activeWorkspaceKey,
    primaryTabId: workspaceTabs.activeId,
    availableTabIds: liveTabIds,
    modalOpen,
    shortcuts: shortcutsEnabled,
  });
  const secondaryTab = useMemo(
    () =>
      splitPane.secondaryTabId
        ? workspaceTabs.tabs.find(
            (entry) => entry.tab.id === splitPane.secondaryTabId && !entry.dormant,
          )?.tab ?? null
        : null,
    [splitPane.secondaryTabId, workspaceTabs.tabs],
  );
  const secondaryTitle = useMemo(
    () =>
      splitPane.secondaryTabId
        ? tabItems.find((item) => item.id === splitPane.secondaryTabId)?.title ?? ''
        : '',
    [splitPane.secondaryTabId, tabItems],
  );
  const secondarySplit = useSecondarySplitSession({
    userId,
    secondaryTab,
    hosts,
    services,
    tabSessionsByHost,
    streamRetryKey,
    markReadSession,
    markIndexedSessionRead,
    patchSessionSummary,
    patchSessionStatus,
    patchSessionSwarmSummary,
    setRunningStarts,
    setError,
  });

  const selectWorkspaceTab = (id: string) => {
    if (splitPane.secondaryTabId && id === splitPane.secondaryTabId) {
      splitPane.focusPane('secondary');
      return;
    }
    workspaceTabs.select(id);
    splitPane.focusPane('primary');
  };

  const closeWorkspaceTab = (id?: string) => {
    const target = id ?? workspaceTabs.activeId;
    if (!target) return;
    const promoteSecondary =
      target === splitPane.primaryTabId && splitPane.secondaryTabId
        ? splitPane.secondaryTabId
        : null;
    splitPane.handleTabClosed(target);
    workspaceTabs.close(target);
    if (promoteSecondary && promoteSecondary !== target) {
      workspaceTabs.select(promoteSecondary);
    }
  };

  const swapPanes = () => {
    const nextPrimary = splitPane.secondaryTabId;
    splitPane.swapPanes();
    if (nextPrimary) workspaceTabs.select(nextPrimary);
  };

  return {
    splitPane,
    secondaryTab,
    secondaryTitle,
    secondarySplit,
    inspectorFollowsSecondary:
      splitPane.focusedPane === 'secondary' && secondaryTab !== null,
    selectWorkspaceTab,
    closeWorkspaceTab,
    swapPanes,
  };
}
