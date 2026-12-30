import { useEffect, useMemo, useRef, useState } from 'react';
import { ListFilter, MessageSquare, Plus, Search, SquareTerminal, X } from 'lucide-react';
import type { Host, LogicalProject, ProjectInfo, ProviderId, SessionStatus, SessionSummary, TaskWorkspace, User, Workspace } from '../lib/api';
import { groupHostWorkspaces, searchGlobalSessions, type PaseoWorkspaceNode } from '../lib/projectGroups';
import { resolveSessionIndexHostWarnings, type SessionIndexWarningSummary } from '../lib/sessionIndexWarnings';
import { formatRelative } from '../lib/format';
import { useRelativeClockTick } from '../lib/useRelativeClockTick';
import {
  dispatchSessionKeyboardAction,
  resolveSessionKeyboardAction,
  type SessionContextMenuHandlers,
} from '../lib/sessionContextMenu';
import { isSessionRowActive } from '../lib/workspaceTabsReconcile';
import { visibleNativeHostSessions } from './rail/NativeHostSessionList';
import { HostWarningPopover } from './rail/HostWarningPopover';
import { RailQuotaFooter } from './rail/RailQuotaFooter';
import { PaseoSearchResults } from './rail/PaseoSearchResults';
import { RailFiltersBar } from './rail/RailFiltersBar';
import { CollapsibleRecentSection } from './rail/CollapsibleRecentSection';
import type { ArchiveFilterMode } from '../lib/sessionSearch';
import { PaseoHostTree } from './rail/PaseoHostTree';
import { COLLAPSED_HOSTS_KEY, EXPANDED_UNMANAGED_KEY, EXPANDED_WORKSPACES_KEY, loadCollapsedSet, saveCollapsedSet, toggled } from './rail/railTreeStorage';
import { useRailReveal } from './rail/useRailReveal';
import { findRailSessionForElement, useRailContextMenu } from './rail/useRailContextMenu';
import { desktopBridge } from '../lib/desktop';
import { findWorkspaceKeyForElement, resolveWorkspaceKeyboardAction } from '../lib/workspaceRailShortcuts';
import { EmptyState, IconButton } from './ui';
import { HostStatusDot } from './HostStatusDot';
import { useT } from '../i18n/store';
import { useAppearanceStudioPrefs, type SidebarGrouping } from '../lib/uiAppearancePrefs';

export interface RailProps {
  user: User;
  hosts: Host[];
  sessionsByHost: Map<string, SessionSummary[]>;
  loadingSessions: boolean;
  projectsByHost: Map<string, ProjectInfo[]>;
  logicalProjects: LogicalProject[];
  workspaces?: Workspace[];
  taskWorkspaces?: TaskWorkspace[];
  archivedView?: boolean;
  archiveFilter?: ArchiveFilterMode;
  sidebarGrouping?: SidebarGrouping;
  hostFilter: string;
  providerFilter: ProviderId | 'all';
  statusFilter: SessionStatus | 'all';
  projectFilter: string;
  search: string;
  searchInputRef?: { current: HTMLInputElement | null };
  selectedSessionId: string | null;
  selectedHostId: string | null;
  selectedWorkspaceKey?: string | null;
  unread: Set<string>;
  runningStarts: Map<string, number | null>;
  approvalCounts?: ReadonlyMap<string, number>;
  indexWarning: SessionIndexWarningSummary | null;
  sessionsSnapshotAt?: number | null;
  sessionsStale?: boolean;
  sessionsRefreshing?: boolean;
  drawer?: boolean;
  onSearch: (value: string) => void;
  onRetrySessions: () => void;
  onRetryHost?: (hostId: string) => void;
  onArchivedView?: (value: boolean) => void;
  onArchiveFilter?: (value: ArchiveFilterMode) => void;
  onHostFilter: (value: string) => void;
  onProviderFilter: (value: ProviderId | 'all') => void;
  onStatusFilter: (value: SessionStatus | 'all') => void;
  onProjectFilter: (value: string) => void;
  onSelectSession: (hostId: string, sessionId: string) => void;
  onOpenSessionInNewTab?: (
    hostId: string,
    sessionId: string,
    workspaceKey: string,
  ) => void;
  onSelectWorkspace?: (node: PaseoWorkspaceNode) => void;
  onManageWorkspace?: (node: PaseoWorkspaceNode) => void;
  onToggleArchive?: (hostId: string, session: SessionSummary, archived: boolean) => void;
  sessionContextHandlers?: SessionContextMenuHandlers;
  onNewSession: (projectId?: string | null) => void;
  onNewSessionForHost?: (host: Host) => void;
  onNewSessionForWorkspace?: (node: PaseoWorkspaceNode) => void;
  onOpenProjectFolder?: (hostId: string, cwd: string) => void;
  onOpenWorkspaceTerminal?: (node: PaseoWorkspaceNode) => void;
  onToggleWorkspacePin?: (node: PaseoWorkspaceNode, pinned: boolean) => void;
  onRequestArchiveWorkspace?: (node: PaseoWorkspaceNode) => void;
  onVerifyWorkspace?: (workspaceId: string) => void;
  onCreateTaskWorkspace?: (input: {
    hostId: string;
    projectCwd: string;
    projectName: string;
    defaultWorktree?: boolean;
  }) => void;
  onSelectTaskWorkspace?: (workspace: TaskWorkspace) => void;
  onNewSessionForTaskWorkspace?: (workspace: TaskWorkspace) => void;
  onOpenWorkspace: () => void;
  onAddHost: () => void;
  onEditHost: (host: Host) => void;
  onOpenSettings: () => void;
  onOpenProjectSettings?: () => void;
  onOpenUsage?: () => void;
  onCloseDrawer?: () => void;
  onImportProjects?: () => void;
}

