import { Pencil, Plus, Save, Trash2, X } from 'lucide-react';
import type { LogicalProject, Workspace } from '../../../lib/api';
import { IconButton } from '../../../components/ui';
import { useT } from '../../../i18n/store';
import '../../../i18n/dialogCatalogs';
import '../../../i18n/settingsCatalogs';

export function ProjectListSection({
  projects,
  workspaces,
  busy,
  editingProjectId,
  projectNameDraft,
  deleteProjectId,
  newProjectName,
  onNewSession,
  onStartRename,
  onNameDraftChange,
  onSaveName,
  onCancelRename,
  onRequestDelete,
  onCancelDelete,
  onDelete,
  onNewNameChange,
  onCreate,
}: {
  projects: LogicalProject[];
  workspaces: Workspace[];
  busy: boolean;
  editingProjectId: string | null;
  projectNameDraft: string;
  deleteProjectId: string | null;
  newProjectName: string;
  onNewSession?: (projectId: string) => void;
  onStartRename: (project: LogicalProject) => void;
  onNameDraftChange: (value: string) => void;
  onSaveName: (projectId: string) => void;
  onCancelRename: () => void;
  onRequestDelete: (projectId: string) => void;
  onCancelDelete: () => void;
  onDelete: (projectId: string) => void;
  onNewNameChange: (value: string) => void;
  onCreate: () => void;
}) {
  const { t } = useT();
  return (
    <>
      {projects.length === 0 ? (
        <div className="settings-loading">{t('settings.projects.empty')}</div>
      ) : (
        <div className="project-settings-list">
          {projects.map((project) => {
            const workspaceCount = workspaces.filter(
              (workspace) => workspace.projectId === project.id,
            ).length;
            return (
              <div className="project-settings-item" key={project.id}>
                {editingProjectId === project.id ? (
                  <div className="project-settings-name-form">
                    <input
                      value={projectNameDraft}
                      aria-label={t('dialog.projectImport.projectName')}
                      maxLength={100}
                      onChange={(event) => onNameDraftChange(event.target.value)}
                    />
                    <IconButton
                      icon={Save}
                      label={t('common.action.save')}
                      disabled={busy || !projectNameDraft.trim()}
                      onClick={() => onSaveName(project.id)}
                    />
                    <IconButton
                      icon={X}
                      label={t('common.action.cancel')}
                      onClick={onCancelRename}
                    />
                  </div>
                ) : (
                  <>
                    <div className="project-settings-copy">
                      <span className="project-settings-name">{project.name}</span>
                      <span className="project-settings-meta">
                        {t('settings.projects.workspaceCount', { count: workspaceCount })}
                      </span>
                    </div>
                    {onNewSession && workspaceCount > 0 ? (
                      <IconButton
                        icon={Plus}
                        label={t('settings.projects.newTask', { name: project.name })}
                        onClick={() => onNewSession(project.id)}
                      />
                    ) : null}
                    <IconButton
                      icon={Pencil}
                      label={t('settings.projects.rename', { name: project.name })}
                      onClick={() => onStartRename(project)}
                    />
                    <IconButton
                      icon={Trash2}
                      label={t('settings.projects.delete', { name: project.name })}
                      variant="danger"
                      onClick={() => onRequestDelete(project.id)}
                    />
                  </>
                )}
                {deleteProjectId === project.id ? (
                  <div className="project-settings-confirm">
                    <span>{t('settings.projects.deleteConfirm')}</span>
                    <button type="button" className="button button--small" onClick={onCancelDelete}>
                      {t('common.action.cancel')}
                    </button>
                    <button
                      type="button"
                      className="button button--small button--danger"
                      disabled={busy}
                      onClick={() => onDelete(project.id)}
                    >
                      {t('common.action.delete')}
                    </button>
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      )}

      <div className="project-settings-create">
        <input
          value={newProjectName}
          placeholder={t('settings.projects.newName')}
          aria-label={t('settings.projects.newName')}
          maxLength={100}
          onChange={(event) => onNewNameChange(event.target.value)}
        />
        <button
          type="button"
          className="button button--small"
          disabled={busy || !newProjectName.trim()}
          onClick={onCreate}
        >
          <Plus size={12} aria-hidden="true" />
          {t('settings.projects.add')}
        </button>
      </div>
    </>
  );
}
