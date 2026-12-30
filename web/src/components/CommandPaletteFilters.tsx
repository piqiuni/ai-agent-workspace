import type { Host, LogicalProject, ProviderId } from '../lib/api';
import type { ArchiveFilterMode } from '../lib/sessionSearch';
import { useT } from '../i18n/store';

export interface CommandPaletteFiltersProps {
  hosts: readonly Host[];
  logicalProjects: readonly LogicalProject[];
  paletteHost: string;
  paletteProject: string;
  paletteArchive: ArchiveFilterMode;
  paletteProvider: ProviderId | 'all';
  onHostChange: (value: string) => void;
  onProjectChange: (value: string) => void;
  onArchiveChange: (value: ArchiveFilterMode) => void;
  onProviderChange: (value: ProviderId | 'all') => void;
}

export function CommandPaletteFilters({
  hosts,
  logicalProjects,
  paletteHost,
  paletteProject,
  paletteArchive,
  paletteProvider,
  onHostChange,
  onProjectChange,
  onArchiveChange,
  onProviderChange,
}: CommandPaletteFiltersProps) {
  const { t } = useT();
  return (
    <div className="cmd-palette__filters" data-testid="cmd-palette-filters">
      <select
        value={paletteHost}
        aria-label={t('palette.filter.host')}
        onChange={(event) => onHostChange(event.target.value)}
      >
        <option value="all">{t('rail.filter.allHosts')}</option>
        {hosts.map((host) => (
          <option key={host.id} value={host.id}>
            {host.name}
          </option>
        ))}
      </select>
      <select
        value={paletteProject}
        aria-label={t('palette.filter.project')}
        onChange={(event) => onProjectChange(event.target.value)}
      >
        <option value="all">{t('rail.filter.allProjects')}</option>
        {logicalProjects.map((project) => (
          <option key={project.id} value={project.id}>
            {project.name}
          </option>
        ))}
      </select>
      <select
        value={paletteArchive}
        aria-label={t('palette.filter.archive')}
        onChange={(event) => onArchiveChange(event.target.value as ArchiveFilterMode)}
      >
        <option value="active">{t('rail.filter.archiveActive')}</option>
        <option value="archived">{t('rail.filter.archiveArchived')}</option>
        <option value="all">{t('rail.filter.archiveAll')}</option>
      </select>
      <select
        value={paletteProvider}
        aria-label={t('palette.filter.provider')}
        onChange={(event) => onProviderChange(event.target.value as ProviderId | 'all')}
      >
        <option value="all">{t('rail.filter.allProviders')}</option>
        <option value="codex">{t('rail.filter.providerCodex')}</option>
        <option value="agy">{t('rail.filter.providerAgy')}</option>
        <option value="claude-code">{t('rail.filter.providerClaude')}</option>
      </select>
    </div>
  );
}
