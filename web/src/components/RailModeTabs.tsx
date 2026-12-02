import { Folder, FolderInput, MessageSquare } from 'lucide-react';
import { IconButton } from './ui';
import { useT } from '../i18n/store';

export type RailMode = 'projects' | 'sessions';

export function RailModeTabs({
  mode,
  unimportedCount,
  onMode,
  onImportProjects,
}: {
  mode: RailMode;
  unimportedCount: number;
  onMode: (mode: RailMode) => void;
  onImportProjects: () => void;
}) {
  const { t } = useT();
  return (
    <div className="rail-mode-tabs" role="tablist" aria-label={t('common.label.railWorkspaceMode')}>
      <button
        type="button"
        role="tab"
        aria-selected={mode === 'projects'}
        className={`rail-mode-tab${mode === 'projects' ? ' rail-mode-tab--active' : ''}`}
        onClick={() => onMode('projects')}
      >
        <Folder size={12} aria-hidden="true" />
        <span>{t('rail.mode.projects')}</span>
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={mode === 'sessions'}
        className={`rail-mode-tab${mode === 'sessions' ? ' rail-mode-tab--active' : ''}`}
        onClick={() => onMode('sessions')}
      >
        <MessageSquare size={12} aria-hidden="true" />
        <span>{t('rail.mode.sessions')}</span>
      </button>
      {unimportedCount > 0 ? (
        <button
          type="button"
          className="rail-mode-count"
          title={t('rail.mode.unimportedTitle', { count: unimportedCount })}
          aria-label={t('rail.mode.unimportedAria', { count: unimportedCount })}
          onClick={() => onMode('sessions')}
        >
          {unimportedCount}
          <span aria-hidden="true">{t('rail.mode.unimported')}</span>
        </button>
      ) : null}
      <IconButton
        className="rail-mode-import"
        icon={FolderInput}
        label={t('rail.mode.importProjects')}
        onClick={onImportProjects}
      />
    </div>
  );
}
