import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive, ChevronsDownUp, ChevronsUpDown, FolderKanban, FolderPlus, Plus, Search, X,
} from 'lucide-react';
import type { Host, LogicalProject, ProjectInfo, SessionSummary, TaskWorkspace, Workspace } from '../../lib/api';
import { groupHostWorkspaces, type PaseoHostNode, type PaseoWorkspaceNode } from '../../lib/projectGroups';
import { buildProjectFirstGroups } from '../../lib/projectFirstGroups';
import { resolveSessionIndexHostWarnings, type SessionIndexWarningSummary } from '../../lib/sessionIndexWarnings';
import { useAppearanceStudioPrefs, type SidebarGrouping } from '../../lib/uiAppearancePrefs';
import { buildSessionAliasIndex } from '../../lib/workspaceTabsReconcile';
import { normalizeWorkspacePath } from '../../lib/workspaceTabs';
import {
  HIDDEN_UNMANAGED_DIRS_EVENT,
  hideUnmanagedDir,
  isUnmanagedDirHidden,
  loadHiddenUnmanagedDirs,
  restoreHiddenUnmanagedDirs,
} from '../../lib/hiddenUnmanagedPrefs';
import { EmptyState, IconButton } from '../../components/ui';
import { HostStatusDot } from '../../components/HostStatusDot';
import { dispatchWorkspaceRailKeyDown } from '../../lib/workspaceRailShortcuts';
import type { SessionContextMenuHandlers } from '../../lib/sessionContextMenu';
import { buildBoundSessionKeySet, computeActiveRevealTargets, isSessionBoundToAnyTask, matchTaskWorkspacesToHostNodes } from './taskWorkspaceMatch';
import { useRailActiveReveal } from './useRailActiveReveal';
import { TaskWorkspaceList } from './TaskWorkspaceList';
import { TaskWorkspaceWorktreeDialog } from './TaskWorkspaceWorktree';
import { WorkspaceCardSessionList } from './WorkspaceCardSessionList';
import { WorkspaceRailByHostList } from './WorkspaceRailByHostList';
import { WorkspaceRailCard } from './WorkspaceRailCard';
import { useWorkspaceRailContextMenu } from './useWorkspaceRailContextMenu';
import { useWorkspaceImportAndMove } from './useWorkspaceImportAndMove';
import '../../i18n/uxOverhaulCatalogs';
import { ProjectFirstWorkspaceCards } from '../../components/rail/ProjectFirstWorkspaceTree';
import { HostWarningPopover } from '../../components/rail/HostWarningPopover';
import { RailQuotaFooter } from '../../components/rail/RailQuotaFooter';
import { COLLAPSED_PROJECTS_KEY, COLLAPSED_WS_CARDS_KEY, loadCollapsedSet, saveCollapsedSet, toggled } from '../../components/rail/railTreeStorage';
import { useT } from '../../i18n/store';

import { CollapsibleRecentSection } from '../../components/rail/CollapsibleRecentSection';
import {
  filterWorkspaceHostNodes,
  projectFolderLabel,
  taskWorkspaceMatchesQuery,
} from './workspaceRailFilter';
export { filterWorkspaceHostNodes };

if ((import.meta as ImportMeta & { env?: Record<string, unknown> }).env) {
  void import('../../styles/components/46-workspace-mode.css');
}

const COLLAPSED_HOSTS_KEY = 'sovrel.workspaceMode.collapsedHosts';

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
  selectedHostId?: string | null;
  selectedSessionId?: string | null;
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
  onSelectSession?: (node: PaseoWorkspaceNode, session: SessionSummary) => void;
  onSelectTaskSession?: (workspace: TaskWorkspace, session: SessionSummary) => void;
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
  onManageTaskWorkspaceWorktree?: (workspace: TaskWorkspace) => void;
  onToggleArchiveTaskWorkspace?: (workspace: TaskWorkspace, archived: boolean) => void;
  onOpenTaskWorkspaceFolder?: (workspace: TaskWorkspace) => void;
  onOpenProjectFolder?: (hostId: string, cwd: string) => void;
  onOpenWorkspaceTerminal?: (node: PaseoWorkspaceNode) => void;
  onVerifyWorkspace?: (workspaceId: string) => void;
  sessionContextHandlers?: SessionContextMenuHandlers;
  standaloneActions?: {
    onCreate?: (hostId: string) => void;
    onTogglePin?: (node: PaseoWorkspaceNode, pinned: boolean) => void;
    onRequestArchive?: (node: PaseoWorkspaceNode) => void;
  };
  onImportProjects: () => void;
  onAddHost: () => void;
  onOpenSettings: () => void;
  onOpenProjectSettings?: () => void;
  onOpenUsage?: () => void;
  onCloseDrawer?: () => void;
}