export function Rail({
  hosts,
  sessionsByHost,
  loadingSessions,
  projectsByHost,
  logicalProjects,
  workspaces = [],
  archivedView = false,
  archiveFilter,
  sidebarGrouping,
  hostFilter,
  providerFilter,
  statusFilter,
  projectFilter,
  search,
  searchInputRef,
  selectedSessionId,
  selectedHostId,
  selectedWorkspaceKey = null,
  unread,
  approvalCounts,
  indexWarning,
  sessionsSnapshotAt = null,
  sessionsStale = false,
  sessionsRefreshing = false,
  drawer = false,
  onSearch,
  onRetrySessions,
  onRetryHost,
  onArchivedView,
  onArchiveFilter,
  onHostFilter,
  onProviderFilter,
  onStatusFilter,
  onProjectFilter,
  onSelectSession,
  onOpenSessionInNewTab,
  onSelectWorkspace,
  onManageWorkspace,
  onToggleArchive,
  sessionContextHandlers,
  onNewSession,
  onNewSessionForHost,
  onNewSessionForWorkspace,
  onOpenProjectFolder,
  onOpenWorkspaceTerminal,
  onToggleWorkspacePin,
  onRequestArchiveWorkspace,
  onVerifyWorkspace,
  onCreateTaskWorkspace,
  onSelectTaskWorkspace,
  onNewSessionForTaskWorkspace,
  onOpenWorkspace,
  onAddHost,
  onOpenSettings,
  onOpenProjectSettings,
  onOpenUsage,
  onCloseDrawer,
}: RailProps) {
  const { t } = useT();
  useRelativeClockTick(60_000);
  const { studio } = useAppearanceStudioPrefs();
  const effectiveGrouping = sidebarGrouping ?? studio.sidebarGrouping;
  const asideRef = useRef<HTMLElement | null>(null);
  const localSearchRef = useRef<HTMLInputElement>(null);
  const effectiveSearchRef = searchInputRef ?? localSearchRef;
  const visibleHosts =
    hostFilter === 'all' ? hosts : hosts.filter((host) => host.id === hostFilter);
  const focusedHost = hosts.find((host) => host.id === hostFilter) ?? hosts[0] ?? null;

  const hostNodes = useMemo(
    () =>
      groupHostWorkspaces(
        visibleHosts,
        sessionsByHost,
        projectsByHost,
        logicalProjects,
        {
          workspaces,
          unread,
          approvalCounts,
          ungroupedLabel: t('common.label.chats'),
        },
      ),
    [
      visibleHosts,
      sessionsByHost,
      projectsByHost,
      logicalProjects,
      workspaces,
      unread,
      approvalCounts,
      t,
    ],
  );

  const searching = Boolean(search.trim());
  const searchMatches = useMemo(
    () =>
      searching
        ? searchGlobalSessions(
            visibleHosts,
            sessionsByHost,
            search,
            workspaces,
            projectsByHost,
            logicalProjects,
            t('common.label.chats'),
          )
        : [],
    [
      searching,
      visibleHosts,
      sessionsByHost,
      search,
      workspaces,
      projectsByHost,
      logicalProjects,
      t,
    ],
  );

  const totalVisibleSessions = useMemo(
    () =>
      visibleHosts.reduce(
        (sum, host) =>
          sum +
          visibleNativeHostSessions(sessionsByHost.get(host.id) ?? [], archivedView).length,
        0,
      ),
    [visibleHosts, sessionsByHost, archivedView],
  );

  const hostWarnings = useMemo(() => (loadingSessions ? [] : resolveSessionIndexHostWarnings(indexWarning)), [indexWarning, loadingSessions]);
  const [collapsedHosts, setCollapsedHosts] = useState<Set<string>>(() => {
    const next = loadCollapsedSet(COLLAPSED_HOSTS_KEY);
    if (selectedHostId && selectedSessionId) next.delete(selectedHostId);
    return next;
  });
  const [expandedUnmanaged, setExpandedUnmanaged] = useState<Set<string>>(() =>
    loadCollapsedSet(EXPANDED_UNMANAGED_KEY),
  );
  const [filtersOpen, setFiltersOpen] = useState(false);

  const lastRevealedSessionRef = useRef<string | null>(
    selectedHostId && selectedSessionId ? `${selectedHostId}:${selectedSessionId}` : null,
  );
  useEffect(() => {
    const key = selectedHostId && selectedSessionId ? `${selectedHostId}:${selectedSessionId}` : null;
    if (!key || key === lastRevealedSessionRef.current) return;
    lastRevealedSessionRef.current = key;
    if (!selectedHostId) return;
    setCollapsedHosts((current) => {
      if (!current.has(selectedHostId)) return current;
      const next = new Set(current);
      next.delete(selectedHostId);
      saveCollapsedSet(COLLAPSED_HOSTS_KEY, next);
      return next;
    });
  }, [selectedHostId, selectedSessionId]);

  const [expandedWorkspaces, setExpandedWorkspaces] = useState<Set<string>>(() =>
    loadCollapsedSet(EXPANDED_WORKSPACES_KEY),
  );
  const ensureWorkspaceExpanded = (workspaceKey: string) =>
    setExpandedWorkspaces((current) => {
      if (current.has(workspaceKey)) return current;
      const next = new Set(current).add(workspaceKey);
      saveCollapsedSet(EXPANDED_WORKSPACES_KEY, next);
      return next;
    });
  const selectedSessionRevealTarget = useMemo(() => {
    if (!selectedHostId || !selectedSessionId) return null;
    for (const hostNode of hostNodes) {
      if (hostNode.host.id !== selectedHostId) continue;
      for (const ws of hostNode.workspaces) {
        if (ws.sessions.some((s) => isSessionRowActive(selectedHostId, s, selectedHostId, selectedSessionId))) {
          return { workspaceKey: ws.workspaceKey, isUnmanaged: false };
        }
      }
      for (const ws of hostNode.unmanaged) {
        if (ws.sessions.some((s) => isSessionRowActive(selectedHostId, s, selectedHostId, selectedSessionId))) {
          return { workspaceKey: ws.workspaceKey, isUnmanaged: true };
        }
      }
    }
    return null;
  }, [hostNodes, selectedHostId, selectedSessionId]);
  useEffect(() => {
    if (!selectedSessionRevealTarget) return;
    ensureWorkspaceExpanded(selectedSessionRevealTarget.workspaceKey);
    if (selectedSessionRevealTarget.isUnmanaged && selectedHostId) {
      setExpandedUnmanaged((current) => {
        if (current.has(selectedHostId)) return current;
        const next = new Set(current).add(selectedHostId);
        saveCollapsedSet(EXPANDED_UNMANAGED_KEY, next);
        return next;
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedSessionRevealTarget]);  useRailReveal({
    asideRef,
    selectedWorkspaceKey,
    selectedHostId,
    selectedSessionId,
    hostNodes,
    sessionsByHost,
    expandedWorkspaces,
    ensureExpanded: ensureWorkspaceExpanded,
  });

  const effectiveArchiveFilter: ArchiveFilterMode =
    archiveFilter ?? (archivedView ? 'archived' : 'active');
  const filterCount =
    Number(hostFilter !== 'all') +
    Number(providerFilter !== 'all') +
    Number(statusFilter !== 'all') +
    Number(projectFilter !== 'all') +
    Number(effectiveArchiveFilter !== 'active');

  const resolvedContextHandlers: SessionContextMenuHandlers = useMemo(
    () => ({
      onOpenSession: (hostId, target) => onSelectSession(hostId, target.id),
      onToggleArchive,
      ...sessionContextHandlers,
    }),
    [onSelectSession, onToggleArchive, sessionContextHandlers],
  );

  const handleNewSessionForWorkspace = (node: PaseoWorkspaceNode) => {
    if (onNewSessionForWorkspace) {
      onNewSessionForWorkspace(node);
      return;
    }
    onNewSession(node.logicalProjectId);
  };

  useRailContextMenu({
    asideRef,
    hosts,
    hostNodes,
    sessionsByHost,
    selectedHostId,
    selectedSessionId,
    unread,
    resolvedContextHandlers,
    onNewSessionForWorkspace: handleNewSessionForWorkspace,
    onCreateTaskWorkspace,
    onOpenProjectFolder,
    onOpenWorkspaceTerminal,
    onToggleWorkspacePin,
    onRequestArchiveWorkspace,
    onVerifyWorkspace,
    onOpenSettings: onOpenProjectSettings ?? onOpenSettings,
    t,
  });

  return (
    <aside
      ref={asideRef}
      className={`rail${drawer ? ' rail--drawer' : ''}`}
      data-sidebar-grouping={effectiveGrouping}
      aria-label={t('shell.activity.sessions')}
    >
      <div className="rail-top">
        {drawer ? (
          <IconButton
            icon={X}
            label={t('common.action.closeSessions')}
            onClick={onCloseDrawer}
          />
        ) : (
          <IconButton
            icon={SquareTerminal}
            label={t('common.action.showWorkspace')}
            onClick={onOpenWorkspace}
          />
        )}
        <div className="rail-title">
          <MessageSquare size={13} aria-hidden="true" />
          <span>{t('shell.activity.sessions')}</span>
          {totalVisibleSessions > 0 ? (
            <span
              className="rail-title-count"
              title={t('rail.workspace.sessionsCount', { count: totalVisibleSessions })}
              aria-label={t('rail.workspace.sessionsCount', { count: totalVisibleSessions })}
            >
              {totalVisibleSessions}
            </span>
          ) : null}
        </div>
        <IconButton
          icon={Plus}
          label={t('common.action.newSession')}
          variant={selectedHostId && selectedSessionId ? 'accent' : 'solid'}
          onClick={() => onNewSession()}
        />
      </div>

      <div className="rail-search">
        <Search size={13} aria-hidden="true" />
        <input
          ref={effectiveSearchRef}
          type="search"
          data-rail-search="true"
          value={search}
          placeholder={t('rail.search.placeholder')}
          aria-label={t('common.label.searchSessions')}
          aria-keyshortcuts="Control+K Meta+K"
          onKeyDown={(event) => {
            if (event.altKey || event.shiftKey) return;
            if (event.key === 'ArrowDown') {
              const firstResult = event.currentTarget
                .closest('.rail')
                ?.querySelector<HTMLButtonElement>(
                  '.rail-list button.paseo-search-row:not(:disabled), .rail-list button.paseo-session-row:not(:disabled)',
                );
              if (firstResult) {
                event.preventDefault();
                firstResult.focus();
              }
              return;
            }
            if (event.key === 'Enter' && search.trim()) {
              const firstResult = event.currentTarget
                .closest('.rail')
                ?.querySelector<HTMLButtonElement>(
                  '.rail-list button.paseo-search-row:not(:disabled)',
                );
              if (firstResult) {
                event.preventDefault();
                firstResult.click();
              }
            }
          }}
          onChange={(event) => onSearch(event.target.value)}
        />
        <button
          type="button"
          className={`icon-button rail-filter-toggle${
            filterCount ? ' icon-button--solid' : ''
          }`}
          aria-label={t('rail.filter.title')}
          aria-expanded={filtersOpen}
          aria-controls="rail-session-filters"
          title={
            filterCount
              ? t('rail.filter.activeTitle', { count: filterCount })
              : t('rail.filter.title')
          }
          onClick={() => setFiltersOpen((open) => !open)}
        >
          <ListFilter size={15} aria-hidden="true" />
          {filterCount ? (
            <span className="rail-filter-count" aria-hidden="true">
              {filterCount}
            </span>
          ) : null}
        </button>
      </div>

      <RailFiltersBar
        filtersOpen={filtersOpen}
        filterCount={filterCount}
        hosts={hosts}
        logicalProjects={logicalProjects}
        hostFilter={hostFilter}
        providerFilter={providerFilter}
        statusFilter={statusFilter}
        projectFilter={projectFilter}
        archiveFilter={effectiveArchiveFilter}
        onCloseFilters={() => setFiltersOpen(false)}
        onHostFilter={onHostFilter}
        onProviderFilter={onProviderFilter}
        onStatusFilter={onStatusFilter}
        onProjectFilter={onProjectFilter}
        onArchiveFilter={(next) => {
          if (onArchiveFilter) onArchiveFilter(next);
          else onArchivedView?.(next === 'archived');
        }}
      />

      <div
        className="rail-list"
        onKeyDown={(event) => {
          const targetEl = event.target instanceof Element ? event.target : null;
          const match = findRailSessionForElement(targetEl, sessionsByHost);
          if (match) {
            const action = resolveSessionKeyboardAction(event, { allowSingleKey: true });
            if (!action) return;
            const key = `${match.hostId}:${match.session.id}`;
            const isSelected =
              match.hostId === selectedHostId && match.session.id === selectedSessionId;
            const isUnread =
              match.session.markedUnread === true || (unread.has(key) && !isSelected);
            if (
              dispatchSessionKeyboardAction(
                action,
                match.hostId,
                match.session,
                isUnread,
                resolvedContextHandlers,
              )
            ) {
              event.preventDefault();
              event.stopPropagation();
            }
            return;
          }
          const wsKey = findWorkspaceKeyForElement(targetEl);
          if (!wsKey) return;
          const wsAction = resolveWorkspaceKeyboardAction(event, { allowSingleKey: true });
          if (!wsAction) return;
          const wsNode = hostNodes
            .flatMap((hostNode) => [...hostNode.workspaces, ...hostNode.unmanaged])
            .find((entry) => entry.workspaceKey === wsKey);
          if (!wsNode) return;
          if (wsAction === 'new-chat') {
            event.preventDefault();
            handleNewSessionForWorkspace(wsNode);
          } else if (wsAction === 'copy-path' && wsNode.cwd) {
            event.preventDefault();
            void desktopBridge.copyText(wsNode.cwd);
          } else if (wsAction === 'new-terminal' && onOpenWorkspaceTerminal) {
            event.preventDefault();
            onOpenWorkspaceTerminal(wsNode);
          } else if (wsAction === 'verify-path' && wsNode.workspaceId && onVerifyWorkspace) {
            event.preventDefault();
            onVerifyWorkspace(wsNode.workspaceId);
          } else if (wsAction === 'toggle-pin' && wsNode.workspaceId && onToggleWorkspacePin) {
            event.preventDefault();
            onToggleWorkspacePin(wsNode, wsNode.pinned !== true);
          } else if (wsAction === 'toggle-archive' && wsNode.workspaceId && onRequestArchiveWorkspace) {
            event.preventDefault();
            onRequestArchiveWorkspace(wsNode);
          }
        }}
      >
        {hosts.length === 0 ? (
          <EmptyState
            action={
              <button
                type="button"
                className="button button--small"
                onClick={onAddHost}
              >
                {t('common.action.addHostShort')}
              </button>
            }
          >
            {t('rail.empty.noHosts')}
          </EmptyState>
        ) : loadingSessions && totalVisibleSessions === 0 ? (
          <div className="rail-loading">{t('rail.empty.loadingSessions')}</div>
        ) : searching ? (
          searchMatches.length === 0 ? (
            drawer ? (
              <EmptyState
                action={
                  <button
                    type="button"
                    className="button button--small"
                    onClick={() => onSearch('')}
                  >
                    {t('common.action.clearSearch')}
                  </button>
                }
              >
                {t('rail.empty.noMatchingSessions')}
              </EmptyState>
            ) : (
              <div className="rail-empty">
                <div className="rail-empty-note">
                  {t('rail.empty.noMatchingSessions')}
                </div>
                <div className="rail-empty-actions">
                  <button
                    type="button"
                    className="button button--small"
                    onClick={() => onSearch('')}
                  >
                    {t('common.action.clearSearch')}
                  </button>
                </div>
              </div>
            )
          ) : (
            <PaseoSearchResults
              matches={searchMatches}
              selectedHostId={selectedHostId}
              selectedSessionId={selectedSessionId}
              unread={unread}
              onSelectSession={onSelectSession}
            />
          )
        ) : (
          <>
          <CollapsibleRecentSection
            hosts={visibleHosts}
            sessionsByHost={sessionsByHost}
            workspaces={workspaces}
            logicalProjects={logicalProjects}
            selectedHostId={selectedHostId}
            selectedSessionId={selectedSessionId}
            archiveFilter={effectiveArchiveFilter}
            unread={unread}
            onSelectSession={onSelectSession}
            onOpenSessionInNewTab={onOpenSessionInNewTab}
          />
          <PaseoHostTree
            hostNodes={hostNodes}
            logicalProjects={logicalProjects}
            workspaces={workspaces}
            taskWorkspaces={[]}
            sidebarGrouping={effectiveGrouping}
            showSubtasks={false}
            flattenUnmanaged={false}
            hideAddWorkspace={true}
            selectedWorkspaceKey={selectedWorkspaceKey}
            archivedView={archivedView}
            selectedHostId={selectedHostId}
            selectedSessionId={selectedSessionId}
            unread={unread}
            collapsedHosts={collapsedHosts}
            expandedUnmanaged={expandedUnmanaged}
            expandedWorkspaces={expandedWorkspaces}
            hostWarnings={hostWarnings}
            onToggleHost={(hostId) => {
              const next = toggled(collapsedHosts, hostId);
              setCollapsedHosts(next);
              saveCollapsedSet(COLLAPSED_HOSTS_KEY, next);
            }}
            onToggleUnmanaged={(hostId) => {
              const next = toggled(expandedUnmanaged, hostId);
              setExpandedUnmanaged(next);
              saveCollapsedSet(EXPANDED_UNMANAGED_KEY, next);
            }}
            onToggleWorkspace={(key) => {
              const next = toggled(expandedWorkspaces, key);
              setExpandedWorkspaces(next);
              saveCollapsedSet(EXPANDED_WORKSPACES_KEY, next);
            }}
            onSelectWorkspace={(node) => onSelectWorkspace?.(node)}
            onSelectSession={onSelectSession}
            onOpenSessionInNewTab={onOpenSessionInNewTab}
            onAddWorkspace={() => {}}
            onNewSessionForWorkspace={handleNewSessionForWorkspace}
            onManageWorkspace={onManageWorkspace}
            onToggleWorkspacePin={onToggleWorkspacePin}
            onRequestArchiveWorkspace={onRequestArchiveWorkspace}
            onOpenSettings={onOpenProjectSettings ?? onOpenSettings}
            onRetryHost={onRetryHost}
            onRetryAllWarnings={onRetrySessions}
          />
          </>
        )}

        {(sessionsStale || sessionsRefreshing) && sessionsSnapshotAt ? (
          <div
            className="rail-cache-state"
            data-rail-cache-state={sessionsStale ? 'stale' : 'refreshing'}
          >
            <span>
              {sessionsStale
                ? t('rail.cache.stale', { time: formatRelative(sessionsSnapshotAt) })
                : t('rail.cache.refreshing')}
            </span>
          </div>
        ) : null}
      </div>

      <RailQuotaFooter onOpenUsage={onOpenUsage} />
      <footer
        className="rail-foot rail-hostbar"
        aria-label={t('common.label.hostStatus')}
      >
        <HostStatusDot
          status={focusedHost?.status ?? 'unknown'}
          hostName={hostFilter === 'all' ? undefined : focusedHost?.name}
        />
        {hosts.length > 0 ? (
          <select
            className="rail-hostbar__select"
            value={hostFilter}
            aria-label={t('common.label.host')}
            title={focusedHost?.name ?? t('rail.session.allHosts')}
            onChange={(event) => onHostFilter(event.target.value)}
          >
            <option value="all">{t('rail.host.allHosts')}</option>
            {hosts.map((host) => (
              <option value={host.id} key={host.id}>
                {host.name}
              </option>
            ))}
          </select>
        ) : (
          <span className="muted rail-status">{t('rail.session.noHost')}</span>
        )}
        <HostWarningPopover mode="aggregated" warnings={hostWarnings} onRetryHost={onRetryHost} onRetryAll={onRetrySessions} placement="top" />
        <IconButton
          icon={Plus}
          label={t('common.action.addHost')}
          onClick={onAddHost}
        />
      </footer>
    </aside>
  );
}
