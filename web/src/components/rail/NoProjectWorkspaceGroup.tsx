import { useState, type ReactNode } from 'react';
import { Archive, ChevronDown, ChevronRight, Pin, Plus } from 'lucide-react';
import type { PaseoWorkspaceNode } from '../../lib/projectGroups';
import { IconButton } from '../ui';
import { useT } from '../../i18n/store';

export interface NoProjectWorkspaceGroupProps {
  hostId: string;
  items: readonly PaseoWorkspaceNode[];
  selectedWorkspaceKey: string | null;
  className?: string;
  label?: string;
  collapsible?: boolean;
  expanded?: boolean;
  defaultExpanded?: boolean;
  onToggleExpanded?: () => void;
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
  label,
  collapsible = true,
  expanded,
  defaultExpanded = true,
  onToggleExpanded,
  renderItem,
  onSelectWorkspace,
  onNewSessionForWorkspace,
  onCreateStandalone,
  onTogglePin,
  onRequestArchive,
}: NoProjectWorkspaceGroupProps) {
  const { t } = useT();
  const [internalExpanded, setInternalExpanded] = useState(defaultExpanded);
  if (items.length === 0 && !onCreateStandalone) return null;

  const groupLabel = label ?? t('workspace.noProject.groupLabel');
  const isExpanded = !collapsible ? true : expanded ?? internalExpanded;
  const handleToggle = () => {
    if (onToggleExpanded) onToggleExpanded();
    else setInternalExpanded((current) => !current);
  };

  return (
    <div
      className={className}
      data-no-project-group={hostId}
      role="group"
      aria-label={groupLabel}
    >
      <div className={`${className}__head`}>
        {collapsible ? (
          <button
            type="button"
            className={`${className}__toggle`}
            aria-expanded={isExpanded}
            aria-label={
              isExpanded
                ? t('rail.noProject.collapse')
                : t('rail.noProject.expand')
            }
            data-no-project-toggle={hostId}
            onClick={handleToggle}
          >
            {isExpanded ? (
              <ChevronDown size={11} aria-hidden="true" />
            ) : (
              <ChevronRight size={11} aria-hidden="true" />
            )}
            <span>{groupLabel}</span>
          </button>
        ) : (
          <span className={`${className}__label`}>
            <span>{groupLabel}</span>
          </span>
        )}
        {onCreateStandalone ? (
          <IconButton
            className={`${className}__create`}
            icon={Plus}
            iconSize={12}
            label={t('workspace.noProject.create')}
            data-no-project-create={hostId}
            onClick={() => onCreateStandalone(hostId)}
          />
        ) : null}
      </div>

      {!isExpanded ? null : items.length === 0 ? (
        <div className="paseo-host__empty">{t('workspace.noProject.empty')}</div>
      ) : (
        <div className={`${className}__list`}>
          {renderItem
            ? items.map((ws) => renderItem(ws))
            : items.map((ws) => {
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
                        <span
                          className="ws-pin-badge"
                          title={t('workspace.noProject.pinnedBadge')}
                        >
                          <Pin size={11} aria-hidden="true" />
                        </span>
                      ) : null}
                      <span className="paseo-workspace__copy">
                        <span className="paseo-workspace__name">{ws.name}</span>
                      </span>
                    </button>
                    <span className="paseo-workspace__actions">
                      {ws.workspaceId && onTogglePin ? (
                        <IconButton
                          className="paseo-workspace__action"
                          icon={Pin}
                          iconSize={11}
                          label={
                            isPinned
                              ? t('workspace.noProject.unpin')
                              : t('workspace.noProject.pin')
                          }
                          data-workspace-pin={ws.workspaceId}
                          onClick={() => onTogglePin(ws, !isPinned)}
                        />
                      ) : null}
                      {ws.workspaceId && onRequestArchive ? (
                        <IconButton
                          className="paseo-workspace__action"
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
                    </span>
                  </div>
                );
              })}
        </div>
      )}
    </div>
  );
}
