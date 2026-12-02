import { Folder, FolderInput, MessageSquare } from 'lucide-react';
import { IconButton } from './ui';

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
  return (
    <div className="rail-mode-tabs" role="tablist" aria-label="Rail workspace mode">
      <button
        type="button"
        role="tab"
        aria-selected={mode === 'projects'}
        className={`rail-mode-tab${mode === 'projects' ? ' rail-mode-tab--active' : ''}`}
        onClick={() => onMode('projects')}
      >
        <Folder size={12} aria-hidden="true" />
        <span>Projects</span>
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={mode === 'sessions'}
        className={`rail-mode-tab${mode === 'sessions' ? ' rail-mode-tab--active' : ''}`}
        onClick={() => onMode('sessions')}
      >
        <MessageSquare size={12} aria-hidden="true" />
        <span>Sessions</span>
      </button>
      {unimportedCount > 0 ? (
        <button
          type="button"
          className="rail-mode-count"
          title={`${unimportedCount} session${unimportedCount === 1 ? '' : 's'} outside imported projects`}
          aria-label={`Show ${unimportedCount} unimported sessions`}
          onClick={() => onMode('sessions')}
        >
          {unimportedCount}
          <span aria-hidden="true">unimported</span>
        </button>
      ) : null}
      <IconButton
        className="rail-mode-import"
        icon={FolderInput}
        label="Import projects"
        onClick={onImportProjects}
      />
    </div>
  );
}
