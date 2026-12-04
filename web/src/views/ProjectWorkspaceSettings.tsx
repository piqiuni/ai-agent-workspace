import { useEffect, useState } from 'react';
import { FolderKanban, FolderInput } from 'lucide-react';
import '../i18n/dialogCatalogs';
import {
  api,
  ApiError,
  type Host,
  type LogicalProject,
  type Workspace,
} from '../lib/api';
import { FieldError, Spinner } from '../components/ui';
import { useT } from '../i18n/store';
import '../i18n/settingsCatalogs';
import { AddWorkspaceForm } from './settings/projects/AddWorkspaceForm';
import { MemoryIndexSection } from './settings/projects/MemoryIndexSection';
import { ProjectListSection } from './settings/projects/ProjectListSection';
import {
  draftOf,
  type NewWorkspaceDraft,
  type WorkspaceDraft,
} from './settings/projects/types';
import { UserMemoryIndexSection } from './settings/projects/UserMemoryIndexSection';
import { useWorkspaceMemory } from './settings/projects/useWorkspaceMemory';
import { useUserMemoryIndex } from './settings/projects/useUserMemoryIndex';
import { WorkspaceSettingsCard } from './settings/projects/WorkspaceSettingsCard';

export function ProjectWorkspaceSettings({
  hosts,
  projects,
  onProjectsChange,
  onNewSession,
  onImportProjects,
  revision = 0,
}: {
  hosts: Host[];
  projects: LogicalProject[];
  onProjectsChange: (projects: LogicalProject[]) => void;
  onNewSession?: (projectId: string) => void;
  onImportProjects?: () => void;
  revision?: number;
}) {
  const { t } = useT();
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [drafts, setDrafts] = useState<Record<string, WorkspaceDraft>>({});
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [busyWorkspaceId, setBusyWorkspaceId] = useState<string | null>(null);
  const [verifyingWorkspaceId, setVerifyingWorkspaceId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [newProjectName, setNewProjectName] = useState('');
  const [editingProjectId, setEditingProjectId] = useState<string | null>(null);
  const [projectNameDraft, setProjectNameDraft] = useState('');
  const [deleteProjectId, setDeleteProjectId] = useState<string | null>(null);
  const [deleteWorkspaceId, setDeleteWorkspaceId] = useState<string | null>(null);
  const [newWorkspace, setNewWorkspace] = useState<NewWorkspaceDraft>({
    projectId: '',
    hostId: '',
    cwd: '',
    branch: '',
    kind: 'checkout',
    parentWorkspaceId: '',
  });
  const memory = useWorkspaceMemory(setError);
  const userMemory = useUserMemoryIndex();

  const refresh = async () => {
    setLoading(true);
    setError('');
    try {
      const [projectResult, workspaceResult] = await Promise.all([
        api.logicalProjects(),
        api.workspaces(),
      ]);
      onProjectsChange(projectResult.projects);
      setWorkspaces(workspaceResult.workspaces);
      setDrafts(
        Object.fromEntries(
          workspaceResult.workspaces.map((workspace) => [workspace.id, draftOf(workspace)]),
        ),
      );
      setNewWorkspace((current) => ({
        ...current,
        projectId: current.projectId || projectResult.projects[0]?.id || '',
        hostId: current.hostId || hosts[0]?.id || '',
      }));
    } catch (cause) {
      setError(messageOf(cause, t('settings.projects.error.load')));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void refresh();
  }, []);

  useEffect(() => {
    if (revision > 0) void refresh();
  }, [revision]);

  useEffect(() => {
    const firstHost = hosts[0];
    if (!newWorkspace.hostId && firstHost) {
      setNewWorkspace((current) => ({ ...current, hostId: firstHost.id }));
    }
  }, [hosts, newWorkspace.hostId]);

  const createProject = async () => {
    const name = newProjectName.trim();
    if (!name) return;
    setBusy(true);
    setError('');
    try {
      await api.createProject(name);
      setNewProjectName('');
      await refresh();
    } catch (cause) {
      setError(messageOf(cause, t('settings.projects.error.create')));
    } finally {
      setBusy(false);
    }
  };

  const saveProjectName = async (id: string) => {
    setBusy(true);
    setError('');
    try {
      await api.updateProject(id, projectNameDraft);
      setEditingProjectId(null);
      await refresh();
    } catch (cause) {
      setError(messageOf(cause, t('settings.projects.error.rename')));
    } finally {
      setBusy(false);
    }
  };

  const removeProject = async (id: string) => {
    setBusy(true);
    setError('');
    try {
      await api.deleteProject(id);
      setDeleteProjectId(null);
      await refresh();
    } catch (cause) {
      setError(messageOf(cause, t('settings.projects.error.delete')));
    } finally {
      setBusy(false);
    }
  };

  const saveWorkspace = async (workspace: Workspace) => {
    const draft = drafts[workspace.id];
    if (!draft) return;
    setBusyWorkspaceId(workspace.id);
    setError('');
    try {
      await api.updateWorkspace(workspace.id, {
        projectId: draft.projectId || null,
        branch: draft.branch.trim() || null,
        kind: draft.kind,
        parentWorkspaceId: draft.kind === 'worktree' ? draft.parentWorkspaceId || null : null,
      });
      await refresh();
    } catch (cause) {
      setError(messageOf(cause, t('settings.projects.error.updateWorkspace')));
    } finally {
      setBusyWorkspaceId(null);
    }
  };

  const removeWorkspace = async (id: string) => {
    setBusyWorkspaceId(id);
    setError('');
    try {
      await api.deleteWorkspace(id);
      setDeleteWorkspaceId(null);
      await refresh();
    } catch (cause) {
      setError(messageOf(cause, t('settings.projects.error.removeWorkspace')));
    } finally {
      setBusyWorkspaceId(null);
    }
  };

  const verifyWorkspace = async (workspace: Workspace) => {
    setVerifyingWorkspaceId(workspace.id);
    setError('');
    try {
      const result = await api.verifyWorkspace(workspace.id);
      setWorkspaces((current) =>
        current.map((entry) => (entry.id === workspace.id ? result.workspace : entry)),
      );
      await refresh();
    } catch (cause) {
      const message = messageOf(cause, t('settings.projects.error.verifyPath'));
      // A failed Host report is persisted before the route returns its error.
      await refresh();
      setError(message);
    } finally {
      setVerifyingWorkspaceId(null);
    }
  };

  const createWorkspace = async () => {
    if (!newWorkspace.hostId || !newWorkspace.cwd.trim()) return;
    setBusy(true);
    setError('');
    try {
      await api.createWorkspace({
        projectId: newWorkspace.projectId || null,
        hostId: newWorkspace.hostId,
        cwd: newWorkspace.cwd.trim(),
        branch: newWorkspace.branch.trim() || null,
        kind: newWorkspace.kind,
        parentWorkspaceId:
          newWorkspace.kind === 'worktree' ? newWorkspace.parentWorkspaceId || null : null,
      });
      setNewWorkspace((current) => ({
        ...current,
        cwd: '',
        branch: '',
        parentWorkspaceId: '',
      }));
      await refresh();
    } catch (cause) {
      setError(messageOf(cause, t('settings.projects.error.addWorkspace')));
    } finally {
      setBusy(false);
    }
  };

  const workspaceDraftChange = (id: string, patch: Partial<WorkspaceDraft>) => {
    setDrafts((current) => ({
      ...current,
      [id]: {
        ...(current[id] ?? {
          projectId: '',
          branch: '',
          kind: 'checkout' as const,
          parentWorkspaceId: '',
        }),
        ...patch,
      },
    }));
  };

  return (
    <section className="settings-section">
      <div className="settings-section-head">
        <FolderKanban size={13} aria-hidden="true" />
        <h3 className="settings-section-title">{t('settings.projects.logical')}</h3>
        <span className="settings-section-count">{projects.length}</span>
        {onImportProjects ? (
          <button
            type="button"
            className="button button--small settings-section-action"
            onClick={onImportProjects}
          >
            <FolderInput size={12} aria-hidden="true" />
            {t('settings.projects.importLabel')}
          </button>
        ) : null}
      </div>

      {loading ? (
        <div className="settings-loading">
          <Spinner /> {t('settings.projects.loading')}
        </div>
      ) : (
        <>
          <ProjectListSection
            projects={projects}
            workspaces={workspaces}
            busy={busy}
            editingProjectId={editingProjectId}
            projectNameDraft={projectNameDraft}
            deleteProjectId={deleteProjectId}
            newProjectName={newProjectName}
            onNewSession={onNewSession}
            onStartRename={(project) => {
              setEditingProjectId(project.id);
              setProjectNameDraft(project.name);
              setDeleteProjectId(null);
            }}
            onNameDraftChange={setProjectNameDraft}
            onSaveName={(id) => void saveProjectName(id)}
            onCancelRename={() => setEditingProjectId(null)}
            onRequestDelete={setDeleteProjectId}
            onCancelDelete={() => setDeleteProjectId(null)}
            onDelete={(id) => void removeProject(id)}
            onNewNameChange={setNewProjectName}
            onCreate={() => void createProject()}
          />

          <div className="project-settings-subhead">{t('settings.projects.workspaces')}</div>
          {workspaces.length === 0 ? (
            <div className="settings-loading">{t('settings.projects.noWorkspaces')}</div>
          ) : (
            <div className="workspace-settings-list">
              {workspaces.map((workspace) => (
                <WorkspaceSettingsCard
                  key={workspace.id}
                  workspace={workspace}
                  draft={drafts[workspace.id] ?? draftOf(workspace)}
                  host={hosts.find((entry) => entry.id === workspace.hostId)}
                  projects={projects}
                  workspaces={workspaces}
                  busyWorkspaceId={busyWorkspaceId}
                  verifyingWorkspaceId={verifyingWorkspaceId}
                  deleteWorkspaceId={deleteWorkspaceId}
                  onDraftChange={workspaceDraftChange}
                  onSave={(entry) => void saveWorkspace(entry)}
                  onVerify={(entry) => void verifyWorkspace(entry)}
                  onDeleteRequest={setDeleteWorkspaceId}
                  onDeleteCancel={() => setDeleteWorkspaceId(null)}
                  onDelete={(id) => void removeWorkspace(id)}
                  memory={memory}
                />
              ))}
            </div>
          )}

          <MemoryIndexSection projects={projects} hosts={hosts} />
          <UserMemoryIndexSection memory={userMemory} />
          <AddWorkspaceForm
            newWorkspace={newWorkspace}
            projects={projects}
            hosts={hosts}
            workspaces={workspaces}
            busy={busy}
            onChange={(patch) => setNewWorkspace((current) => ({ ...current, ...patch }))}
            onCreate={() => void createWorkspace()}
          />
        </>
      )}
      <FieldError>{error}</FieldError>
    </section>
  );
}

function messageOf(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}
