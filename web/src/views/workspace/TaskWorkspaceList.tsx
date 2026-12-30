import * as React from 'react';
import { useState } from 'react';
import { ChevronDown, ChevronRight, Folder, GitBranch, Layers, Plus } from 'lucide-react';
import type { SessionSummary, TaskWorkspace } from '../../lib/api';
import { taskWorkspaceKeyFor } from '../../lib/workspaceContextMenu';
import { tagToneIndex, AgentProviderBadge } from '../../components/AgentProviderBadge';
import type { DraggedSessionPayload } from './MoveSessionWorktreeDialog';
import { IconButton } from '../../components/ui';
import { formatRelative } from '../../lib/format';
import { sanitizeSessionDisplayTitle } from '../../lib/sessionTitle';
import {
  isSessionRowActive,
  type SessionAliasIndex,
} from '../../lib/workspaceTabsReconcile';
import {
  dispatchPmOpenDetail,
  extractWorkItemRefFromTags,
} from '../console/usePmConsoleCoupling';
import { useT } from '../../i18n/store';
import {
  resolveBoundTaskSessions,
  taskWorkspaceHasActiveSession,
} from './taskWorkspaceMatch';
import { DEFAULT_VISIBLE_SESSIONS } from './WorkspaceCardSessionList';

const formatShortWorktreePath = (rawPath: string | null | undefined): string => {
  if (!rawPath) return '';
  const parts = rawPath.replace(/[\\/]+$/, '').split(/[\\/]+/).filter(Boolean);
  if (parts.length <= 1) return parts[0] ?? rawPath;
  return `…/${parts.at(-1)}`;
};

export interface TaskWorkspaceListProps {
  listKey: string;
  items: readonly TaskWorkspace[];
  selectedWorkspaceKey: string | null;
  selectedHostId?: string | null;
  selectedSessionId?: string | null;
  sessionIndex?: SessionAliasIndex;
  expandedTasks?: ReadonlySet<string>;
  includeArchivedSessions?: boolean;
  openTabCounts?: ReadonlyMap<string, number>;
  orphanLabel?: string | null;
  orphanCwd?: string | null;
  hostName?: string;
  projectName?: string;
  collapsed?: boolean;
  afterList?: React.ReactNode;
  onToggleCollapse?: () => void;
  onToggleTask?: (taskWorkspaceId: string) => void;
  onSelectTaskWorkspace?: (workspace: TaskWorkspace) => void;
  onSelectTaskSession?: (workspace: TaskWorkspace, session: SessionSummary) => void;
  onNewSessionForTaskWorkspace?: (workspace: TaskWorkspace) => void;
  onDropSessionOnTask?: (payload: DraggedSessionPayload, targetTask: TaskWorkspace) => void;
}

