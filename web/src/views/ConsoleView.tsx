import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { X } from 'lucide-react';
import {
  api, type Host, type ProviderId, type SessionStatus, type TaskWorkspace, type User, type Workspace,
} from '../lib/api';
import { TranscriptStore } from '../lib/transcriptStore';
import { resolveSessionStream } from '../lib/sessionStream';
import { resolveWorkspaceKeyForSession } from '../lib/workspaceTabs';
import { mergeManagedWorkspaces } from '../lib/workspaceIdentity';
import { mergeWorkspaceState, refreshWorkspaceState, subscribeWorkspaceState, verifyWorkspaceAndRefresh } from '../lib/workspaceState';
import { summarizeSessionIndexWarnings } from '../lib/sessionIndexWarnings';
import { useGlobalCodexShortcuts } from '../lib/shortcuts';
import { SOVREL_OPEN_COMMAND_PALETTE_EVENT } from '../lib/contextMenu';
import { PaseoUxOverlays } from './console/PaseoUxOverlays';
import { usePaseoUxSuite } from './console/usePaseoUxSuite';
import { Rail } from '../components/Rail';
import { SessionMetaDialogs } from '../components/SessionMetaDialogs';
import { WindowControls } from '../components/WindowControls';
import { WorkspaceHistoryMenu } from '../components/WorkspaceHistoryMenu';
import { IconButton } from '../components/ui';
import { ActivityCanvasHost } from './shell/ActivityCanvasHost';
import { useChatSourceNavigation } from './plan/chatSourceNavigation';
import { ActivityShell } from './shell/ActivityShell';
import {
  DEFAULT_ACTIVITY_ID, chatLayoutModeForActivity, isChatActivityId,
  orderActivitiesForShortcuts, resolveActivityRegistration, useActivityRegistry, usePinnedActivities,
  type ActivityId, type ChatLayoutMode,
} from './shell/activityRegistry';
import { useOptionalMeetingsActivity } from './shell/useOptionalMeetingsActivity';
import { buildWorkspaceModeSlots } from './workspace/workspaceModeSlots';
import { TaskWorkspaceDialogs } from './workspace/TaskWorkspaceDialogs';
import { ConsoleArtifacts } from './console/ConsoleArtifacts';
import { scheduleIdleDialogPreload } from './console/ConsoleDialogs';
import { ConsoleDialogsHost } from './console/ConsoleDialogsHost';
import { ConsoleHeader } from './console/ConsoleHeader';
import { AiErrorAnalyzeButton } from '../components/AiErrorAnalyzeButton';
import { ConsoleMain } from './console/ConsoleMain';
import { SecondarySplitPane, useConsoleSplitStage } from './console/SecondarySplitPane';
import { SessionActions } from './console/SessionActions';
import { useQuickWindowBridge } from './console/useQuickWindowBridge';
import { SplitStage } from './console/SplitStage';
import {
  activeServiceFor,
  buildWorkspaceTabItems,
  deriveProjectTitle,
  inspectorAvailability,
  unreadSessionKeys,
} from './console/consoleViewModel';
import { useConsoleNavigation } from './console/useConsoleNavigation';
import { useConsoleActiveTabSync } from './console/useConsoleActiveTabSync';
import { useConsoleDialogs } from './console/useConsoleDialogs';
import { useConsoleHostActions } from './console/useConsoleHostActions';
import { useClaudeWorkspace } from './console/useClaudeWorkspace';
import { useAttentionBridge } from './console/useAttentionBridge';
import { useNotificationTarget } from './console/useNotificationTarget';
import { useConsoleFileActions } from './console/useConsoleFileActions';
import { useConsoleFileOpener } from './console/useConsoleFileOpener';
import { useConsoleSelection } from './console/useConsoleSelection';
import { useAssistSessionBridge, useDraftSession } from './console/useDraftSession';
import { useServicesCatalog } from './console/useServicesCatalog';
import { useConsoleWorkspaceActions } from './console/useConsoleWorkspaceActions';
import { useHostsData } from './console/useHostsData';
import { useStartupAutoVerify } from './console/useStartupAutoVerify';
import { mergeKnownSessionIndex, useSessionIndex } from './console/useSessionIndex';
import { useWorkspaceTabs } from './console/useWorkspaceTabs';
import { usePaseoWorkspace } from './console/usePaseoWorkspace';
import { useWorkspaceChatMode } from './console/useWorkspaceChatMode';
import { useTaskWorkspaces } from './console/useTaskWorkspaces';
import { useMissingTabProbe } from './console/useMissingTabProbe';
import { useSessionActions } from './console/useSessionActions';
import { useSessionIndexWriter } from './console/useSessionIndexWriter';
import { useSessionArchiveToggle } from './console/useSessionArchiveToggle';
import { useSessionMetaActions } from './console/useSessionMetaActions';
import { mergeIndexedRunningStarts, useRunningStartBackfill } from './console/useRunningStartBackfill';
import { useSessionStream } from './console/useSessionStream';
import { useWorkbenchPanels } from './console/useWorkbenchPanels';
import { useBtwSideChat } from './console/useBtwSideChat';
import { archiveToggleBlockedReason, lastRunningTurnView, messageOf } from './console/sessionEvents';
import { useT } from '../i18n/store';
export { archiveToggleBlockedReason };
export function ConsoleView({
  user,
  onSignedOut,
  chatLayoutMode,
}: {
  user: User;
  onSignedOut: () => void;
  chatLayoutMode?: ChatLayoutMode;
}) {
  const { t } = useT();
  const store = useRef(new TranscriptStore()).current;
  const activities = useActivityRegistry();
  const [pinnedActivities] = usePinnedActivities();
  const shortcutActivities = useMemo(() => orderActivitiesForShortcuts(activities, pinnedActivities), [activities, pinnedActivities]);
  const [activeActivity, setActiveActivity] = useState<ActivityId>(
    chatLayoutMode === 'workspace' ? 'workspaces' : DEFAULT_ACTIVITY_ID,
  );
  useOptionalMeetingsActivity(user.id, activeActivity, setActiveActivity);
  const isChatSurface = isChatActivityId(activeActivity);
  const effectiveChatMode: ChatLayoutMode = chatLayoutMode ?? chatLayoutModeForActivity(activeActivity);
  const isWorkspaceMode = effectiveChatMode === 'workspace';
  const ensureChatActivity = () => setActiveActivity((current) => (isChatActivityId(current) ? current : 'sessions'));
  const { hosts, setHosts, hostsLoading, hostsLoadError, loadHosts, refreshHosts } = useHostsData();
  const { services } = useServicesCatalog(hosts);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [archiveFilter, setArchiveFilter] = useState<'active' | 'archived' | 'all'>('active');
  const archivedView = archiveFilter === 'archived';
  const setArchivedView = (value: boolean) => setArchiveFilter(value ? 'archived' : 'active');
  const [hostFilter, setHostFilter] = useState('all');
  const [providerFilter, setProviderFilter] = useState<ProviderId | 'all'>('all');
  const [statusFilter, setStatusFilter] = useState<SessionStatus | 'all'>('all');
  const [projectFilter, setProjectFilter] = useState('all');
  const [search, setSearch] = useState('');
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [streamRetryKey, setStreamRetryKey] = useState(0);
  const [showActivity, setShowActivity] = useState(false);
  const [error, setError] = useState('');
  const openDraftRef = useRef<() => void>(() => {});
  const { attention, setAttention, attentionCount } = useAttentionBridge();
  const dialogs = useConsoleDialogs();
  const {
    setHostDialog, setForkDialog,
    setInboxOpen, setSettingsOpen, setServicesOpen, modalOpen, openProjectImport,
  } = dialogs;
  const [runningStarts, setRunningStarts] = useState<Map<string, number | null>>(new Map());
  const {
    artifactOpen, setArtifactOpen, panelMode, setPanelMode, setPreview, setFileOpenError, openMediaTab,
    artifactMediaProps, terminalHandoff, setTerminalHandoff, railWidth, artifactWidth, resizing, startResize, showInspector, openMedia,
  } = useWorkbenchPanels();
  const { drawerOpen, setDrawerOpen, railCollapsed, setRailCollapsed, compactHeader } = useConsoleNavigation({ onNarrowArtifact: () => setArtifactOpen(false), enableCtrlKSearch: false });
  useEffect(() => subscribeWorkspaceState((detail) => setWorkspaces((current) => mergeWorkspaceState(current, detail))), []);
  const {
    sessionsByHost, knownSessionsByHost, setSessionsByHost, setKnownSessionsByHost, projectsByHost,
    logicalProjects, setLogicalProjects, sessionsLoading, sessionsLoaded, sessionsLoadError,
    indexWarnings, sessionsSnapshotAt, sessionsStale, sessionsRefreshing, retrySessions,
  } = useSessionIndex({
    userId: user.id, hosts, hostFilter, search, archivedView, archiveFilter, providerFilter, statusFilter, projectFilter,
    onWorkspacesLoaded: setWorkspaces,
    onSessionsMerged: (merged) => setRunningStarts((cur) => mergeIndexedRunningStarts(cur, merged)),
  });
  // Validity follows the union of the filtered index and every row this Host
  // has reported before. A search debounce or live-status refresh therefore
  // cannot turn the open tab into "missing" and swap the active session.
  const tabSessionsByHost = useMemo(() => mergeKnownSessionIndex(knownSessionsByHost, sessionsByHost, hosts.filter((h) => h.enabled !== false).map((h) => h.id)), [knownSessionsByHost, sessionsByHost, hosts]);

  const { readMap, markReadSession, markIndexedSessionRead, patchSessionStatus, patchSessionSummary, patchSessionSwarmSummary } = useSessionIndexWriter({ setSessionsByHost, setKnownSessionsByHost });
  const allManagedWorkspaces = useMemo(
    () => mergeManagedWorkspaces(logicalProjects, workspaces),
    [logicalProjects, workspaces],
  );
  useStartupAutoVerify({ hosts, workspaces, sessionsLoading, refreshHosts });
  const [confirmedMissingRef, setConfirmedMissingRef] = useState<ReadonlySet<string>>(() => new Set());
  const [protectedSessionKeys, setProtectedSessionKeys] = useState<ReadonlySet<string>>(() => new Set());
  const workspaceTabs = useWorkspaceTabs({
    userId: user.id, hosts, sessions: tabSessionsByHost, workspaces: allManagedWorkspaces,
    services, sessionsLoaded, confirmedMissingKeys: confirmedMissingRef, protectedSessionKeys, modalOpen, shortcuts: true,
    onNewTab: () => openDraftRef.current(),
    stopTab: async (tab) => {
      if (tab.kind !== 'terminal') return;
      if (terminalHandoff?.hostId === tab.hostId && terminalHandoff.sessionId === tab.sessionId) setTerminalHandoff(null);
      if (tab.sessionId.startsWith('agy:')) return;
      await (tab.sessionId.startsWith('claude:')
        ? api.stopClaudeTerminal(tab.hostId, tab.sessionId)
        : api.stopCodexTerminal(tab.hostId, tab.sessionId));
    },
  });

  const selection = useConsoleSelection({
    tabSessionsByHost, error, onRetryStream: () => setStreamRetryKey((key) => key + 1),
    openAgent: workspaceTabs.openAgent,
    rebindAgent: workspaceTabs.rebindAgent,
    activeWorkspaceKey: workspaceTabs.activeWorkspaceKey,
    resolveWorkspaceKey: (hostId, summary) =>
      resolveWorkspaceKeyForSession(hostId, summary?.cwd ?? null, allManagedWorkspaces, summary?.workspaceId),
    markReadSession, markIndexedSessionRead, setSessionsByHost, setKnownSessionsByHost,
    onRefreshSessions: retrySessions, setHostFilter,
    setPreview, setPanelMode, setDrawerOpen, setArtifactOpen, setTerminalHandoff, setForkDialog,
  });
  const {
    provider, selectedHostId, setSelectedHostId, selectedSessionId, setSelectedSessionId,
    session, setSession, selectedAgyId, selectedClaude, selectedForkOrigin, selectSession,
  } = selection;
  const { localSetupBusy, cliProbe, setUpLocalHost, checkCli, setHostEnabled } =
    useConsoleHostActions({
      hosts, setHosts, selectedHostId, setSelectedHostId, setSelectedSessionId, setSession, setError,
    });
  const activeContextCwd = session?.cwd ?? null;
  const openLocalFile = useConsoleFileOpener({
    selectedHostId, session, activeCwd: activeContextCwd, workspaces: allManagedWorkspaces,
    openMediaTab, setPreview, setPanelMode, setArtifactOpen, setError, setFileOpenError,
  });
  const fileActions = useConsoleFileActions({
    selectedHostId, session, activeCwd: activeContextCwd, workspaces: allManagedWorkspaces,
    openLocalFile, openMediaTab, setError, setFileOpenError,
  });
  useRunningStartBackfill(hosts, sessionsByHost, setRunningStarts);
  const streamRef = useMemo(
    () =>
      resolveSessionStream({
        hostId: selectedHostId,
        sessionId: selectedSessionId,
        provider,
        surface: workspaceTabs.activeTab?.tab.kind ?? null,
      }),
    [selectedHostId, selectedSessionId, provider, workspaceTabs.activeTab?.tab.kind],
  );

  const sessionStream = useSessionStream({
    userId: user.id,
    store, streamRef, tabSessionsByHost, selectedHostId, selectedClaude, streamRetryKey,
    markReadSession, markIndexedSessionRead, patchSessionSummary, patchSessionStatus,
    patchSessionSwarmSummary, setSession, setRunningStarts, setError,
  });
  const {
    structure, approvals, acpUsage, trustedTps, acpConfigOptions, swarmEvent, swarmSnapshot, sessionLoading,
    hasServerOlder, loadingOlderHistory, loadFullHistory, claudeCapability, claudeDetail, claudeSetup,
    removeApproval, reloadClaudeCapability, setAcpConfigOptions, setClaudeSetup,
  } = sessionStream;
  const { approvalBusyId, acpConfigBusy, decideApproval, updateAcpConfig } = useSessionActions({
    hostId: selectedHostId, sessionId: selectedSessionId, configOptions: acpConfigOptions, onApprovalResolved: removeApproval, onConfigOptions: setAcpConfigOptions, onError: setError,
  });
  const indexWarning = sessionsLoadError ? { hosts: [], summary: t('console.error.sessionRefresh'), detail: sessionsLoadError } : summarizeSessionIndexWarnings(indexWarnings, hosts, t);
  const activeTabView = workspaceTabs.activeTab;
  const activeTab = activeTabView?.tab ?? null;
  const activeTabKind = activeTab?.kind ?? null;

  const {
    openClaudeTerminal, openHostTerminal, openWorkspaceTerminal, openServiceTab, openTerminalTab, handoffDraftToTerminal,
  } = useConsoleWorkspaceActions({
    activeTab, selectedHostId, selectedSessionId, workspaceTabs, tabSessionsByHost,
    setTerminalHandoff, setDrawerOpen, setArtifactOpen,
    onOpenSessionsActivity: ensureChatActivity, onFilterHost: setHostFilter,
    onOpenNewSession: () => openDraftRef.current(),
  });

  useConsoleActiveTabSync({
    activeTab, activeTabKind, tabCount: workspaceTabs.state.tabs.length,
    selectedHostId, selectedSessionId, sessionsByHost, tabSessionsByHost,
    setSelectedHostId, setSelectedSessionId, setSession, setProvider: selection.setProvider,
    setArtifactOpen, setDrawerOpen, setInboxOpen,
  });

  const unread = useMemo(
    () => unreadSessionKeys(sessionsByHost, readMap),
    [sessionsByHost, readMap],
  );
  const tabItems = buildWorkspaceTabItems({
    views: workspaceTabs.tabs, tabSessionsByHost, services, selectedSessionId, selectedHostId, activeSession: session, approvals, unread, t,
  });
  const {
    splitPane, secondaryTab, secondaryTitle, secondarySplit,
    inspectorFollowsSecondary, selectWorkspaceTab, closeWorkspaceTab, swapPanes,
  } = useConsoleSplitStage({
    userId: user.id, workspaceTabs, tabItems, hosts, services, tabSessionsByHost,
    streamRetryKey, modalOpen, shortcutsEnabled: isChatSurface,
    markReadSession, markIndexedSessionRead, patchSessionSummary, patchSessionStatus,
    patchSessionSwarmSummary, setRunningStarts, setError,
  });
  const currentService = activeServiceFor({ activeTab, services });

  const activeTurn = lastRunningTurnView(structure);
  const selectedHost = hosts.find((host) => host.id === selectedHostId) ?? null;
  const {
    readiness: claudeReadiness, workspaceBusy: claudeWorkspaceBusy,
    workspaceError: claudeWorkspaceError, prepareWorkspace: prepareClaudeWorkspace,
  } = useClaudeWorkspace({
    claudeDetail, claudeCapability, claudeSetup, selectedHostId, selectedSessionId,
    selectedClaude, selectedHost, workspaces, setWorkspaces, setClaudeSetup,
  });

  const visibleHosts = useMemo(
    () => hosts.filter((host) => host.enabled !== false),
    [hosts],
  );
  const scopeHostName =
    hostFilter === 'all'
      ? t('console.title.allHosts')
      : hosts.find((host) => host.id === hostFilter)?.name ??
        t('console.title.unavailableHost');
  const visibleSessionCount = visibleHosts.reduce(
    (total, host) => total + (sessionsByHost.get(host.id)?.length ?? 0),
    0,
  );
  useEffect(() => { setTerminalHandoff(null); setProtectedSessionKeys(selectedHostId && selectedSessionId ? new Set([`${selectedHostId}:${selectedSessionId}`]) : new Set()); }, [selectedHostId, selectedSessionId]);
  useEffect(() => scheduleIdleDialogPreload(), []);

  const refreshAfterProjectImport = () => {
    void Promise.all([api.logicalProjects(), refreshWorkspaceState()])
      .then(([projectResult, workspaceResult]) => {
        setLogicalProjects(projectResult.projects);
        if (workspaceResult.published) setWorkspaces(workspaceResult.workspaces);
      })
      .catch((cause: unknown) => setError(messageOf(cause, t('console.error.refreshProjects'))))
      .finally(() => retrySessions());
  };
  const openDraftProxyRef = useRef<(projectId?: string | null, seed?: { hostId?: string | null; projectId?: string | null; cwd?: string | null }) => void>(() => {});
  const activeTaskWorkspaceRef = useRef<string | null>(null);
  const selectTaskWorkspaceRef = useRef<(tw: TaskWorkspace) => void>(() => {});
  const taskWs = useTaskWorkspaces({
    hosts: visibleHosts, activeWorkspaceKey: workspaceTabs.activeWorkspaceKey, sessionsLoaded, setError,
    onSelectTaskWorkspace: (tw) => { draft.clearDraftSession(); selectTaskWorkspaceRef.current(tw); },
    onRefreshProjects: refreshAfterProjectImport,
  });
  activeTaskWorkspaceRef.current = taskWs.activeTaskWorkspace?.id ?? null;
  const paseo = usePaseoWorkspace({
    hosts: visibleHosts, sessionsByHost, tabSessionsByHost, projectsByHost,
    logicalProjects, workspaces, taskWorkspaces: taskWs.taskWorkspaces, unread, selectedHostId, selectedSessionId,
    approvals, workspaceTabs, setSelectedHostId, setSelectedSessionId, setSession,
    setDrawerOpen, setArtifactOpen, setError,
    openNewSession: (projectId, seed) => openDraftProxyRef.current(projectId, seed), refreshAfterProjectImport,
  });

  const draft = useDraftSession({
    hosts: visibleHosts, logicalProjects, workspaces: allManagedWorkspaces,
    activeWorkspace: taskWs.activeTaskWorkspace
      ? { hostId: taskWs.activeTaskWorkspace.hostId, workspaceId: null, cwd: taskWs.activeTaskWorkspace.worktreePath || taskWs.activeTaskWorkspace.projectCwd }
      : paseo.activeWorkspaceNode,
    selectedHostId, selectedSession: session,
    onActivateSessionsSurface: () => ensureChatActivity(),
    onCloseOverlays: () => { setSettingsOpen(false); setDrawerOpen(false); setArtifactOpen(false); },
    onSessionCreated: (hostId, created) => {
      selection.handleForkCreated(hostId, created, workspaceTabs.activeWorkspaceKey);
      if (activeTaskWorkspaceRef.current) void taskWs.bindSessionToTaskWorkspace(activeTaskWorkspaceRef.current, hostId, created);
    },
  });
  openDraftRef.current = () => draft.openDraftSession();
  openDraftProxyRef.current = draft.openDraftSession;
  useAssistSessionBridge({
    hosts: visibleHosts,
    openDraftSession: draft.openDraftSession,
    onBeforeLaunch: () => setHostDialog(null),
  });
  const selectLiveSession = (hostId: string, sessionId: string, workspaceKey?: string | null) => {
    draft.clearDraftSession();
    const archived = !tabSessionsByHost.get(hostId)?.some((e) => e.id === sessionId) ? paseo.findArchivedSession(hostId, sessionId) : null;
    if (archived) { patchSessionSummary(hostId, sessionId, archived); selection.selectVerifiedSession(hostId, archived, workspaceKey); return; }
    selectSession(hostId, sessionId, workspaceKey);
  };
  const openChatSource = useChatSourceNavigation({ sessions: tabSessionsByHost, hostId: selectedHostId, sessionId: selectedSessionId, provider,
    onUnavailable: useCallback(() => setError(t('pm.collect.sourceUnavailable')), [t]), onOpen: (hostId, indexed) => { draft.clearDraftSession(); ensureChatActivity(); selection.selectVerifiedSession(hostId, indexed); } });
  useQuickWindowBridge((hostId, sessionId) => { ensureChatActivity(); selectLiveSession(hostId, sessionId); });
  const visibleTabItems = draft.decorateTabItems(tabItems, t);
  const effectiveActiveTabId = draft.draftTabId ?? workspaceTabs.activeId;
  const ux = usePaseoUxSuite({
    hosts: visibleHosts, workspaces, taskWorkspaces: taskWs.taskWorkspaces,
    activeWorkspaceKey: workspaceTabs.activeWorkspaceKey,
    activeWorkspaceName: taskWs.activeTaskWorkspace?.title ?? paseo.activeWorkspaceNode?.name ?? '',
    activeWorkspaceHostId: taskWs.activeTaskWorkspace?.hostId ?? paseo.activeWorkspaceNode?.hostId ?? selectedHostId,
    activeWorkspaceCwd: taskWs.activeTaskWorkspace?.worktreePath ?? taskWs.activeTaskWorkspace?.projectCwd ?? paseo.activeWorkspaceNode?.cwd ?? null,
    activeWorkspaceKind: taskWs.activeTaskWorkspace ? (taskWs.activeTaskWorkspace.worktreePath ? 'worktree' : 'task') : (paseo.activeWorkspaceNode?.logicalProjectId === null ? 'standalone' : paseo.activeWorkspaceNode?.kind ?? null),
    modalOpen: modalOpen || Boolean(taskWs.modalOpen),
    onSelectWorkspaceByKey: (key) => {
      const tw = taskWs.taskWorkspaces.find((entry) => `${entry.hostId}::task:${entry.id}` === key);
      if (tw) { draft.clearDraftSession(); workspaceMode.selectTaskWorkspace(tw); return; }
      const node = paseo.hostNodes.flatMap((h) => [...h.workspaces, ...h.unmanaged]).find((n) => n.workspaceKey === key);
      if (node) { draft.clearDraftSession(); (isWorkspaceMode ? workspaceMode.selectWorkspace : paseo.selectWorkspace)(node); }
    },
    onReopenClosedTab: (entry) => {
      workspaceTabs.selectWorkspace(entry.workspaceKey);
      if (entry.tab.kind === 'agent') workspaceTabs.openAgent(entry.tab.hostId, entry.tab.sessionId, entry.workspaceKey);
      else if (entry.tab.kind === 'terminal') workspaceTabs.openTerminal(entry.tab.hostId, entry.tab.sessionId, entry.workspaceKey);
      else workspaceTabs.openService(entry.tab.hostId, entry.tab.serviceId, entry.workspaceKey);
    },
    onRefreshProjects: refreshAfterProjectImport, onTaskWorkspaceUpdated: taskWs.upsertLocal, setError,
  });
  useEffect(() => { const fn = () => ux.openCommandPalette('all'); window.addEventListener(SOVREL_OPEN_COMMAND_PALETTE_EVENT, fn); return () => window.removeEventListener(SOVREL_OPEN_COMMAND_PALETTE_EVENT, fn); }, [ux.openCommandPalette]);
  const handleCloseTab = (id: string) => {
    if (draft.isDraftTabId(id)) { draft.clearDraftSession(); return; }
    const closing = visibleTabItems.find((item) => item.id === id), tab = workspaceTabs.tabs.find((v) => v.tab.id === id)?.tab;
    if (tab && closing) ux.recordClosedTab(workspaceTabs.activeWorkspaceKey, tab, closing.title);
    closeWorkspaceTab(id);
  };
  const missingProbe = useMissingTabProbe({
    tabSessionsByHost, setSessionsByHost, setKnownSessionsByHost,
    pruneTab: workspaceTabs.pruneTab, closeTab: handleCloseTab, selectWorkspaceTab,
  });
  useEffect(() => { setConfirmedMissingRef(missingProbe.confirmedMissingKeys); }, [missingProbe.confirmedMissingKeys]);
  const handleSelectTab = (id: string) => { if (!draft.isDraftTabId(id)) { draft.clearDraftSession(); missingProbe.probeOrSelectTab(id); } };
  const workspaceMode = useWorkspaceChatMode({
    userId: user.id, mode: effectiveChatMode, hosts: visibleHosts, sessionsByHost: tabSessionsByHost,
    sessionsLoaded, confirmedMissingKeys: missingProbe.confirmedMissingKeys, protectedSessionKeys, hostNodes: paseo.hostNodes, taskWorkspaces: taskWs.taskWorkspaces,
    workspaceTabs, selectedHostId, selectedSessionId, setSelectedHostId, setSelectedSessionId, setSession,
    setDrawerOpen, setArtifactOpen, selectSession: selectLiveSession, closeWorkspaceTab: handleCloseTab,
  });
  selectTaskWorkspaceRef.current = workspaceMode.selectTaskWorkspace;
  const projectTitle = deriveProjectTitle({
    activeTab, currentService, session, selectedHostId, logicalProjects,
    projectFilter, activeWorkspaceName: taskWs.activeTaskWorkspace?.title ?? paseo.activeWorkspaceNode?.name ?? null, t,
  });
  const toggleSessionArchive = useSessionArchiveToggle({
    archivedView, setSessionsByHost, setKnownSessionsByHost, setSession,
    setError, onArchiveUpdated: paseo.syncArchivedCache,
  });
  const sessionMeta = useSessionMetaActions({
    selectedHostId, selectedSessionId, session, unread,
    modalOpen: modalOpen || ux.commandPaletteOpen, canSplit: splitPane.canSplit,
    selectSession: selectLiveSession, openAgent: workspaceTabs.openAgent,
    openSecondaryTab: splitPane.openSecondary, toggleSessionArchive,
    markReadSession, setSessionsByHost, setKnownSessionsByHost, setSession,
    setForkDialog, setError, onRefreshSessions: retrySessions,
  });
  const railProps = {
    user, hosts: visibleHosts, sessionsByHost, projectsByHost, logicalProjects,
    workspaces, taskWorkspaces: taskWs.taskWorkspaces, archivedView, archiveFilter, loadingSessions: sessionsLoading, hostFilter,
    providerFilter, statusFilter, projectFilter, search, searchInputRef,
    selectedSessionId, selectedHostId, selectedWorkspaceKey: workspaceTabs.activeWorkspaceKey,
    unread, runningStarts, approvalCounts: paseo.approvalCounts, indexWarning,
    sessionsSnapshotAt, sessionsStale, sessionsRefreshing,
    onSearch: setSearch, onRetrySessions: retrySessions, onArchivedView: setArchivedView, onArchiveFilter: setArchiveFilter,
    onHostFilter: setHostFilter, onProviderFilter: setProviderFilter,
    onStatusFilter: setStatusFilter, onProjectFilter: setProjectFilter,
    onSelectSession: selectLiveSession,
    onOpenSessionInNewTab: (hostId: string, sessionId: string, workspaceKey: string) => {
      draft.clearDraftSession();
      workspaceTabs.openAgent(hostId, sessionId, workspaceKey);
      selectSession(hostId, sessionId);
    },
    onSelectWorkspace: (node: Parameters<typeof paseo.selectWorkspace>[0]) => { draft.clearDraftSession(); paseo.selectWorkspace(node); },
    onManageWorkspace: paseo.manageWorkspace, onToggleArchive: sessionMeta.handlers.onToggleArchive,
    sessionContextHandlers: sessionMeta.handlers,
    onNewSession: draft.openDraftSession, onNewSessionForHost: (host: Host) => draft.openDraftSession(null, { hostId: host.id }), onNewSessionForWorkspace: paseo.openNewSessionForWorkspace,
    onOpenProjectFolder: (hostId: string, cwd: string) => { void taskWs.openFolderForDirectory(hostId, cwd); },
    onOpenWorkspaceTerminal: (node: Parameters<typeof openWorkspaceTerminal>[0]) => { draft.clearDraftSession(); openWorkspaceTerminal(node, hosts); },
    onToggleWorkspacePin: (node: Parameters<typeof ux.toggleWorkspacePin>[0], pinned: boolean) => { void ux.toggleWorkspacePin(node, pinned); },
    onRequestArchiveWorkspace: (node: Parameters<typeof ux.toggleWorkspacePin>[0]) => { if (node.workspaceId) void ux.requestArchiveWithPreflight({ kind: 'workspace', id: node.workspaceId, name: node.name }); },
    onVerifyWorkspace: (workspaceId: string) => { void verifyWorkspaceAndRefresh(workspaceId).catch(() => {}); },
    onCreateTaskWorkspace: taskWs.openCreateDialog,
    onSelectTaskWorkspace: (tw: TaskWorkspace) => { draft.clearDraftSession(); workspaceMode.selectTaskWorkspace(tw); },
    onNewSessionForTaskWorkspace: (tw: TaskWorkspace) => { workspaceMode.selectTaskWorkspace(tw); draft.openDraftSession(null, { hostId: tw.hostId, cwd: tw.worktreePath || tw.projectCwd }); },
    onOpenWorkspace: () => { draft.clearDraftSession(); splitPane.closeSecondary(); workspaceTabs.deactivate(); setSelectedHostId(null); setSelectedSessionId(null); setSession(null); setPreview(null); setArtifactOpen(false); setDrawerOpen(false); },
    onAddHost: () => setHostDialog({ host: null }),
    onEditHost: (host: Host) => setHostDialog({ host }),
    onOpenSettings: () => setSettingsOpen(true),
    onOpenProjectSettings: () => { setDrawerOpen(false); dialogs.openSettings('projects'); },
    onOpenUsage: () => { setDrawerOpen(false); setActiveActivity('usage'); },
    onImportProjects: openProjectImport,
  };

  const inspectorTab = inspectorFollowsSecondary ? secondaryTab : activeTab;
  const inspectorHostId = inspectorFollowsSecondary ? secondarySplit.hostId : selectedHostId;
  const inspectorSessionId = inspectorFollowsSecondary ? secondarySplit.sessionId : selectedSessionId;
  const inspectorSession = inspectorFollowsSecondary ? secondarySplit.session : session;
  const inspectorHost = inspectorFollowsSecondary ? secondarySplit.host : selectedHost;
  const inspectorClaude = inspectorFollowsSecondary ? secondarySplit.selectedClaude : selectedClaude;
  const activeGitCwd = inspectorSession?.cwd ?? paseo.activeWorkspaceNode?.cwd ?? null;
  const inspectorAvailable = inspectorAvailability(
    inspectorSession,
    inspectorSessionId,
    inspectorClaude,
    services.length,
    activeGitCwd,
  );
  const inboxLabel = attentionCount
    ? t('common.label.approvalInboxCount', { count: attentionCount })
    : t('common.label.approvalInbox');
  const openSwarmInspector = () => { setPanelMode('worker'); setArtifactOpen(true); };
  const openInbox = () => { setDrawerOpen(false); setInboxOpen(true); };
  const openSettings = (group?: Parameters<typeof dialogs.openSettings>[0], section?: string) => { setDrawerOpen(false); dialogs.openSettings(group, section); };
  const notificationTarget = useNotificationTarget({
    selectSession: (hostId, sessionId) => { draft.clearDraftSession(); ensureChatActivity(); selectSession(hostId, sessionId); },
    openInbox, onError: setError,
  });
  const toggleRail = () => {
    if (compactHeader || window.matchMedia('(max-width: 1023px)').matches) {
      setDrawerOpen((value) => !value);
    } else {
      setRailCollapsed((value) => !value);
    }
  };
  const toggleTerminalPanel = () => {
    ensureChatActivity();
    if (activeTab?.kind === 'terminal') {
      const agentTab = workspaceTabs.tabs.find((entry) => entry.tab.kind === 'agent' && !entry.dormant);
      if (agentTab) {
        selectWorkspaceTab(agentTab.tab.id);
        return;
      }
    }
    openTerminalTab();
  };
  const interruptActiveTurn = () => {
    if (!selectedHostId || !selectedSessionId || !activeTurn) return;
    if (provider === 'agy' && selectedAgyId) {
      void api.agyInterrupt(selectedHostId, selectedAgyId).catch(() => undefined);
    } else {
      void api.interrupt(selectedHostId, selectedSessionId, activeTurn.id).catch(() => undefined);
    }
  };

  useGlobalCodexShortcuts({
    modalOpen: modalOpen || ux.commandPaletteOpen || ux.switcherOpen || Boolean(ux.preflightTarget) || sessionMeta.metaModalOpen || taskWs.modalOpen,
    domainCount: shortcutActivities.length,
    runningTurn: Boolean(activeTurn && selectedHostId && selectedSessionId),
    splitHandledInternally: isChatSurface,
    onToggleCommandPalette: ux.toggleCommandPalette,
    onOpenArchivedPalette: ux.toggleArchivedPalette,
    onNewSession: draft.openDraftSession,
    onToggleRail: toggleRail,
    onToggleTerminal: toggleTerminalPanel,
    onToggleSplit: () => {
      ensureChatActivity();
      if (splitPane.canSplit) splitPane.toggleSplit();
    },
    onOpenSettings: openSettings,
    onSelectDomain: (index) => {
      const target = shortcutActivities[index];
      if (target) setActiveActivity(target.id);
    },
    onInterruptTurn: interruptActiveTurn,
  });
  const activeRegistration = resolveActivityRegistration(activities, activeActivity);
  const canvasTitle = activeRegistration?.labelKey ? t(activeRegistration.labelKey) : activeRegistration?.label ?? String(activeActivity);
  const canvasSubtitle = activeRegistration?.descriptionKey ? t(activeRegistration.descriptionKey) : activeRegistration?.description ?? '';

  const activeCanvas = isChatSurface ? null : (
    <ActivityCanvasHost
      activeActivity={activeActivity}
      activities={activities}
      activeRegistration={activeRegistration}
      dialogs={dialogs}
      user={user}
      hosts={hosts} logicalProjects={logicalProjects}
      services={services}
      onSelectActivity={setActiveActivity}
      onOpenSession={(hostId, sessionId) => { ensureChatActivity(); selectLiveSession(hostId, sessionId); }}
      onOpenInbox={openInbox} onOpenChatSource={openChatSource}
      onOpenWorkerInspector={() => { ensureChatActivity(); setPanelMode('worker'); setArtifactOpen(true); }}
      onOpenSettings={openSettings}
      onSetHostEnabled={setHostEnabled}
      onOpenHostTerminal={openHostTerminal}
      onOpenServiceTab={(service) => { ensureChatActivity(); openServiceTab(service); }}
    />
  );

  const recentResumeSessions = useMemo(() => {
    const items: Array<{ hostId: string; hostName: string; session: (typeof sessionsByHost extends Map<string, (infer S)[]> ? S : never) }> = [];
    for (const host of visibleHosts) {
      for (const entry of sessionsByHost.get(host.id) ?? []) {
        if (entry.archived === true) continue;
        items.push({ hostId: host.id, hostName: host.name, session: entry });
      }
    }
    return items
      .sort((left, right) => (right.session.updatedAt ?? 0) - (left.session.updatedAt ?? 0))
      .slice(0, 5);
  }, [visibleHosts, sessionsByHost]);
  const handleForkCurrentSession = (_turnId?: string, options?: { contextOnly?: boolean }) =>
    dialogs.openForkDialog({ source: session, provider, hostId: selectedHostId, nativeId: selectedAgyId ?? selectedSessionId, contextOnly: options?.contextOnly });
  const handleOpenSideChat = () =>
    dialogs.openSideChat({ source: session, provider, hostId: selectedHostId, nativeId: selectedAgyId ?? selectedSessionId });
  const btw = useBtwSideChat({ parentConversationId: selectedSessionId, parentTitle: session?.customTitle || session?.title || projectTitle, hostId: selectedHostId, workspaceId: session?.workspaceId ?? null, provider, enabled: Boolean(isChatSurface && activeTabKind === 'agent' && selectedHostId && selectedSessionId && !draft.draftSession), modalOpen: modalOpen || ux.commandPaletteOpen || ux.switcherOpen || Boolean(ux.preflightTarget) || sessionMeta.metaModalOpen || taskWs.modalOpen });
  const consoleMainProps = {
    userId: user.id,
    activeTab, activeTabKind, currentService, services, onSwitchService: openServiceTab, hosts, visibleHosts,
    hostsLoading, hostsLoadError, loadHosts, localSetupBusy, setUpLocalHost,
    logicalProjects, scopeHostName, visibleSessionCount, cliProbe,
    recentSessions: recentResumeSessions, onSelectSession: selectLiveSession, checkCli,
    openNewSession: draft.openDraftSession, openProjectImport, setHostDialog, closeTab: handleCloseTab,
    selectedHostId, selectedSessionId, session, selectedHost, selectedClaude,
    provider, sessionLoading, sessionOpen: sessionStream.sessionOpen,
    onRetrySession: () => setStreamRetryKey((key) => key + 1), hasServerOlder, loadingOlderHistory,
    onLoadServerHistory: () => { void loadFullHistory(); },
    structure, store, approvals, approvalBusyId,
    decideApproval, showActivity, openLocalFile, openMedia, swarmSnapshot,
    onOpenSwarm: openSwarmInspector, acpUsage, acpConfigOptions, acpConfigBusy,
    updateAcpConfig, claudeReadiness, claudeWorkspaceBusy, claudeWorkspaceError,
    openClaudeTerminal,
    onOpenHostSettings: () => { if (selectedHost) setHostDialog({ host: selectedHost }); },
    prepareClaudeWorkspace, activeTurnId: activeTurn?.id ?? null,
    onNativeTerminalHandoff: handoffDraftToTerminal, terminalHandoff,
    onHandoffPasted: () => setTerminalHandoff(null),
    continueReadonlyBusy: false, continueReadonlyError: '',
    onContinueReadonlyInSovrel: draft.openReadonlyContinuation,
    draftSession: draft.draftSession, workspaces: allManagedWorkspaces,
    onChangeDraft: draft.setDraftSession, onDraftSessionCreated: draft.handleDraftCreated,
    onOpenHostTerminal: (host: Host) => { draft.clearDraftSession(); openHostTerminal(host); },
    onForkConversation: handleForkCurrentSession,
    onTriggerBtw: btw.trigger, onToggleSessionPin: sessionMeta.handlers.onTogglePin, onManageSessionTags: sessionMeta.handlers.onManageTags,
    notificationTarget,
    onSessionRechecked: (hostId: string, refreshed: NonNullable<typeof session>) => {
      setSession((current) => (current?.id === refreshed.id ? { ...current, ...refreshed } : current));
      patchSessionSummary(hostId, refreshed.id, refreshed);
    },
    missingTabNotice: missingProbe.missingTabNotice,
    onDismissMissingTab: missingProbe.dismissMissingTab,
    onHandoffComplete: (result: Parameters<typeof selection.handleHandoffComplete>[1]) => {
      if (!selectedHostId) return;
      draft.clearDraftSession();
      selection.handleHandoffComplete(
        selectedHostId,
        result,
        session?.cwd ?? paseo.activeWorkspaceNode?.cwd ?? null,
        selectedSessionId,
      );
    },
  };

  const consoleArtifactsProps = {
    artifactOpen, panelMode, resizing, startResize, services, hosts,
    activeTab: inspectorTab, openServiceTab, setArtifactOpen,
    selectedHostId: inspectorHostId, selectedSessionId: inspectorSessionId,
    session: inspectorSession, activeCwd: activeGitCwd, selectedHost: inspectorHost, selectedClaude: inspectorClaude,
    ...artifactMediaProps, ...fileActions.artifactActions,
    structure: inspectorFollowsSecondary ? secondarySplit.structure : structure,
    store: inspectorFollowsSecondary ? secondarySplit.store : store,
    approvals: inspectorFollowsSecondary ? secondarySplit.approvals : approvals,
    approvalBusyId: inspectorFollowsSecondary ? secondarySplit.approvalBusyId : approvalBusyId,
    decideApproval: inspectorFollowsSecondary ? secondarySplit.decideApproval : decideApproval,
    selectSession: selectLiveSession,
    swarmSnapshot: inspectorFollowsSecondary ? secondarySplit.swarmSnapshot : swarmSnapshot,
    swarmEvent: inspectorFollowsSecondary ? secondarySplit.swarmEvent : swarmEvent,
    hostSessions: inspectorHostId ? (tabSessionsByHost.get(inspectorHostId) ?? []) : [],
    liveUsage: inspectorFollowsSecondary ? secondarySplit.acpUsage : acpUsage,
    trustedTps: inspectorFollowsSecondary ? secondarySplit.trustedTps : trustedTps,
    terminalHandoff, onHandoffPasted: () => setTerminalHandoff(null),
  };

  const workspaceSlots = isWorkspaceMode
    ? buildWorkspaceModeSlots({
        railProps, workspaceSessionsByHost: tabSessionsByHost, taskWorkspaces: taskWs.taskWorkspaces,
        activeWorkspaceName: taskWs.activeTaskWorkspace?.title ?? paseo.activeWorkspaceNode?.name ?? '',
        activeWorkspaceKey: workspaceTabs.activeWorkspaceKey, openTabCounts: workspaceMode.openTabCounts,
        tabItems: visibleTabItems, activeTabId: effectiveActiveTabId, compactHeader,
        workspaceSessions: paseo.activeHistoryItems, archivedSessions: paseo.archivedHistoryItems,
        loadingArchived: paseo.loadingArchived, openSessionKeys: paseo.openSessionKeys,
        activeSessionKey: selectedHostId && selectedSessionId ? `${selectedHostId}:${selectedSessionId}` : null,
        secondaryTabId: splitPane.secondaryTabId,
        onSelectWorkspace: (node) => { draft.clearDraftSession(); workspaceMode.selectWorkspace(node); missingProbe.clearMissingNotice(); },
        onSelectSession: (node, item) => { draft.clearDraftSession(); missingProbe.clearMissingNotice(); workspaceMode.selectWorkspace(node); workspaceMode.openSession(node.hostId, item.id, node.workspaceKey); },
        onSelectTaskWorkspace: (tw) => { draft.clearDraftSession(); missingProbe.clearMissingNotice(); workspaceMode.selectTaskWorkspace(tw); },
        onNewSessionForTaskWorkspace: (tw) => { workspaceMode.selectTaskWorkspace(tw); draft.openDraftSession(null, { hostId: tw.hostId, cwd: tw.worktreePath || tw.projectCwd }); },
        onCreateTaskWorkspace: taskWs.openCreateDialog, onRenameTaskWorkspace: taskWs.openRenameDialog,
        onManageTaskWorkspaceTags: taskWs.openTagsDialog,
        onToggleArchiveTaskWorkspace: (tw, archived) => {
          if (archived) void ux.requestArchiveWithPreflight({ kind: 'task-workspace', id: tw.id, name: tw.title });
          else void taskWs.toggleArchive(tw, false);
        },
        onOpenTaskWorkspaceFolder: (tw) => { void taskWs.openFolderForTaskWorkspace(tw); },
        onOpenProjectFolder: (hostId, cwd) => { void taskWs.openFolderForDirectory(hostId, cwd); },
        standaloneActions: { onCreate: (hostId) => { void ux.createStandaloneWorkspace(hostId); }, onTogglePin: (node, pinned) => { void ux.toggleWorkspacePin(node, pinned); }, onRequestArchive: (node) => { if (node.workspaceId) void ux.requestArchiveWithPreflight({ kind: 'workspace', id: node.workspaceId, name: node.name }); } },
        onSelectTab: handleSelectTab, onCloseTab: workspaceMode.closeTab,
        onCloseOtherTabs: (keepId) => workspaceMode.closeOtherTabs(keepId, visibleTabItems.map((item) => item.id)),
        onSelectWorkspaceSession: (hostId, sessionId, wsKey) => { draft.clearDraftSession(); workspaceMode.openSession(hostId, sessionId, wsKey); },
        onNewSession: () => taskWs.activeTaskWorkspace ? draft.openDraftSession(null, { hostId: taskWs.activeTaskWorkspace.hostId, cwd: taskWs.activeTaskWorkspace.worktreePath || taskWs.activeTaskWorkspace.projectCwd }) : paseo.openNewSessionForActiveWorkspace(),
        onOpenTerminal: () => { draft.clearDraftSession(); openTerminalTab(); }, onOpenServices: () => setServicesOpen(true),
        onSplitTab: splitPane.canSplit ? splitPane.toggleSplit : undefined, onLoadArchived: paseo.loadArchivedSessions,
        onCloseDrawer: () => setDrawerOpen(false), sessionContextHandlers: sessionMeta.handlers,
      })
    : null;

  const sessionsSurface = (
    <div
      className={`console${railCollapsed ? ' console--rail-collapsed' : ''}${isWorkspaceMode ? ' console--workspace-mode' : ''}`}
      data-chat-layout-mode={effectiveChatMode}
      data-host-id={selectedHostId ?? undefined}
      data-source-provider={provider}
      data-session-cwd={activeContextCwd ?? undefined}
      style={{ '--rail-width': `${railWidth}px`, '--artifact-width': `${artifactWidth}px` } as CSSProperties}
    >
      {workspaceSlots ? workspaceSlots.desktopRail : <Rail {...railProps} />}

      <div
        className={`pane-splitter pane-splitter--rail${resizing === 'rail' ? ' pane-splitter--active' : ''}`}
        role="separator"
        aria-label={t('console.action.resizeRail')}
        onPointerDown={(event) => startResize('rail', event)}
      />

      <ConsoleHeader
        railProps={railProps} hosts={hosts} drawerOpen={drawerOpen}
        onOpenDrawer={() => setDrawerOpen(true)} onCloseDrawer={() => setDrawerOpen(false)}
        onAddHost={() => setHostDialog({ host: null })} railCollapsed={railCollapsed}
        onToggleRail={toggleRail} projectTitle={projectTitle} panelMode={panelMode}
        artifactOpen={artifactOpen} showInspector={showInspector}
        inspectorAvailable={inspectorAvailable}
        drawerRailSlot={workspaceSlots?.drawerRail} tabBarSlot={workspaceSlots?.tabBar} btwPanelSlot={btw.panel}
        sessionActions={
          <SessionActions
            visible={Boolean(session)} provider={provider} selectedClaude={selectedClaude}
            selectedHostId={selectedHostId} selectedSessionId={selectedSessionId}
            forkId={selectedForkOrigin?.id ?? null} showActivity={showActivity}
            onForkDetails={(forkId) => setForkDialog({ kind: 'details', forkId })}
            onForkConversation={handleForkCurrentSession}
            onSideChat={handleOpenSideChat}
            onOpenServices={() => setServicesOpen(true)}
            onToggleActivity={() => setShowActivity((current) => !current)}
          />
        }
        tabItems={visibleTabItems} activeTabId={effectiveActiveTabId} compactHeader={compactHeader}
        onSelectTab={handleSelectTab} onCloseTab={handleCloseTab}
        onCloseOtherTabs={(keepId) => {
          for (const item of visibleTabItems) if (item.id !== keepId) handleCloseTab(item.id);
        }}
        onNewSession={paseo.openNewSessionForActiveWorkspace} onOpenTerminal={openTerminalTab}
        secondaryTabId={splitPane.secondaryTabId}
        onSplitTab={splitPane.canSplit ? splitPane.toggleSplit : undefined}
        sessionContextHandlers={sessionMeta.handlers}
        historyMenu={
          <WorkspaceHistoryMenu
            {...paseo.historyMenuProps}
            onSelectSession={selectLiveSession}
            onToggleArchive={toggleSessionArchive}
          />
        }
      >
        {indexWarning && !sessionsLoading ? (
          <div className="workbench-index-warning" title={indexWarning.detail}>
            <span>{indexWarning.summary}</span>
            <button type="button" className="button button--small" onClick={retrySessions}>
              {t('common.action.retry')}
            </button>
          </div>
        ) : null}

        {error ? (
          <div className="console-error">
            <span>{error}</span>
            <AiErrorAnalyzeButton errorMessage={error} source="console" hostId={selectedHostId} sessionId={selectedSessionId} cwd={session?.cwd} />
            <IconButton icon={X} label={t('console.action.dismissError')} onClick={() => setError('')} />
          </div>
        ) : null}

        <SplitStage
          isSplit={splitPane.isSplit && secondaryTab !== null}
          focusedPane={splitPane.focusedPane} ratio={splitPane.ratio}
          primaryTabId={splitPane.primaryTabId} secondaryTabId={secondaryTab?.id ?? null}
          secondaryTitle={secondaryTitle} degraded={splitPane.degraded && secondaryTab !== null}
          onFocusPane={splitPane.focusPane} onRatioChange={splitPane.setRatio}
          onResetRatio={splitPane.resetRatio} onSwapPanes={swapPanes}
          onCloseSecondary={splitPane.closeSecondary}
          primaryContent={<ConsoleMain {...consoleMainProps} />}
          secondaryContent={
            secondaryTab ? (
              <SecondarySplitPane
                secondary={secondarySplit} hosts={hosts} showActivity={showActivity}
                openLocalFile={openLocalFile} openMedia={openMedia}
                onOpenSwarm={openSwarmInspector} onCloseTab={closeWorkspaceTab}
                onRetrySession={() => setStreamRetryKey((key) => key + 1)}
              />
            ) : null
          }
        />
      </ConsoleHeader>

      <ConsoleArtifacts {...consoleArtifactsProps} />
    </div>
  );

  const dialogsHostProps = {
    dialogs, selection, user, hosts, logicalProjects, workspaces, attention,
    setHosts, setLogicalProjects, setHostFilter, setDrawerOpen, setError,
    setSessionsByHost, setAttention, reloadClaudeCapability, refreshAfterProjectImport,
    setHostEnabled, retrySessions, markIndexedSessionRead, openAgent: workspaceTabs.openAgent,
    onTaskWorkspaceCreated: (tw: TaskWorkspace) => { taskWs.upsertLocal(tw); workspaceMode.selectTaskWorkspace(tw); },
    onSignedOut, onOpenChatSource: openChatSource,
  };
  const uxOverlayProps = {
    commandPaletteOpen: ux.commandPaletteOpen, commandPaletteTab: ux.commandPaletteTab, onCloseCommandPalette: () => ux.setCommandPaletteOpen(false),
    activities, activeActivity, hosts, sessionsByHost: tabSessionsByHost, logicalProjects, workspaces, taskWorkspaces: taskWs.taskWorkspaces,
    onSelectActivity: setActiveActivity, onSelectSession: selectLiveSession, onRestoreSession: (h: string, s: typeof recentResumeSessions[number]['session']) => { void toggleSessionArchive(h, s, false); },
    onRestoreWorkspace: (ws: Workspace) => { void ux.restoreWorkspace(ws); }, onRestoreTaskWorkspace: (tw: TaskWorkspace) => { void taskWs.toggleArchive(tw, false); },
    onNewSession: draft.openDraftSession, onToggleRail: toggleRail, onOpenTerminal: toggleTerminalPanel, onToggleSplit: splitPane.canSplit ? splitPane.toggleSplit : undefined, onOpenSettings: openSettings,
    switcherOpen: ux.switcherOpen, switcherItems: ux.switcherItems, switcherIndex: ux.switcherIndex, onSwitcherHighlight: ux.setSwitcherIndex, onSwitcherSelect: ux.commitSwitcherSelection, onSwitcherClose: ux.closeSwitcher,
    preflightTarget: ux.preflightTarget, preflightResult: ux.preflightResult, preflightLoading: ux.preflightLoading, preflightBusy: ux.preflightBusy, preflightError: ux.preflightError,
    onCancelArchive: ux.cancelArchive, onConfirmArchive: () => { void ux.confirmArchive(); },
  };
  return (
    <ActivityShell
      activities={activities} activeActivity={activeActivity} onSelectActivity={setActiveActivity}
      attentionCount={attentionCount} inboxLabel={inboxLabel}
      inboxOpen={dialogs.inboxOpen} settingsOpen={dialogs.settingsOpen}
      onOpenInbox={openInbox} onOpenSettings={openSettings}
      sessionsSurface={sessionsSurface} activeCanvas={activeCanvas}
      canvasTitle={canvasTitle} canvasSubtitle={canvasSubtitle}
      contextLabel={isChatSurface ? undefined : canvasSubtitle}
      onOpenCommandPalette={() => ux.openCommandPalette('all')}
      windowControls={<WindowControls />}
      overlays={
        <>
          <ConsoleDialogsHost {...dialogsHostProps} />
          <TaskWorkspaceDialogs
            createTarget={taskWs.createTarget} renameTarget={taskWs.renameTarget} tagsTarget={taskWs.tagsTarget}
            busy={taskWs.busy} error={taskWs.dialogError}
            onCloseCreate={taskWs.closeCreate} onSubmitCreate={(input) => { void taskWs.submitCreate(input); }}
            onCloseRename={taskWs.closeRename} onSubmitRename={(ws, title) => { void taskWs.submitRename(ws, title); }}
            onCloseTags={taskWs.closeTags} onSubmitTags={(ws, tags) => { void taskWs.submitTags(ws, tags); }}
          />
          <SessionMetaDialogs
            renameTarget={sessionMeta.renameTarget} tagsTarget={sessionMeta.tagsTarget}
            busy={sessionMeta.busy} toast={sessionMeta.toast ?? ux.tabUndoToast ?? fileActions.fileToast}
            onCloseRename={sessionMeta.closeRename} onSubmitRename={sessionMeta.onSubmitRename}
            onCloseTags={sessionMeta.closeTags} onSubmitTags={sessionMeta.onSubmitTags}
            onDismissToast={() => { sessionMeta.dismissToast(); ux.dismissTabUndoToast(); fileActions.dismissFileToast(); }}
          />
          <PaseoUxOverlays {...uxOverlayProps} />
        </>
      }
    />
  );
}
