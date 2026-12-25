import { useMemo, useRef, useState } from 'react';
import { Archive, ChevronDown, ChevronRight, Folder, FolderKanban, FolderOpen, FolderPlus, GitBranch, Plus, Search, Settings, X } from 'lucide-react';
import type { Host, LogicalProject, ProjectInfo, SessionSummary, TaskWorkspace, Workspace } from '../../lib/api';
import { groupHostWorkspaces, type PaseoHostNode, type PaseoWorkspaceNode } from '../../lib/projectGroups';
import { buildProjectFirstGroups } from '../../lib/projectFirstGroups';
import { resolveSessionIndexHostWarnings, type SessionIndexWarningSummary } from '../../lib/sessionIndexWarnings';
import { useAppearanceStudioPrefs, type SidebarGrouping } from '../../lib/uiAppearancePrefs';
import { normalizeWorkspacePath } from '../../lib/workspaceTabs';
import { EmptyState, IconButton, StatusDot } from '../../components/ui';
import { TaskWorkspaceList } from './TaskWorkspaceList';
import { useWorkspaceRailContextMenu } from './useWorkspaceRailContextMenu';
import { NoProjectWorkspaceGroup } from '../../components/rail/NoProjectWorkspaceGroup';
import { ProjectFirstWorkspaceCards } from '../../components/rail/ProjectFirstWorkspaceTree';
import { HostWarningPopover } from '../../components/rail/HostWarningPopover';
import { COLLAPSED_PROJECTS_KEY, loadCollapsedSet, saveCollapsedSet, toggled } from '../../components/rail/railTreeStorage';
import { partitionWorkspaceNodes } from '../../lib/standaloneWorkspaces';
import { useT } from '../../i18n/store';

if ((import.meta as ImportMeta & { env?: Record<string, unknown> }).env) {
  void import('../../styles/components/46-workspace-mode.css');
}

const COLLAPSED_HOSTS_KEY = 'sovrel.workspaceMode.collapsedHosts';

function workspaceMatchesQuery(
  node: PaseoWorkspaceNode,
  hostName: string,
  needle: string,
): boolean {
  const haystack = [node.name, node.cwd ?? '', node.branch ?? '', hostName]
    .join(' ')
    .toLowerCase();
  return haystack.includes(needle);
}

function taskWorkspaceMatchesQuery(
  tw: TaskWorkspace,
  hostName: string,
  needle: string,
): boolean {
  const haystack = [
    tw.title,
    tw.projectCwd,
    tw.worktreePath ?? '',
    tw.branchName ?? '',
    tw.tags.join(' '),
    hostName,
  ]
    .join(' ')
    .toLowerCase();
  return haystack.includes(needle);
}

/**
 * Pure keyword filter over Host -> Workspace nodes. Matches workspace display
 * name, directory path, git branch, or host name without ever inspecting or
 * expanding nested session trees.
 */
export function filterWorkspaceHostNodes(
  hostNodes: readonly PaseoHostNode[],
  query: string,
): PaseoHostNode[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...hostNodes];

  const filtered: PaseoHostNode[] = [];
  for (const hostNode of hostNodes) {
    const hostName = hostNode.host.name;
    const hostNameMatch = hostName.toLowerCase().includes(needle);
    if (hostNameMatch) {
      filtered.push(hostNode);
      continue;
    }
    const workspaces = hostNode.workspaces.filter((ws) =>
      workspaceMatchesQuery(ws, hostName, needle),
    );
    const unmanaged = hostNode.unmanaged.filter((ws) =>
      workspaceMatchesQuery(ws, hostName, needle),
    );
    if (workspaces.length > 0 || unmanaged.length > 0) {
      filtered.push({
        ...hostNode,
        workspaces,
        unmanaged,
      });
    }
  }
  return filtered;
}

function compactPathHint(cwd: string | null): string {
  if (!cwd) return '';
  const cleaned = cwd.replace(/\\/g, '/').replace(/\/+$/, '');
  const parts = cleaned.split('/').filter(Boolean);
  if (parts.length <= 2) return cleaned;
  return `…/${parts.slice(-2).join('/')}`;
}

