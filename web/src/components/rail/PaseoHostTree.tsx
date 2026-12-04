import {
  ChevronDown,
  ChevronRight,
  Folder,
  FolderOpen,
  FolderPlus,
  GitBranch,
  Plus,
} from 'lucide-react';
import type { Host } from '../../lib/api';
import type { PaseoHostNode, PaseoWorkspaceNode } from '../../lib/projectGroups';
import { IconButton, StatusDot } from '../ui';
import { useT } from '../../i18n/store';

export interface PaseoHostTreeProps {
  hostNodes: readonly PaseoHostNode[];
  selectedWorkspaceKey: string | null;
  collapsedHosts: ReadonlySet<string>;
  expandedUnmanaged: ReadonlySet<string>;
  onToggleHost: (hostId: string) => void;
  onToggleUnmanaged: (hostId: string) => void;
  onSelectWorkspace: (node: PaseoWorkspaceNode) => void;
  onAddWorkspace: (host: Host) => void;
  onNewSessionForWorkspace: (node: PaseoWorkspaceNode) => void;
  onManageWorkspace?: (node: PaseoWorkspaceNode) => void;
}

function WorkspaceBadges({
  node,
  selected,
}: {
  node: PaseoWorkspaceNode;
  selected: boolean;
}) {
  const { t } = useT();
  const { runningCount, approvalCount, unreadCount, sessionCount } = node.status;
  const swarmActiveCount = node.sessions.reduce(
    (sum, session) => sum + (session.swarmSummary?.activeCount ?? 0),
    0,
  );
  const showCount =
    runningCount === 0 && approvalCount === 0 && swarmActiveCount === 0 && sessionCount > 0;

  return (
    <span className="paseo-workspace__badges">
      {swarmActiveCount > 0 ? (
        <span
          className="paseo-badge paseo-badge--swarm"
          title={t('swarm.badge.workspaceActive', { count: swarmActiveCount })}
          aria-label={t('swarm.badge.workspaceActive', { count: swarmActiveCount })}
        >
          {swarmActiveCount}
        </span>
      ) : null}
      {runningCount > 0 ? (
        <span
          className="paseo-badge paseo-badge--running"
          title={t('rail.workspace.runningBadge', { count: runningCount })}
          aria-label={t('rail.workspace.runningBadge', { count: runningCount })}
        >
          {runningCount}
        </span>
      ) : null}
      {approvalCount > 0 ? (
        <span
          className="paseo-badge paseo-badge--approval"
          title={t('rail.workspace.approvalBadge', { count: approvalCount })}
          aria-label={t('rail.workspace.approvalBadge', { count: approvalCount })}
        >
          {approvalCount}
        </span>
      ) : null}
      {unreadCount > 0 && !selected ? (
        <span
          className="paseo-badge paseo-badge--unread"
          title={t('rail.workspace.unreadBadge', { count: unreadCount })}
          aria-label={t('rail.workspace.unreadBadge', { count: unreadCount })}
        />
      ) : null}
      {showCount ? (
        <span
          className="paseo-workspace__count"
          title={t('rail.workspace.sessionsCount', { count: sessionCount })}
        >
          {sessionCount}
        </span>
      ) : null}
    </span>
  );
}

