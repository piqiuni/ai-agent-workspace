import type { ReactNode } from 'react';
import { ChevronDown, ChevronRight, FolderPlus } from 'lucide-react';
import type { Host } from '../../lib/api';
import type { PaseoHostNode, PaseoWorkspaceNode } from '../../lib/projectGroups';
import type { SessionIndexHostWarning } from '../../lib/sessionIndexWarnings';
import { sortWorkspaceNodesWithPins } from '../../lib/standaloneWorkspaces';
import { isUnmanagedDirHidden } from '../../lib/hiddenUnmanagedPrefs';
import { IconButton } from '../../components/ui';
import { HostStatusDot } from '../../components/HostStatusDot';
import { HostWarningPopover } from '../../components/rail/HostWarningPopover';
import { useT } from '../../i18n/store';

export interface WorkspaceRailByHostListProps {
  hostNodes: readonly PaseoHostNode[];
  filtering: boolean;
  collapsedHosts: ReadonlySet<string>;
  expandedUnmanaged: ReadonlySet<string>;
  hiddenUnmanaged: ReadonlySet<string>;
  hostWarnings: readonly SessionIndexHostWarning[];
  onToggleHost: (hostId: string) => void;
  onToggleUnmanaged: (hostId: string) => void;
  onRestoreHiddenUnmanaged: (hostId: string) => void;
  onRetryHost?: (hostId: string) => void;
  onRetryAllWarnings: () => void;
  onImportProjects: () => void;
  renderCard: (
    ws: PaseoWorkspaceNode,
    unmanaged: boolean,
    host?: Host,
    showHostBadge?: boolean,
  ) => ReactNode;
  renderOrphanTaskGroups: (hostId: string) => ReactNode;
}

export function WorkspaceRailByHostList({
  hostNodes,
  filtering,
  collapsedHosts,
  expandedUnmanaged,
  hiddenUnmanaged,
  hostWarnings,
  onToggleHost,
  onToggleUnmanaged,
  onRestoreHiddenUnmanaged,
  onRetryHost,
  onRetryAllWarnings,
  onImportProjects,
  renderCard,
  renderOrphanTaskGroups,
}: WorkspaceRailByHostListProps) {
  const { t } = useT();
  const unmanagedHint = t('rail.host.unmanagedHint');

  return (
    <div className="ws-rail-hosts" data-sidebar-grouping="by-host">
      {hostNodes.map((hostNode) => {
        const { host, workspaces: managed, unmanaged } = hostNode;
        const collapsed = !filtering && collapsedHosts.has(host.id);
        const unmanagedOpen = filtering || expandedUnmanaged.has(host.id);
        const hostWarning = hostWarnings.find((entry) => entry.hostId === host.id);
        const activeManaged = sortWorkspaceNodesWithPins(
          managed.filter((ws) => ws.archived !== true),
        );
        const visibleUnmanaged = unmanaged.filter(
          (dir) => !isUnmanagedDirHidden(hiddenUnmanaged, host.id, dir.cwd),
        );
        const hiddenHostUnmanagedCount = unmanaged.length - visibleUnmanaged.length;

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
                onClick={() => onToggleHost(host.id)}
              >
                {collapsed ? (
                  <ChevronRight size={12} aria-hidden="true" />
                ) : (
                  <ChevronDown size={12} aria-hidden="true" />
                )}
                <HostStatusDot status={host.status} hostName={host.name} />
                <span className="ws-rail-host__name">{host.name}</span>
              </button>
              {hostWarning ? (
                <HostWarningPopover
                  warning={hostWarning}
                  onRetryHost={onRetryHost}
                  onRetryAll={onRetryAllWarnings}
                  placement="right"
                />
              ) : null}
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
                {activeManaged.length === 0 &&
                visibleUnmanaged.length === 0 &&
                hiddenHostUnmanagedCount === 0 ? (
                  <div className="paseo-host__empty">{t('rail.host.noWorkspaces')}</div>
                ) : null}

                {activeManaged.map((ws) => renderCard(ws, false, host, false))}

                {renderOrphanTaskGroups(host.id)}

                {visibleUnmanaged.length > 0 || hiddenHostUnmanagedCount > 0 ? (
                  <div className="ws-rail-unmanaged" data-ws-unmanaged-host={host.id}>
                    {visibleUnmanaged.length > 0 ? (
                      <>
                        <button
                          type="button"
                          className="ws-rail-unmanaged__toggle"
                          aria-expanded={unmanagedOpen}
                          title={unmanagedHint}
                          onClick={() => onToggleUnmanaged(host.id)}
                        >
                          {unmanagedOpen ? (
                            <ChevronDown size={11} aria-hidden="true" />
                          ) : (
                            <ChevronRight size={11} aria-hidden="true" />
                          )}
                          <span>
                            {t('rail.host.unmanaged', { count: visibleUnmanaged.length })}
                          </span>
                        </button>

                        {unmanagedOpen ? (
                          <div className="ws-rail-unmanaged__list">
                            <div className="paseo-unmanaged__hint">{unmanagedHint}</div>
                            {visibleUnmanaged.map((dir) => renderCard(dir, true, host, false))}
                            {hiddenHostUnmanagedCount > 0 ? (
                              <button
                                type="button"
                                className="paseo-unmanaged__restore"
                                data-unmanaged-restore={host.id}
                                onClick={() => onRestoreHiddenUnmanaged(host.id)}
                              >
                                {t('rail.host.unmanagedRestoreHidden', {
                                  count: hiddenHostUnmanagedCount,
                                })}
                              </button>
                            ) : null}
                          </div>
                        ) : null}
                      </>
                    ) : (
                      <button
                        type="button"
                        className="paseo-unmanaged__restore"
                        data-unmanaged-restore={host.id}
                        onClick={() => onRestoreHiddenUnmanaged(host.id)}
                      >
                        {t('rail.host.unmanagedRestoreHidden', {
                          count: hiddenHostUnmanagedCount,
                        })}
                      </button>
                    )}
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