function projectFolderLabel(cwd: string): string {
  const cleaned = cwd.replace(/\\/g, '/').replace(/\/+$/, '');
  return cleaned.split('/').filter(Boolean).at(-1) || cleaned || 'Workspace';
}

export interface WorkspaceOnlyRailProps {
  hosts: Host[];
  sessionsByHost: Map<string, SessionSummary[]>;
  projectsByHost: Map<string, ProjectInfo[]>;
  logicalProjects: LogicalProject[];
  workspaces?: Workspace[];
  taskWorkspaces?: TaskWorkspace[];
  loadingSessions: boolean;
  hostFilter: string;
  selectedWorkspaceKey: string | null;
  unread: ReadonlySet<string>;
  approvalCounts?: ReadonlyMap<string, number>;
  openTabCounts?: ReadonlyMap<string, number>;
  indexWarning: SessionIndexWarningSummary | null;
  sidebarGrouping?: SidebarGrouping;
  drawer?: boolean;
  initialFilter?: string;
  onHostFilter: (value: string) => void;
  onRetrySessions: () => void;
  onRetryHost?: (hostId: string) => void;
  onSelectWorkspace: (node: PaseoWorkspaceNode) => void;
  onNewSessionForWorkspace: (node: PaseoWorkspaceNode) => void;
  onManageWorkspace?: (node: PaseoWorkspaceNode) => void;
  onSelectTaskWorkspace?: (workspace: TaskWorkspace) => void;
  onNewSessionForTaskWorkspace?: (workspace: TaskWorkspace) => void;
  onCreateTaskWorkspace?: (input: {
    hostId: string;
    projectCwd: string;
    projectName: string;
    defaultWorktree?: boolean;
  }) => void;
  onRenameTaskWorkspace?: (workspace: TaskWorkspace) => void;
  onManageTaskWorkspaceTags?: (workspace: TaskWorkspace) => void;
  onToggleArchiveTaskWorkspace?: (workspace: TaskWorkspace, archived: boolean) => void;
  onOpenTaskWorkspaceFolder?: (workspace: TaskWorkspace) => void;
  onOpenProjectFolder?: (hostId: string, cwd: string) => void;
  standaloneActions?: { onCreate?: (hostId: string) => void; onTogglePin?: (node: PaseoWorkspaceNode, pinned: boolean) => void; onRequestArchive?: (node: PaseoWorkspaceNode) => void };
  onImportProjects: () => void;
  onAddHost: () => void;
  onOpenSettings: () => void;
  onCloseDrawer?: () => void;
}

/**
 * Paseo-style Workspace Rail for "Workspace Chat" mode.
 * Renders Project directories and their independent Task Workspaces (never
 * expanding raw nested session trees) with full right-click context menus.
 */
