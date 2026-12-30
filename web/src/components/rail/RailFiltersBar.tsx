import type { Host, LogicalProject, ProviderId, SessionStatus } from '../../lib/api';
import type { ArchiveFilterMode } from '../../lib/sessionSearch';
import { useT } from '../../i18n/store';

export interface RailFiltersBarProps {
  filtersOpen: boolean;
  filterCount: number;
  hosts: readonly Host[];
  logicalProjects: readonly LogicalProject[];
  hostFilter: string;
  providerFilter: ProviderId | 'all';
  statusFilter: SessionStatus | 'all';
  projectFilter: string;
  archiveFilter: ArchiveFilterMode;
  railViewMode: 'tree' | 'recent';
  onCloseFilters: () => void;
  onHostFilter: (value: string) => void;
  onProviderFilter: (value: ProviderId | 'all') => void;
  onStatusFilter: (value: SessionStatus | 'all') => void;
  onProjectFilter: (value: string) => void;
  onArchiveFilter: (value: ArchiveFilterMode) => void;
  onSwitchViewMode: (mode: 'tree' | 'recent') => void;
}

export function RailFiltersBar({
  filtersOpen,
  filterCount,
  hosts,
  logicalProjects,
  hostFilter,
  providerFilter,
  statusFilter,
  projectFilter,
  archiveFilter,
  railViewMode,
  onCloseFilters,
  onHostFilter,
  onProviderFilter,
  onStatusFilter,
  onProjectFilter,
  onArchiveFilter,
  onSwitchViewMode,
}: RailFiltersBarProps) {
  const { t } = useT();
  return (
    <>
      {filtersOpen ? (
        <div
          className="rail-filters"
          id="rail-session-filters"
          aria-label={t('common.label.sessionFilterOptions')}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              onCloseFilters();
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
            value={hostFilter}
            aria-label={t('rail.filter.hostLabel')}
            data-testid="rail-host-filter"
            onChange={(event) => onHostFilter(event.target.value)}
          >
            <option value="all">{t('rail.filter.allHosts')}</option>
            {hosts.map((host) => (
              <option value={host.id} key={host.id}>
                {host.name}
              </option>
            ))}
          </select>
          <select
            value={projectFilter}
            aria-label={t('common.label.projectFilter')}
            data-testid="rail-project-filter"
            onChange={(event) => onProjectFilter(event.target.value)}
          >
            <option value="all">{t('rail.filter.allProjects')}</option>
            {logicalProjects.map((project) => (
              <option value={project.id} key={project.id}>
                {project.name}
              </option>
            ))}
          </select>
          <select
            value={archiveFilter}
            aria-label={t('rail.filter.archivedSessions')}
            data-testid="rail-archive-filter"
            onChange={(event) => onArchiveFilter(event.target.value as ArchiveFilterMode)}
          >
            <option value="active">{t('rail.filter.archiveActive')}</option>
            <option value="archived">{t('rail.filter.archiveArchived')}</option>
            <option value="all">{t('rail.filter.archiveAll')}</option>
          </select>
          {filterCount > 0 ? (
            <button
              type="button"
              className="rail-filter-clear"
              onClick={() => {
                onHostFilter('all');
                onProviderFilter('all');
                onStatusFilter('all');
                onProjectFilter('all');
                onArchiveFilter('active');
              }}
            >
              {t('rail.filter.clearAll')}
            </button>
          ) : null}
        </div>
      ) : null}

      <div className="rail-view-tabs" role="tablist" aria-label={t('rail.view.label')}>
        <button
          type="button"
          role="tab"
          aria-selected={railViewMode === 'tree'}
          data-testid="rail-tab-tree"
          className={`rail-view-tab${railViewMode === 'tree' ? ' is-active' : ''}`}
          onClick={() => onSwitchViewMode('tree')}
        >
          {t('rail.view.tree')}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={railViewMode === 'recent'}
          data-testid="rail-tab-recent"
          className={`rail-view-tab${railViewMode === 'recent' ? ' is-active' : ''}`}
          onClick={() => onSwitchViewMode('recent')}
        >
          {t('rail.view.recent')}
        </button>
      </div>
    </>
  );
}
