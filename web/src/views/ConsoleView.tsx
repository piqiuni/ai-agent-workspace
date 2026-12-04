import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from 'react';
import { X } from 'lucide-react';
import {
  api,
  type Host,
  type ProviderId,
  type SessionStatus,
  type User,
  type Workspace,
} from '../lib/api';
import { desktopBridge } from '../lib/desktop';
import { attachActivityOpen } from '../lib/activityOpen';
import { TranscriptStore } from '../lib/transcriptStore';
import {
  resolveSessionStream,
  sessionProviderFor,
} from '../lib/sessionStream';
import { summarizeSessionIndexWarnings } from '../lib/sessionIndexWarnings';
import { Rail } from '../components/Rail';
import { WorkspaceHistoryMenu } from '../components/WorkspaceHistoryMenu';
import { IconButton } from '../components/ui';
import { ActivityCanvasHost } from './shell/ActivityCanvasHost';
import { ActivityShell } from './shell/ActivityShell';
import {
  DEFAULT_ACTIVITY_ID,
  useActivityRegistry,
  type ActivityId,
} from './shell/activityRegistry';
import { ConsoleArtifacts } from './console/ConsoleArtifacts';
import { ConsoleDialogsHost } from './console/ConsoleDialogsHost';
import { ConsoleHeader } from './console/ConsoleHeader';
import { ConsoleMain } from './console/ConsoleMain';
import {
  SecondarySplitPane,
  useConsoleSplitStage,
} from './console/SecondarySplitPane';
import { SessionActions } from './console/SessionActions';
import { SplitStage } from './console/SplitStage';
import {
  activeServiceFor,
  buildWorkspaceTabItems,
  deriveProjectTitle,
  inspectorAvailability,
  unreadSessionKeys,
} from './console/consoleViewModel';
import { useConsoleNavigation } from './console/useConsoleNavigation';
import { useConsoleDialogs } from './console/useConsoleDialogs';
import { useConsoleHostActions } from './console/useConsoleHostActions';
import { useClaudeWorkspace } from './console/useClaudeWorkspace';
import { useAttentionBridge } from './console/useAttentionBridge';
import { useConsoleFileOpener } from './console/useConsoleFileOpener';
import { useConsoleSelection } from './console/useConsoleSelection';
import { useServicesCatalog } from './console/useServicesCatalog';
import { useConsoleWorkspaceActions } from './console/useConsoleWorkspaceActions';
import { useHostsData } from './console/useHostsData';
import { mergeKnownSessionIndex, useSessionIndex } from './console/useSessionIndex';
import { useWorkspaceTabs } from './console/useWorkspaceTabs';
import { usePaseoWorkspace } from './console/usePaseoWorkspace';
import { useSessionActions } from './console/useSessionActions';
import { useSessionIndexWriter } from './console/useSessionIndexWriter';
import { useSessionArchiveToggle } from './console/useSessionArchiveToggle';
import {
  mergeIndexedRunningStarts,
  useRunningStartBackfill,
} from './console/useRunningStartBackfill';
import { useSessionStream } from './console/useSessionStream';
import { useWorkbenchPanels } from './console/useWorkbenchPanels';
import {
  archiveToggleBlockedReason,
  lastRunningTurnView,
  messageOf,
} from './console/sessionEvents';
import { useT } from '../i18n/store';

export { archiveToggleBlockedReason };