export function WorkspaceOnlyRail({
  hosts,
  sessionsByHost,
  projectsByHost,
  logicalProjects,
  workspaces = [],
  taskWorkspaces = [],
  loadingSessions,
  hostFilter,
  selectedWorkspaceKey,
  unread,
  approvalCounts,
  openTabCounts,
  indexWarning,
  sidebarGrouping,
  drawer = false,
  initialFilter = '',
  onHostFilter,
  onRetrySessions,
  onRetryHost,
  onSelectWorkspace,
  onNewSessionForWorkspace,
  onManageWorkspace,
  onSelectTaskWorkspace,
  onNewSessionForTaskWorkspace,
  onCreateTaskWorkspace,
  onRenameTaskWorkspace,
  onManageTaskWorkspaceTags,
  onToggleArchiveTaskWorkspace,
  onOpenTaskWorkspaceFolder,
  onOpenProjectFolder,
  standaloneActions,
  onImportProjects,
  onAddHost,
  onOpenSettings,
  onCloseDrawer,
}: WorkspaceOnlyRailProps) {
  const { t } = useT();
  const { studio } = useAppearanceStudioPrefs();
  const effectiveGrouping = sidebarGrouping ?? studio.sidebarGrouping;
  const asideRef = useRef<HTMLElement | null>(null);
  const [query, setQuery] = useState(initialFilter);
  const [showArchivedTasks, setShowArchivedTasks] = useState(false);
  const [collapsedHosts, setCollapsedHosts] = useState<Set<string>>(() =>
    loadCollapsedSet(COLLAPSED_HOSTS_KEY),
  );
  const [collapsedProjects, setCollapsedProjects] = useState<Set<string>>(() =>
    loadCollapsedSet(COLLAPSED_PROJECTS_KEY),
  );
  const [standaloneExpanded, setStandaloneExpanded] = useState(true);
  const [expandedUnmanaged, setExpandedUnmanaged] = useState<Set<string>>(
    () => new Set<string>(),
  );
  const [unmanagedAllExpanded, setUnmanagedAllExpanded] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);

  const visibleHosts =
    hostFilter === 'all' ? hosts : hosts.filter((host) => host.id === hostFilter);
  const focusedHost = hosts.find((host) => host.id === hostFilter) ?? hosts[0] ?? null;
  const hostWarnings = useMemo(() => (loadingSessions ? [] : resolveSessionIndexHostWarnings(indexWarning)), [indexWarning, loadingSessions]);
  const hostById = useMemo(() => new Map(hosts.map((host) => [host.id, host])), [hosts]);

  const hostNodes = useMemo(
    () =>
      groupHostWorkspaces(visibleHosts, sessionsByHost, projectsByHost, logicalProjects, {
        workspaces,
        unread,
        approvalCounts,
        ungroupedLabel: t('common.label.chats'),
      }),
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

  const visibleTaskWorkspaces = useMemo(
    () =>
      taskWorkspaces.filter((tw) => {
        if (hostFilter !== 'all' && tw.hostId !== hostFilter) return false;
        return showArchivedTasks ? tw.archived : !tw.archived;
      }),
    [taskWorkspaces, hostFilter, showArchivedTasks],
  );

  const archivedTaskCount = useMemo(
    () =>
      taskWorkspaces.filter(
        (tw) => tw.archived && (hostFilter === 'all' || tw.hostId === hostFilter),
      ).length,
    [taskWorkspaces, hostFilter],
  );

  const taskWorkspacesByProjectKey = useMemo(() => {
    const map = new Map<string, TaskWorkspace[]>();
    const needle = query.trim().toLowerCase();
    for (const tw of visibleTaskWorkspaces) {
      const hostName = hostById.get(tw.hostId)?.name ?? '';
      if (needle && !taskWorkspaceMatchesQuery(tw, hostName, needle)) continue;
      const key = `${tw.hostId}::${normalizeWorkspacePath(tw.projectCwd)}`;
      const list = map.get(key) ?? [];
      list.push(tw);
      map.set(key, list);
    }
    return map;
  }, [visibleTaskWorkspaces, query, hostById]);

  const filteredHostNodes = useMemo(() => {
    const base = filterWorkspaceHostNodes(hostNodes, query);
    const needle = query.trim().toLowerCase();
    if (!needle) return base;
    // Also keep any project whose child task workspaces matched the query.
    const keptHostIds = new Set(base.map((entry) => entry.host.id));
    const merged = base.map((entry) => ({
      ...entry,
      workspaces: [...entry.workspaces],
      unmanaged: [...entry.unmanaged],
    }));
    for (const hostNode of hostNodes) {
      const extraManaged = hostNode.workspaces.filter((ws) => {
        const key = `${ws.hostId}::${normalizeWorkspacePath(ws.cwd)}`;
        return (taskWorkspacesByProjectKey.get(key)?.length ?? 0) > 0;
      });
      if (extraManaged.length === 0) continue;
      if (!keptHostIds.has(hostNode.host.id)) {
        merged.push({ ...hostNode, workspaces: extraManaged, unmanaged: [] });
        keptHostIds.add(hostNode.host.id);
      } else {
        const target = merged.find((entry) => entry.host.id === hostNode.host.id);
        if (target) {
          for (const ws of extraManaged) {
            if (!target.workspaces.some((item) => item.workspaceKey === ws.workspaceKey)) {
              target.workspaces.push(ws);
            }
          }
        }
      }
    }
    return merged;
  }, [hostNodes, query, taskWorkspacesByProjectKey]);

  const projectNodeByKey = useMemo(() => {
    const map = new Map<string, PaseoWorkspaceNode>();
    for (const hostNode of hostNodes) {
      for (const ws of hostNode.workspaces) map.set(ws.workspaceKey, ws);
      for (const ws of hostNode.unmanaged) map.set(ws.workspaceKey, ws);
    }
    return map;
  }, [hostNodes]);

  const taskWorkspaceById = useMemo(
    () => new Map(taskWorkspaces.map((tw) => [tw.id, tw])),
    [taskWorkspaces],
  );

  useWorkspaceRailContextMenu({
    asideRef,
    hostById,
    projectNodeByKey,
    taskWorkspaceById,
    onNewSessionForWorkspace,
    onNewSessionForTaskWorkspace,
    onCreateTaskWorkspace,
    onRenameTaskWorkspace,
    onManageTaskWorkspaceTags,
    onToggleArchiveTaskWorkspace,
    onOpenTaskWorkspaceFolder,
    onOpenProjectFolder,
    t,
  });

  const totalWorkspaces = hostNodes.reduce(
    (sum, node) => sum + node.workspaces.length + node.unmanaged.length,
    0,
  );
  const filteredTotal = filteredHostNodes.reduce(
    (sum, node) => sum + node.workspaces.length + node.unmanaged.length,
    0,
  );
  const filtering = Boolean(query.trim());

  const renderOrphanTaskGroups = (hostId?: string) => {
    const managedKeys = new Set(
      filteredHostNodes
        .flatMap((entry) => entry.workspaces)
        .map((ws) => `${ws.hostId}::${normalizeWorkspacePath(ws.cwd)}`),
    );
    return [...taskWorkspacesByProjectKey.entries()]
      .filter(([key, list]) => list.length > 0 && (!hostId || key.startsWith(`${hostId}::`)) && !managedKeys.has(key))
      .map(([projectKey, list]) => {
        const cwd = list[0]?.projectCwd ?? '';
        return (
          <TaskWorkspaceList
            key={projectKey}
            listKey={projectKey}
            items={list}
            selectedWorkspaceKey={selectedWorkspaceKey}
            openTabCounts={openTabCounts}
            orphanLabel={projectFolderLabel(cwd)}
            orphanCwd={cwd}
            onSelectTaskWorkspace={onSelectTaskWorkspace}
            onNewSessionForTaskWorkspace={onNewSessionForTaskWorkspace}
          />
        );
      });
  };

  const renderWorkspaceCard = (
    ws: PaseoWorkspaceNode,
    unmanaged: boolean,
    host?: Host,
    showHostBadge = false,
  ) => {
    const selected = ws.workspaceKey === selectedWorkspaceKey;
    const Icon = unmanaged ? FolderOpen : ws.kind === 'worktree' ? GitBranch : Folder;
    const { sessionCount, runningCount, approvalCount, unreadCount } = ws.status;
    const openTabs = openTabCounts?.get(ws.workspaceKey) ?? 0;
    const tooltip = ws.cwd ? `${ws.name}\n${ws.cwd}` : ws.name;
    const pathHint = compactPathHint(ws.cwd);
    const projectTaskKey = `${ws.hostId}::${normalizeWorkspacePath(ws.cwd)}`;
    const childTasks = taskWorkspacesByProjectKey.get(projectTaskKey) ?? [];
    const resolvedHost = host ?? hostById.get(ws.hostId);

    return (
      <div key={ws.workspaceKey} className="ws-rail-project-group">
        <div
          className={`ws-rail-card${selected ? ' is-selected' : ''}${
            unmanaged ? ' ws-rail-card--unmanaged' : ''
          }`}
          data-workspace-card={ws.workspaceKey}
          data-managed={unmanaged ? 'false' : 'true'}
          data-host-id={ws.hostId}
          data-workspace-host={ws.hostId}
          data-context-type="project-workspace"
          data-context-id={ws.workspaceKey}
          data-context-label={ws.name}
          data-context-path={ws.cwd ?? ''}
        >
          <button
            type="button"
            className="ws-rail-card__main"
            aria-current={selected ? 'true' : undefined}
            title={tooltip}
            onClick={() => onSelectWorkspace(ws)}
          >
            <span className="ws-rail-card__top">
              <span className="ws-rail-card__identity">
                <Icon size={14} aria-hidden="true" className="ws-rail-card__icon" />
                <span className="ws-rail-card__name">{ws.name}</span>
                {showHostBadge && resolvedHost ? (
                  <span
                    className="paseo-workspace__host ws-rail-card__host"
                    data-workspace-host-badge={resolvedHost.id}
                    title={resolvedHost.name}
                  >
                    {resolvedHost.name}
                  </span>
                ) : null}
                {!unmanaged && ws.branch ? (
                  <span className="ws-rail-card__branch" title={ws.branch}>
                    {ws.branch}
                  </span>
                ) : null}
              </span>
              <span className="ws-rail-card__indicators">
                {unreadCount > 0 && !selected ? (
                  <span
                    className="ws-rail-card__unread"
                    title={t('rail.workspace.unreadBadge', { count: unreadCount })}
                    aria-label={t('rail.workspace.unreadBadge', { count: unreadCount })}
                  />
                ) : null}
                {approvalCount > 0 ? (
                  <span
                    className="ws-rail-pill ws-rail-pill--approval"
                    title={t('rail.workspace.approvalBadge', { count: approvalCount })}
                    aria-label={t('rail.workspace.approvalBadge', { count: approvalCount })}
                  >
                    {approvalCount}
                  </span>
                ) : null}
                {runningCount > 0 ? (
                  <span
                    className="ws-rail-pill ws-rail-pill--running"
                    title={t('rail.workspace.runningBadge', { count: runningCount })}
                    aria-label={t('rail.workspace.runningBadge', { count: runningCount })}
                  >
                    {t('workspace.mode.activeSessions', { count: runningCount })}
                  </span>
                ) : null}
              </span>
            </span>

            <span className="ws-rail-card__meta">
              <span className="ws-rail-card__path" title={ws.cwd ?? ''}>
                {pathHint}
              </span>
              <span className="ws-rail-card__counts">
                {openTabs > 0 ? (
                  <span className="ws-rail-card__tabs-count">
                    {t('workspace.mode.openTabsCount', { count: openTabs })}
                  </span>
                ) : null}
                <span className="ws-rail-card__total-count">
                  {t('workspace.mode.totalSessions', { count: sessionCount })}
                </span>
              </span>
            </span>
          </button>

          {unmanaged ? (
            ws.cwd && onManageWorkspace ? (
              <button
                type="button"
                className="ws-rail-card__adopt"
                title={t('rail.workspace.manageTitle', { name: ws.name })}
                aria-label={t('rail.workspace.manageTitle', { name: ws.name })}
                onClick={() => onManageWorkspace(ws)}
              >
                {t('rail.workspace.manage')}
              </button>
            ) : null
          ) : (
            <IconButton
              className="ws-rail-card__new"
              icon={Plus}
              iconSize={13}
              label={
                ws.cwd && onCreateTaskWorkspace
                  ? t('workspace.mode.newTaskWorkspaceInProject', { name: ws.name })
                  : t('workspace.mode.newChatInWorkspace', { name: ws.name })
              }
              onClick={() => {
                if (ws.cwd && onCreateTaskWorkspace) {
                  onCreateTaskWorkspace({
                    hostId: ws.hostId,
                    projectCwd: ws.cwd,
                    projectName: ws.name,
                  });
                } else {
                  onNewSessionForWorkspace(ws);
                }
              }}
            />
          )}
        </div>

        <TaskWorkspaceList
          listKey={ws.workspaceKey}
          items={childTasks}
          selectedWorkspaceKey={selectedWorkspaceKey}
          openTabCounts={openTabCounts}
          onSelectTaskWorkspace={onSelectTaskWorkspace}
          onNewSessionForTaskWorkspace={onNewSessionForTaskWorkspace}
        />
      </div>
    );
  };

  return (
    <aside
      ref={asideRef}
      className={`rail ws-only-rail${drawer ? ' rail--drawer' : ''}`}
      aria-label={t('workspace.mode.railLabel')}
      data-testid="workspace-only-rail"
    >
      <div className="rail-top ws-only-rail__top">
        {drawer ? (
          <IconButton
            icon={X}
            label={t('common.action.closeSessions')}
            onClick={onCloseDrawer}
          />
        ) : null}
        <div className="rail-title ws-only-rail__title">
          <FolderKanban size={14} aria-hidden="true" />
          <span>{t('workspace.mode.railTitle')}</span>
          {totalWorkspaces > 0 ? (
            <span className="rail-title-count">{totalWorkspaces}</span>
          ) : null}
        </div>
        {archivedTaskCount > 0 || showArchivedTasks ? (
          <button
            type="button"
            className={`task-ws-archive-toggle${showArchivedTasks ? ' is-active' : ''}`}
            aria-pressed={showArchivedTasks}
            title={t('workspace.mode.toggleArchivedTasks')}
            onClick={() => setShowArchivedTasks((value) => !value)}
          >
            <Archive size={12} aria-hidden="true" />
            <span>{archivedTaskCount}</span>
          </button>
        ) : null}
        <IconButton
          icon={FolderPlus}
          label={t('workspace.mode.addWorkspace')}
          variant="solid"
          onClick={onImportProjects}
        />
      </div>

      <div className="rail-search ws-only-rail__search">
        <Search size={13} aria-hidden="true" />
        <input
          ref={searchInputRef}
          type="search"
          data-workspace-rail-search="true"
          value={query}
          placeholder={t('workspace.mode.searchPlaceholder')}
          aria-label={t('workspace.mode.searchLabel')}
          onChange={(event) => setQuery(event.target.value)}
        />
        {filtering ? (
          <button
            type="button"
            className="icon-button ws-only-rail__clear"
            aria-label={t('workspace.mode.clearFilter')}
            title={t('workspace.mode.clearFilter')}
            onClick={() => {
              setQuery('');
              searchInputRef.current?.focus();
            }}
          >
            <X size={13} aria-hidden="true" />
          </button>
        ) : null}
      </div>

      <div
        className="rail-list ws-only-rail__list"
        role="navigation"
        aria-label={t('workspace.mode.railLabel')}
      >
        {hosts.length === 0 ? (
          <EmptyState
            action={
              <button type="button" className="button button--small" onClick={onAddHost}>
                {t('common.action.addHostShort')}
              </button>
            }
          >
            {t('rail.empty.noHosts')}
          </EmptyState>
        ) : loadingSessions && totalWorkspaces === 0 ? (
          <div className="rail-loading">{t('rail.empty.loadingSessions')}</div>
        ) : totalWorkspaces === 0 ? (
          <EmptyState
            action={
              <button
                type="button"
                className="button button--small"
                onClick={onImportProjects}
              >
                {t('workspace.mode.addWorkspaceShort')}
              </button>
            }
          >
            {t('workspace.mode.emptyWorkspaces')}
          </EmptyState>
        ) : filtering && filteredTotal === 0 ? (
          <div className="rail-empty">
            <div className="rail-empty-note">{t('workspace.mode.emptyFilter')}</div>
            <div className="rail-empty-actions">
              <button
                type="button"
                className="button button--small"
                onClick={() => setQuery('')}
              >
                {t('workspace.mode.clearFilter')}
              </button>
            </div>
          </div>
        ) : effectiveGrouping === 'by-project' ? (
          <ProjectFirstWorkspaceCards
            model={buildProjectFirstGroups(filteredHostNodes, logicalProjects)}
            selectedWorkspaceKey={selectedWorkspaceKey}
            collapsedProjects={collapsedProjects}
            standaloneExpanded={standaloneExpanded}
            unmanagedExpanded={filtering || unmanagedAllExpanded}
            onToggleProject={(projectId) => {
              const next = toggled(collapsedProjects, projectId);
              setCollapsedProjects(next);
              saveCollapsedSet(COLLAPSED_PROJECTS_KEY, next);
            }}
            onToggleStandalone={() => setStandaloneExpanded((current) => !current)}
            onToggleUnmanaged={() => setUnmanagedAllExpanded((current) => !current)}
            renderCard={renderWorkspaceCard}
            onSelectWorkspace={onSelectWorkspace}
            onNewSessionForWorkspace={onNewSessionForWorkspace}
            onCreateStandalone={standaloneActions?.onCreate}
            onTogglePin={standaloneActions?.onTogglePin}
            onRequestArchive={standaloneActions?.onRequestArchive}
            defaultHostId={focusedHost?.id ?? null}
            orphanContent={renderOrphanTaskGroups()}
          />
        ) : (
          <div className="ws-rail-hosts" data-sidebar-grouping="by-host">
            {filteredHostNodes.map((hostNode) => {
              const { host, workspaces: managed, unmanaged } = hostNode;
              const collapsed = !filtering && collapsedHosts.has(host.id);
              const unmanagedOpen = filtering || expandedUnmanaged.has(host.id);
              const hostWarning = hostWarnings.find((entry) => entry.hostId === host.id);

              return (
                <section
                  key={host.id}
                  className="ws-rail-host"
                  data-ws-rail-host={host.id}
                >
                  <div className="ws-rail-host__head">
                    <button
                      type="button"
                      className="ws-rail-host__toggle"
                      aria-expanded={!collapsed}
                      title={host.name}
                      onClick={() => {
                        const next = toggled(collapsedHosts, host.id);
                        setCollapsedHosts(next);
                        saveCollapsedSet(COLLAPSED_HOSTS_KEY, next);
                      }}
                    >
                      {collapsed ? (
                        <ChevronRight size={12} aria-hidden="true" />
                      ) : (
                        <ChevronDown size={12} aria-hidden="true" />
                      )}
                      <StatusDot status={host.status} />
                      <span className="ws-rail-host__name">{host.name}</span>
                    </button>
                    {hostWarning ? <HostWarningPopover warning={hostWarning} onRetryHost={onRetryHost} onRetryAll={onRetrySessions} placement="right" /> : null}
                    <IconButton
                      className="ws-rail-host__add"
                      icon={FolderPlus}
                      iconSize={13}
                      label={t('rail.host.addWorkspace', { name: host.name })}
                      onClick={onImportProjects}
                    />
                  </div>

                  {!collapsed ? (
                    <div className="ws-rail-host__cards">
                      {managed.length === 0 && unmanaged.length === 0 ? (
                        <div className="paseo-host__empty">{t('rail.host.noWorkspaces')}</div>
                      ) : null}

                      {(() => {
                        const { projectWorkspaces, standaloneWorkspaces } = partitionWorkspaceNodes(managed);
                        return (
                          <>
                            {projectWorkspaces.map((ws) => renderWorkspaceCard(ws, false))}
                            <NoProjectWorkspaceGroup
                              hostId={host.id}
                              items={standaloneWorkspaces}
                              selectedWorkspaceKey={selectedWorkspaceKey}
                              className="ws-rail-no-project"
                              renderItem={(ws) => renderWorkspaceCard(ws, false)}
                              onSelectWorkspace={onSelectWorkspace}
                              onNewSessionForWorkspace={onNewSessionForWorkspace}
                              onCreateStandalone={standaloneActions?.onCreate}
                              onTogglePin={standaloneActions?.onTogglePin}
                              onRequestArchive={standaloneActions?.onRequestArchive}
                            />
                          </>
                        );
                      })()}

                      {renderOrphanTaskGroups(host.id)}

                      {unmanaged.length > 0 ? (
                        <div className="ws-rail-unmanaged" data-ws-unmanaged-host={host.id}>
                          <button
                            type="button"
                            className="ws-rail-unmanaged__toggle"
                            aria-expanded={unmanagedOpen}
                            onClick={() =>
                              setExpandedUnmanaged((current) => toggled(current, host.id))
                            }
                          >
                            {unmanagedOpen ? (
                              <ChevronDown size={11} aria-hidden="true" />
                            ) : (
                              <ChevronRight size={11} aria-hidden="true" />
                            )}
                            <span>
                              {t('rail.host.unmanaged', { count: unmanaged.length })}
                            </span>
                          </button>

                          {unmanagedOpen ? (
                            <div className="ws-rail-unmanaged__list">
                              {unmanaged.map((dir) => renderWorkspaceCard(dir, true))}
                            </div>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </section>
              );
            })}
          </div>
        )}
      </div>

      <footer className="rail-foot rail-hostbar" aria-label={t('common.label.hostStatus')}>
        <StatusDot status={focusedHost?.status ?? 'unknown'} />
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
        <IconButton icon={Plus} label={t('common.action.addHost')} onClick={onAddHost} />
        <IconButton
          icon={Settings}
          label={t('common.label.settings')}
          onClick={onOpenSettings}
        />
      </footer>
    </aside>
  );
}
