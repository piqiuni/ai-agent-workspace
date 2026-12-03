import { useEffect, useState } from 'react';
import '../i18n/dialogCatalogs';
import {
  Archive,
  Check,
  FileDiff,
  FolderKanban,
  FolderInput,
  History,
  Pencil,
  Plus,
  RotateCcw,
  Save,
  Search,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import {
  api,
  ApiError,
  type Host,
  type LogicalProject,
  type Workspace,
  type WorkspaceKind,
  type MemoryApplyReceipt,
  type MemoryDiffIntent,
  type MemoryEntryStaleApplyReceipt,
  type MemoryEntryStaleIntent,
  type MemoryIndexResponse,
  type MemoryScopeResponse,
  type UserMemoryIndexApplyReceipt,
  type UserMemoryIndexDiffIntent,
  type UserMemoryIndexHistoryResponse,
  type UserMemoryIndexRollbackReceipt,
  type UserMemoryIndexResponse,
} from '../lib/api';
import { formatBytes, formatRelative } from '../lib/format';
import {
  describeWorkspaceLocalRoot,
  describeWorkspaceVerification,
} from '../lib/workspaceVerification';
import { FieldError, IconButton, Spinner } from '../components/ui';
import { useT } from '../i18n/store';
import '../i18n/settingsCatalogs';

interface WorkspaceDraft {
  projectId: string;
  branch: string;
  kind: WorkspaceKind;
  parentWorkspaceId: string;
}

interface NewWorkspaceDraft {
  projectId: string;
  hostId: string;
  cwd: string;
  branch: string;
  kind: WorkspaceKind;
  parentWorkspaceId: string;
}

interface MemoryEditState {
  content: string;
  preview: MemoryDiffIntent | null;
  receipt: MemoryApplyReceipt | null;
  confirming: boolean;
  busy: boolean;
  error: string;
}

interface MemoryEntryStaleEditState {
  entryId: string;
  line: number;
  reason: string;
  preview: MemoryEntryStaleIntent | null;
  receipt: MemoryEntryStaleApplyReceipt | null;
  confirming: boolean;
  busy: boolean;
  error: string;
}

function draftOf(workspace: Workspace): WorkspaceDraft {
  return {
    projectId: workspace.projectId ?? '',
    branch: workspace.branch ?? '',
    kind: workspace.kind,
    parentWorkspaceId: workspace.parentWorkspaceId ?? '',
  };
}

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
  const [memoryByWorkspace, setMemoryByWorkspace] = useState<Record<string, MemoryScopeResponse | null>>({});
  const [memoryBusyId, setMemoryBusyId] = useState<string | null>(null);
  const [memoryEdits, setMemoryEdits] = useState<Record<string, MemoryEditState>>({});
  const [memoryEntryEdits, setMemoryEntryEdits] = useState<
    Record<string, MemoryEntryStaleEditState>
  >({});
  const [memoryIndexQuery, setMemoryIndexQuery] = useState({
    projectId: '',
    hostId: '',
    provider: '',
    q: '',
  });
  const [memoryIndex, setMemoryIndex] = useState<MemoryIndexResponse | null>(null);
  const [memoryIndexBusy, setMemoryIndexBusy] = useState(false);
  const [memoryIndexError, setMemoryIndexError] = useState('');
  const [userMemoryIndex, setUserMemoryIndex] = useState<UserMemoryIndexResponse | null>(null);
  const [userMemoryIntent, setUserMemoryIntent] = useState<UserMemoryIndexDiffIntent | null>(null);
  const [userMemoryReceipt, setUserMemoryReceipt] = useState<UserMemoryIndexApplyReceipt | null>(null);
  const [userMemoryConfirmed, setUserMemoryConfirmed] = useState(false);
  const [userMemoryHistory, setUserMemoryHistory] =
    useState<UserMemoryIndexHistoryResponse | null>(null);
  const [userMemorySnapshotId, setUserMemorySnapshotId] = useState('');
  const [userMemoryRollbackConfirmed, setUserMemoryRollbackConfirmed] = useState(false);
  const [userMemoryRollbackReceipt, setUserMemoryRollbackReceipt] =
    useState<UserMemoryIndexRollbackReceipt | null>(null);
  const [userMemoryBusy, setUserMemoryBusy] = useState(false);
  const [userMemoryError, setUserMemoryError] = useState('');
  const [userMemoryHistoryError, setUserMemoryHistoryError] = useState('');
  const [newWorkspace, setNewWorkspace] = useState<NewWorkspaceDraft>({
    projectId: '',
    hostId: '',
    cwd: '',
    branch: '',
    kind: 'checkout',
    parentWorkspaceId: '',
  });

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

  const loadUserMemoryHistory = async () => {
    setUserMemoryHistoryError('');
    try {
      const history = await api.userMemoryIndexHistory();
      setUserMemoryHistory(history);
      setUserMemorySnapshotId((current) =>
        history.snapshots.some((snapshot) => snapshot.id === current) ? current : '',
      );
    } catch (cause) {
      setUserMemoryHistoryError(
        messageOf(cause, t('settings.projects.error.userMemoryIndexHistory')),
      );
    }
  };

  useEffect(() => {
    void refresh();
  }, []);

  useEffect(() => {
    void loadUserMemoryHistory();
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

  const loadMemory = async (workspace: Workspace) => {
    setMemoryBusyId(workspace.id);
    try {
      const result = await api.workspaceMemory(workspace.id);
      setMemoryByWorkspace((current) => ({ ...current, [workspace.id]: result }));
    } catch (cause) {
      setMemoryByWorkspace((current) => ({ ...current, [workspace.id]: null }));
      setError(messageOf(cause, t('settings.projects.error.memory')));
    } finally {
      setMemoryBusyId(null);
    }
  };

  const searchMemoryIndex = async () => {
    setMemoryIndexBusy(true);
    setMemoryIndexError('');
    try {
      const result = await api.memoryIndex({
        projectId: memoryIndexQuery.projectId || undefined,
        hostId: memoryIndexQuery.hostId || undefined,
        provider: memoryIndexQuery.provider || undefined,
        q: memoryIndexQuery.q.trim() || undefined,
      });
      setMemoryIndex(result);
    } catch (cause) {
      setMemoryIndex(null);
      setMemoryIndexError(messageOf(cause, t('settings.projects.error.memoryIndex')));
    } finally {
      setMemoryIndexBusy(false);
    }
  };

  const previewUserMemoryIndex = async () => {
    setUserMemoryBusy(true);
    setUserMemoryError('');
    setUserMemoryConfirmed(false);
    setUserMemoryReceipt(null);
    setUserMemoryRollbackConfirmed(false);
    setUserMemoryRollbackReceipt(null);
    try {
      const [index, intent] = await Promise.all([
        api.userMemoryIndex(),
        api.userMemoryIndexDiffIntent(),
      ]);
      setUserMemoryIndex(index);
      setUserMemoryIntent(intent);
      await loadUserMemoryHistory();
    } catch (cause) {
      setUserMemoryIntent(null);
      setUserMemoryError(
        messageOf(cause, t('settings.projects.error.userMemoryIndexDiff')),
      );
    } finally {
      setUserMemoryBusy(false);
    }
  };

  const applyUserMemoryIndex = async () => {
    const intent = userMemoryIntent;
    if (!intent || !userMemoryConfirmed) return;
    setUserMemoryBusy(true);
    setUserMemoryError('');
    try {
      const receipt = await api.userMemoryIndexApply({
        confirm: true,
        baselineHash: intent.baselineHash,
        indexHash: intent.hash,
      });
      setUserMemoryReceipt(receipt);
      setUserMemoryConfirmed(false);
      setUserMemoryIntent(await api.userMemoryIndexDiffIntent());
      setUserMemoryIndex(await api.userMemoryIndex());
      await loadUserMemoryHistory();
      setUserMemoryRollbackConfirmed(false);
    } catch (cause) {
      setUserMemoryError(
        messageOf(cause, t('settings.projects.error.userMemoryIndexApply')),
      );
    } finally {
      setUserMemoryBusy(false);
    }
  };

  const rollbackUserMemoryIndex = async () => {
    const intent = userMemoryIntent;
    const snapshotId = userMemorySnapshotId;
    if (!intent || !snapshotId || !userMemoryRollbackConfirmed) return;
    setUserMemoryBusy(true);
    setUserMemoryError('');
    try {
      const receipt = await api.userMemoryIndexRollback({
        confirm: true,
        snapshotId,
        baselineHash: intent.baselineHash,
      });
      setUserMemoryRollbackReceipt(receipt);
      setUserMemoryRollbackConfirmed(false);
      setUserMemorySnapshotId('');
      setUserMemoryIntent(await api.userMemoryIndexDiffIntent());
      setUserMemoryIndex(await api.userMemoryIndex());
      await loadUserMemoryHistory();
    } catch (cause) {
      setUserMemoryError(
        messageOf(cause, t('settings.projects.error.userMemoryIndexRollback')),
      );
    } finally {
      setUserMemoryBusy(false);
    }
  };

  const openMemoryDraft = (workspaceId: string) => {
    setMemoryEdits((current) =>
      current[workspaceId]
        ? current
        : {
            ...current,
            [workspaceId]: {
              content: '',
              preview: null,
              receipt: null,
              confirming: false,
              busy: false,
              error: '',
            },
          },
    );
  };

  const closeMemoryDraft = (workspaceId: string) => {
    setMemoryEdits((current) => {
      const next = { ...current };
      delete next[workspaceId];
      return next;
    });
  };

  const updateMemoryDraft = (workspaceId: string, content: string) => {
    setMemoryEdits((current) => {
      const edit = current[workspaceId];
      if (!edit) return current;
      return {
        ...current,
        [workspaceId]: { ...edit, content, preview: null, confirming: false, receipt: null },
      };
    });
  };

  const previewMemory = async (workspaceId: string) => {
    const edit = memoryEdits[workspaceId];
    if (!edit || !edit.content.trim()) return;
    setMemoryEdits((current) => ({
      ...current,
      [workspaceId]: { ...edit, busy: true, error: '', confirming: false, receipt: null },
    }));
    try {
      const intent = await api.workspaceMemoryDiffIntent(
        workspaceId,
        'PROJECT_MEMORY.md',
        edit.content,
      );
      setMemoryEdits((current) => ({
        ...current,
        [workspaceId]: { ...edit, preview: intent, busy: false, error: '', confirming: false },
      }));
    } catch (cause) {
      setMemoryEdits((current) => ({
        ...current,
        [workspaceId]: {
          ...edit,
          busy: false,
          preview: null,
          confirming: false,
          error: messageOf(cause, t('settings.projects.error.memoryDiff')),
        },
      }));
    }
  };

  const confirmMemoryApply = async (workspaceId: string, workspace: Workspace) => {
    const edit = memoryEdits[workspaceId];
    const baselineHash = edit?.preview?.baseline.hash;
    if (!edit || !baselineHash) return;
    setMemoryEdits((current) => ({
      ...current,
      [workspaceId]: { ...edit, busy: true, error: '' },
    }));
    try {
      const receipt = await api.workspaceMemoryApply(workspaceId, {
        document: 'PROJECT_MEMORY.md',
        content: edit.content,
        baselineHash,
      });
      setMemoryEdits((current) => ({
        ...current,
        [workspaceId]: {
          ...edit,
          busy: false,
          preview: null,
          confirming: false,
          receipt,
          error: '',
        },
      }));
      await loadMemory(workspace);
    } catch (cause) {
      setMemoryEdits((current) => ({
        ...current,
        [workspaceId]: {
          ...edit,
          busy: false,
          confirming: false,
          error: messageOf(cause, t('settings.projects.error.memoryApply')),
        },
      }));
    }
  };

  const openEntryStaleEditor = (
    workspaceId: string,
    entryId: string,
    line: number,
  ) => {
    setMemoryEntryEdits((current) => ({
      ...current,
      [workspaceId]: {
        entryId,
        line,
        reason: '',
        preview: null,
        receipt: null,
        confirming: false,
        busy: false,
        error: '',
      },
    }));
  };

  const closeEntryStaleEditor = (workspaceId: string) => {
    setMemoryEntryEdits((current) => {
      const next = { ...current };
      delete next[workspaceId];
      return next;
    });
  };

  const updateEntryStaleReason = (workspaceId: string, reason: string) => {
    setMemoryEntryEdits((current) => {
      const edit = current[workspaceId];
      if (!edit) return current;
      return {
        ...current,
        [workspaceId]: {
          ...edit,
          reason,
          preview: null,
          receipt: null,
          confirming: false,
          error: '',
        },
      };
    });
  };

  const previewEntryStale = async (workspaceId: string) => {
    const edit = memoryEntryEdits[workspaceId];
    if (!edit) return;
    setMemoryEntryEdits((current) => ({
      ...current,
      [workspaceId]: { ...edit, busy: true, error: '', confirming: false, receipt: null },
    }));
    try {
      const intent = await api.workspaceMemoryEntryStaleIntent(workspaceId, edit.entryId, {
        reason: edit.reason.trim() || undefined,
        line: edit.line,
      });
      setMemoryEntryEdits((current) => ({
        ...current,
        [workspaceId]: { ...edit, preview: intent, busy: false, error: '', confirming: false },
      }));
    } catch (cause) {
      setMemoryEntryEdits((current) => ({
        ...current,
        [workspaceId]: {
          ...edit,
          busy: false,
          preview: null,
          confirming: false,
          error: messageOf(cause, t('settings.projects.error.memoryStaleIntent')),
        },
      }));
    }
  };

  const confirmEntryStaleApply = async (
    workspaceId: string,
    workspace: Workspace,
  ) => {
    const edit = memoryEntryEdits[workspaceId];
    const intent = edit?.preview;
    if (!edit || !intent || !edit.confirming) return;
    setMemoryEntryEdits((current) => ({
      ...current,
      [workspaceId]: { ...edit, busy: true, error: '' },
    }));
    try {
      const receipt = await api.workspaceMemoryEntryStaleApply(workspaceId, edit.entryId, {
        confirm: true,
        baselineHash: intent.baselineHash,
        intentHash: intent.intentHash,
        reason: edit.reason.trim() || undefined,
        line: edit.line,
      });
      setMemoryEntryEdits((current) => ({
        ...current,
        [workspaceId]: {
          ...edit,
          busy: false,
          preview: null,
          confirming: false,
          receipt,
          error: '',
        },
      }));
      await loadMemory(workspace);
    } catch (cause) {
      setMemoryEntryEdits((current) => ({
        ...current,
        [workspaceId]: {
          ...edit,
          busy: false,
          confirming: false,
          error: messageOf(cause, t('settings.projects.error.memoryStaleApply')),
        },
      }));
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

  const parentOptions = (hostId: string, excludeId?: string) =>
    workspaces.filter(
      (workspace) => workspace.hostId === hostId && workspace.id !== excludeId,
    );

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
                          onChange={(event) => setProjectNameDraft(event.target.value)}
                        />
                        <IconButton
                          icon={Save}
                          label={t('common.action.save')}
                          disabled={busy || !projectNameDraft.trim()}
                          onClick={() => void saveProjectName(project.id)}
                        />
                        <IconButton
                          icon={X}
                          label={t('common.action.cancel')}
                          onClick={() => setEditingProjectId(null)}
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
                          onClick={() => {
                            setEditingProjectId(project.id);
                            setProjectNameDraft(project.name);
                            setDeleteProjectId(null);
                          }}
                        />
                        <IconButton
                          icon={Trash2}
                          label={t('settings.projects.delete', { name: project.name })}
                          variant="danger"
                          onClick={() => setDeleteProjectId(project.id)}
                        />
                      </>
                    )}
                    {deleteProjectId === project.id ? (
                      <div className="project-settings-confirm">
                        <span>{t('settings.projects.deleteConfirm')}</span>
                        <button
                          type="button"
                          className="button button--small"
                          onClick={() => setDeleteProjectId(null)}
                        >
                          {t('common.action.cancel')}
                        </button>
                        <button
                          type="button"
                          className="button button--small button--danger"
                          disabled={busy}
                          onClick={() => void removeProject(project.id)}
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
              onChange={(event) => setNewProjectName(event.target.value)}
            />
            <button
              type="button"
              className="button button--small"
              disabled={busy || !newProjectName.trim()}
              onClick={() => void createProject()}
            >
              <Plus size={12} aria-hidden="true" />
              {t('settings.projects.add')}
            </button>
          </div>

          <div className="project-settings-subhead">{t('settings.projects.workspaces')}</div>
          {workspaces.length === 0 ? (
            <div className="settings-loading">{t('settings.projects.noWorkspaces')}</div>
          ) : (
            <div className="workspace-settings-list">
              {workspaces.map((workspace) => {
                const draft = drafts[workspace.id] ?? draftOf(workspace);
                const host = hosts.find((entry) => entry.id === workspace.hostId);
                const verificationState = describeWorkspaceVerification(host, workspace);
                const localRootView = describeWorkspaceLocalRoot(host, workspace);
                const mapping = workspace.verification;
                const verifiedAt = mapping?.verifiedAt ?? null;
                const relativeVerifiedAt = verifiedAt === null ? '' : formatRelative(verifiedAt);
                const localRootText =
                  localRootView.state === 'remote'
                    ? t('settings.projects.localRootRemote')
                    : localRootView.value ?? t('settings.projects.localRootUnmapped');
                const verifiedLabel =
                  verifiedAt === null
                    ? 'Never'
                    : relativeVerifiedAt === 'now'
                      ? 'Just now'
                      : relativeVerifiedAt ? `${relativeVerifiedAt} ago` : 'Unknown';
                const stateTone =
                  verificationState.tone === 'ok'
                    ? 'chip--ok'
                    : verificationState.tone === 'bad'
                      ? 'chip--bad'
                      : verificationState.tone === 'warn'
                        ? 'chip--warn'
                        : '';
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
                    <div className="workspace-memory-panel">
                      <div className="workspace-verification-head">
                        <span className="workspace-verification-title">
                          {t('settings.projects.memory')}
                        </span>
                        <span className="chip chip--warn">
                          {t('settings.projects.confirmedWrites')}
                        </span>
                        <button
                          type="button"
                          className="button button--small"
                          disabled={memoryBusyId === workspace.id || mapping?.state !== 'verified'}
                          onClick={() => void loadMemory(workspace)}
                          title={mapping?.state === 'verified' ? 'Read verified Workspace memory' : 'Verify this Workspace first'}
                        >
                          {memoryBusyId === workspace.id ? <Spinner size={12} /> : 'Read memory'}
                        </button>
                      </div>
                      {memoryByWorkspace[workspace.id] ? (
                        <>
                          <div className="workspace-memory-docs">
                            {memoryByWorkspace[workspace.id]!.index.documents.map((document) => (
                              <div key={document.relativePath} className="workspace-memory-doc">
                                <code>{document.relativePath}</code>
                                <span className={`chip ${document.status === 'present' ? 'chip--ok' : 'chip--warn'}`}>
                                  {document.status}
                                </span>
                                {document.error ? <span className="muted">{document.error}</span> : null}
                              </div>
                            ))}
                          </div>
                          {memoryByWorkspace[workspace.id]!.index.entries.length > 0 ? (
                            <div className="workspace-memory-entries">
                              {memoryByWorkspace[workspace.id]!.index.entries.map((entry) => {
                                const staleEdit = memoryEntryEdits[workspace.id];
                                return (
                                  <div key={entry.id} className="workspace-memory-entry">
                                    <div className="workspace-memory-entry-head">
                                      <strong>{entry.title}</strong>
                                      <button
                                        type="button"
                                        className="button button--small"
                                        disabled={
                                          mapping?.state !== 'verified' || staleEdit?.busy
                                        }
                                        title={t('settings.projects.markStaleHint')}
                                        onClick={() =>
                                          openEntryStaleEditor(
                                            workspace.id,
                                            entry.id,
                                            entry.line,
                                          )
                                        }
                                      >
                                        <Archive size={12} aria-hidden="true" />
                                        {t('settings.projects.markStale')}
                                      </button>
                                    </div>
                                    <span>
                                      {entry.source} · {entry.date} · {entry.appliesTo}
                                    </span>
                                    {entry.status === 'stale' ? (
                                      <>
                                        <span className="chip chip--warn">
                                          {t('settings.projects.stale')}
                                        </span>
                                        {entry.staleReason ? (
                                          <span className="workspace-memory-entry-reason">
                                            {entry.staleReason}
                                          </span>
                                        ) : null}
                                      </>
                                    ) : null}
                                    {staleEdit?.entryId === entry.id ? (
                                      <div className="workspace-memory-entry-stale">
                                        <label className="field">
                                          <span className="field-label">
                                            {t('settings.projects.staleReason')}
                                          </span>
                                          <input
                                            type="text"
                                            maxLength={500}
                                            value={staleEdit.reason}
                                            aria-label={t('settings.projects.staleReason')}
                                            placeholder={t(
                                              'settings.projects.staleReasonPlaceholder',
                                            )}
                                            onChange={(event) =>
                                              updateEntryStaleReason(
                                                workspace.id,
                                                event.target.value,
                                              )
                                            }
                                          />
                                        </label>
                                        <div className="workspace-memory-actions">
                                          <button
                                            type="button"
                                            className="button button--small"
                                            disabled={staleEdit.busy}
                                            onClick={() => void previewEntryStale(workspace.id)}
                                          >
                                            {staleEdit.busy ? (
                                              <Spinner size={12} />
                                            ) : (
                                              <FileDiff size={12} aria-hidden="true" />
                                            )}
                                            {t('settings.projects.reviewStaleDiff')}
                                          </button>
                                          <button
                                            type="button"
                                            className="button button--small"
                                            onClick={() => closeEntryStaleEditor(workspace.id)}
                                          >
                                            <X size={12} aria-hidden="true" />
                                            Close
                                          </button>
                                        </div>
                                        {staleEdit.error ? (
                                          <FieldError>{staleEdit.error}</FieldError>
                                        ) : null}
                                        {staleEdit.preview ? (
                                          <div className="workspace-memory-diff">
                                            <div className="workspace-memory-diff-head">
                                              <span className="chip chip--warn">
                                                write blocked until confirmation
                                              </span>
                                              <span className="muted">
                                                {staleEdit.preview.patch.changed
                                                  ? `${staleEdit.preview.patch.changes.length} metadata line(s)`
                                                  : t('settings.projects.staleUnchanged')}
                                              </span>
                                            </div>
                                            {staleEdit.preview.diff.lines.map((line, index) => (
                                              <div
                                                key={`${index}-${line.kind}`}
                                                className={`workspace-memory-diff-line workspace-memory-diff-line--${line.kind}`}
                                              >
                                                {line.text || '\u00a0'}
                                              </div>
                                            ))}
                                            {staleEdit.preview.patch.changed ? (
                                              staleEdit.confirming ? (
                                                <div className="workspace-memory-confirm">
                                                  <span>{t('settings.projects.staleConfirm')}</span>
                                                  <button
                                                    type="button"
                                                    className="button button--small button--danger"
                                                    disabled={staleEdit.busy}
                                                    onClick={() =>
                                                      void confirmEntryStaleApply(
                                                        workspace.id,
                                                        workspace,
                                                      )
                                                    }
                                                  >
                                                    {staleEdit.busy ? (
                                                      <Spinner size={12} />
                                                    ) : (
                                                      <Check size={12} aria-hidden="true" />
                                                    )}
                                                    {t('settings.projects.confirmStale')}
                                                  </button>
                                                  <button
                                                    type="button"
                                                    className="button button--small"
                                                    onClick={() =>
                                                      setMemoryEntryEdits((current) => {
                                                        const edit = current[workspace.id];
                                                        if (!edit) return current;
                                                        return {
                                                          ...current,
                                                          [workspace.id]: {
                                                            ...edit,
                                                            confirming: false,
                                                          },
                                                        };
                                                      })
                                                    }
                                                  >
                                                    Cancel
                                                  </button>
                                                </div>
                                              ) : (
                                                <div className="workspace-memory-confirm">
                                                  <span className="muted">
                                                    Baseline {staleEdit.preview.baseline.state} ·
                                                    only this entry metadata will change
                                                  </span>
                                                  <button
                                                    type="button"
                                                    className="button button--small"
                                                    onClick={() =>
                                                      setMemoryEntryEdits((current) => {
                                                        const edit = current[workspace.id];
                                                        if (!edit) return current;
                                                        return {
                                                          ...current,
                                                          [workspace.id]: {
                                                            ...edit,
                                                            confirming: true,
                                                          },
                                                        };
                                                      })
                                                    }
                                                  >
                                                    <Check size={12} aria-hidden="true" />
                                                    Apply
                                                  </button>
                                                </div>
                                              )
                                            ) : (
                                              <span className="muted">
                                                {t('settings.projects.staleUnchanged')}
                                              </span>
                                            )}
                                          </div>
                                        ) : null}
                                        {staleEdit.receipt ? (
                                          <div className="workspace-memory-audit">
                                            <span
                                              className={`chip ${
                                                staleEdit.receipt.applied
                                                  ? 'chip--ok'
                                                  : 'chip--warn'
                                              }`}
                                            >
                                              {staleEdit.receipt.applied
                                                ? t('settings.projects.staleApplied')
                                                : t('settings.projects.staleUnchanged')}
                                            </span>
                                            <code>
                                              old {staleEdit.receipt.audit.oldHash}
                                            </code>
                                            <code>
                                              new {staleEdit.receipt.audit.newHash}
                                            </code>
                                            <span className="muted">
                                              {staleEdit.receipt.audit.changedLines} line(s) ·{' '}
                                              {staleEdit.receipt.audit.newBytes} bytes
                                            </span>
                                          </div>
                                        ) : null}
                                      </div>
                                    ) : null}
                                  </div>
                                );
                              })}
                            </div>
                          ) : (
                            <span className="muted">
                              {t('settings.projects.noMemoryEntries')}
                            </span>
                          )}
                          {memoryByWorkspace[workspace.id]!.index.diagnostics.length > 0 ? (
                            <span className="muted">
                              {memoryByWorkspace[workspace.id]!.index.diagnostics.length} diagnostic(s) excluded from memory
                            </span>
                          ) : null}
                        </>
                      ) : null}
                      <div className="workspace-memory-actions">
                        <button
                          type="button"
                          className="button button--small"
                          disabled={mapping?.state !== 'verified'}
                          title={
                            mapping?.state === 'verified'
                              ? 'Draft a PROJECT_MEMORY.md replacement and review its diff'
                              : 'Verify this Workspace first'
                          }
                          onClick={() => openMemoryDraft(workspace.id)}
                        >
                          <Pencil size={12} aria-hidden="true" />
                          Propose update
                        </button>
                        {memoryEdits[workspace.id] ? (
                          <button
                            type="button"
                            className="button button--small"
                            onClick={() => closeMemoryDraft(workspace.id)}
                          >
                            <X size={12} aria-hidden="true" />
                            Close draft
                          </button>
                        ) : null}
                      </div>
                      {memoryEdits[workspace.id] ? (
                        <div className="workspace-memory-draft">
                          <label className="field">
                            <span className="field-label">
                              {t('settings.projects.proposedMemory')}
                            </span>
                            <textarea
                              value={memoryEdits[workspace.id]!.content}
                              aria-label={t('settings.projects.proposedMemory')}
                              rows={8}
                              maxLength={65536}
                              placeholder="## Decision&#10;- source: docs/progress.md&#10;- date: 2026-12-02&#10;- applies-to: topic"
                              onChange={(event) =>
                                updateMemoryDraft(workspace.id, event.target.value)
                              }
                            />
                          </label>
                          <div className="workspace-memory-actions">
                            <button
                              type="button"
                              className="button button--small"
                              disabled={
                                memoryEdits[workspace.id]!.busy ||
                                !memoryEdits[workspace.id]!.content.trim()
                              }
                              onClick={() => void previewMemory(workspace.id)}
                            >
                              {memoryEdits[workspace.id]!.busy ? (
                                <Spinner size={12} />
                              ) : (
                                <FileDiff size={12} aria-hidden="true" />
                              )}
                              Preview diff
                            </button>
                          </div>
                          {memoryEdits[workspace.id]!.error ? (
                            <FieldError>{memoryEdits[workspace.id]!.error}</FieldError>
                          ) : null}
                          {memoryEdits[workspace.id]!.preview ? (
                            <div className="workspace-memory-diff">
                              <div className="workspace-memory-diff-head">
                                <span className="chip chip--warn">
                                  write blocked until confirmation
                                </span>
                                <span className="muted">
                                  {memoryEdits[workspace.id]!.preview!.diff.changed
                                    ? `${memoryEdits[workspace.id]!.preview!.diff.lines.length} diff line(s)`
                                    : 'No changes'}
                                </span>
                              </div>
                              {memoryEdits[workspace.id]!.preview!.diff.lines.map(
                                (line, index) => (
                                  <div
                                    key={`${index}-${line.kind}`}
                                    className={`workspace-memory-diff-line workspace-memory-diff-line--${line.kind}`}
                                  >
                                    {line.text || '\u00a0'}
                                  </div>
                                ),
                              )}
                              {memoryEdits[workspace.id]!.preview!.baseline.hash ? (
                                memoryEdits[workspace.id]!.confirming ? (
                                  <div className="workspace-memory-confirm">
                                    <span>
                                      Write this replacement to PROJECT_MEMORY.md now? It
                                      replaces the reviewed file immediately and cannot be
                                      undone automatically.
                                    </span>
                                    <button
                                      type="button"
                                      className="button button--small button--danger"
                                      disabled={memoryEdits[workspace.id]!.busy}
                                      onClick={() =>
                                        void confirmMemoryApply(workspace.id, workspace)
                                      }
                                    >
                                      {memoryEdits[workspace.id]!.busy ? (
                                        <Spinner size={12} />
                                      ) : (
                                        <Check size={12} aria-hidden="true" />
                                      )}
                                      Confirm write
                                    </button>
                                    <button
                                      type="button"
                                      className="button button--small"
                                      onClick={() =>
                                        setMemoryEdits((current) => {
                                          const edit = current[workspace.id];
                                          if (!edit) return current;
                                          return {
                                            ...current,
                                            [workspace.id]: { ...edit, confirming: false },
                                          };
                                        })
                                      }
                                    >
                                      Cancel
                                    </button>
                                  </div>
                                ) : (
                                  <div className="workspace-memory-confirm">
                                    <span className="muted">
                                      Baseline {memoryEdits[workspace.id]!.preview!.baseline.state}
                                      · only this reviewed diff can be written
                                    </span>
                                    <button
                                      type="button"
                                      className="button button--small"
                                      onClick={() =>
                                        setMemoryEdits((current) => {
                                          const edit = current[workspace.id];
                                          if (!edit) return current;
                                          return {
                                            ...current,
                                            [workspace.id]: { ...edit, confirming: true },
                                          };
                                        })
                                      }
                                    >
                                      <Check size={12} aria-hidden="true" />
                                      Apply
                                    </button>
                                  </div>
                                )
                              ) : (
                                <span className="muted">
                                  Baseline is unavailable for this document; resolve its state
                                  before applying.
                                </span>
                              )}
                            </div>
                          ) : null}
                          {memoryEdits[workspace.id]!.receipt ? (
                            <div className="workspace-memory-audit">
                              <span className="chip chip--ok">
                                {t('settings.projects.applied')}
                              </span>
                              <code>
                                old {memoryEdits[workspace.id]!.receipt!.audit.oldHash ?? 'missing'}
                              </code>
                              <code>new {memoryEdits[workspace.id]!.receipt!.audit.newHash}</code>
                              <span className="muted">
                                {memoryEdits[workspace.id]!.receipt!.audit.entryCount} entry(s) ·{' '}
                                {memoryEdits[workspace.id]!.receipt!.audit.newBytes} bytes
                              </span>
                            </div>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                    <div className="workspace-verification">
                      <div className="workspace-verification-head">
                        <span className="workspace-verification-title">
                          {t('settings.projects.pathVerification')}
                        </span>
                        <span className={`chip ${stateTone}`}>{verificationState.label}</span>
                        <button
                          type="button"
                          className="button button--small"
                          disabled={
                            !verificationState.canVerify ||
                            verifyingWorkspaceId === workspace.id
                          }
                          title={
                            verificationState.canVerify
                              ? 'Ask the Host to verify this Workspace path'
                              : verificationState.detail ?? 'Path verification is unavailable'
                          }
                          onClick={() => void verifyWorkspace(workspace)}
                        >
                          {verifyingWorkspaceId === workspace.id ? (
                            <Spinner size={12} />
                          ) : (
                            <ShieldCheck size={12} aria-hidden="true" />
                          )}
                          Verify path
                        </button>
                      </div>
                      <div className="workspace-verification-grid">
                        <div>
                          <span className="workspace-verification-label">
                            {t('settings.projects.localRoot')}
                          </span>
                          <code
                            className={localRootView.state === 'value' ? undefined : 'muted'}
                            title={localRootText}
                          >
                            {localRootText}
                          </code>
                        </div>
                        <div>
                          <span className="workspace-verification-label">
                            {t('settings.projects.hostRoot')}
                          </span>
                          <code
                            className={mapping?.hostRoot ? undefined : 'muted'}
                            title={mapping?.hostRoot ?? 'No canonical Host root recorded'}
                          >
                            {mapping?.hostRoot ?? 'Not recorded'}
                          </code>
                        </div>
                        <div>
                          <span className="workspace-verification-label">
                            {t('settings.projects.verifiedAt')}
                          </span>
                          <span className="workspace-verification-time">
                            {verifiedLabel}
                          </span>
                        </div>
                        <div>
                          <span className="workspace-verification-label">
                            {t('settings.projects.errorLabel')}
                          </span>
                          <code className={mapping?.error ? 'workspace-verification-error' : 'muted'}>
                            {mapping?.error
                              ? `${mapping.errorCode ? `${mapping.errorCode}: ` : ''}${mapping.error}`
                              : 'None'}
                          </code>
                        </div>
                      </div>
                      {verificationState.detail && verificationState.state !== 'failed' ? (
                        <div className={`workspace-verification-detail workspace-verification-detail--${verificationState.tone}`}>
                          {verificationState.detail}
                        </div>
                      ) : null}
                    </div>
                    <div className="workspace-settings-fields">
                      <label className="field">
                        <span className="field-label">{t('settings.projects.project')}</span>
                        <select
                          value={draft.projectId}
                          aria-label={t('settings.projects.workspaceProject')}
                          onChange={(event) =>
                            workspaceDraftChange(workspace.id, { projectId: event.target.value })
                          }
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
                          onChange={(event) =>
                            workspaceDraftChange(workspace.id, { branch: event.target.value })
                          }
                        />
                      </label>
                      <label className="field">
                        <span className="field-label">{t('settings.projects.kind')}</span>
                        <select
                          value={draft.kind}
                          aria-label={t('settings.projects.workspaceKind')}
                          onChange={(event) => {
                            const kind = event.target.value as WorkspaceKind;
                            workspaceDraftChange(workspace.id, {
                              kind,
                              parentWorkspaceId:
                                kind === 'worktree' ? draft.parentWorkspaceId : '',
                            });
                          }}
                        >
                          <option value="checkout">{t('settings.projects.checkout')}</option>
                          <option value="worktree">{t('settings.projects.worktree')}</option>
                        </select>
                      </label>
                      {draft.kind === 'worktree' ? (
                        <label className="field">
                          <span className="field-label">
                            {t('settings.projects.parentWorkspace')}
                          </span>
                          <select
                            value={draft.parentWorkspaceId}
                            aria-label={t('settings.projects.workspaceParent')}
                            onChange={(event) =>
                              workspaceDraftChange(workspace.id, {
                                parentWorkspaceId: event.target.value,
                              })
                            }
                          >
                            <option value="">{t('settings.projects.noParent')}</option>
                            {parentOptions(workspace.hostId, workspace.id).map((parent) => (
                              <option value={parent.id} key={parent.id}>{parent.cwd}</option>
                            ))}
                          </select>
                        </label>
                      ) : null}
                    </div>
                    <div className="workspace-settings-actions">
                      <button
                        type="button"
                        className="button button--small"
                        disabled={busyWorkspaceId === workspace.id}
                        onClick={() => void saveWorkspace(workspace)}
                      >
                        {busyWorkspaceId === workspace.id ? <Spinner /> : <Save size={12} aria-hidden="true" />}
                        Save
                      </button>
                      {deleteWorkspaceId === workspace.id ? (
                        <>
                          <span className="muted">{t('settings.projects.removePath')}</span>
                          <button
                            type="button"
                            className="button button--small"
                            onClick={() => setDeleteWorkspaceId(null)}
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            className="button button--small button--danger"
                            disabled={busyWorkspaceId === workspace.id}
                            onClick={() => void removeWorkspace(workspace.id)}
                          >
                            Remove
                          </button>
                        </>
                      ) : (
                        <IconButton
                          icon={Trash2}
                          label={t('settings.projects.delete', { name: workspace.cwd })}
                          variant="danger"
                          onClick={() => setDeleteWorkspaceId(workspace.id)}
                        />
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          <div className="project-settings-subhead">{t('settings.projects.memoryIndex')}</div>
          <div className="memory-index-toolbar">
            <input
              value={memoryIndexQuery.q}
              placeholder={t('settings.projects.keyword')}
              aria-label={t('settings.projects.memoryIndexKeyword')}
              maxLength={100}
              onChange={(event) =>
                setMemoryIndexQuery((current) => ({ ...current, q: event.target.value }))
              }
            />
            <select
              value={memoryIndexQuery.projectId}
              aria-label={t('settings.projects.memoryIndexProject')}
              onChange={(event) =>
                setMemoryIndexQuery((current) => ({ ...current, projectId: event.target.value }))
              }
            >
              <option value="">{t('settings.projects.allProjects')}</option>
              {projects.map((project) => (
                <option value={project.id} key={project.id}>{project.name}</option>
              ))}
            </select>
            <select
              value={memoryIndexQuery.hostId}
              aria-label={t('settings.projects.memoryIndexHost')}
              onChange={(event) =>
                setMemoryIndexQuery((current) => ({ ...current, hostId: event.target.value }))
              }
            >
              <option value="">{t('settings.projects.allHosts')}</option>
              {hosts.map((host) => (
                <option value={host.id} key={host.id}>{host.name}</option>
              ))}
            </select>
            <select
              value={memoryIndexQuery.provider}
              aria-label={t('settings.projects.memoryIndexProvider')}
              onChange={(event) =>
                setMemoryIndexQuery((current) => ({ ...current, provider: event.target.value }))
              }
            >
              <option value="">{t('settings.projects.allProviders')}</option>
              {Array.from(new Set(hosts.flatMap((host) => host.providers ?? [])))
                .sort()
                .map((provider) => (
                  <option value={provider} key={provider}>{provider}</option>
                ))}
            </select>
            <button
              type="button"
              className="button button--small"
              disabled={memoryIndexBusy}
              onClick={() => void searchMemoryIndex()}
            >
              {memoryIndexBusy ? <Spinner size={12} /> : <Search size={12} aria-hidden="true" />}
              Search
            </button>
          </div>
          {memoryIndexError ? <FieldError>{memoryIndexError}</FieldError> : null}
          {memoryIndex ? (
            <>
              <div className="memory-index-summary">
                <span>
                  {memoryIndex.totals.entriesReturned} of{' '}
                  {memoryIndex.totals.entriesMatched} entries
                </span>
                <span className="muted">
                  {memoryIndex.totals.workspacesScanned} scanned ·{' '}
                  {memoryIndex.totals.skipped} skipped · {memoryIndex.totals.errors} error(s)
                </span>
                {memoryIndex.totals.truncated ? (
                  <span className="chip chip--warn">{t('settings.projects.truncated')}</span>
                ) : (
                  <span className="chip">{t('settings.projects.readOnly')}</span>
                )}
              </div>
              {memoryIndex.entries.length > 0 ? (
                <div className="memory-index-list">
                  {memoryIndex.entries.map((entry) => {
                    const projectName =
                      projects.find((project) => project.id === entry.projectId)?.name ??
                      entry.projectId ??
                      'Unassigned';
                    return (
                      <div className="memory-index-entry" key={entry.id}>
                        <div className="memory-index-entry-head">
                          <strong>{entry.title}</strong>
                          {entry.status === 'stale' ? (
                            <span className="chip chip--warn">{t('settings.projects.stale')}</span>
                          ) : null}
                        </div>
                        <div className="memory-index-entry-meta">
                          {projectName} · {entry.hostName} · {entry.date} · {entry.appliesTo}
                        </div>
                        <div className="memory-index-entry-source">{entry.source}</div>
                        {entry.summary ? (
                          <div className="memory-index-entry-summary">{entry.summary}</div>
                        ) : null}
                        {entry.staleReason ? (
                          <div className="memory-index-entry-stale">{entry.staleReason}</div>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="settings-loading">
                  {t('settings.projects.noMatchingMemory')}
                </div>
              )}
              {memoryIndex.sources.some((source) => source.status === 'error') ? (
                <div className="memory-index-errors">
                  {memoryIndex.sources
                    .filter((source) => source.status === 'error')
                    .map((source) => (
                      <div className="memory-index-error" key={source.workspaceId}>
                        <code>{source.workspaceCwd}</code>
                        <span>
                          {source.hostName} · {source.errorCode ?? 'error'} ·{' '}
                          {source.error ?? 'memory read failed'}
                        </span>
                      </div>
                    ))}
                </div>
              ) : null}
            </>
          ) : null}

          <div className="project-settings-subhead">
            {t('settings.projects.userMemoryIndex')}
          </div>
          <div className="user-memory-index-toolbar">
            <code>CODEX_HUB_DATA/memory/users/&lt;user&gt;/MEMORY.md</code>
            <span className="chip">{t('settings.projects.userMemoryIndexPerUser')}</span>
            <button
              type="button"
              className="button button--small"
              disabled={userMemoryBusy}
              onClick={() => void previewUserMemoryIndex()}
            >
              {userMemoryBusy ? (
                <Spinner size={12} />
              ) : (
                <FileDiff size={12} aria-hidden="true" />
              )}
              {t('settings.projects.userMemoryIndexPreview')}
            </button>
          </div>
          {userMemoryError ? <FieldError>{userMemoryError}</FieldError> : null}
          {userMemoryIntent ? (
            <>
              <div className="memory-index-summary">
                <span>
                  {userMemoryIntent.stats.entries} entries ·{' '}
                  {userMemoryIntent.stats.lines} lines ·{' '}
                  {formatBytes(userMemoryIntent.stats.bytes)}
                </span>
                {userMemoryIntent.stats.truncated ? (
                  <span className="chip chip--warn">{t('settings.projects.truncated')}</span>
                ) : userMemoryIntent.baseline.state === 'missing' ? (
                  <span className="chip">
                    {t('settings.projects.userMemoryIndexMissing')}
                  </span>
                ) : (
                  <span className="chip chip--ok">
                    {t('settings.projects.userMemoryIndexApplied')}
                  </span>
                )}
              </div>
              <pre
                className="user-memory-index-preview"
                aria-label={t('settings.projects.userMemoryIndex')}
              >
                {userMemoryIntent.markdown}
              </pre>
              <div className="workspace-memory-confirm">
                <label className="user-memory-index-confirm">
                  <input
                    type="checkbox"
                    checked={userMemoryConfirmed}
                    onChange={(event) => setUserMemoryConfirmed(event.target.checked)}
                  />
                  {t('settings.projects.userMemoryIndexConfirm')}
                </label>
                <button
                  type="button"
                  className="button button--small"
                  disabled={
                    !userMemoryConfirmed ||
                    userMemoryBusy ||
                    userMemoryIntent.baseline.state === 'symlink' ||
                    userMemoryIntent.baseline.state === 'not_file' ||
                    userMemoryIntent.baseline.state === 'too_large' ||
                    userMemoryIntent.baseline.state === 'unreadable' ||
                    userMemoryIntent.baseline.state === 'unsafe'
                  }
                  onClick={() => void applyUserMemoryIndex()}
                >
                  {userMemoryBusy ? (
                    <Spinner size={12} />
                  ) : (
                    <Save size={12} aria-hidden="true" />
                  )}
                  {t('settings.projects.userMemoryIndexApply')}
                </button>
                {userMemoryReceipt ? (
                  <span className="chip chip--ok">
                    {t('settings.projects.userMemoryIndexApplied')}
                  </span>
                ) : null}
              </div>
            </>
          ) : userMemoryIndex ? (
            <div className="memory-index-summary">
              <span>
                {userMemoryIndex.current.present
                  ? `${formatBytes(userMemoryIndex.current.bytes)} on disk`
                  : t('settings.projects.userMemoryIndexMissing')}
              </span>
              {userMemoryIndex.current.present ? (
                <span className="chip chip--ok">
                  {t('settings.projects.userMemoryIndexApplied')}
                </span>
              ) : null}
            </div>
          ) : null}

          {userMemoryHistoryError ? (
            <FieldError>{userMemoryHistoryError}</FieldError>
          ) : null}
          {userMemoryHistory ? (
            <div className="user-memory-history">
              <div className="user-memory-history-head">
                <History size={12} aria-hidden="true" />
                <span>{t('settings.projects.userMemoryIndexHistory')}</span>
                <span className="chip">
                  {userMemoryHistory.snapshots.length}/{userMemoryHistory.limit}
                </span>
              </div>
              {userMemoryHistory.snapshots.length === 0 ? (
                <div className="settings-loading">
                  {t('settings.projects.userMemoryIndexHistoryEmpty')}
                </div>
              ) : (
                <div className="user-memory-history-list">
                  {userMemoryHistory.snapshots.map((snapshot) => (
                    <label
                      key={snapshot.id}
                      className={`user-memory-history-entry${
                        snapshot.id === userMemorySnapshotId
                          ? ' user-memory-history-entry--selected'
                          : ''
                      }`}
                    >
                      <input
                        type="radio"
                        name="user-memory-snapshot"
                        value={snapshot.id}
                        checked={snapshot.id === userMemorySnapshotId}
                        onChange={() => {
                          setUserMemorySnapshotId(snapshot.id);
                          setUserMemoryRollbackConfirmed(false);
                          setUserMemoryRollbackReceipt(null);
                        }}
                      />
                      <span className="user-memory-history-meta">
                        <strong>
                          {formatRelative(snapshot.replacedAt) || snapshot.id}
                          {snapshot.current
                            ? ` · ${t('settings.projects.userMemoryIndexHistoryCurrent')}`
                            : ''}
                        </strong>
                        <span className="user-memory-history-id">
                          {formatBytes(snapshot.bytes)} · {snapshot.id}
                        </span>
                        <span className="user-memory-history-id">
                          sha256 {snapshot.hash.slice(0, 16)}…
                        </span>
                      </span>
                    </label>
                  ))}
                </div>
              )}
              {userMemorySnapshotId && userMemoryIntent ? (
                <div className="workspace-memory-confirm">
                  <label className="user-memory-index-confirm">
                    <input
                      type="checkbox"
                      checked={userMemoryRollbackConfirmed}
                      onChange={(event) =>
                        setUserMemoryRollbackConfirmed(event.target.checked)
                      }
                    />
                    {t('settings.projects.userMemoryIndexRollbackConfirm')}
                  </label>
                  <button
                    type="button"
                    className="button button--small"
                    disabled={
                      !userMemoryRollbackConfirmed ||
                      userMemoryBusy ||
                      userMemoryIntent.baseline.state === 'symlink' ||
                      userMemoryIntent.baseline.state === 'not_file' ||
                      userMemoryIntent.baseline.state === 'too_large' ||
                      userMemoryIntent.baseline.state === 'unreadable' ||
                      userMemoryIntent.baseline.state === 'unsafe'
                    }
                    onClick={() => void rollbackUserMemoryIndex()}
                  >
                    {userMemoryBusy ? (
                      <Spinner size={12} />
                    ) : (
                      <RotateCcw size={12} aria-hidden="true" />
                    )}
                    {t('settings.projects.userMemoryIndexRollback')}
                  </button>
                  {userMemoryRollbackReceipt ? (
                    <span className="chip chip--ok">
                      {t('settings.projects.userMemoryIndexRollbackRestored')}
                    </span>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}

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
                    onChange={(event) =>
                      setNewWorkspace((current) => ({ ...current, projectId: event.target.value }))
                    }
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
                      setNewWorkspace((current) => ({
                        ...current,
                        hostId: event.target.value,
                        parentWorkspaceId: '',
                      }))
                    }
                  >
                    {hosts.map((host) => (
                      <option value={host.id} key={host.id}>{host.name}</option>
                    ))}
                  </select>
                </label>
                <label className="field workspace-settings-full">
                  <span className="field-label">{t('settings.projects.absolutePath')}</span>
                  <input
                    value={newWorkspace.cwd}
                    placeholder="C:\Projects\repo or /home/user/repo"
                    aria-label={t('settings.projects.workspacePath')}
                    maxLength={2048}
                    onChange={(event) =>
                      setNewWorkspace((current) => ({ ...current, cwd: event.target.value }))
                    }
                  />
                </label>
                <label className="field">
                  <span className="field-label">{t('settings.projects.branch')}</span>
                  <input
                    value={newWorkspace.branch}
                    aria-label={t('settings.projects.workspaceBranch')}
                    maxLength={255}
                    onChange={(event) =>
                      setNewWorkspace((current) => ({ ...current, branch: event.target.value }))
                    }
                  />
                </label>
                <label className="field">
                  <span className="field-label">{t('settings.projects.kind')}</span>
                  <select
                    value={newWorkspace.kind}
                    aria-label={t('settings.projects.workspaceKind')}
                    onChange={(event) => {
                      const kind = event.target.value as WorkspaceKind;
                      setNewWorkspace((current) => ({
                        ...current,
                        kind,
                        parentWorkspaceId: kind === 'worktree' ? current.parentWorkspaceId : '',
                      }));
                    }}
                  >
                    <option value="checkout">{t('settings.projects.checkout')}</option>
                    <option value="worktree">{t('settings.projects.worktree')}</option>
                  </select>
                </label>
                {newWorkspace.kind === 'worktree' ? (
                  <label className="field workspace-settings-full">
                    <span className="field-label">
                      {t('settings.projects.parentWorkspace')}
                    </span>
                    <select
                      value={newWorkspace.parentWorkspaceId}
                      aria-label={t('settings.projects.workspaceParent')}
                      onChange={(event) =>
                        setNewWorkspace((current) => ({
                          ...current,
                          parentWorkspaceId: event.target.value,
                        }))
                      }
                    >
                      <option value="">{t('settings.projects.noParent')}</option>
                      {parentOptions(newWorkspace.hostId).map((parent) => (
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
                onClick={() => void createWorkspace()}
              >
                {busy ? <Spinner /> : <Plus size={12} aria-hidden="true" />}
                Add workspace
              </button>
            </>
          )}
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

function hostKindName(kind: Host['kind']): string {
  if (kind === 'ssh') return 'SSH';
  if (kind === 'ws') return 'WS';
  if (kind === 'agent') return 'Agent';
  return 'Local';
}