export function ConsoleView({ user, onSignedOut }: { user: User; onSignedOut: () => void }) {
  const { t } = useT();
  const store = useRef(new TranscriptStore()).current;
  const activities = useActivityRegistry();
  const [activeActivity, setActiveActivity] = useState<ActivityId>(DEFAULT_ACTIVITY_ID);
  const { hosts, setHosts, hostsLoading, hostsLoadError, loadHosts } = useHostsData();
  const { services } = useServicesCatalog(hosts);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [archivedView, setArchivedView] = useState(false);
  const [hostFilter, setHostFilter] = useState('all');
  const [providerFilter, setProviderFilter] = useState<ProviderId | 'all'>('all');
  const [statusFilter, setStatusFilter] = useState<SessionStatus | 'all'>('all');
  const [projectFilter, setProjectFilter] = useState('all');
  const [search, setSearch] = useState('');
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [streamRetryKey, setStreamRetryKey] = useState(0);
  const [showActivity, setShowActivity] = useState(false);
  const [error, setError] = useState('');
  const { attention, setAttention, attentionCount } = useAttentionBridge();
  const dialogs = useConsoleDialogs();
  const {
    setHostDialog, setForkDialog, setNewSessionOpen, setNewSessionProjectId,
    setInboxOpen, setSettingsOpen, setServicesOpen, modalOpen, openNewSession, openProjectImport,
  } = dialogs;
  const [runningStarts, setRunningStarts] = useState<Map<string, number | null>>(new Map());
  const {
    artifactOpen, setArtifactOpen, panelMode, setPanelMode, preview, setPreview,
    terminalHandoff, setTerminalHandoff, railWidth, artifactWidth, resizing,
    startResize, showInspector, openMedia,
  } = useWorkbenchPanels();
  const { drawerOpen, setDrawerOpen, railCollapsed, setRailCollapsed, compactHeader } =
    useConsoleNavigation({ onNarrowArtifact: () => setArtifactOpen(false) });
  const {
    sessionsByHost, knownSessionsByHost, setSessionsByHost, setKnownSessionsByHost,
    projectsByHost, logicalProjects, setLogicalProjects, sessionsLoading, sessionsLoaded,
    sessionsLoadError, indexWarnings, retrySessions,
  } = useSessionIndex({
    hosts, hostFilter, search, archivedView, providerFilter, statusFilter, projectFilter,
    onWorkspacesLoaded: setWorkspaces,
    onSessionsMerged: (mergedSessions) =>
      setRunningStarts((current) => mergeIndexedRunningStarts(current, mergedSessions)),
  });

  // Validity follows the union of the filtered index and every row this Host
  // has reported before. A search debounce or live-status refresh therefore
  // cannot turn the open tab into "missing" and swap the active session.
  const tabSessionsByHost = useMemo(
    () =>
      mergeKnownSessionIndex(
        knownSessionsByHost,
        sessionsByHost,
        hosts.filter((host) => host.enabled !== false).map((host) => host.id),
      ),
    [knownSessionsByHost, sessionsByHost, hosts],
  );

  const {
    readMap,
    markReadSession,
    markIndexedSessionRead,
    patchSessionStatus,
    patchSessionSummary,
    patchSessionSwarmSummary,
  } = useSessionIndexWriter({ setSessionsByHost });

  const allManagedWorkspaces = useMemo(
    () => [
      ...logicalProjects.flatMap((project) => project.workspaces),
      ...workspaces,
    ],
    [logicalProjects, workspaces],
  );

  const workspaceTabs = useWorkspaceTabs({
    userId: user.id,
    hosts,
    sessions: tabSessionsByHost,
    workspaces: allManagedWorkspaces,
    services,
    sessionsLoaded,
    modalOpen,
    shortcuts: true,
    onNewTab: () => {
      setSettingsOpen(false);
      setNewSessionProjectId(null);
      setNewSessionOpen(true);
    },
    stopTab: async (tab) => {
      if (tab.kind !== 'terminal') return;
      if (
        terminalHandoff?.hostId === tab.hostId &&
        terminalHandoff.sessionId === tab.sessionId
      ) {
        setTerminalHandoff(null);
      }
      await (tab.sessionId.startsWith('claude:')
        ? api.stopClaudeTerminal(tab.hostId, tab.sessionId)
        : api.stopCodexTerminal(tab.hostId, tab.sessionId));
    },
  });

  const selection = useConsoleSelection({
    tabSessionsByHost,
    error,
    onRetryStream: () => setStreamRetryKey((key) => key + 1),
    openAgent: workspaceTabs.openAgent,
    markReadSession,
    markIndexedSessionRead,
    setSessionsByHost,
    setHostFilter,
    setPreview,
    setPanelMode,
    setDrawerOpen,
    setArtifactOpen,
    setTerminalHandoff,
    setForkDialog,
  });
  const {
    provider, selectedHostId, setSelectedHostId, selectedSessionId, setSelectedSessionId,
    session, setSession, selectedAgyId, selectedClaude, selectedForkOrigin, selectSession,
  } = selection;
  const { localSetupBusy, cliProbe, setUpLocalHost, checkCli, setHostEnabled } =
    useConsoleHostActions({
      hosts, setHosts, selectedHostId, setSelectedHostId, setSelectedSessionId, setSession, setError,
    });
  const openLocalFile = useConsoleFileOpener({
    selectedHostId, session, workspaces, setPreview, setPanelMode, setArtifactOpen, setError,
  });
  useRunningStartBackfill(hosts, sessionsByHost, setRunningStarts);
  const streamRef = useMemo(
    () =>
      resolveSessionStream({
        hostId: selectedHostId,
        sessionId: selectedSessionId,
        provider: sessionProviderFor(selectedSessionId),
        surface: workspaceTabs.activeTab?.tab.kind ?? null,
      }),
    [selectedHostId, selectedSessionId, workspaceTabs.activeTab?.tab.kind],
  );

  const sessionStream = useSessionStream({
    store,
    streamRef,
    tabSessionsByHost,
    selectedHostId,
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
  const {
    structure, approvals, acpUsage, acpConfigOptions, swarmEvent, swarmSnapshot,
    sessionLoading, claudeCapability, claudeDetail, claudeSetup, removeApproval,
    reloadClaudeCapability, setAcpConfigOptions, setClaudeSetup,
  } = sessionStream;
  const { approvalBusyId, acpConfigBusy, decideApproval, updateAcpConfig } = useSessionActions({
    hostId: selectedHostId,
    sessionId: selectedSessionId,
    onApprovalResolved: removeApproval,
    onConfigOptions: setAcpConfigOptions,
    onError: setError,
  });

  const indexWarning = sessionsLoadError
    ? {
        hosts: [],
        summary: t('console.error.sessionRefresh'),
        detail: sessionsLoadError,
      }
    : summarizeSessionIndexWarnings(indexWarnings, hosts);
  const activeTabView = workspaceTabs.activeTab;
  const activeTab = activeTabView?.tab ?? null;
  const activeTabKind = activeTab?.kind ?? null;

  const {
    openClaudeTerminal,
    openServiceTab,
    openTerminalTab,
    handoffDraftToTerminal,
  } = useConsoleWorkspaceActions({
    activeTab,
    selectedHostId,
    selectedSessionId,
    workspaceTabs,
    setTerminalHandoff,
    setDrawerOpen,
    setArtifactOpen,
  });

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
    void attachActivityOpen(desktopBridge, openActivity, () => closed)
      .then((unlisten) => {
        if (closed) unlisten();
        else unsubscribe = unlisten;
      });
    return () => {
      closed = true;
      unsubscribe?.();
      unsubscribe = null;
    };
  }, []);

  const unread = useMemo(
    () => unreadSessionKeys(sessionsByHost, readMap),
    [sessionsByHost, readMap],
  );
  const tabItems = buildWorkspaceTabItems({
    views: workspaceTabs.tabs,
    tabSessionsByHost,
    services,
    selectedSessionId,
    approvals,
    t,
  });
  const {
    splitPane, secondaryTab, secondaryTitle, secondarySplit,
    inspectorFollowsSecondary, selectWorkspaceTab, closeWorkspaceTab, swapPanes,
  } = useConsoleSplitStage({
    userId: user.id, workspaceTabs, tabItems, hosts, services, tabSessionsByHost,
    streamRetryKey, modalOpen, shortcutsEnabled: activeActivity === 'sessions',
    markReadSession, markIndexedSessionRead, patchSessionSummary, patchSessionStatus,
    patchSessionSwarmSummary, setRunningStarts, setError,
  });
  const currentService = activeServiceFor({ activeTab, services });

  // A tab is the single source of truth for the open surface. Invalid tabs are
  // intentionally ignored here; activeWorkspaceTabId already fell back to the
  // newest live tab, so no SSE stream is opened for an archived or missing one.
  useEffect(() => {
    if (!activeTab) {
      if (workspaceTabs.state.tabs.length === 0 && (selectedHostId || selectedSessionId)) {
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
    setSelectedHostId(activeTab.hostId);
    setSelectedSessionId(activeTab.sessionId);
    if (indexed) setSession(indexed);
  }, [
    activeTab,
    activeTabKind,
    selectedHostId,
    selectedSessionId,
    sessionsByHost,
    workspaceTabs.state.tabs.length,
  ]);

  const activeTurn = lastRunningTurnView(structure);
  const selectedHost = hosts.find((host) => host.id === selectedHostId) ?? null;
  const {
    readiness: claudeReadiness,
    workspaceBusy: claudeWorkspaceBusy,
    workspaceError: claudeWorkspaceError,
    prepareWorkspace: prepareClaudeWorkspace,
  } = useClaudeWorkspace({
    claudeDetail,
    claudeCapability,
    claudeSetup,
    selectedHostId,
    selectedSessionId,
    selectedClaude,
    selectedHost,
    workspaces,
    setWorkspaces,
    setClaudeSetup,
  });

  const visibleHosts = hosts.filter((host) => host.enabled !== false);
  const scopeHostName =
    hostFilter === 'all'
      ? t('console.title.allHosts')
      : hosts.find((host) => host.id === hostFilter)?.name ??
        t('console.title.unavailableHost');
  const visibleSessionCount = visibleHosts.reduce(
    (total, host) => total + (sessionsByHost.get(host.id)?.length ?? 0),
    0,
  );
  useEffect(() => {
    setTerminalHandoff(null);
  }, [selectedHostId, selectedSessionId]);

  const refreshAfterProjectImport = () => {
    void Promise.all([api.logicalProjects(), api.workspaces()])
      .then(([projectResult, workspaceResult]) => {
        setLogicalProjects(projectResult.projects);
        setWorkspaces(workspaceResult.workspaces);
      })
      .catch((cause: unknown) => {
        setError(messageOf(cause, t('console.error.refreshProjects')));
      })
      .finally(() => retrySessions());
  };

  const paseo = usePaseoWorkspace({
    hosts: visibleHosts, sessionsByHost, tabSessionsByHost, projectsByHost,
    logicalProjects, workspaces, unread, selectedHostId, selectedSessionId,
    approvals, workspaceTabs, setSelectedHostId, setSelectedSessionId, setSession,
    setDrawerOpen, setArtifactOpen, setError, openNewSession, refreshAfterProjectImport,
  });
  const projectTitle = deriveProjectTitle({
    activeTab, currentService, session, selectedHostId, logicalProjects,
    projectFilter, activeWorkspaceName: paseo.activeWorkspaceNode?.name ?? null, t,
  });
  const toggleSessionArchive = useSessionArchiveToggle({
    archivedView, setSessionsByHost, setKnownSessionsByHost, setSession,
    setError, onArchiveUpdated: paseo.syncArchivedCache,
  });
  const railProps = {
    user, hosts: visibleHosts, sessionsByHost, projectsByHost, logicalProjects,
    workspaces, archivedView, loadingSessions: sessionsLoading, hostFilter,
    providerFilter, statusFilter, projectFilter, search, searchInputRef,
    selectedSessionId, selectedHostId, selectedWorkspaceKey: workspaceTabs.activeWorkspaceKey,
    unread, runningStarts, approvalCounts: paseo.approvalCounts, indexWarning,
    onSearch: setSearch, onRetrySessions: retrySessions, onArchivedView: setArchivedView,
    onHostFilter: setHostFilter, onProviderFilter: setProviderFilter,
    onStatusFilter: setStatusFilter, onProjectFilter: setProjectFilter,
    onSelectSession: selectSession, onSelectWorkspace: paseo.selectWorkspace,
    onManageWorkspace: paseo.manageWorkspace, onToggleArchive: toggleSessionArchive,
    onNewSession: openNewSession, onNewSessionForWorkspace: paseo.openNewSessionForWorkspace,
    onOpenWorkspace: () => {
      splitPane.closeSecondary();
      workspaceTabs.deactivate();
      setSelectedHostId(null);
      setSelectedSessionId(null);
      setSession(null);
      setPreview(null);
      setArtifactOpen(false);
      setDrawerOpen(false);
    },
    onAddHost: () => setHostDialog({ host: null }),
    onEditHost: (host: Host) => setHostDialog({ host }),
    onOpenSettings: () => setSettingsOpen(true),
    onImportProjects: openProjectImport,
  };

  const inspectorTab = inspectorFollowsSecondary ? secondaryTab : activeTab;
  const inspectorHostId = inspectorFollowsSecondary ? secondarySplit.hostId : selectedHostId;
  const inspectorSessionId = inspectorFollowsSecondary ? secondarySplit.sessionId : selectedSessionId;
  const inspectorSession = inspectorFollowsSecondary ? secondarySplit.session : session;
  const inspectorHost = inspectorFollowsSecondary ? secondarySplit.host : selectedHost;
  const inspectorClaude = inspectorFollowsSecondary ? secondarySplit.selectedClaude : selectedClaude;
  const inspectorAvailable = inspectorAvailability(inspectorSession, inspectorSessionId, inspectorClaude, services.length);
  const inboxLabel = attentionCount
    ? t('common.label.approvalInboxCount', { count: attentionCount })
    : t('common.label.approvalInbox');
  const openSwarmInspector = () => { setPanelMode('worker'); setArtifactOpen(true); };
  const openInbox = () => { setDrawerOpen(false); setInboxOpen(true); };
  const openSettings = () => { setDrawerOpen(false); setSettingsOpen(true); };
  const activeRegistration = activities.find((entry) => entry.id === activeActivity) ?? null;
  const canvasTitle = activeRegistration?.labelKey ? t(activeRegistration.labelKey) : activeRegistration?.label ?? String(activeActivity);
  const canvasSubtitle = activeRegistration?.descriptionKey ? t(activeRegistration.descriptionKey) : activeRegistration?.description ?? '';

  const activeCanvas = activeActivity === 'sessions' ? null : (
    <ActivityCanvasHost
      activeActivity={activeActivity}
      activities={activities}
      activeRegistration={activeRegistration}
      dialogs={dialogs}
      user={user}
      hosts={hosts}
      services={services}
      onSelectActivity={setActiveActivity}
      onOpenSession={(hostId, sessionId) => { setActiveActivity('sessions'); selectSession(hostId, sessionId); }}
      onOpenInbox={openInbox}
      onOpenWorkerInspector={() => { setActiveActivity('sessions'); setPanelMode('worker'); setArtifactOpen(true); }}
      onOpenSettings={openSettings}
      onSetHostEnabled={setHostEnabled}
      onOpenServiceTab={(service) => { setActiveActivity('sessions'); openServiceTab(service); }}
    />
  );

  const sessionsSurface = (
    <div
      className={`console${railCollapsed ? ' console--rail-collapsed' : ''}`}
      style={
        {
          '--rail-width': `${railWidth}px`,
          '--artifact-width': `${artifactWidth}px`,
        } as CSSProperties
      }
    >
      <Rail {...railProps} />

      <div
        className={`pane-splitter pane-splitter--rail${
          resizing === 'rail' ? ' pane-splitter--active' : ''
        }`}
        role="separator"
        aria-label={t('console.action.resizeRail')}
        onPointerDown={(event) => startResize('rail', event)}
      />

      <ConsoleHeader
        railProps={railProps}
        hosts={hosts}
        drawerOpen={drawerOpen}
        onOpenDrawer={() => setDrawerOpen(true)}
        onCloseDrawer={() => setDrawerOpen(false)}
        onAddHost={() => setHostDialog({ host: null })}
        railCollapsed={railCollapsed}
        onToggleRail={() => {
          if (compactHeader || window.matchMedia('(max-width: 1023px)').matches) {
            setDrawerOpen(true);
          } else {
            setRailCollapsed((value) => !value);
          }
        }}
        projectTitle={projectTitle}
        panelMode={panelMode}
        artifactOpen={artifactOpen}
        showInspector={showInspector}
        inspectorAvailable={inspectorAvailable}
        sessionActions={
          <SessionActions
            visible={Boolean(session)}
            provider={provider}
            selectedClaude={selectedClaude}
            selectedHostId={selectedHostId}
            selectedSessionId={selectedSessionId}
            forkId={selectedForkOrigin?.id ?? null}
            showActivity={showActivity}
            onForkDetails={(forkId) =>
              setForkDialog({ kind: 'details', forkId })
            }
            onForkConversation={() => {
              if (!selectedHostId || !session) return;
              setForkDialog({
                kind: 'create',
                hostId: selectedHostId,
                source: {
                  ...session,
                  provider,
                  hostId: selectedHostId,
                  nativeId:
                    selectedAgyId ??
                    session.nativeId ??
                    selectedSessionId ??
                    undefined,
                },
              });
            }}
            onOpenServices={() => setServicesOpen(true)}
            onToggleActivity={() =>
              setShowActivity((current) => !current)
            }
          />
        }
        tabItems={tabItems}
        activeTabId={workspaceTabs.activeId}
        compactHeader={compactHeader}
        onSelectTab={selectWorkspaceTab}
        onCloseTab={closeWorkspaceTab}
        onNewSession={paseo.openNewSessionForActiveWorkspace}
        onOpenTerminal={openTerminalTab}
        secondaryTabId={splitPane.secondaryTabId}
        onSplitTab={splitPane.canSplit ? splitPane.toggleSplit : undefined}
        historyMenu={
          <WorkspaceHistoryMenu
            {...paseo.historyMenuProps}
            onSelectSession={selectSession}
            onToggleArchive={toggleSessionArchive}
          />
        }
      >
        {indexWarning && !sessionsLoading ? (
          <div className="workbench-index-warning" title={indexWarning.detail}>
            <span>{indexWarning.summary}</span>
            <button
              type="button"
              className="button button--small"
              onClick={retrySessions}
            >
              {t('common.action.retry')}
            </button>
          </div>
        ) : null}

        {error ? (
          <div className="console-error">
            <span>{error}</span>
            <IconButton
              icon={X}
              label={t('console.action.dismissError')}
              onClick={() => setError('')}
            />
          </div>
        ) : null}

        <SplitStage
          isSplit={splitPane.isSplit && secondaryTab !== null}
          focusedPane={splitPane.focusedPane}
          ratio={splitPane.ratio}
          primaryTabId={splitPane.primaryTabId}
          secondaryTabId={secondaryTab?.id ?? null}
          secondaryTitle={secondaryTitle}
          degraded={splitPane.degraded && secondaryTab !== null}
          onFocusPane={splitPane.focusPane}
          onRatioChange={splitPane.setRatio}
          onResetRatio={splitPane.resetRatio}
          onSwapPanes={swapPanes}
          onCloseSecondary={splitPane.closeSecondary}
          primaryContent={
            <ConsoleMain
              activeTab={activeTab}
              activeTabKind={activeTabKind}
              currentService={currentService}
              hosts={hosts}
              visibleHosts={visibleHosts}
              hostsLoading={hostsLoading}
              hostsLoadError={hostsLoadError}
              loadHosts={loadHosts}
              localSetupBusy={localSetupBusy}
              setUpLocalHost={setUpLocalHost}
              logicalProjects={logicalProjects}
              scopeHostName={scopeHostName}
              visibleSessionCount={visibleSessionCount}
              cliProbe={cliProbe}
              checkCli={checkCli}
              openNewSession={openNewSession}
              openProjectImport={openProjectImport}
              setHostDialog={setHostDialog}
              closeTab={closeWorkspaceTab}
              selectedHostId={selectedHostId}
              selectedSessionId={selectedSessionId}
              session={session}
              selectedHost={selectedHost}
              selectedClaude={selectedClaude}
              provider={provider}
              sessionLoading={sessionLoading}
              structure={structure}
              store={store}
              approvals={approvals}
              approvalBusyId={approvalBusyId}
              decideApproval={decideApproval}
              showActivity={showActivity}
              openLocalFile={openLocalFile}
              openMedia={openMedia}
              swarmSnapshot={swarmSnapshot}
              onOpenSwarm={openSwarmInspector}
              acpUsage={acpUsage}
              acpConfigOptions={acpConfigOptions}
              acpConfigBusy={acpConfigBusy}
              updateAcpConfig={updateAcpConfig}
              claudeReadiness={claudeReadiness}
              claudeWorkspaceBusy={claudeWorkspaceBusy}
              claudeWorkspaceError={claudeWorkspaceError}
              openClaudeTerminal={openClaudeTerminal}
              onOpenHostSettings={() => {
                if (selectedHost) setHostDialog({ host: selectedHost });
              }}
              prepareClaudeWorkspace={prepareClaudeWorkspace}
              activeTurnId={activeTurn?.id ?? null}
              onNativeTerminalHandoff={handoffDraftToTerminal}
              terminalHandoff={terminalHandoff}
              onHandoffPasted={() => setTerminalHandoff(null)}
            />
          }
          secondaryContent={
            secondaryTab ? (
              <SecondarySplitPane
                secondary={secondarySplit}
                hosts={hosts}
                showActivity={showActivity}
                openLocalFile={openLocalFile}
                openMedia={openMedia}
                onOpenSwarm={openSwarmInspector}
                onCloseTab={closeWorkspaceTab}
              />
            ) : null
          }
        />
      </ConsoleHeader>

      <ConsoleArtifacts
        artifactOpen={artifactOpen}
        panelMode={panelMode}
        resizing={resizing}
        startResize={startResize}
        services={services}
        hosts={hosts}
        activeTab={inspectorTab}
        openServiceTab={openServiceTab}
        setArtifactOpen={setArtifactOpen}
        selectedHostId={inspectorHostId}
        selectedSessionId={inspectorSessionId}
        session={inspectorSession}
        selectedHost={inspectorHost}
        selectedClaude={inspectorClaude}
        preview={preview}
        setPreview={setPreview}
        openMedia={openMedia}
        structure={inspectorFollowsSecondary ? secondarySplit.structure : structure}
        store={inspectorFollowsSecondary ? secondarySplit.store : store}
        approvals={inspectorFollowsSecondary ? secondarySplit.approvals : approvals}
        approvalBusyId={inspectorFollowsSecondary ? secondarySplit.approvalBusyId : approvalBusyId}
        decideApproval={inspectorFollowsSecondary ? secondarySplit.decideApproval : decideApproval}
        selectSession={selectSession}
        swarmSnapshot={inspectorFollowsSecondary ? secondarySplit.swarmSnapshot : swarmSnapshot}
        swarmEvent={inspectorFollowsSecondary ? secondarySplit.swarmEvent : swarmEvent}
        hostSessions={inspectorHostId ? (tabSessionsByHost.get(inspectorHostId) ?? []) : []}
        terminalHandoff={terminalHandoff}
        onHandoffPasted={() => setTerminalHandoff(null)}
      />
    </div>
  );

  return (
    <ActivityShell
      activities={activities}
      activeActivity={activeActivity}
      onSelectActivity={setActiveActivity}
      attentionCount={attentionCount}
      inboxLabel={inboxLabel}
      inboxOpen={dialogs.inboxOpen}
      settingsOpen={dialogs.settingsOpen}
      onOpenInbox={openInbox}
      onOpenSettings={openSettings}
      sessionsSurface={sessionsSurface}
      activeCanvas={activeCanvas}
      canvasTitle={canvasTitle}
      canvasSubtitle={canvasSubtitle}
      overlays={
        <ConsoleDialogsHost
          dialogs={dialogs}
          selection={selection}
          user={user}
          hosts={hosts}
          logicalProjects={logicalProjects}
          workspaces={workspaces}
          attention={attention}
          setHosts={setHosts}
          setLogicalProjects={setLogicalProjects}
          setHostFilter={setHostFilter}
          setDrawerOpen={setDrawerOpen}
          setError={setError}
          setSessionsByHost={setSessionsByHost}
          setAttention={setAttention}
          reloadClaudeCapability={reloadClaudeCapability}
          refreshAfterProjectImport={refreshAfterProjectImport}
          setHostEnabled={setHostEnabled}
          retrySessions={retrySessions}
          markIndexedSessionRead={markIndexedSessionRead}
          openAgent={workspaceTabs.openAgent}
          onSignedOut={onSignedOut}
        />
      }
    />
  );
}
