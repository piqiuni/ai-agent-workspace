import * as React from 'react';
import { useState } from 'react';
import { FolderOpen, Plus } from 'lucide-react';
import type { Host, LogicalProject, Workspace, WorkspaceKind } from '../../../lib/api';
import { Spinner } from '../../../components/ui';
import { useT } from '../../../i18n/store';
import '../../../i18n/settingsCatalogs';
import { RemoteFolderBrowser } from './RemoteFolderBrowser';
import type { NewWorkspaceDraft } from './types';

export function AddWorkspaceForm({
  newWorkspace,
  projects,
  hosts,
  workspaces,
  busy,
  onChange,
  onCreate,
}: {
  newWorkspace: NewWorkspaceDraft;
  projects: LogicalProject[];
  hosts: Host[];
  workspaces: Workspace[];
  busy: boolean;
  onChange: (patch: Partial<NewWorkspaceDraft>) => void;
  onCreate: () => void;
}) {
  const { t } = useT();
  const [browsing, setBrowsing] = useState(false);
  const parentOptions = workspaces.filter((workspace) => workspace.hostId === newWorkspace.hostId);

  return (
    <>
      <div className="project-settings-subhead">{t('settings.projects.addWorkspace')}</div>
      {hosts.length === 0 ? (
        <div className="settings-loading">{t('settings.projects.addHostFirst')}</div>
      ) : (
        <>
          <div className="workspace-settings-form">
            <label className="field">
              <span className="field-label">{t('settings.projects.project')}</span>
              <select
                value={newWorkspace.projectId}
                aria-label={t('settings.projects.workspaceProject')}
                onChange={(event) => onChange({ projectId: event.target.value })}
              >
                <option value="">{t('settings.projects.unassigned')}</option>
                {projects.map((project) => (
                  <option value={project.id} key={project.id}>{project.name}</option>
                ))}
              </select>
            </label>
            <label className="field">
              <span className="field-label">{t('settings.projects.workspaceHost')}</span>
              <select
                value={newWorkspace.hostId}
                aria-label={t('settings.projects.workspaceHost')}
                onChange={(event) =>
                  onChange({ hostId: event.target.value, parentWorkspaceId: '' })
                }
              >
                {hosts.map((host) => (
                  <option value={host.id} key={host.id}>{host.name}</option>
                ))}
              </select>
            </label>
            <label className="field workspace-settings-full">
              <span className="field-label">{t('settings.projects.absolutePath')}</span>
              <div className="workspace-path-input-row">
                <input
                  value={newWorkspace.cwd}
                  placeholder="C:\Projects\repo or /home/user/repo"
                  aria-label={t('settings.projects.workspacePath')}
                  maxLength={2048}
                  onChange={(event) => onChange({ cwd: event.target.value })}
                />
                <button
                  type="button"
                  className="button button--small button--ghost"
                  data-testid="workspace-browse-folder-btn"
                  disabled={!newWorkspace.hostId}
                  onClick={() => setBrowsing((cur) => !cur)}
                >
                  <FolderOpen size={12} aria-hidden="true" />
                  <span>{t('settings.projects.browseFolder')}</span>
                </button>
              </div>
            </label>
            {browsing && newWorkspace.hostId ? (
              <RemoteFolderBrowser
                hostId={newWorkspace.hostId}
                initialPath={newWorkspace.cwd}
                onSelect={(selectedPath) => {
                  onChange({ cwd: selectedPath });
                  setBrowsing(false);
                }}
                onClose={() => setBrowsing(false)}
              />
            ) : null}
            <label className="field">
              <span className="field-label">{t('settings.projects.branch')}</span>
              <input
                value={newWorkspace.branch}
                aria-label={t('settings.projects.workspaceBranch')}
                maxLength={255}
                onChange={(event) => onChange({ branch: event.target.value })}
              />
            </label>
            <label className="field">
              <span className="field-label">{t('settings.projects.kind')}</span>
              <select
                value={newWorkspace.kind}
                aria-label={t('settings.projects.workspaceKind')}
                onChange={(event) => {
                  const kind = event.target.value as WorkspaceKind;
                  onChange({
                    kind,
                    parentWorkspaceId: kind === 'worktree' ? newWorkspace.parentWorkspaceId : '',
                  });
                }}
              >
                <option value="checkout">{t('settings.projects.checkout')}</option>
                <option value="worktree">{t('settings.projects.worktree')}</option>
              </select>
            </label>
            {newWorkspace.kind === 'worktree' ? (
              <label className="field workspace-settings-full">
                <span className="field-label">{t('settings.projects.parentWorkspace')}</span>
                <select
                  value={newWorkspace.parentWorkspaceId}
                  aria-label={t('settings.projects.workspaceParent')}
                  onChange={(event) => onChange({ parentWorkspaceId: event.target.value })}
                >
                  <option value="">{t('settings.projects.noParent')}</option>
                  {parentOptions.map((parent) => (
                    <option value={parent.id} key={parent.id}>{parent.cwd}</option>
                  ))}
                </select>
              </label>
            ) : null}
          </div>
          <button
            type="button"
            className="button button--small workspace-settings-add"
            disabled={busy || !newWorkspace.hostId || !newWorkspace.cwd.trim()}
            onClick={onCreate}
          >
            {busy ? <Spinner /> : <Plus size={12} aria-hidden="true" />}
            Add workspace
          </button>
        </>
      )}
    </>
  );
}
