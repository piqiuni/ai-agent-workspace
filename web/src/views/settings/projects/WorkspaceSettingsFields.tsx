import type { LogicalProject, Workspace, WorkspaceKind } from '../../../lib/api';
import { useT } from '../../../i18n/store';
import '../../../i18n/settingsCatalogs';
import type { WorkspaceDraft } from './types';

export function WorkspaceSettingsFields({
  workspace,
  draft,
  projects,
  workspaces,
  onDraftChange,
}: {
  workspace: Workspace;
  draft: WorkspaceDraft;
  projects: LogicalProject[];
  workspaces: Workspace[];
  onDraftChange: (id: string, patch: Partial<WorkspaceDraft>) => void;
}) {
  const { t } = useT();
  const parentOptions = workspaces.filter(
    (entry) => entry.hostId === workspace.hostId && entry.id !== workspace.id,
  );

  return (
    <div className="workspace-settings-fields">
      <label className="field">
        <span className="field-label">{t('settings.projects.project')}</span>
        <select
          value={draft.projectId}
          aria-label={t('settings.projects.workspaceProject')}
          onChange={(event) => onDraftChange(workspace.id, { projectId: event.target.value })}
        >
          <option value="">{t('settings.projects.unassigned')}</option>
          {projects.map((project) => (
            <option value={project.id} key={project.id}>{project.name}</option>
          ))}
        </select>
      </label>
      <label className="field">
        <span className="field-label">{t('settings.projects.branch')}</span>
        <input
          value={draft.branch}
          aria-label={t('settings.projects.workspaceBranch')}
          maxLength={255}
          onChange={(event) => onDraftChange(workspace.id, { branch: event.target.value })}
        />
      </label>
      <label className="field">
        <span className="field-label">{t('settings.projects.kind')}</span>
        <select
          value={draft.kind}
          aria-label={t('settings.projects.workspaceKind')}
          onChange={(event) => {
            const kind = event.target.value as WorkspaceKind;
            onDraftChange(workspace.id, {
              kind,
              parentWorkspaceId: kind === 'worktree' ? draft.parentWorkspaceId : '',
            });
          }}
        >
          <option value="checkout">{t('settings.projects.checkout')}</option>
          <option value="worktree">{t('settings.projects.worktree')}</option>
        </select>
      </label>
      {draft.kind === 'worktree' ? (
        <label className="field">
          <span className="field-label">{t('settings.projects.parentWorkspace')}</span>
          <select
            value={draft.parentWorkspaceId}
            aria-label={t('settings.projects.workspaceParent')}
            onChange={(event) =>
              onDraftChange(workspace.id, { parentWorkspaceId: event.target.value })
            }
          >
            <option value="">{t('settings.projects.noParent')}</option>
            {parentOptions.map((parent) => (
              <option value={parent.id} key={parent.id}>{parent.cwd}</option>
            ))}
          </select>
        </label>
      ) : null}
    </div>
  );
}
