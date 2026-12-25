import type { ReactNode } from 'react';
import { FolderPlus, Pin, Plus, Archive } from 'lucide-react';
import type { PaseoWorkspaceNode } from '../../lib/projectGroups';
import { IconButton } from '../ui';
import { useT } from '../../i18n/store';

export interface NoProjectWorkspaceGroupProps {
  hostId: string;
  items: readonly PaseoWorkspaceNode[];
  selectedWorkspaceKey: string | null;
  className?: string;
  renderItem?: (node: PaseoWorkspaceNode) => ReactNode;
  onSelectWorkspace: (node: PaseoWorkspaceNode) => void;
  onNewSessionForWorkspace?: (node: PaseoWorkspaceNode) => void;
  onCreateStandalone?: (hostId: string) => void;
  onTogglePin?: (node: PaseoWorkspaceNode, pinned: boolean) => void;
  onRequestArchive?: (node: PaseoWorkspaceNode) => void;
}

/**
 * Renders standalone workspaces (`projectId = null`) cleanly grouped under
 * "No project" / "无项目" without requiring a repo or logical project first.
 */
export function NoProjectWorkspaceGroup({
  hostId,
  items,
  selectedWorkspaceKey,
  className = 'paseo-no-project',
  renderItem,
  onSelectWorkspace,
  onNewSessionForWorkspace,
  onCreateStandalone,
  onTogglePin,
  onRequestArchive,
}: NoProjectWorkspaceGroupProps) {
  const { t } = useT();
  if (items.length === 0 && !onCreateStandalone) return null;

  return (
    <div
      className={className}
      data-no-project-group={hostId}
      role="group"
      aria-label={t('workspace.noProject.groupLabel')}
    >
      <div className={`${className}__head`}>
        <span className={`${className}__label`}>
          <FolderPlus size={12} aria-hidden="true" />
          <span>{t('workspace.noProject.groupLabel')}</span>
        </span>
        {onCreateStandalone ? (
          <IconButton
            icon={Plus}
            iconSize={12}
            label={t('workspace.noProject.create')}
            data-no-project-create={hostId}
            onClick={() => onCreateStandalone(hostId)}
          />
        ) : null}
      </div>

      {items.length === 0 ? (
        <div className="paseo-host__empty">{t('workspace.noProject.empty')}</div>
      ) : renderItem ? (
        items.map((ws) => renderItem(ws))
      ) : (
        items.map((ws) => {
          const selected = ws.workspaceKey === selectedWorkspaceKey;
          const isPinned = ws.pinned === true;
          return (
            <div
              key={ws.workspaceKey}
              className={`paseo-workspace${selected ? ' is-selected' : ''}`}
              data-workspace-key={ws.workspaceKey}
              data-standalone="true"
              data-pinned={isPinned ? 'true' : 'false'}
              data-host-id={ws.hostId}
            >
              <button
                type="button"
                className="paseo-workspace__main"
                aria-current={selected ? 'true' : undefined}
                title={ws.cwd ? `${ws.name}\n${ws.cwd}` : ws.name}
                onClick={() => onSelectWorkspace(ws)}
              >
                {isPinned ? (
                  <span className="ws-pin-badge" title={t('workspace.noProject.pinnedBadge')}>
                    <Pin size={11} aria-hidden="true" />
                  </span>
                ) : null}
                <span className="paseo-workspace__copy">
                  <span className="paseo-workspace__name">{ws.name}</span>
                </span>
              </button>
              {ws.workspaceId && onTogglePin ? (
                <IconButton
                  icon={Pin}
                  iconSize={11}
                  label={isPinned ? t('workspace.noProject.unpin') : t('workspace.noProject.pin')}
                  data-workspace-pin={ws.workspaceId}
                  onClick={() => onTogglePin(ws, !isPinned)}
                />
              ) : null}
              {ws.workspaceId && onRequestArchive ? (
                <IconButton
                  icon={Archive}
                  iconSize={11}
                  label={t('workspace.noProject.archive')}
                  data-workspace-archive={ws.workspaceId}
                  onClick={() => onRequestArchive(ws)}
                />
              ) : null}
              {onNewSessionForWorkspace ? (
                <IconButton
                  className="paseo-workspace__new"
                  icon={Plus}
                  iconSize={12}
                  label={t('rail.workspace.newSession', { name: ws.name })}
                  onClick={() => onNewSessionForWorkspace(ws)}
                />
              ) : null}
            </div>
          );
        })
      )}
    </div>
  );
}
