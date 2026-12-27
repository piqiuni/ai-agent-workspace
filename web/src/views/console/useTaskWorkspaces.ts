import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  api,
  type Host,
  type ProviderId,
  type SessionSummary,
  type TaskWorkspace,
} from '../../lib/api';
import { parseTaskWorkspaceKey } from '../../lib/workspaceContextMenu';
import type { CreateTaskWorkspaceTarget } from '../workspace/TaskWorkspaceDialogs';
import { messageOf } from './sessionEvents';
import { useT } from '../../i18n/store';

export interface UseTaskWorkspacesOptions {
  hosts: readonly Host[];
  activeWorkspaceKey: string | null;
  sessionsLoaded?: boolean;
  setError: (message: string) => void;
  onSelectTaskWorkspace?: (workspace: TaskWorkspace) => void;
  onRefreshProjects?: () => void;
}

export function useTaskWorkspaces({
  hosts,
  activeWorkspaceKey,
  sessionsLoaded = false,
  setError,
  onSelectTaskWorkspace,
  onRefreshProjects,
}: UseTaskWorkspacesOptions) {
  const { t } = useT();
  const [taskWorkspaces, setTaskWorkspaces] = useState<TaskWorkspace[]>([]);
  const [createTarget, setCreateTarget] = useState<CreateTaskWorkspaceTarget | null>(null);
  const [renameTarget, setRenameTarget] = useState<TaskWorkspace | null>(null);
  const [tagsTarget, setTagsTarget] = useState<TaskWorkspace | null>(null);
  const [busy, setBusy] = useState(false);
  const [dialogError, setDialogError] = useState('');
  const createdWorktree = useRef<{ key: string; path: string; branch: string; cwd: string } | null>(null);

  const refreshTaskWorkspaces = useCallback(async () => {
    try {
      const response = await api.taskWorkspaces({ includeArchived: true });
      setTaskWorkspaces(response.taskWorkspaces);
    } catch {
      /* non-fatal while hosts are booting */
    }
  }, []);

  const hostFingerprint = hosts.map((host) => `${host.id}:${host.status}`).join('|');
  useEffect(() => {
    const refresh = () => { void refreshTaskWorkspaces(); };
    window.addEventListener('task-workspace-binding-changed', refresh);
    return () => window.removeEventListener('task-workspace-binding-changed', refresh);
  }, [refreshTaskWorkspaces]);
  useEffect(() => {
    if (hosts.length === 0) return;
    void refreshTaskWorkspaces();
  }, [hostFingerprint, refreshTaskWorkspaces]);
  const prevSessionsLoadedRef = useRef(sessionsLoaded);
  useEffect(() => {
    const becameLoaded = sessionsLoaded && !prevSessionsLoadedRef.current;
    prevSessionsLoadedRef.current = sessionsLoaded;
    if (becameLoaded) {
      void refreshTaskWorkspaces();
    }
  }, [sessionsLoaded, refreshTaskWorkspaces]);

  const activeTaskWorkspace = useMemo(() => {
    const parsed = parseTaskWorkspaceKey(activeWorkspaceKey);
    if (!parsed) return null;
    return taskWorkspaces.find((entry) => entry.id === parsed.taskWorkspaceId) ?? null;
  }, [activeWorkspaceKey, taskWorkspaces]);

  const upsertLocal = useCallback((updated: TaskWorkspace) => {
    setTaskWorkspaces((current) => {
      const exists = current.some((entry) => entry.id === updated.id);
      return exists
        ? current.map((entry) => (entry.id === updated.id ? updated : entry))
        : [updated, ...current];
    });
  }, []);

  const openCreateDialog = useCallback(
    (target: CreateTaskWorkspaceTarget) => {
      createdWorktree.current = null;
      setDialogError('');
      setRenameTarget(null);
      setTagsTarget(null);
      setCreateTarget(target);
    },
    [],
  );

  const openRenameDialog = useCallback((workspace: TaskWorkspace) => {
    setDialogError('');
    setCreateTarget(null);
    setTagsTarget(null);
    setRenameTarget(workspace);
  }, []);

  const openTagsDialog = useCallback((workspace: TaskWorkspace) => {
    setDialogError('');
    setCreateTarget(null);
    setRenameTarget(null);
    setTagsTarget(workspace);
  }, []);

  const submitCreate = useCallback(
    async (input: {
      hostId: string;
      projectCwd: string;
      title: string;
      createWorktree: boolean;
      branchName: string;
    }) => {
      setBusy(true);
      setDialogError('');
      try {
        let worktreePath: string | null = null;
        let branchName: string | null = input.branchName || null;
        let projectCwd = input.projectCwd;

        if (input.createWorktree) {
          const key = JSON.stringify([input.hostId, input.projectCwd, input.branchName]);
          if (createdWorktree.current?.key !== key) {
            const wt = await api.gitCreateWorktree(input.hostId, {
              cwd: input.projectCwd,
              branchName: input.branchName || undefined,
            });
            createdWorktree.current = { key, path: wt.worktreePath, branch: wt.branch, cwd: wt.repoRoot || input.projectCwd };
          }
          worktreePath = createdWorktree.current.path;
          branchName = createdWorktree.current.branch;
          projectCwd = createdWorktree.current.cwd;
          onRefreshProjects?.();
        }

        const response = await api.createTaskWorkspace({
          hostId: input.hostId,
          projectCwd,
          title: input.title,
          branchName,
          worktreePath,
        });
        upsertLocal(response.taskWorkspace);
        createdWorktree.current = null;
        setCreateTarget(null);
        onSelectTaskWorkspace?.(response.taskWorkspace);
      } catch (cause: unknown) {
        setDialogError(messageOf(cause, t('workspace.taskDialog.errorCreate')));
      } finally {
        setBusy(false);
      }
    },
    [onRefreshProjects, onSelectTaskWorkspace, t, upsertLocal],
  );

  const submitRename = useCallback(
    async (workspace: TaskWorkspace, title: string) => {
      setBusy(true);
      setDialogError('');
      try {
        const response = await api.updateTaskWorkspace(workspace.id, { title });
        upsertLocal(response.taskWorkspace);
        setRenameTarget(null);
      } catch (cause: unknown) {
        setDialogError(messageOf(cause, t('workspace.taskDialog.errorUpdate')));
      } finally {
        setBusy(false);
      }
    },
    [t, upsertLocal],
  );

  const submitTags = useCallback(
    async (workspace: TaskWorkspace, tags: string[]) => {
      setBusy(true);
      setDialogError('');
      try {
        const response = await api.updateTaskWorkspace(workspace.id, { tags });
        upsertLocal(response.taskWorkspace);
        setTagsTarget(null);
      } catch (cause: unknown) {
        setDialogError(messageOf(cause, t('workspace.taskDialog.errorUpdate')));
      } finally {
        setBusy(false);
      }
    },
    [t, upsertLocal],
  );

  const toggleArchive = useCallback(
    async (workspace: TaskWorkspace, archived: boolean) => {
      try {
        const response = await api.updateTaskWorkspace(workspace.id, { archived });
        upsertLocal(response.taskWorkspace);
      } catch (cause: unknown) {
        setError(messageOf(cause, t('workspace.taskDialog.errorUpdate')));
      }
    },
    [setError, t, upsertLocal],
  );

  const openFolderForTaskWorkspace = useCallback(
    async (workspace: TaskWorkspace) => {
      try {
        await api.openTaskWorkspaceFolder(workspace.id);
      } catch (cause: unknown) {
        setError(messageOf(cause, t('workspace.taskDialog.errorOpenFolder')));
      }
    },
    [setError, t],
  );

  const openFolderForDirectory = useCallback(
    async (hostId: string, cwd: string) => {
      try {
        await api.openHostFolder(hostId, cwd);
      } catch (cause: unknown) {
        setError(messageOf(cause, t('workspace.taskDialog.errorOpenFolder')));
      }
    },
    [setError, t],
  );

  const bindSessionToTaskWorkspace = useCallback(
    async (
      taskWorkspaceId: string,
      hostId: string,
      session: Pick<SessionSummary, 'id' | 'provider'>,
    ) => {
      const provider: ProviderId =
        session.provider ??
        (session.id.startsWith('agy:')
          ? 'agy'
          : session.id.startsWith('claude:')
            ? 'claude-code'
            : 'codex');
      try {
        const response = await api.updateTaskWorkspaceSession(taskWorkspaceId, {
          action: 'bind',
          hostId,
          sessionId: session.id,
          provider,
        });
        upsertLocal(response.taskWorkspace);
      } catch {
        /* best-effort bind */
      }
    },
    [upsertLocal],
  );

  return {
    taskWorkspaces,
    activeTaskWorkspace,
    createTarget,
    renameTarget,
    tagsTarget,
    busy,
    dialogError,
    modalOpen: Boolean(createTarget || renameTarget || tagsTarget),
    refreshTaskWorkspaces,
    upsertLocal,
    openCreateDialog,
    openRenameDialog,
    openTagsDialog,
    closeCreate: () => setCreateTarget(null),
    closeRename: () => setRenameTarget(null),
    closeTags: () => setTagsTarget(null),
    submitCreate,
    submitRename,
    submitTags,
    toggleArchive,
    openFolderForTaskWorkspace,
    openFolderForDirectory,
    bindSessionToTaskWorkspace,
  };
}
