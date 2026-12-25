import * as React from 'react';
import { ChevronDown, ChevronRight, Folder, GitBranch, Layers, Plus } from 'lucide-react';
import type { TaskWorkspace } from '../../lib/api';
import { taskWorkspaceKeyFor } from '../../lib/workspaceContextMenu';
import { tagToneIndex } from '../../components/AgentProviderBadge';
import { IconButton } from '../../components/ui';
import {
  dispatchPmOpenDetail,
  extractWorkItemRefFromTags,
} from '../console/usePmConsoleCoupling';
import { useT } from '../../i18n/store';
import { TaskWorkspaceWorktreeControl } from './TaskWorkspaceWorktree';

export interface TaskWorkspaceListProps {
  listKey: string;
  items: readonly TaskWorkspace[];
  selectedWorkspaceKey: string | null;
  openTabCounts?: ReadonlyMap<string, number>;
  orphanLabel?: string | null;
  orphanCwd?: string | null;
  collapsed?: boolean;
  onToggleCollapse?: () => void;
  onSelectTaskWorkspace?: (workspace: TaskWorkspace) => void;
  onNewSessionForTaskWorkspace?: (workspace: TaskWorkspace) => void;
}

export function TaskWorkspaceList({
  listKey,
  items,
  selectedWorkspaceKey,
  openTabCounts,
  orphanLabel = null,
  orphanCwd = null,
  collapsed = false,
  onToggleCollapse,
  onSelectTaskWorkspace,
  onNewSessionForTaskWorkspace,
}: TaskWorkspaceListProps) {
  const { t } = useT();
  if (items.length === 0) return null;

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
        const openTabs = openTabCounts?.get(key) ?? 0;
        const boundCount = tw.sessions.length;
        const pmRef = extractWorkItemRefFromTags(tw.tags);
        const visibleTags = tw.tags
          .filter(
            (tag) =>
              tag.toLowerCase() !== 'pm' && tag.toUpperCase() !== pmRef?.toUpperCase(),
          )
          .slice(0, 2);
        const dir = tw.worktreePath || tw.projectCwd;

        return (
          <div
            key={tw.id}
            className={`task-ws-item${selected ? ' is-selected' : ''}${
              tw.archived ? ' is-archived' : ''
            }`}
            data-task-workspace-id={tw.id}
            data-workspace-key={key}
            data-context-type="task-workspace"
            data-context-id={tw.id}
            data-context-label={tw.title}
            data-context-path={dir}
            data-host-id={tw.hostId}
          >
            <button
              type="button"
              className="task-ws-item__main"
              aria-current={selected ? 'true' : undefined}
              title={`${tw.title}\n${dir}`}
              onClick={() => onSelectTaskWorkspace?.(tw)}
            >
              <span className="task-ws-item__top">
                <Icon size={13} aria-hidden="true" className="task-ws-item__icon" />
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
                  <span className="ws-rail-card__counts">
                    {openTabs > 0 ? (
                      <span className="ws-rail-card__tabs-count">
                        {t('workspace.mode.openTabsCount', { count: openTabs })}
                      </span>
                    ) : null}
                    {boundCount > 0 ? (
                      <span className="ws-rail-card__total-count">
                        {t('workspace.mode.totalSessions', { count: boundCount })}
                      </span>
                    ) : null}
                  </span>
              </span>
            </button>
            <TaskWorkspaceWorktreeControl workspace={tw} />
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
            {onNewSessionForTaskWorkspace ? (
              <IconButton
                className="task-ws-item__new"
                icon={Plus}
                iconSize={12}
                label={t('workspace.mode.newChatInWorkspace', { name: tw.title })}
                onClick={() => onNewSessionForTaskWorkspace(tw)}
              />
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
          {collapsed ? (
            <ChevronRight size={11} aria-hidden="true" />
          ) : (
            <ChevronDown size={11} aria-hidden="true" />
          )}
          <Folder size={12} aria-hidden="true" />
          <span className="task-ws-orphan-head__name">{orphanLabel}</span>
        </button>
      ) : (
        <div className="task-ws-orphan-head" title={orphanCwd ?? orphanLabel}>
          <Folder size={12} aria-hidden="true" />
          <span className="task-ws-orphan-head__name">{orphanLabel}</span>
        </div>
      )}
      {!collapsed ? listNode : null}
    </div>
  );
}
