import { useState } from 'react';
import { createPortal } from 'react-dom';
import { GitBranch, X } from 'lucide-react';
import { api, type ProviderId, type TaskWorkspace, type Workspace } from '../../lib/api';
import { IconButton } from '../../components/ui';
import { SOVREL_FORK_SESSION_EVENT, type ForkSessionEventDetail } from '../../lib/sessionContextMenu';
import { normalizeWorkspacePath } from '../../lib/workspaceTabs';
import { useT } from '../../i18n/store';
import '../../i18n/uxOverhaulCatalogs';

export interface DraggedSessionPayload {
  hostId: string;
  sessionId: string;
  provider: ProviderId;
  cwd: string | null;
  sourceTaskId?: string | null;
  title?: string | null;
}

export interface MoveSessionWorktreeDialogProps {
  payload: DraggedSessionPayload;
  targetTask: TaskWorkspace;
  candidateTasks?: readonly TaskWorkspace[];
  workspaces: readonly Workspace[];
  mode: 'confirm-cross-worktree' | 'pick-task';
  onSelectTargetTask?: (task: TaskWorkspace) => void;
  onClose: () => void;
}

function norm(raw: string | null | undefined): string {
  return normalizeWorkspacePath(raw).toLowerCase();
}

export function MoveSessionWorktreeDialog({
  payload,
  targetTask,
  candidateTasks = [],
  workspaces,
  mode,
  onSelectTargetTask,
  onClose,
}: MoveSessionWorktreeDialogProps) {
  const { t } = useT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [pickedId, setPickedId] = useState(candidateTasks[0]?.id ?? targetTask.id);

  const rebindOnly = async (dest: TaskWorkspace) => {
    setBusy(true);
    setError('');
    try {
      if (payload.sourceTaskId && payload.sourceTaskId !== dest.id) {
        await api.updateTaskWorkspaceSession(payload.sourceTaskId, {
          action: 'unbind',
          hostId: payload.hostId,
          sessionId: payload.sessionId,
        });
      }
      await api.updateTaskWorkspaceSession(dest.id, {
        action: 'bind',
        hostId: payload.hostId,
        sessionId: payload.sessionId,
        provider: payload.provider,
      });
      window.dispatchEvent(new Event('task-workspace-binding-changed'));
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const forkIntoTarget = async (dest: TaskWorkspace) => {
    setBusy(true);
    setError('');
    try {
      const targetRoot = dest.worktreePath || dest.projectCwd;
      const targetNorm = norm(targetRoot);
      const matchedWs = workspaces.find(
        (ws) => ws.hostId === dest.hostId && norm(ws.cwd) === targetNorm,
      );
      if (matchedWs) {
        const nativeId = payload.sessionId.replace(/^(?:agy:|claude:)/, '');
        const created = await api.createConversationFork({
          source: {
            providerId: payload.provider,
            hostId: payload.hostId,
            nativeId,
          },
          target: {
            providerId: payload.provider,
            hostId: dest.hostId,
            workspaceId: matchedWs.id,
          },
          kind: 'auto',
        });
        await api.updateTaskWorkspaceSession(dest.id, {
          action: 'bind',
          hostId: dest.hostId,
          sessionId: created.session.id,
          provider: payload.provider,
        });
        window.dispatchEvent(new Event('task-workspace-binding-changed'));
        onClose();
        return;
      }
      window.dispatchEvent(
        new CustomEvent<ForkSessionEventDetail>(SOVREL_FORK_SESSION_EVENT, {
          detail: {
            hostId: payload.hostId,
            session: {
              id: payload.sessionId,
              hostId: payload.hostId,
              provider: payload.provider,
              cwd: targetRoot,
              title: payload.title || payload.sessionId,
            } as never,
            mode: 'worktree',
          },
        }),
      );
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  if (mode === 'pick-task') {
    const chosen = candidateTasks.find((tw) => tw.id === pickedId) ?? targetTask;
    return createPortal(
      <div className="dialog-layer" role="presentation">
        <div className="dialog task-ws-dialog" role="dialog" aria-modal="true" aria-label={t('workspace.move.menuLabel')} data-testid="move-session-picker-dialog">
          <header className="dialog-head">
            <h2>{t('workspace.move.menuLabel')}</h2>
            <IconButton icon={X} disabled={busy} label={t('common.action.close')} onClick={onClose} />
          </header>
          <div className="dialog-body">
            <label className="field">
              <span>{t('workspace.import.targetTask')}</span>
              <select value={chosen.id} onChange={(e) => setPickedId(e.target.value)}>
                {candidateTasks.map((tw) => (
                  <option key={tw.id} value={tw.id}>
                    {tw.title}{tw.branchName ? ` (${tw.branchName})` : ''}
                  </option>
                ))}
              </select>
            </label>
            <div className="dialog-foot">
              <button type="button" className="button button--small" onClick={onClose}>{t('workspace.move.cancel')}</button>
              <button
                type="button"
                className="button button--small button--accent"
                onClick={() => onSelectTargetTask?.(chosen)}
              >
                {t('workspace.worktree.bindThis')}
              </button>
            </div>
          </div>
        </div>
      </div>,
      document.body,
    );
  }

  return createPortal(
    <div className="dialog-layer" role="presentation">
      <div className="dialog task-ws-dialog" role="dialog" aria-modal="true" aria-label={t('workspace.move.title')} data-testid="move-session-worktree-dialog">
        <header className="dialog-head">
          <h2>{t('workspace.move.title')}</h2>
          <IconButton icon={X} disabled={busy} label={t('common.action.close')} onClick={onClose} />
        </header>
        <div className="dialog-body">
          <p>{t('workspace.move.desc')}</p>
          <div className="task-ws-repo-worktrees__row">
            <GitBranch size={12} aria-hidden="true" />
            <span>{targetTask.title}</span>
            <span className="ws-import-row__meta">{targetTask.worktreePath || targetTask.projectCwd}</span>
          </div>
          {error ? <p role="alert">{error}</p> : null}
          <div className="dialog-foot">
            <button type="button" className="button button--small" disabled={busy} onClick={onClose}>
              {t('workspace.move.cancel')}
            </button>
            <button type="button" className="button button--small" disabled={busy} onClick={() => void rebindOnly(targetTask)}>
              {t('workspace.move.rebindOnly')}
            </button>
            <button type="button" className="button button--small button--accent" disabled={busy} onClick={() => void forkIntoTarget(targetTask)}>
              {t('workspace.move.forkIntoTarget')}
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
