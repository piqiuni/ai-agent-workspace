import { useCallback, useState } from 'react';
import { api, type Host, type SessionSummary, type TaskWorkspace, type Workspace } from '../../lib/api';
import { normalizeWorkspacePath } from '../../lib/workspaceTabs';
import { WorkspaceImportDialog } from './WorkspaceImportDialog';
import { MoveSessionWorktreeDialog, type DraggedSessionPayload } from './MoveSessionWorktreeDialog';

function normPath(raw: string | null | undefined): string {
  return normalizeWorkspacePath(raw).toLowerCase();
}

export function isCrossWorktreeMove(
  payload: DraggedSessionPayload,
  targetTask: TaskWorkspace,
): boolean {
  if (!targetTask.worktreePath) return false;
  if (!payload.cwd) return false;
  return normPath(payload.cwd) !== normPath(targetTask.worktreePath);
}

export function useWorkspaceImportAndMove(input: {
  hosts: readonly Host[];
  workspaces: readonly Workspace[];
  taskWorkspaces: readonly TaskWorkspace[];
  sessionsByHost: ReadonlyMap<string, readonly SessionSummary[]>;
  hostFilter: string;
}) {
  const { hosts, workspaces, taskWorkspaces, sessionsByHost } = input;
  const [importTargetTask, setImportTargetTask] = useState<TaskWorkspace | null>(null);
  const [moveState, setMoveState] = useState<{
    mode: 'confirm-cross-worktree' | 'pick-task';
    payload: DraggedSessionPayload;
    targetTask: TaskWorkspace;
  } | null>(null);

  const performDirectRebind = useCallback(
    async (payload: DraggedSessionPayload, targetTask: TaskWorkspace) => {
      if (payload.sourceTaskId && payload.sourceTaskId !== targetTask.id) {
        await api.updateTaskWorkspaceSession(payload.sourceTaskId, {
          action: 'unbind',
          hostId: payload.hostId,
          sessionId: payload.sessionId,
        }).catch(() => undefined);
      }
      await api.updateTaskWorkspaceSession(targetTask.id, {
        action: 'bind',
        hostId: payload.hostId,
        sessionId: payload.sessionId,
        provider: payload.provider,
      }).catch(() => undefined);
      window.dispatchEvent(new Event('task-workspace-binding-changed'));
    },
    [],
  );

  const handleDropSessionOnTask = useCallback(
    (payload: DraggedSessionPayload, targetTask: TaskWorkspace) => {
      if (payload.hostId !== targetTask.hostId || payload.sourceTaskId === targetTask.id) return;
      if (isCrossWorktreeMove(payload, targetTask)) {
        setMoveState({ mode: 'confirm-cross-worktree', payload, targetTask });
        return;
      }
      void performDirectRebind(payload, targetTask);
    },
    [performDirectRebind],
  );

  const requestMoveSession = useCallback(
    (payload: DraggedSessionPayload) => {
      const candidates = taskWorkspaces.filter(
        (tw) => !tw.archived && tw.hostId === payload.hostId && tw.id !== payload.sourceTaskId,
      );
      if (candidates.length === 0) return;
      setMoveState({ mode: 'pick-task', payload, targetTask: candidates[0]! });
    },
    [taskWorkspaces],
  );

  const candidatesForMove = moveState
    ? taskWorkspaces.filter(
        (tw) => !tw.archived && tw.hostId === moveState.payload.hostId && tw.id !== moveState.payload.sourceTaskId,
      )
    : [];

  const modals = (
    <>
      {importTargetTask ? (
        <WorkspaceImportDialog
          targetTask={importTargetTask}
          hosts={hosts}
          taskWorkspaces={taskWorkspaces}
          sessionsByHost={sessionsByHost}
          onClose={() => setImportTargetTask(null)}
        />
      ) : null}
      {moveState ? (
        <MoveSessionWorktreeDialog
          payload={moveState.payload}
          targetTask={moveState.targetTask}
          candidateTasks={candidatesForMove}
          workspaces={workspaces}
          mode={moveState.mode}
          onSelectTargetTask={(chosen) => {
            if (isCrossWorktreeMove(moveState.payload, chosen)) {
              setMoveState({ mode: 'confirm-cross-worktree', payload: moveState.payload, targetTask: chosen });
            } else {
              void performDirectRebind(moveState.payload, chosen).finally(() => setMoveState(null));
            }
          }}
          onClose={() => setMoveState(null)}
        />
      ) : null}
    </>
  );

  return {
    openImportForTask: (tw: TaskWorkspace) => setImportTargetTask(tw),
    handleDropSessionOnTask,
    requestMoveSession,
    modals,
  };
}