/**
 * Paseo-style Workspace Rail for "Workspace Chat" mode.
 * Renders Project directories and their collapsible Task Workspaces (never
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
  selectedHostId,
  selectedSessionId,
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
  onSelectSession,
  onSelectTaskSession,
  onNewSessionForWorkspace,
  onManageWorkspace,
  onSelectTaskWorkspace,
  onNewSessionForTaskWorkspace,
  onCreateTaskWorkspace, onRenameTaskWorkspace, onManageTaskWorkspaceTags, onManageTaskWorkspaceWorktree,
  onToggleArchiveTaskWorkspace, onOpenTaskWorkspaceFolder, onOpenProjectFolder, onOpenWorkspaceTerminal,
  onVerifyWorkspace, sessionContextHandlers, standaloneActions,
  onImportProjects, onAddHost, onOpenSettings, onOpenProjectSettings, onOpenUsage, onCloseDrawer,
}: WorkspaceOnlyRailProps) {
  const { t } = useT();
  const { studio } = useAppearanceStudioPrefs();
  const effectiveGrouping = sidebarGrouping ?? studio.sidebarGrouping;
  const asideRef = useRef<HTMLElement | null>(null);
  const [query, setQuery] = useState(initialFilter);
  const [showArchivedTasks, setShowArchivedTasks] = useState(false);
  const [worktreeTarget, setWorktreeTarget] = useState<TaskWorkspace | null>(null);
  const [hiddenUnmanaged, setHiddenUnmanaged] = useState<Set<string>>(() => loadHiddenUnmanagedDirs());
  const searchInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const sync = () => setHiddenUnmanaged(loadHiddenUnmanagedDirs());
    window.addEventListener(HIDDEN_UNMANAGED_DIRS_EVENT, sync);
    return () => window.removeEventListener(HIDDEN_UNMANAGED_DIRS_EVENT, sync);
  }, []);

  const visibleHosts =
    hostFilter === 'all' ? hosts : hosts.filter((host) => host.id === hostFilter);
  const focusedHost = hosts.find((host) => host.id === hostFilter) ?? hosts[0] ?? null;
  const hostWarnings = useMemo(
    () => (loadingSessions ? [] : resolveSessionIndexHostWarnings(indexWarning)),
    [indexWarning, loadingSessions],
  );
  const hostById = useMemo(() => new Map(hosts.map((host) => [host.id, host])), [hosts]);

  const hostNodes = useMemo(
    () => groupHostWorkspaces(visibleHosts, sessionsByHost, projectsByHost, logicalProjects, { workspaces, unread, approvalCounts, ungroupedLabel: t('common.label.chats') }),
    [visibleHosts, sessionsByHost, projectsByHost, logicalProjects, workspaces, unread, approvalCounts, t],
  );

  const sessionIndex = useMemo(() => buildSessionAliasIndex(sessionsByHost), [sessionsByHost]);
  const visibleTaskWorkspaces = useMemo(
    () => taskWorkspaces.filter((tw) => (hostFilter === 'all' || tw.hostId === hostFilter) && (showArchivedTasks ? tw.archived : !tw.archived)),
    [taskWorkspaces, hostFilter, showArchivedTasks],
  );
  const archivedTaskCount = useMemo(
    () => taskWorkspaces.filter((tw) => tw.archived && (hostFilter === 'all' || tw.hostId === hostFilter)).length,
    [taskWorkspaces, hostFilter],
  );
  const filteredTaskWorkspaces = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return needle ? visibleTaskWorkspaces.filter((tw) => taskWorkspaceMatchesQuery(tw, hostById.get(tw.hostId)?.name ?? '', needle)) : visibleTaskWorkspaces;
  }, [visibleTaskWorkspaces, query, hostById]);
  const taskMatch = useMemo(
    () => matchTaskWorkspacesToHostNodes(filteredTaskWorkspaces, hostNodes, workspaces, sessionIndex),
    [filteredTaskWorkspaces, hostNodes, workspaces, sessionIndex],
  );
  const initialTargets = useMemo(
    () => computeActiveRevealTargets(selectedHostId, selectedSessionId, hostNodes, visibleTaskWorkspaces, taskMatch.parentWorkspaceKeyByTaskId, sessionIndex),
    [],
  );
  const [collapsedHosts, setCollapsedHosts] = useState<Set<string>>(() => {
    const next = loadCollapsedSet(COLLAPSED_HOSTS_KEY);
    initialTargets.hostIds.forEach((id) => next.delete(id));
    return next;
  });
  const [collapsedProjects, setCollapsedProjects] = useState<Set<string>>(() => {
    const next = loadCollapsedSet(COLLAPSED_PROJECTS_KEY);
    initialTargets.projectIds.forEach((id) => next.delete(id));
    return next;
  });
  const [collapsedWorkspaces, setCollapsedWorkspaces] = useState<Set<string>>(() => {
    const next = loadCollapsedSet(COLLAPSED_WS_CARDS_KEY);
    initialTargets.workspaceKeys.forEach((key) => next.delete(key));
    return next;
  });
  const [expandedTasks, setExpandedTasks] = useState<Set<string>>(
    () => new Set(initialTargets.taskIds),
  );
  const [expandedUnmanaged, setExpandedUnmanaged] = useState<Set<string>>(
    () => new Set(initialTargets.unmanagedHostIds),
  );
  const [unmanagedAllExpanded, setUnmanagedAllExpanded] = useState(() => initialTargets.hasUnmanaged);
  useRailActiveReveal({
    asideRef, selectedHostId, selectedSessionId, hostNodes, taskWorkspaces: visibleTaskWorkspaces,
    parentWorkspaceKeyByTaskId: taskMatch.parentWorkspaceKeyByTaskId, sessionIndex,
    onRevealHosts: (ids) => setCollapsedHosts((c) => { const n = new Set(c); ids.forEach((id) => n.delete(id)); return n; }),
    onRevealProjects: (ids) => setCollapsedProjects((c) => { const n = new Set(c); ids.forEach((id) => n.delete(id)); return n; }),
    onRevealWorkspaces: (keys) => {
      setCollapsedWorkspaces((c) => { const n = new Set(c); keys.forEach((k) => n.delete(k)); return n; });
    },
    onRevealUnmanaged: (ids, has) => {
      if (ids.length) setExpandedUnmanaged((c) => { const n = new Set(c); ids.forEach((id) => n.add(id)); return n; });
      if (has) setUnmanagedAllExpanded(true);
    },
    onRevealTasks: (ids) => setExpandedTasks((c) => { const n = new Set(c); ids.forEach((id) => n.add(id)); return n; }),
  });

  const filteredHostNodes = useMemo(() => {
    const base = filterWorkspaceHostNodes(hostNodes, query);
    const needle = query.trim().toLowerCase();
    if (!needle) return base;
    const keptHostIds = new Set(base.map((entry) => entry.host.id));
    const merged = base.map((entry) => ({
      ...entry,
      workspaces: [...entry.workspaces],
      unmanaged: [...entry.unmanaged],
    }));
    for (const hostNode of hostNodes) {
      const extraManaged = hostNode.workspaces.filter(
        (ws) => (taskMatch.byWorkspaceKey.get(ws.workspaceKey)?.length ?? 0) > 0,
      );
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
  }, [hostNodes, query, taskMatch]);
  const duplicateNames = useMemo(() => {
    const counts = new Map<string, number>();
    for (const hostNode of filteredHostNodes) {
      for (const ws of [...hostNode.workspaces, ...hostNode.unmanaged]) {
        const key = effectiveGrouping === 'by-project' ? ws.name.toLowerCase() : `${ws.hostId}:${ws.name.toLowerCase()}`;
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }
    return new Set([...counts.entries()].filter(([, n]) => n > 1).map(([k]) => k));
  }, [filteredHostNodes, effectiveGrouping]);

  const projectNodeByKey = useMemo(() => {
    const map = new Map<string, PaseoWorkspaceNode>();
    for (const hostNode of hostNodes) {
      for (const ws of hostNode.workspaces) map.set(ws.workspaceKey, ws);
      for (const ws of hostNode.unmanaged) map.set(ws.workspaceKey, ws);
    }
    return map;
  }, [hostNodes]);

  const taskWorkspaceById = useMemo(() => new Map(taskWorkspaces.map((tw) => [tw.id, tw])), [taskWorkspaces]);
  const importMove = useWorkspaceImportAndMove({ hosts, workspaces, taskWorkspaces, sessionsByHost, hostFilter });
  useWorkspaceRailContextMenu({
    asideRef, hostById, projectNodeByKey, taskWorkspaceById,
    sessionsByHost, selectedHostId, selectedSessionId, unread, sessionContextHandlers,
    onSelectSession, onSelectTaskSession,
    onNewSessionForWorkspace, onNewSessionForTaskWorkspace, onImportStandaloneToTask: importMove.openImportForTask, onCreateTaskWorkspace,
    onRenameTaskWorkspace, onManageTaskWorkspaceTags,
    onManageTaskWorkspaceWorktree: (tw) =>
      onManageTaskWorkspaceWorktree ? onManageTaskWorkspaceWorktree(tw) : setWorktreeTarget(tw),
    onToggleArchiveTaskWorkspace, onOpenTaskWorkspaceFolder, onOpenProjectFolder, onOpenWorkspaceTerminal,
    onToggleWorkspacePin: standaloneActions?.onTogglePin,
    onRequestArchiveWorkspace: standaloneActions?.onRequestArchive,
    onVerifyWorkspace, onRequestMoveSession: importMove.requestMoveSession,
    onOpenSettings: onOpenProjectSettings ?? onOpenSettings, t,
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

  const projectFirstModel = useMemo(
    () => buildProjectFirstGroups(filteredHostNodes, logicalProjects),
    [filteredHostNodes, logicalProjects],
  );

  const collapsibleWorkspaceKeys = useMemo(() => {
    const keys: string[] = [];
    for (const hostNode of filteredHostNodes) {
      for (const ws of hostNode.workspaces) {
        if (
          (taskMatch.byWorkspaceKey.get(ws.workspaceKey)?.length ?? 0) > 0 ||
          ws.sessions.some((session) => session.archived !== true)
        ) {
          keys.push(ws.workspaceKey);
        }
      }
      for (const ws of hostNode.unmanaged) {
        if (
          (taskMatch.byWorkspaceKey.get(ws.workspaceKey)?.length ?? 0) > 0 ||
          ws.sessions.some((session) => session.archived !== true)
        ) {
          keys.push(ws.workspaceKey);
        }
      }
    }
    for (const [projectKey, list] of taskMatch.orphansByProjectKey) {
      if (list.length > 0) keys.push(projectKey);
    }
    return keys;
  }, [filteredHostNodes, taskMatch]);

  const toggleWorkspaceCard = (workspaceKey: string) => {
    setCollapsedWorkspaces((current) => {
      const next = toggled(current, workspaceKey);
      saveCollapsedSet(COLLAPSED_WS_CARDS_KEY, next);
      return next;
    });
  };
  const handleSelectWorkspace = (node: PaseoWorkspaceNode) => {
    setCollapsedWorkspaces((current) => {
      if (!current.has(node.workspaceKey)) return current;
      const next = new Set(current);
      next.delete(node.workspaceKey);
      saveCollapsedSet(COLLAPSED_WS_CARDS_KEY, next);
      return next;
    });
    onSelectWorkspace(node);
  };
  const toggleTask = (taskId: string) => setExpandedTasks((current) => toggled(current, taskId));

  const handleCollapseAll = () => {
    if (collapsibleWorkspaceKeys.length > 0) {
      const nextWs = new Set(collapsedWorkspaces);
      for (const key of collapsibleWorkspaceKeys) nextWs.add(key);
      setCollapsedWorkspaces(nextWs);
      saveCollapsedSet(COLLAPSED_WS_CARDS_KEY, nextWs);
    }
    if (effectiveGrouping === 'by-project') {
      const nextProjects = new Set(collapsedProjects);
      for (const item of projectFirstModel.topLevel) {
        if (item.kind === 'project') nextProjects.add(item.group.projectId);
      }
      setCollapsedProjects(nextProjects);
      saveCollapsedSet(COLLAPSED_PROJECTS_KEY, nextProjects);
    } else if (collapsibleWorkspaceKeys.length === 0) {
      const nextHosts = new Set(filteredHostNodes.map((entry) => entry.host.id));
      setCollapsedHosts(nextHosts);
      saveCollapsedSet(COLLAPSED_HOSTS_KEY, nextHosts);
    }
  };

  const handleExpandAll = () => {
    const emptyWs = new Set<string>();
    setCollapsedWorkspaces(emptyWs);
    saveCollapsedSet(COLLAPSED_WS_CARDS_KEY, emptyWs);
    const emptyProjects = new Set<string>();
    setCollapsedProjects(emptyProjects);
    saveCollapsedSet(COLLAPSED_PROJECTS_KEY, emptyProjects);
    const emptyHosts = new Set<string>();
    setCollapsedHosts(emptyHosts);
    saveCollapsedSet(COLLAPSED_HOSTS_KEY, emptyHosts);
  };

  const handleHideUnmanaged = (node: PaseoWorkspaceNode) => {
    setHiddenUnmanaged(hideUnmanagedDir(node.hostId, node.cwd));
  };

  const renderOrphanTaskGroups = (hostId?: string) =>
    [...taskMatch.orphansByProjectKey.entries()]
      .filter(([key, list]) => list.length > 0 && (!hostId || key.startsWith(`${hostId}::`)))
      .map(([projectKey, list]) => {
        const orphanHostId = list[0]?.hostId ?? '';
        const cwd = list[0]?.projectCwd ?? '';
        const norm = normalizeWorkspacePath(cwd);
        const bound = buildBoundSessionKeySet(list, sessionIndex);
        const orphanSessions = (sessionsByHost.get(orphanHostId) ?? []).filter((s) => {
          if (s.archived === true || isSessionBoundToAnyTask(orphanHostId, s, bound)) return false;
          const sc = normalizeWorkspacePath(s.cwd);
          return Boolean(sc && norm && (sc === norm || sc.startsWith(`${norm}/`)));
        });
        const label = projectFolderLabel(cwd);
        const syntheticWs: PaseoWorkspaceNode = {
          workspaceKey: projectKey, hostId: orphanHostId, cwd: cwd || null, name: label,
          workspaceId: null, logicalProjectId: null, kind: null, branch: null, managed: false,
          sessions: orphanSessions,
          status: { runningCount: 0, waitingCount: 0, approvalCount: 0, unreadCount: 0, sessionCount: orphanSessions.length, heartbeatActive: false, latestUpdatedAt: 0 },
        };
        const collapsed = !filtering && collapsedWorkspaces.has(projectKey);
        return (
          <TaskWorkspaceList
            key={projectKey} listKey={projectKey} items={list}
            hostName={hostById.get(orphanHostId)?.name ?? orphanHostId} projectName={label}
            selectedWorkspaceKey={selectedWorkspaceKey} selectedHostId={selectedHostId}
            selectedSessionId={selectedSessionId} sessionIndex={sessionIndex}
            expandedTasks={expandedTasks} openTabCounts={openTabCounts}
            orphanLabel={label} orphanCwd={cwd} collapsed={collapsed}
            afterList={orphanSessions.length > 0 ? <WorkspaceCardSessionList ws={syntheticWs} hostName={hostById.get(orphanHostId)?.name ?? orphanHostId} sessions={orphanSessions} selectedHostId={selectedHostId} selectedSessionId={selectedSessionId} showStandaloneLabel={list.length > 0} onSelectSession={onSelectSession} /> : null}
            onToggleCollapse={() => toggleWorkspaceCard(projectKey)} onToggleTask={toggleTask}
            onSelectTaskWorkspace={onSelectTaskWorkspace} onSelectTaskSession={onSelectTaskSession}
            onNewSessionForTaskWorkspace={onNewSessionForTaskWorkspace}
            onDropSessionOnTask={importMove.handleDropSessionOnTask}
          />
        );
      });

  const renderWorkspaceCard = (
    ws: PaseoWorkspaceNode,
    unmanaged: boolean,
    host?: Host,
    showHostBadge = false,
    flattenedProjectId: string | null = null,
  ) => {
    const childTasks = taskMatch.byWorkspaceKey.get(ws.workspaceKey) ?? [];
    const resolvedHost = host ?? hostById.get(ws.hostId);
    const collapsed = !filtering && collapsedWorkspaces.has(ws.workspaceKey);
    const dupKey = effectiveGrouping === 'by-project' ? ws.name.toLowerCase() : `${ws.hostId}:${ws.name.toLowerCase()}`;

    return (
      <WorkspaceRailCard
        key={ws.workspaceKey}
        ws={ws}
        unmanaged={unmanaged}
        host={resolvedHost}
        showHostBadge={showHostBadge}
        showDisambiguator={duplicateNames.has(dupKey)}
        flattenedProjectId={flattenedProjectId}
        selected={ws.workspaceKey === selectedWorkspaceKey}
        selectedWorkspaceKey={selectedWorkspaceKey}
        selectedHostId={selectedHostId}
        selectedSessionId={selectedSessionId}
        sessionIndex={sessionIndex}
        expandedTasks={expandedTasks}
        openTabCounts={openTabCounts}
        childTasks={childTasks}
        collapsed={collapsed}
        onToggleCollapse={toggleWorkspaceCard}
        onToggleTask={toggleTask}
        onSelectWorkspace={handleSelectWorkspace}
        onSelectSession={onSelectSession}
        onSelectTaskSession={onSelectTaskSession}
        onNewSessionForWorkspace={onNewSessionForWorkspace}
        onManageWorkspace={onManageWorkspace}
        onHideUnmanagedWorkspace={unmanaged ? handleHideUnmanaged : undefined}
        onCreateTaskWorkspace={onCreateTaskWorkspace}
        onSelectTaskWorkspace={onSelectTaskWorkspace}
        onNewSessionForTaskWorkspace={onNewSessionForTaskWorkspace}
        onDropSessionOnTask={importMove.handleDropSessionOnTask}
      />
    );
  };

  const visibleByProjectUnmanaged = projectFirstModel.unmanaged.filter(
    ({ node, host }) => !isUnmanagedDirHidden(hiddenUnmanaged, host.id, node.cwd),
  );
  const hiddenByProjectUnmanagedCount =
    projectFirstModel.unmanaged.length - visibleByProjectUnmanaged.length;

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
            <span
              className="rail-title-count"
              title={t('rail.project.workspacesCount', { count: totalWorkspaces })}
              aria-label={t('rail.project.workspacesCount', { count: totalWorkspaces })}
            >
              {totalWorkspaces}
            </span>
          ) : null}
        </div>
        {totalWorkspaces > 0 ? (
          <span className="ws-only-rail__collapse-controls">
            <IconButton
              icon={ChevronsDownUp}
              iconSize={13}
              label={t('workspace.mode.collapseAll')}
              data-testid="ws-rail-collapse-all"
              onClick={handleCollapseAll}
            />
            <IconButton
              icon={ChevronsUpDown}
              iconSize={13}
              label={t('workspace.mode.expandAll')}
              data-testid="ws-rail-expand-all"
              onClick={handleExpandAll}
            />
          </span>
        ) : null}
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
        <IconButton icon={FolderPlus} label={t('workspace.mode.addWorkspace')} variant="solid" onClick={onImportProjects} />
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
        onKeyDown={(event) => {
          dispatchWorkspaceRailKeyDown(event, {
            selectedWorkspaceKey,
            projectNodeByKey,
            taskWorkspaceById,
            onNewSessionForWorkspace,
            onNewSessionForTaskWorkspace,
            onRenameTaskWorkspace,
            onManageTaskWorkspaceTags,
            onToggleArchiveTaskWorkspace,
            onOpenWorkspaceTerminal,
            onVerifyWorkspace,
            onTogglePin: standaloneActions?.onTogglePin,
            onRequestArchive: standaloneActions?.onRequestArchive,
          });
        }}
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
          <>
          <CollapsibleRecentSection
            storageKey="sovrel.workspaceRail.recentCollapsed.v1"
            hosts={visibleHosts}
            sessionsByHost={sessionsByHost}
            workspaces={workspaces}
            logicalProjects={logicalProjects}
            selectedHostId={selectedHostId ?? null}
            selectedSessionId={selectedSessionId ?? null}
            unread={unread}
            onSelectSession={(hostId, sessionId) => {
              const found = (sessionsByHost.get(hostId) ?? []).find((s) => s.id === sessionId);
              if (!found) return;
              const tw = visibleTaskWorkspaces.find((item) =>
                item.sessions.some((b) => b.hostId === hostId && b.sessionId === sessionId),
              );
              if (tw && onSelectTaskSession) { onSelectTaskSession(tw, found); return; }
              const wsNode = hostNodes.flatMap((h) => [...h.workspaces, ...h.unmanaged]).find((ws) =>
                ws.hostId === hostId && ws.sessions.some((s) => s.id === sessionId),
              );
              if (wsNode && onSelectSession) { onSelectSession(wsNode, found); return; }
              sessionContextHandlers?.onOpenSession?.(hostId, found);
            }}
          />
          <ProjectFirstWorkspaceCards
            model={{ ...projectFirstModel, unmanaged: visibleByProjectUnmanaged }}
            collapsedProjects={collapsedProjects}
            unmanagedExpanded={filtering || unmanagedAllExpanded}
            hiddenUnmanagedCount={hiddenByProjectUnmanagedCount}
            onToggleProject={(projectId) => {
              const next = toggled(collapsedProjects, projectId);
              setCollapsedProjects(next);
              saveCollapsedSet(COLLAPSED_PROJECTS_KEY, next);
            }}
            onToggleUnmanaged={() => setUnmanagedAllExpanded((current) => !current)}
            onRestoreHiddenUnmanaged={() => setHiddenUnmanaged(restoreHiddenUnmanagedDirs())}
            renderCard={renderWorkspaceCard}
            orphanContent={renderOrphanTaskGroups()}
          />
          </>
        ) : (
          <>
          <CollapsibleRecentSection
            storageKey="sovrel.workspaceRail.recentCollapsed.v1"
            hosts={visibleHosts}
            sessionsByHost={sessionsByHost}
            workspaces={workspaces}
            logicalProjects={logicalProjects}
            selectedHostId={selectedHostId ?? null}
            selectedSessionId={selectedSessionId ?? null}
            unread={unread}
            onSelectSession={(hostId, sessionId) => {
              const found = (sessionsByHost.get(hostId) ?? []).find((s) => s.id === sessionId);
              if (!found) return;
              const tw = visibleTaskWorkspaces.find((item) =>
                item.sessions.some((b) => b.hostId === hostId && b.sessionId === sessionId),
              );
              if (tw && onSelectTaskSession) { onSelectTaskSession(tw, found); return; }
              const wsNode = hostNodes.flatMap((h) => [...h.workspaces, ...h.unmanaged]).find((ws) =>
                ws.hostId === hostId && ws.sessions.some((s) => s.id === sessionId),
              );
              if (wsNode && onSelectSession) { onSelectSession(wsNode, found); return; }
              sessionContextHandlers?.onOpenSession?.(hostId, found);
            }}
          />
          <WorkspaceRailByHostList
            hostNodes={filteredHostNodes}
            filtering={filtering}
            collapsedHosts={collapsedHosts}
            expandedUnmanaged={expandedUnmanaged}
            hiddenUnmanaged={hiddenUnmanaged}
            hostWarnings={hostWarnings}
            onToggleHost={(hostId) => {
              const next = toggled(collapsedHosts, hostId);
              setCollapsedHosts(next);
              saveCollapsedSet(COLLAPSED_HOSTS_KEY, next);
            }}
            onToggleUnmanaged={(hostId) =>
              setExpandedUnmanaged((current) => toggled(current, hostId))
            }
            onRestoreHiddenUnmanaged={(hostId) =>
              setHiddenUnmanaged(restoreHiddenUnmanagedDirs(hostId))
            }
            onRetryHost={onRetryHost}
            onRetryAllWarnings={onRetrySessions}
            onImportProjects={onImportProjects}
            renderCard={renderWorkspaceCard}
            renderOrphanTaskGroups={renderOrphanTaskGroups}
          />
          </>
        )}
      </div>

      <RailQuotaFooter onOpenUsage={onOpenUsage} />
      <footer className="rail-foot rail-hostbar" aria-label={t('common.label.hostStatus')}>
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
        <IconButton icon={Plus} label={t('common.action.addHost')} onClick={onAddHost} />
      </footer>
      {worktreeTarget ? <TaskWorkspaceWorktreeDialog workspace={worktreeTarget} onClose={() => setWorktreeTarget(null)} /> : null}
      {importMove.modals}
    </aside>
  );
}
