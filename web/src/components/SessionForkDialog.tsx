import { useEffect, useState } from 'react';
import '../i18n/dialogCatalogs';
import { GitBranch, Layers, MessageSquare, X } from 'lucide-react';
import {
  api, ApiError, type Host, type ProviderId, type SessionSummary, type TaskWorkspace,
} from '../lib/api';
import { IconButton, Spinner } from './ui';
import { useT } from '../i18n/store';

export type SessionForkMode = 'standard' | 'worktree';

export interface SessionForkDialogProps {
  source: SessionSummary;
  sourceHostId: string;
  hosts: Host[];
  initialMode?: SessionForkMode;
  /** A running source may be snapshotted into a context fork, never a native fork. */
  contextOnly?: boolean;
  onClose: () => void;
  onCreated: (hostId: string, session: SessionSummary) => void;
  onTaskWorkspaceCreated?: (workspace: TaskWorkspace) => void;
}

export function suggestForkBranchName(title: string): string {
  const ascii = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32);
  return ascii ? `fork/${ascii}` : '';
}

function resolveForkSource(source: SessionSummary, hostId: string) {
  if (source.provider !== 'codex' && source.provider !== 'agy') return null;
  const nativeId =
    source.nativeId ?? source.conversationId ??
    (source.provider === 'agy' ? source.id.replace(/^agy:/, '') : source.id);
  return nativeId ? { providerId: source.provider, hostId, nativeId } : null;
}

