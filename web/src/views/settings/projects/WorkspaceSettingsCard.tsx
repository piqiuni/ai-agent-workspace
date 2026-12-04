import { Save, Trash2 } from 'lucide-react';
import type { Host, LogicalProject, Workspace } from '../../../lib/api';
import { IconButton, Spinner } from '../../../components/ui';
import { useT } from '../../../i18n/store';
import '../../../i18n/settingsCatalogs';
import { hostKindName, type WorkspaceDraft } from './types';
import type { WorkspaceMemoryController } from './useWorkspaceMemory';
import { WorkspaceMemoryPanel } from './WorkspaceMemoryPanel';
import { WorkspacePathVerification } from './WorkspacePathVerification';
import { WorkspaceSettingsFields } from './WorkspaceSettingsFields';

export function WorkspaceSettingsCard({
  workspace,
  draft,
  host,
  projects,
  workspaces,
  busyWorkspaceId,
  verifyingWorkspaceId,
  deleteWorkspaceId,
  onDraftChange,
  onSave,
  onVerify,
  onDeleteRequest,
  onDeleteCancel,
  onDelete,
  memory,
}: {
  workspace: Workspace;
  draft: WorkspaceDraft;
  host?: Host;
  projects: LogicalProject[];
  workspaces: Workspace[];
  busyWorkspaceId: string | null;
  verifyingWorkspaceId: string | null;
  deleteWorkspaceId: string | null;
  onDraftChange: (id: string, patch: Partial<WorkspaceDraft>) => void;
  onSave: (workspace: Workspace) => void;
  onVerify: (workspace: Workspace) => void;
  onDeleteRequest: (id: string) => void;
  onDeleteCancel: () => void;
  onDelete: (id: string) => void;
  memory: WorkspaceMemoryController;
}) {
  const { t } = useT();

  return (
    <div className="workspace-settings-item" key={workspace.id}>
      <div className="workspace-settings-path" title={workspace.cwd}>
        <div className="workspace-settings-host">
          <strong>{host?.name ?? 'Host not configured'}</strong>
          {host ? (
            <span className="workspace-settings-host-meta">
              {hostKindName(host.kind)} · {host.status}
            </span>
          ) : null}
        </div>
        <code>{workspace.cwd}</code>
      </div>
      <WorkspaceMemoryPanel
        workspace={workspace}
        mapping={workspace.verification}
        memory={memory}
      />
      <WorkspacePathVerification
        workspace={workspace}
        host={host}
        verifyingWorkspaceId={verifyingWorkspaceId}
        onVerify={onVerify}
      />
      <WorkspaceSettingsFields
        workspace={workspace}
        draft={draft}
        projects={projects}
        workspaces={workspaces}
        onDraftChange={onDraftChange}
      />
      <div className="workspace-settings-actions">
        <button
          type="button"
          className="button button--small"
          disabled={busyWorkspaceId === workspace.id}
          onClick={() => onSave(workspace)}
        >
          {busyWorkspaceId === workspace.id ? <Spinner /> : <Save size={12} aria-hidden="true" />}
          Save
        </button>
        {deleteWorkspaceId === workspace.id ? (
          <>
            <span className="muted">{t('settings.projects.removePath')}</span>
            <button type="button" className="button button--small" onClick={onDeleteCancel}>
              Cancel
            </button>
            <button
              type="button"
              className="button button--small button--danger"
              disabled={busyWorkspaceId === workspace.id}
              onClick={() => onDelete(workspace.id)}
            >
              Remove
            </button>
          </>
        ) : (
          <IconButton
            icon={Trash2}
            label={t('settings.projects.delete', { name: workspace.cwd })}
            variant="danger"
            onClick={() => onDeleteRequest(workspace.id)}
          />
        )}
      </div>
    </div>
  );
}
