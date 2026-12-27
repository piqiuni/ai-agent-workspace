import { useEffect, useMemo, useRef, useState } from 'react';
import { Folder, ListFilter, Plus, Search, SquareTerminal, X } from 'lucide-react';
import type { Host, LogicalProject, ProjectInfo, ProviderId, SessionStatus, SessionSummary, TaskWorkspace, User, Workspace } from '../lib/api';
import { groupHostWorkspaces, searchGlobalSessions, type PaseoWorkspaceNode } from '../lib/projectGroups';
import { buildSessionAliasIndex } from '../lib/workspaceTabsReconcile';
import { computeActiveRevealTargets, matchTaskWorkspacesToHostNodes } from '../views/workspace/taskWorkspaceMatch';
import { useRailActiveReveal } from '../views/workspace/useRailActiveReveal';
import { resolveSessionIndexHostWarnings, type SessionIndexWarningSummary } from '../lib/sessionIndexWarnings';
import { formatRelative } from '../lib/format';
import {
  dispatchSessionKeyboardAction,
  resolveSessionKeyboardAction,
  type SessionContextMenuHandlers,
} from '../lib/sessionContextMenu';
import { PaseoHostTree } from './rail/PaseoHostTree';
import { HostWarningPopover } from './rail/HostWarningPopover';
import { PaseoSearchResults } from './rail/PaseoSearchResults';
import { COLLAPSED_HOSTS_KEY, EXPANDED_WORKSPACES_KEY, loadCollapsedSet, saveCollapsedSet, toggled } from './rail/railTreeStorage';
import { useRailReveal } from './rail/useRailReveal';
import { findRailSessionForElement, useRailContextMenu } from './rail/useRailContextMenu';
import { desktopBridge } from '../lib/desktop';
import { findWorkspaceKeyForElement, resolveWorkspaceKeyboardAction } from '../lib/workspaceRailShortcuts';
import { EmptyState, IconButton } from './ui';
import { HostStatusDot } from './HostStatusDot';
import { useT } from '../i18n/store';
import { WORKSPACE_WARNING_PREFS_EVENT, loadIgnoredWorkspaceWarnings, setWorkspaceWarningIgnored } from '../lib/workspaceWarningPrefs';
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
  taskWorkspaces = [],
  archivedView = false,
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
  onCloseDrawer,
  onImportProjects,
}: RailProps) {
  const { t } = useT();
  const { studio } = useAppearanceStudioPrefs();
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

  const totalManagedWorkspaces = hostNodes.reduce(
    (sum, node) => sum + node.workspaces.length,
    0,
  );
  const totalWorkspaces = hostNodes.reduce(
    (sum, node) => sum + node.workspaces.length + node.unmanaged.length,
    0,
  );
  const titleCount =
    totalManagedWorkspaces > 0 ? totalManagedWorkspaces : totalWorkspaces;

  const hostWarnings = useMemo(() => (loadingSessions ? [] : resolveSessionIndexHostWarnings(indexWarning)), [indexWarning, loadingSessions]);
  const sessionIndex = useMemo(() => buildSessionAliasIndex(sessionsByHost), [sessionsByHost]);
  const activeTaskWorkspaces = useMemo(() => taskWorkspaces.filter((tw) => !tw.archived), [taskWorkspaces]);
  const taskMatch = useMemo(
    () => matchTaskWorkspacesToHostNodes(activeTaskWorkspaces, hostNodes, workspaces, sessionIndex),
    [activeTaskWorkspaces, hostNodes, workspaces, sessionIndex],
  );
  const initialTargets = useMemo(
    () => computeActiveRevealTargets(selectedHostId, selectedSessionId, hostNodes, activeTaskWorkspaces, taskMatch.parentWorkspaceKeyByTaskId, sessionIndex),
    [],
  );
  const [collapsedHosts, setCollapsedHosts] = useState<Set<string>>(() => {
    const next = loadCollapsedSet(COLLAPSED_HOSTS_KEY);
    initialTargets.hostIds.forEach((id) => next.delete(id));
    return next;
  });
  const [expandedWorkspaces, setExpandedWorkspaces] = useState<Set<string>>(() => {
    const initial = loadCollapsedSet(EXPANDED_WORKSPACES_KEY);
    if (selectedWorkspaceKey) initial.add(selectedWorkspaceKey);
    initialTargets.workspaceKeys.forEach((key) => initial.add(key));
    return initial;
  });
  const [expandedTasks, setExpandedTasks] = useState<Set<string>>(() => new Set(initialTargets.taskIds));
  const [expandedUnmanaged, setExpandedUnmanaged] = useState<Set<string>>(
    () => new Set<string>(initialTargets.unmanagedHostIds),
  );
  useRailActiveReveal({
    asideRef, selectedHostId, selectedSessionId, hostNodes, taskWorkspaces: activeTaskWorkspaces,
    parentWorkspaceKeyByTaskId: taskMatch.parentWorkspaceKeyByTaskId, sessionIndex,
    onRevealHosts: (ids) => setCollapsedHosts((c) => { const n = new Set(c); ids.forEach((id) => n.delete(id)); return n; }),
    onRevealWorkspaces: (keys) => setExpandedWorkspaces((c) => { const n = new Set(c); keys.forEach((k) => n.add(k)); saveCollapsedSet(EXPANDED_WORKSPACES_KEY, n); return n; }),
    onRevealUnmanaged: (ids) => { if (ids.length) setExpandedUnmanaged((c) => { const n = new Set(c); ids.forEach((id) => n.add(id)); return n; }); },
    onRevealTasks: (ids) => setExpandedTasks((c) => { const n = new Set(c); ids.forEach((id) => n.add(id)); return n; }),
  });
  const [ignoredWorkspaceWarnings, setIgnoredWorkspaceWarnings] = useState<
    Set<string>
  >(() => loadIgnoredWorkspaceWarnings());
  const [filtersOpen, setFiltersOpen] = useState(false);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const sync = () =>
      setIgnoredWorkspaceWarnings(loadIgnoredWorkspaceWarnings());
    window.addEventListener(WORKSPACE_WARNING_PREFS_EVENT, sync);
    return () => window.removeEventListener(WORKSPACE_WARNING_PREFS_EVENT, sync);
  }, []);

  const lastAutoExpandedRef = useRef<string | null>(selectedWorkspaceKey);
  useEffect(() => {
    if (!selectedWorkspaceKey || selectedWorkspaceKey === lastAutoExpandedRef.current) return;
    lastAutoExpandedRef.current = selectedWorkspaceKey;
    setExpandedWorkspaces((current) => {
      if (current.has(selectedWorkspaceKey)) return current;
      const next = new Set(current);
      next.add(selectedWorkspaceKey);
      saveCollapsedSet(EXPANDED_WORKSPACES_KEY, next);
      return next;
    });
  }, [selectedWorkspaceKey]);

  const toggleWorkspace = (workspaceKey: string) => {
    setExpandedWorkspaces((current) => {
      const next = toggled(current, workspaceKey);
      saveCollapsedSet(EXPANDED_WORKSPACES_KEY, next);
      return next;
    });
  };

  const ensureWorkspaceExpanded = (workspaceKey: string) => {
    setExpandedWorkspaces((current) => {
      if (current.has(workspaceKey)) return current;
      const next = new Set(current);
      next.add(workspaceKey);
      saveCollapsedSet(EXPANDED_WORKSPACES_KEY, next);
      return next;
    });
  };

  useRailReveal({
    asideRef,
    selectedWorkspaceKey,
    selectedHostId,
    selectedSessionId,
    hostNodes,
    sessionsByHost,
    expandedWorkspaces,
    ensureExpanded: ensureWorkspaceExpanded,
  });

  const filterCount =
    Number(providerFilter !== 'all') +
    Number(statusFilter !== 'all') +
    Number(projectFilter !== 'all') +
    Number(archivedView);
  const openImport = onImportProjects ?? (() => {});

  const resolvedContextHandlers: SessionContextMenuHandlers = useMemo(
    () => ({
      onOpenSession: (hostId, target) => onSelectSession(hostId, target.id),
      onToggleArchive,
      ...sessionContextHandlers,
    }),
    [onSelectSession, onToggleArchive, sessionContextHandlers],
  );

  const handleSelectWorkspace = (node: PaseoWorkspaceNode) => {
    if (node.workspaceKey === selectedWorkspaceKey) {
      ensureWorkspaceExpanded(node.workspaceKey);
      onSelectWorkspace?.(node);
      return;
    }
    ensureWorkspaceExpanded(node.workspaceKey);
    if (onSelectWorkspace) {
      onSelectWorkspace(node);
      return;
    }
    const latest = node.sessions.find((entry) => !entry.archived) ?? node.sessions[0];
    if (latest) onSelectSession(node.hostId, latest.id);
  };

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
      aria-label={t('rail.title.workspaces')}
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
          <Folder size={13} aria-hidden="true" />
          <span>{t('rail.title.workspaces')}</span>
          {titleCount > 0 ? (
            <span className="rail-title-count">{titleCount}</span>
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
                  '.rail-list button.paseo-search-row:not(:disabled), .rail-list button.paseo-workspace__main:not(:disabled)',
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

      {filtersOpen ? (
        <div
          className="rail-filters"
          id="rail-session-filters"
          aria-label={t('common.label.sessionFilterOptions')}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              setFiltersOpen(false);
            }
          }}
        >
          <select
            value={providerFilter}
            aria-label={t('common.label.providerFilter')}
            onChange={(event) =>
              onProviderFilter(event.target.value as ProviderId | 'all')
            }
          >
            <option value="all">{t('rail.filter.allProviders')}</option>
            <option value="codex">{t('rail.filter.providerCodex')}</option>
            <option value="agy">{t('rail.filter.providerAgy')}</option>
            <option value="claude-code">{t('rail.filter.providerClaude')}</option>
          </select>
          <select
            value={statusFilter}
            aria-label={t('common.label.statusFilter')}
            onChange={(event) =>
              onStatusFilter(event.target.value as SessionStatus | 'all')
            }
          >
            <option value="all">{t('rail.filter.allStatuses')}</option>
            <option value="running">{t('rail.filter.running')}</option>
            <option value="waiting">{t('rail.filter.waiting')}</option>
            <option value="idle">{t('rail.filter.idle')}</option>
            <option value="error">{t('rail.filter.error')}</option>
            <option value="unknown">{t('rail.filter.unknown')}</option>
          </select>
          <select
            value={projectFilter}
            aria-label={t('common.label.projectFilter')}
            onChange={(event) => onProjectFilter(event.target.value)}
          >
            <option value="all">{t('rail.filter.allProjects')}</option>
            {logicalProjects.map((project) => (
              <option value={project.id} key={project.id}>
                {project.name}
              </option>
            ))}
          </select>
          {onArchivedView ? (
            <button
              type="button"
              className={`rail-archive-toggle${archivedView ? ' is-active' : ''}`}
              aria-pressed={archivedView}
              onClick={() => onArchivedView(!archivedView)}
            >
              <span>{t('rail.filter.archivedSessions')}</span>
              <span>
                {archivedView
                  ? t('rail.filter.archivedOn')
                  : t('rail.filter.archivedOff')}
              </span>
            </button>
          ) : null}
        </div>
      ) : null}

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
        ) : loadingSessions && totalWorkspaces === 0 ? (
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
          <PaseoHostTree
            hostNodes={hostNodes}
            logicalProjects={logicalProjects}
            workspaces={workspaces}
            taskWorkspaces={activeTaskWorkspaces}
            sessionIndex={sessionIndex}
            expandedTasks={expandedTasks}
            sidebarGrouping={sidebarGrouping ?? studio.sidebarGrouping}
            selectedWorkspaceKey={selectedWorkspaceKey}
            selectedHostId={selectedHostId}
            selectedSessionId={selectedSessionId}
            archivedView={archivedView}
            unread={unread}
            collapsedHosts={collapsedHosts}
            expandedUnmanaged={expandedUnmanaged}
            expandedWorkspaces={expandedWorkspaces}
            ignoredWorkspaceWarnings={ignoredWorkspaceWarnings}
            onToggleHost={(hostId) => {
              const next = toggled(collapsedHosts, hostId);
              setCollapsedHosts(next);
              saveCollapsedSet(COLLAPSED_HOSTS_KEY, next);
            }}
            onToggleUnmanaged={(hostId) =>
              setExpandedUnmanaged((current) => toggled(current, hostId))
            }
            onToggleWorkspace={toggleWorkspace}
            onToggleTask={(taskId) => setExpandedTasks((current) => toggled(current, taskId))}
            onSelectWorkspace={handleSelectWorkspace}
            onSelectSession={onSelectSession}
            onSelectTaskWorkspace={onSelectTaskWorkspace}
            onSelectTaskSession={(tw, session) => {
              onSelectTaskWorkspace?.(tw);
              onSelectSession(session.hostId ?? tw.hostId, session.id);
            }}
            onNewSessionForTaskWorkspace={onNewSessionForTaskWorkspace}
            onOpenSessionInNewTab={onOpenSessionInNewTab}
            onAddWorkspace={() => openImport()}
            onNewSessionForWorkspace={handleNewSessionForWorkspace}
            onManageWorkspace={onManageWorkspace}
            onToggleWorkspacePin={onToggleWorkspacePin}
            onRequestArchiveWorkspace={onRequestArchiveWorkspace}
            onToggleWorkspaceWarning={(node, ignored) => {
              setWorkspaceWarningIgnored(node.hostId, node.workspaceId, ignored);
              setIgnoredWorkspaceWarnings(loadIgnoredWorkspaceWarnings());
            }}
            onOpenSettings={onOpenProjectSettings ?? onOpenSettings}
            hostWarnings={hostWarnings}
            onRetryHost={onRetryHost}
            onRetryAllWarnings={onRetrySessions}
          />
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