export function PaseoHostTree({
  hostNodes,
  selectedWorkspaceKey,
  collapsedHosts,
  expandedUnmanaged,
  onToggleHost,
  onToggleUnmanaged,
  onSelectWorkspace,
  onAddWorkspace,
  onNewSessionForWorkspace,
  onManageWorkspace,
}: PaseoHostTreeProps) {
  const { t } = useT();

  return (
    <div className="paseo-tree" role="tree" aria-label={t('rail.title.workspaces')}>
      {hostNodes.map((hostNode) => {
        const { host, workspaces, unmanaged } = hostNode;
        const hostCollapsed = collapsedHosts.has(host.id);
        const unmanagedOpen = expandedUnmanaged.has(host.id);

        return (
          <section
            className="paseo-host"
            key={host.id}
            data-host-id={host.id}
            role="treeitem"
            aria-expanded={!hostCollapsed}
          >
            <div className="paseo-host__head">
              <button
                type="button"
                className="paseo-host__toggle"
                aria-expanded={!hostCollapsed}
                title={host.name}
                onClick={() => onToggleHost(host.id)}
              >
                {hostCollapsed ? (
                  <ChevronRight size={12} aria-hidden="true" />
                ) : (
                  <ChevronDown size={12} aria-hidden="true" />
                )}
                <StatusDot status={host.status} />
                <span className="paseo-host__name">{host.name}</span>
              </button>
              <IconButton
                className="paseo-host__add"
                icon={FolderPlus}
                iconSize={13}
                label={t('rail.host.addWorkspace', { name: host.name })}
                onClick={() => onAddWorkspace(host)}
              />
            </div>

            {!hostCollapsed ? (
              <div className="paseo-workspaces" role="group">
                {workspaces.length === 0 && unmanaged.length === 0 ? (
                  <div className="paseo-host__empty">
                    {t('rail.host.noWorkspaces')}
                  </div>
                ) : null}

                {workspaces.map((ws) => {
                  const selected = ws.workspaceKey === selectedWorkspaceKey;
                  const Icon = ws.kind === 'worktree' ? GitBranch : Folder;
                  const tooltip = ws.cwd ? `${ws.name}\n${ws.cwd}` : ws.name;
                  return (
                    <div
                      key={ws.workspaceKey}
                      className={`paseo-workspace${selected ? ' is-selected' : ''}`}
                      data-workspace-key={ws.workspaceKey}
                      data-managed="true"
                      data-workspace-kind={ws.kind ?? 'checkout'}
                    >
                      <button
                        type="button"
                        className="paseo-workspace__main"
                        aria-current={selected ? 'true' : undefined}
                        title={tooltip}
                        onClick={() => onSelectWorkspace(ws)}
                      >
                        <Icon size={13} aria-hidden="true" />
                        <span className="paseo-workspace__copy">
                          <span className="paseo-workspace__name">{ws.name}</span>
                          {ws.branch ? (
                            <span className="paseo-workspace__branch" title={ws.branch}>
                              {ws.branch}
                            </span>
                          ) : null}
                        </span>
                        <WorkspaceBadges node={ws} selected={selected} />
                      </button>
                      <IconButton
                        className="paseo-workspace__new"
                        icon={Plus}
                        iconSize={12}
                        label={t('rail.workspace.newSession', { name: ws.name })}
                        onClick={() => onNewSessionForWorkspace(ws)}
                      />
                    </div>
                  );
                })}

                {unmanaged.length > 0 ? (
                  <div className="paseo-unmanaged" data-unmanaged-host={host.id}>
                    <button
                      type="button"
                      className="paseo-unmanaged__toggle"
                      aria-expanded={unmanagedOpen}
                      data-unmanaged-toggle={host.id}
                      onClick={() => onToggleUnmanaged(host.id)}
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
                      <div className="paseo-unmanaged__list" role="group">
                        {unmanaged.map((dir) => {
                          const selected = dir.workspaceKey === selectedWorkspaceKey;
                          const tooltip = dir.cwd ? `${dir.name}\n${dir.cwd}` : dir.name;
                          return (
                            <div
                              key={dir.workspaceKey}
                              className={`paseo-workspace paseo-workspace--unmanaged${
                                selected ? ' is-selected' : ''
                              }`}
                              data-workspace-key={dir.workspaceKey}
                              data-managed="false"
                            >
                              <button
                                type="button"
                                className="paseo-workspace__main"
                                aria-current={selected ? 'true' : undefined}
                                title={tooltip}
                                onClick={() => onSelectWorkspace(dir)}
                              >
                                <FolderOpen size={12} aria-hidden="true" />
                                <span className="paseo-workspace__copy">
                                  <span className="paseo-workspace__name">{dir.name}</span>
                                </span>
                                <WorkspaceBadges node={dir} selected={selected} />
                              </button>
                              {dir.cwd && onManageWorkspace ? (
                                <button
                                  type="button"
                                  className="paseo-workspace__adopt"
                                  title={t('rail.workspace.manageTitle', { name: dir.name })}
                                  aria-label={t('rail.workspace.manageTitle', { name: dir.name })}
                                  onClick={() => onManageWorkspace(dir)}
                                >
                                  {t('rail.workspace.manage')}
                                </button>
                              ) : null}
                            </div>
                          );
                        })}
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
  );
}