export function SessionForkDialog({
  source,
  sourceHostId,
  hosts,
  initialMode = 'standard',
  contextOnly = false,
  onClose,
  onCreated,
  onTaskWorkspaceCreated,
}: SessionForkDialogProps) {
  const { t } = useT();
  const [mode, setMode] = useState<SessionForkMode>(initialMode);
  const [branchName, setBranchName] = useState(() => suggestForkBranchName(source.title || ''));
  const [createTaskWs, setCreateTaskWs] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const host = hosts.find((entry) => entry.id === sourceHostId) ?? null;
  const canWorktree = Boolean(host?.kind === 'local' && source.cwd);
  const sourceRef = resolveForkSource(source, sourceHostId);
  const nativeForkBlocked = source.status === 'running' && !contextOnly;
  const targetProvider: ProviderId =
    source.provider === 'agy' || source.provider === 'claude-code' ? source.provider : 'codex';

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busy) {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [busy, onClose]);

  const handleSubmit = async () => {
    if (busy || nativeForkBlocked || (mode === 'worktree' && !canWorktree)) return;
    setBusy(true);
    setError('');
    try {
      let targetWorkspaceId: string | null = source.workspaceId ?? null;
      let worktreeInfo: { repoRoot: string; worktreePath: string; branch: string } | null = null;
      if (mode === 'worktree' && source.cwd) {
        const wt = await api.gitCreateWorktree(sourceHostId, {
          cwd: source.cwd,
          branchName: branchName.trim() || undefined,
        });
        targetWorkspaceId = wt.workspace.id;
        worktreeInfo = {
          repoRoot: wt.repoRoot || source.cwd,
          worktreePath: wt.worktreePath,
          branch: wt.branch,
        };
      }

      let createdSession: SessionSummary;
      if (sourceRef && (targetProvider === 'codex' || targetProvider === 'agy')) {
        const target = { providerId: targetProvider, hostId: sourceHostId, workspaceId: targetWorkspaceId };
        const kind = contextOnly ? 'context' : 'auto';
        const previewRes = await api.forkPreview({ source: sourceRef, target, turns: 6, kind });
        const forkRes = await api.createConversationFork({
          source: sourceRef,
          target,
          turns: 6,
          previewHash: previewRes.preview.contextHash,
          kind,
        });
        createdSession = forkRes.session;
      } else {
        const created = await api.createSession(sourceHostId, {
          provider: targetProvider === 'agy' ? 'agy' : 'codex',
          workspaceId: targetWorkspaceId,
          cwd: worktreeInfo?.worktreePath ?? source.cwd ?? undefined,
        });
        createdSession = created.session;
      }

      if (worktreeInfo && createTaskWs) {
        try {
          const title = (branchName.trim() || `${source.title || 'Branch'} (${worktreeInfo.branch})`).slice(0, 140);
          const twRes = await api.createTaskWorkspace({
            hostId: sourceHostId,
            projectCwd: worktreeInfo.repoRoot,
            worktreePath: worktreeInfo.worktreePath,
            branchName: worktreeInfo.branch,
            title,
            initialSessions: [{ hostId: sourceHostId, sessionId: createdSession.id, provider: targetProvider }],
          });
          onTaskWorkspaceCreated?.(twRes.taskWorkspace);
        } catch {
          /* task workspace linking is non-fatal after worktree creation */
        }
      }

      onCreated(sourceHostId, createdSession);
      onClose();
    } catch (cause) {
      setError(cause instanceof ApiError || cause instanceof Error ? cause.message : t('dialog.fork.error.create'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="dialog-layer"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <section
        className="dialog session-fork-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="session-fork-dialog-title"
        data-testid="session-fork-dialog"
      >
        <header className="dialog-head">
          <h2 id="session-fork-dialog-title">{t('dialog.fork.dualTitle')}</h2>
          <IconButton icon={X} label={t('dialog.fork.close')} onClick={onClose} />
        </header>

        <div className="dialog-body session-fork-dialog__body">
          <div className="fork-source-summary">
            <span>{t('dialog.fork.sourceConversation')}</span>
            <strong>{source.title || t('dialog.fork.untitled')}</strong>
            <small>{source.cwd || sourceHostId}</small>
          </div>
          {nativeForkBlocked ? (
            <div className="field-error">{t('dialog.fork.waitTurn')}</div>
          ) : null}
          {contextOnly ? (
            <>
              <p className="field-hint">{t('dialog.fork.runningContextSnapshot')}</p>
              <p className="field-hint">{t('dialog.fork.contextHint')}</p>
            </>
          ) : null}

          <div className="session-fork-options" role="radiogroup" aria-label={t('dialog.fork.modeLabel')}>
            <button
              type="button"
              role="radio"
              aria-checked={mode === 'standard'}
              className={`session-fork-option${mode === 'standard' ? ' is-selected' : ''}`}
              data-fork-mode="standard"
              onClick={() => setMode('standard')}
            >
              <span className="session-fork-option__head">
                <MessageSquare size={15} aria-hidden="true" />
                <strong>{t('dialog.fork.modeStandardTitle')}</strong>
              </span>
              <span className="session-fork-option__desc">{t('dialog.fork.modeStandardDesc')}</span>
            </button>

            <button
              type="button"
              role="radio"
              aria-checked={mode === 'worktree'}
              className={`session-fork-option${mode === 'worktree' ? ' is-selected' : ''}`}
              data-fork-mode="worktree"
              disabled={!canWorktree}
              onClick={() => setMode('worktree')}
            >
              <span className="session-fork-option__head">
                <GitBranch size={15} aria-hidden="true" />
                <strong>{t('dialog.fork.modeWorktreeTitle')}</strong>
              </span>
              <span className="session-fork-option__desc">
                {canWorktree ? t('dialog.fork.modeWorktreeDesc') : t('dialog.fork.modeWorktreeUnavailable')}
              </span>
            </button>
          </div>

          {mode === 'worktree' && canWorktree ? (
            <div className="session-fork-worktree-fields">
              <label className="field">
                <span className="field-label">{t('dialog.fork.worktreeBranchLabel')}</span>
                <input
                  type="text"
                  maxLength={120}
                  value={branchName}
                  placeholder={t('dialog.fork.worktreeBranchPlaceholder')}
                  data-fork-branch-input="true"
                  onChange={(event) => setBranchName(event.target.value)}
                />
              </label>
              <label className="task-ws-dialog__checkbox">
                <input
                  type="checkbox"
                  checked={createTaskWs}
                  onChange={(event) => setCreateTaskWs(event.target.checked)}
                />
                <Layers size={13} aria-hidden="true" />
                <span>{t('dialog.fork.worktreeCreateTaskWs')}</span>
              </label>
            </div>
          ) : null}

          {error ? <div className="field-error">{error}</div> : null}
        </div>

        <footer className="dialog-foot">
          <button type="button" className="button button--small" disabled={busy} onClick={onClose}>
            {t('common.action.cancel')}
          </button>
          <button
            type="button"
            className="button button--small button--accent"
            data-fork-submit="true"
            disabled={busy || nativeForkBlocked || (mode === 'worktree' && !canWorktree)}
            onClick={() => void handleSubmit()}
          >
            {busy ? <Spinner /> : null}
            {mode === 'worktree' ? t('dialog.fork.createWorktreeAction') : t('dialog.fork.createStandardAction')}
          </button>
        </footer>
      </section>
    </div>
  );
}