export function TaskWorkspaceList({
  listKey,
  items,
  selectedWorkspaceKey,
  selectedHostId,
  selectedSessionId,
  sessionIndex,
  expandedTasks,
  includeArchivedSessions = false,
  orphanLabel = null,
  orphanCwd = null,
  hostName,
  projectName,
  collapsed = false,
  afterList = null,
  onToggleCollapse,
  onToggleTask,
  onSelectTaskWorkspace,
  onSelectTaskSession,
  onNewSessionForTaskWorkspace,
  onDropSessionOnTask,
}: TaskWorkspaceListProps) {
  const { t } = useT();
  const [dropTargetId, setDropTargetId] = useState<string | null>(null);
  const [localExpandedTasks, setLocalExpandedTasks] = useState<Set<string>>(() => {
    const initial = new Set<string>();
    for (const tw of items) {
      if (taskWorkspaceHasActiveSession(tw, selectedHostId, selectedSessionId, sessionIndex)) {
        initial.add(tw.id);
      }
    }
    return initial;
  });
  const [showAllByTask, setShowAllByTask] = useState<ReadonlySet<string>>(() => new Set());

  if (items.length === 0) return null;

  const isTaskExpanded = (twId: string): boolean =>
    expandedTasks ? expandedTasks.has(twId) : localExpandedTasks.has(twId);

  const toggleTask = (twId: string) => {
    if (onToggleTask) {
      onToggleTask(twId);
      return;
    }
    setLocalExpandedTasks((current) => {
      const next = new Set(current);
      if (next.has(twId)) next.delete(twId);
      else next.add(twId);
      return next;
    });
  };

  const listNode = (
    <div
      className="task-ws-list"
      role="group"
      data-task-workspace-list={listKey}
    >
      {items.map((tw) => {
        const key = taskWorkspaceKeyFor(tw.hostId, tw.id);
        const selected = selectedWorkspaceKey === key;
        const isWorktree = Boolean(tw.worktreePath || tw.branchName);
        const Icon = isWorktree ? GitBranch : Layers;
        const boundSessions = resolveBoundTaskSessions(tw, sessionIndex, {
          includeArchived: includeArchivedSessions,
        });
        const uniqueBoundCount = new Set(
          tw.sessions.map((entry) => `${entry.hostId}:${entry.sessionId}`),
        ).size;
        const boundCount = Math.max(uniqueBoundCount, boundSessions.length);
        const hasActiveSession = taskWorkspaceHasActiveSession(
          tw,
          selectedHostId,
          selectedSessionId,
          sessionIndex,
        );
        const ancestorActive = !selected && hasActiveSession;
        const taskExpanded = boundSessions.length > 0 && isTaskExpanded(tw.id);
        const pmRef = extractWorkItemRefFromTags(tw.tags);
        const visibleTags = tw.tags
          .filter(
            (tag) =>
              tag.toLowerCase() !== 'pm' && tag.toUpperCase() !== pmRef?.toUpperCase(),
          )
          .slice(0, 2);
        const dir = tw.worktreePath || tw.projectCwd;
        const resolvedHost = hostName || tw.hostId;
        const resolvedProject =
          projectName ||
          orphanLabel ||
          tw.projectCwd.replace(/\\/g, '/').replace(/\/+$/, '').split('/').filter(Boolean).at(-1) ||
          tw.projectCwd;
        const worktreeHint = isWorktree
          ? tw.branchName
            ? t('workspace.worktree.tooltipBoundBranch', { branch: tw.branchName })
            : t('workspace.worktree.tooltipBound')
          : t('workspace.worktree.tooltipUnbound');
        const taskTooltip = [
          t('workspace.hierarchy.workspaceSubtask', {
            host: resolvedHost,
            project: resolvedProject,
            subtask: tw.title,
          }),
          worktreeHint,
          dir,
        ]
          .filter(Boolean)
          .join('\n');
        const shortWorktree = tw.worktreePath ? formatShortWorktreePath(tw.worktreePath) : '';

        const showAll = showAllByTask.has(tw.id);
        const activeIdx = boundSessions.findIndex((session) =>
          isSessionRowActive(
            session.hostId ?? tw.hostId,
            session,
            selectedHostId,
            selectedSessionId,
          ),
        );
        const effectiveLimit =
          activeIdx >= DEFAULT_VISIBLE_SESSIONS ? activeIdx + 1 : DEFAULT_VISIBLE_SESSIONS;
        const visibleSessions = showAll
          ? boundSessions
          : boundSessions.slice(0, effectiveLimit);
        const hiddenSessionCount = Math.max(0, boundSessions.length - visibleSessions.length);

        return (
          <div
            key={tw.id}
            className="task-ws-node"
            data-task-ws-node={tw.id}
          >
            <div
              className={`task-ws-item${selected ? ' is-selected' : ''}${
                ancestorActive ? ' is-ancestor-active' : ''
              }${tw.archived ? ' is-archived' : ''}${dropTargetId === tw.id ? ' is-drop-target' : ''}`}
              data-task-workspace-id={tw.id}
              data-workspace-key={key}
              data-ancestor-active={ancestorActive ? 'true' : undefined}
              data-context-type="task-workspace"
              data-context-id={tw.id}
              data-context-label={tw.title}
              data-context-path={dir}
              data-host-id={tw.hostId}
              onDragOver={onDropSessionOnTask ? (event) => {
                if (!event.dataTransfer.types.includes('application/x-sovrel-session')) return;
                event.preventDefault();
                event.dataTransfer.dropEffect = 'move';
                if (dropTargetId !== tw.id) setDropTargetId(tw.id);
              } : undefined}
              onDragLeave={onDropSessionOnTask ? () => {
                if (dropTargetId === tw.id) setDropTargetId(null);
              } : undefined}
              onDrop={onDropSessionOnTask ? (event) => {
                const raw = event.dataTransfer.getData('application/x-sovrel-session');
                setDropTargetId(null);
                if (!raw) return;
                event.preventDefault();
                try {
                  const parsed = JSON.parse(raw) as DraggedSessionPayload;
                  if (parsed?.hostId && parsed?.sessionId) onDropSessionOnTask(parsed, tw);
                } catch { /* ignore malformed drag payload */ }
              } : undefined}
            >
              {boundSessions.length > 0 ? (
                <button
                  type="button"
                  className="task-ws-item__chevron"
                  aria-expanded={taskExpanded}
                  aria-label={
                    taskExpanded
                      ? t('rail.workspace.collapseSessions', { name: tw.title })
                      : t('rail.workspace.expandSessions', { name: tw.title })
                  }
                  data-task-ws-toggle={tw.id}
                  onClick={(event) => {
                    event.stopPropagation();
                    toggleTask(tw.id);
                  }}
                >
                  {taskExpanded ? (
                    <ChevronDown size={11} aria-hidden="true" />
                  ) : (
                    <ChevronRight size={11} aria-hidden="true" />
                  )}
                </button>
              ) : (
                <span
                  className="task-ws-item__chevron task-ws-item__chevron--spacer"
                  aria-hidden="true"
                />
              )}

              <button
                type="button"
                className="task-ws-item__main"
                aria-current={selected ? 'true' : undefined}
                title={taskTooltip}
                onClick={() => onSelectTaskWorkspace?.(tw)}
              >
                <span className="task-ws-item__top">
                  <Icon size={12} aria-hidden="true" className="task-ws-item__icon" />
                  <span className="task-ws-item__title">{tw.title}</span>
                  {visibleTags.length > 0 ? (
                    <span className="task-ws-item__tags">
                      {visibleTags.map((tag) => (
                        <span
                          key={tag}
                          className={`session-tag session-tag--tone-${tagToneIndex(tag)}`}
                        >
                          {tag}
                        </span>
                      ))}
                    </span>
                  ) : null}
                  {boundCount > 0 ? (
                    <span
                      className="task-ws-item__count"
                      title={t('workspace.mode.totalSessions', { count: boundCount })}
                      aria-label={t('workspace.mode.totalSessions', { count: boundCount })}
                    >
                      {boundCount}
                    </span>
                  ) : null}
                </span>
                {isWorktree ? (
                  <span className="task-ws-item__meta" data-task-ws-meta={tw.id}>
                    {tw.branchName ? (
                      <span className="task-ws-item__branch" data-task-ws-branch={tw.branchName}>
                        {tw.branchName}
                      </span>
                    ) : null}
                    {shortWorktree ? (
                      <span className="task-ws-item__worktree" title={tw.worktreePath ?? undefined}>
                        {shortWorktree}
                      </span>
                    ) : null}
                  </span>
                ) : null}
              </button>

              {pmRef ? (
                <button
                  type="button"
                  className="task-ws-item__pm-badge"
                  data-pm-work-item-ref={pmRef}
                  aria-label={t('pm.badge.openWorkItem', { ref: pmRef })}
                  title={t('pm.badge.openWorkItem', { ref: pmRef })}
                  onClick={(event) => {
                    event.stopPropagation();
                    dispatchPmOpenDetail({
                      workItemRef: pmRef,
                      projectCwd: tw.projectCwd,
                      hostId: tw.hostId,
                    });
                  }}
                >
                  {pmRef}
                </button>
              ) : null}

              <span className="task-ws-item__actions">
                {onNewSessionForTaskWorkspace ? (
                  <IconButton
                    className="task-ws-item__new"
                    icon={Plus}
                    iconSize={12}
                    label={t('workspace.mode.newChatInWorkspace', { name: tw.title })}
                    onClick={() => onNewSessionForTaskWorkspace(tw)}
                  />
                ) : null}
              </span>
            </div>

            {taskExpanded ? (
              <div
                className="task-ws-sessions"
                role="group"
                data-task-ws-sessions={tw.id}
              >
                {visibleSessions.map((session) => {
                  const provider = session.provider ?? 'codex';
                  const rowHostId = session.hostId ?? tw.hostId;
                  const sessionActive = isSessionRowActive(
                    rowHostId,
                    session,
                    selectedHostId,
                    selectedSessionId,
                  );
                  const statusClass =
                    session.status === 'running'
                      ? ' is-running'
                      : session.status === 'waiting'
                        ? ' is-waiting'
                        : session.status === 'error'
                          ? ' is-error'
                          : '';
                  const title = sanitizeSessionDisplayTitle(
                    session.customTitle || session.title,
                    {
                      fallbackText: session.preview,
                      workspaceName: tw.title,
                      cwd: session.cwd,
                      updatedAt: session.updatedAt,
                      untitledLabel: t('common.label.untitledSession'),
                    },
                  );
                  const when = session.updatedAt ? formatRelative(session.updatedAt) : '';

                  return (
                    <button
                      key={session.id}
                      type="button"
                      draggable
                      className={`task-ws-session-row${sessionActive ? ' is-selected' : ''}`}
                      data-task-ws-session={session.id}
                      data-context-type="session"
                      data-host-id={rowHostId}
                      data-session-id={session.id}
                      aria-current={sessionActive ? 'true' : undefined}
                      onDragStart={(event) => {
                        event.dataTransfer.setData(
                          'application/x-sovrel-session',
                          JSON.stringify({ hostId: rowHostId, sessionId: session.id, provider, cwd: session.cwd ?? tw.worktreePath ?? tw.projectCwd, sourceTaskId: tw.id, title }),
                        );
                        event.dataTransfer.effectAllowed = 'move';
                      }}
                      title={[
                        t('workspace.hierarchy.workspaceSession', {
                          host: resolvedHost,
                          project: resolvedProject,
                          subtask: tw.title,
                          session: title,
                        }),
                        worktreeHint,
                        session.cwd || dir,
                      ]
                        .filter(Boolean)
                        .join('\n')}
                      onClick={() => onSelectTaskSession?.(tw, session)}
                    >
                      <span
                        className={`task-ws-session-row__dot${statusClass}`}
                        aria-hidden="true"
                      />
                      <span className="task-ws-session-row__title">{title}</span>
                      <AgentProviderBadge session={session} compact />
                      {when ? (
                        <span className="task-ws-session-row__time">{when}</span>
                      ) : null}
                    </button>
                  );
                })}
                {hiddenSessionCount > 0 ? (
                  <button
                    type="button"
                    className="ws-card-sessions__more"
                    data-task-ws-sessions-more={tw.id}
                    onClick={() =>
                      setShowAllByTask((current) => {
                        const next = new Set(current);
                        next.add(tw.id);
                        return next;
                      })
                    }
                  >
                    {t('rail.workspace.showMoreSessions', { count: hiddenSessionCount })}
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );

  if (!orphanLabel) return listNode;

  return (
    <div className="ws-rail-project-group" data-ws-group={listKey}>
      {onToggleCollapse ? (
        <button
          type="button"
          className="task-ws-orphan-head task-ws-orphan-head--toggle"
          aria-expanded={!collapsed}
          data-ws-card-toggle={listKey}
          title={orphanCwd ?? orphanLabel}
          onClick={onToggleCollapse}
        >
          <span className="task-ws-orphan-head__chevron" aria-hidden="true">
            {collapsed ? <ChevronRight size={11} /> : <ChevronDown size={11} />}
          </span>
          <Folder size={13} aria-hidden="true" />
          <span className="task-ws-orphan-head__name">{orphanLabel}</span>
        </button>
      ) : (
        <div className="task-ws-orphan-head" title={orphanCwd ?? orphanLabel}>
          <span className="task-ws-orphan-head__chevron" aria-hidden="true" />
          <Folder size={13} aria-hidden="true" />
          <span className="task-ws-orphan-head__name">{orphanLabel}</span>
        </div>
      )}
      {!collapsed ? (
        <>
          {listNode}
          {afterList}
        </>
      ) : null}
    </div>
  );
}
