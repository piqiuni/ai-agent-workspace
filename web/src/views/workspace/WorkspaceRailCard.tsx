import * as React from 'react';
import {
  ChevronDown,
  ChevronRight,
  EyeOff,
  Folder,
  FolderOpen,
  FolderPlus,
  GitBranch,
  Pin,
  Plus,
} from 'lucide-react';
import type { Host, SessionSummary, TaskWorkspace } from '../../lib/api';
import type { PaseoWorkspaceNode } from '../../lib/projectGroups';
import type { SessionAliasIndex } from '../../lib/workspaceTabsReconcile';
import { IconButton } from '../../components/ui';
import { HostBadge } from '../../components/rail/HostBadge';
import {
  buildBoundSessionKeySet,
  isSessionBoundToAnyTask,
  workspaceParentDisambiguator,
} from './taskWorkspaceMatch';
import { TaskWorkspaceList } from './TaskWorkspaceList';
import { WorkspaceCardSessionList } from './WorkspaceCardSessionList';
import type { DraggedSessionPayload } from './MoveSessionWorktreeDialog';
import { useT } from '../../i18n/store';

export function formatWorkspacePathHint(cwd: string | null, maxChars = 34): string {
  if (!cwd) return '';
  let cleaned = cwd.replace(/\\/g, '/').replace(/\/+$/, '');
  cleaned = cleaned.replace(/^\/(?:home|Users)\/[^/]+\//, '~/');
  if (cleaned.length <= maxChars) return cleaned;

  const hasTilde = cleaned.startsWith('~/');
  const parts = cleaned.split('/').filter(Boolean);
  if (parts.length >= 2) {
    const tailSegments: string[] = [];
    for (let i = parts.length - 1; i >= (hasTilde ? 1 : 0); i -= 1) {
      const candidate = [parts[i]!, ...tailSegments].join('/');
      const prefix = hasTilde ? '~/…/' : '…/';
      if ((prefix + candidate).length <= maxChars || tailSegments.length === 0) {
        tailSegments.unshift(parts[i]!);
        if ((prefix + candidate).length > maxChars) break;
      } else {
        break;
      }
    }
    const prefix = hasTilde ? '~/…/' : '…/';
    const assembled = `${prefix}${tailSegments.join('/')}`;
    if (assembled.length <= maxChars) return assembled;
  }
  return `…${cleaned.slice(-(maxChars - 1))}`;
}

export interface WorkspaceRailCardProps {
  ws: PaseoWorkspaceNode;
  unmanaged: boolean;
  host?: Host;
  showHostBadge?: boolean;
  showDisambiguator?: boolean;
  flattenedProjectId?: string | null;
  selected: boolean;
  selectedWorkspaceKey: string | null;
  selectedHostId?: string | null;
  selectedSessionId?: string | null;
  sessionIndex?: SessionAliasIndex;
  expandedTasks?: ReadonlySet<string>;
  openTabCounts?: ReadonlyMap<string, number>;
  childTasks: readonly TaskWorkspace[];
  collapsed: boolean;
  onToggleCollapse: (workspaceKey: string) => void;
  onToggleTask?: (taskWorkspaceId: string) => void;
  onSelectWorkspace: (node: PaseoWorkspaceNode) => void;
  onSelectSession?: (node: PaseoWorkspaceNode, session: SessionSummary) => void;
  onSelectTaskSession?: (workspace: TaskWorkspace, session: SessionSummary) => void;
  onNewSessionForWorkspace: (node: PaseoWorkspaceNode) => void;
  onManageWorkspace?: (node: PaseoWorkspaceNode) => void;
  onHideUnmanagedWorkspace?: (node: PaseoWorkspaceNode) => void;
  onCreateTaskWorkspace?: (input: {
    hostId: string;
    projectCwd: string;
    projectName: string;
    defaultWorktree?: boolean;
  }) => void;
  onSelectTaskWorkspace?: (workspace: TaskWorkspace) => void;
  onNewSessionForTaskWorkspace?: (workspace: TaskWorkspace) => void;
  onDropSessionOnTask?: (payload: DraggedSessionPayload, targetTask: TaskWorkspace) => void;
}

export function WorkspaceRailCard({
  ws,
  unmanaged,
  host,
  showHostBadge = false,
  showDisambiguator = false,
  flattenedProjectId = null,
  selected,
  selectedWorkspaceKey,
  selectedHostId,
  selectedSessionId,
  sessionIndex,
  expandedTasks,
  openTabCounts,
  childTasks,
  collapsed,
  onToggleCollapse,
  onToggleTask,
  onSelectWorkspace,
  onSelectSession,
  onSelectTaskSession,
  onNewSessionForWorkspace,
  onManageWorkspace,
  onHideUnmanagedWorkspace,
  onCreateTaskWorkspace,
  onSelectTaskWorkspace,
  onNewSessionForTaskWorkspace,
  onDropSessionOnTask,
}: WorkspaceRailCardProps) {
  const { t } = useT();
  const Icon = unmanaged ? FolderOpen : ws.kind === 'worktree' ? GitBranch : Folder;
  const { runningCount, approvalCount, unreadCount } = ws.status;
  const kindHint = unmanaged
    ? t('workspace.projectKind.unmanaged')
    : ws.kind === 'worktree'
      ? t('workspace.projectKind.worktree')
      : t('workspace.projectKind.checkout');
  const tooltip = [
    t('workspace.hierarchy.workspaceProject', {
      host: host?.name ?? ws.hostId,
      project: ws.name,
    }),
    kindHint,
    ws.cwd,
  ]
    .filter(Boolean)
    .join('\n');
  const disambiguator = showDisambiguator ? workspaceParentDisambiguator(ws.cwd) : '';
  const uniqueActiveSessions = (() => {
    const seen = new Set<string>();
    const out: SessionSummary[] = [];
    for (const session of ws.sessions) {
      if (session.archived === true || seen.has(session.id)) continue;
      seen.add(session.id);
      out.push(session);
    }
    return out;
  })();

  const boundKeys =
    childTasks.length > 0
      ? buildBoundSessionKeySet(childTasks, sessionIndex)
      : new Set<string>();
  const unboundActiveSessions =
    childTasks.length > 0
      ? uniqueActiveSessions.filter(
          (session) => !isSessionBoundToAnyTask(ws.hostId, session, boundKeys),
        )
      : uniqueActiveSessions;
  const hasSubItems = childTasks.length > 0 || unboundActiveSessions.length > 0;
  const countValue = uniqueActiveSessions.length;
  const countLabel = t('workspace.mode.totalSessions', { count: uniqueActiveSessions.length });

  return (
    <div
      className={`ws-rail-project-group${collapsed && hasSubItems ? ' is-collapsed' : ''}`}
      data-ws-group={ws.workspaceKey}
    >
      <div
        className={`ws-rail-card${selected ? ' is-selected' : ''}${
          unmanaged ? ' ws-rail-card--unmanaged' : ''
        }`}
        data-workspace-card={ws.workspaceKey}
        data-managed={unmanaged ? 'false' : 'true'}
        data-standalone={ws.logicalProjectId === null ? 'true' : undefined}
        data-flattened-project={flattenedProjectId ?? undefined}
        data-pinned={ws.pinned ? 'true' : undefined}
        data-host-id={ws.hostId}
        data-workspace-host={ws.hostId}
        data-context-type="project-workspace"
        data-context-id={ws.workspaceKey}
        data-context-label={ws.name}
        data-context-path={ws.cwd ?? ''}
      >
        {hasSubItems ? (
          <button
            type="button"
            className="ws-rail-card__chevron"
            aria-expanded={!collapsed}
            aria-label={
              collapsed
                ? t('workspace.mode.expandWorkspace', { name: ws.name })
                : t('workspace.mode.collapseWorkspace', { name: ws.name })
            }
            title={
              collapsed
                ? t('workspace.mode.expandWorkspace', { name: ws.name })
                : t('workspace.mode.collapseWorkspace', { name: ws.name })
            }
            data-ws-card-toggle={ws.workspaceKey}
            onClick={(event) => {
              event.stopPropagation();
              onToggleCollapse(ws.workspaceKey);
            }}
          >
            {collapsed ? (
              <ChevronRight size={12} aria-hidden="true" />
            ) : (
              <ChevronDown size={12} aria-hidden="true" />
            )}
          </button>
        ) : (
          <span
            className="ws-rail-card__chevron ws-rail-card__chevron--spacer"
            aria-hidden="true"
          />
        )}

        <button
          type="button"
          className="ws-rail-card__main"
          aria-current={selected ? 'true' : undefined}
          title={tooltip}
          onClick={() => onSelectWorkspace(ws)}
        >
          <span className="ws-rail-card__top">
            <span className="ws-rail-card__identity">
              <Icon size={13} aria-hidden="true" className="ws-rail-card__icon" />
              {ws.pinned ? (
                <span className="ws-pin-badge" title={t('workspace.noProject.pinnedBadge')}>
                  <Pin size={10} aria-hidden="true" />
                </span>
              ) : null}
              <span className="ws-rail-card__name">{ws.name}</span>
              {disambiguator ? (
                <span className="ws-rail-card__disambiguator" title={ws.cwd ?? ''}>
                  {disambiguator}
                </span>
              ) : null}
              {showHostBadge && host ? (
                <HostBadge host={host} className="ws-rail-card__host-badge" />
              ) : null}
              {!unmanaged && ws.branch ? (
                <span className="ws-rail-card__branch" title={ws.branch}>
                  {ws.branch}
                </span>
              ) : null}
            </span>
            <span className="ws-rail-card__indicators">
              {approvalCount > 0 ? (
                <span
                  className="ws-rail-pill ws-rail-pill--approval"
                  title={t('rail.workspace.approvalBadge', { count: approvalCount })}
                  aria-label={t('rail.workspace.approvalBadge', { count: approvalCount })}
                >
                  {approvalCount}
                </span>
              ) : runningCount > 0 ? (
                <span
                  className="ws-rail-pill ws-rail-pill--running"
                  title={t('rail.workspace.runningBadge', { count: runningCount })}
                  aria-label={t('rail.workspace.runningBadge', { count: runningCount })}
                >
                  {runningCount}
                </span>
              ) : unreadCount > 0 && !selected ? (
                <span
                  className="ws-rail-card__unread"
                  title={t('rail.workspace.unreadBadge', { count: unreadCount })}
                  aria-label={t('rail.workspace.unreadBadge', { count: unreadCount })}
                />
              ) : null}
              {countValue > 0 ? (
                <span
                  className="ws-rail-card__total-count"
                  title={countLabel}
                  aria-label={countLabel}
                >
                  {countValue}
                </span>
              ) : null}
            </span>
          </span>
        </button>

        {unmanaged ? (
          <span className="ws-rail-card__unmanaged-actions">
            {ws.cwd && onManageWorkspace ? (
              <button
                type="button"
                className="ws-rail-card__adopt"
                data-unmanaged-manage={ws.workspaceKey}
                title={t('rail.workspace.manageTitle', { name: ws.name })}
                aria-label={t('rail.workspace.manageTitle', { name: ws.name })}
                onClick={() => onManageWorkspace(ws)}
              >
                {t('rail.workspace.manage')}
              </button>
            ) : null}
            {onHideUnmanagedWorkspace ? (
              <button
                type="button"
                className="ws-rail-card__hide"
                data-unmanaged-hide={ws.workspaceKey}
                title={t('rail.workspace.hideUnmanagedTitle', { name: ws.name })}
                aria-label={t('rail.workspace.hideUnmanagedTitle', { name: ws.name })}
                onClick={() => onHideUnmanagedWorkspace(ws)}
              >
                <EyeOff size={11} aria-hidden="true" />
                <span>{t('rail.workspace.hideUnmanaged')}</span>
              </button>
            ) : null}
          </span>
        ) : (
          <span className="ws-rail-card__actions">
            {ws.cwd && onCreateTaskWorkspace ? (
              <IconButton
                className="ws-rail-card__new-task"
                icon={FolderPlus}
                iconSize={12}
                label={t('workspace.mode.newTaskWorkspaceInProject', { name: ws.name })}
                onClick={() =>
                  onCreateTaskWorkspace({
                    hostId: ws.hostId,
                    projectCwd: ws.cwd!,
                    projectName: ws.name,
                  })
                }
              />
            ) : null}
            <IconButton
              className="ws-rail-card__new"
              icon={Plus}
              iconSize={13}
              label={t('workspace.mode.newChatInWorkspace', { name: ws.name })}
              onClick={() => onNewSessionForWorkspace(ws)}
            />
          </span>
        )}
      </div>

      {childTasks.length > 0 && !collapsed ? (
        <TaskWorkspaceList
          listKey={ws.workspaceKey}
          items={childTasks}
          hostName={host?.name ?? ws.hostId}
          projectName={ws.name}
          selectedWorkspaceKey={selectedWorkspaceKey}
          selectedHostId={selectedHostId}
          selectedSessionId={selectedSessionId}
          sessionIndex={sessionIndex}
          expandedTasks={expandedTasks}
          openTabCounts={openTabCounts}
          onToggleTask={onToggleTask}
          onSelectTaskWorkspace={onSelectTaskWorkspace}
          onSelectTaskSession={onSelectTaskSession}
          onNewSessionForTaskWorkspace={onNewSessionForTaskWorkspace}
          onDropSessionOnTask={onDropSessionOnTask}
        />
      ) : null}
      {unboundActiveSessions.length > 0 && !collapsed ? (
        <WorkspaceCardSessionList
          ws={ws}
          hostName={host?.name ?? ws.hostId}
          sessions={unboundActiveSessions}
          selectedHostId={selectedHostId}
          selectedSessionId={selectedSessionId}
          showStandaloneLabel={childTasks.length > 0}
          onSelectSession={onSelectSession}
        />
      ) : null}
    </div>
  );
}
