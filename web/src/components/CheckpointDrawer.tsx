import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, GitBranch, History, Minimize2, RefreshCw, Undo2, X } from 'lucide-react';
import {
  api,
  type CheckpointDiffResponse,
  type CodexSessionActionKind,
  type TurnCheckpointSummary,
} from '../lib/api';
import { useT } from '../i18n/store';
import {
  CheckpointTimelineItem,
  classifyDiffLine,
  formatCheckpointTime,
  type DiffLineKind,
} from './CheckpointTimelineItem';
import { Spinner } from './ui';

export { classifyDiffLine, formatCheckpointTime, type DiffLineKind };

export interface CheckpointDrawerProps {
  open: boolean;
  hostId: string;
  sessionId: string;
  cwd: string | null;
  provider: 'codex' | 'agy' | 'claude-code';
  latestTurnId?: string | null;
  onClose: () => void;
  onRestored?: () => void;
  /** Optional test seams for deterministic SSR rendering without network I/O. */
  initialCheckpoints?: TurnCheckpointSummary[];
  initialSupported?: boolean;
  initialIsGitRepo?: boolean;
  initialExpandedTurnKey?: string | null;
  initialDiff?: CheckpointDiffResponse | null;
  initialConfirmTurnKey?: string | null;
}

export function computeTurnOrdinals(checkpoints: TurnCheckpointSummary[]): Map<string, number> {
  const turnsOnly = checkpoints
    .filter((item) => item.kind !== 'pre-restore')
    .slice()
    .sort((a, b) => a.createdAt - b.createdAt);
  const map = new Map<string, number>();
  turnsOnly.forEach((item, idx) => {
    map.set(item.turnKey, idx + 1);
  });
  return map;
}

export function CheckpointDrawer(props: CheckpointDrawerProps) {
  const {
    open,
    hostId,
    sessionId,
    cwd,
    provider,
    latestTurnId = null,
    onClose,
    onRestored,
    initialCheckpoints,
    initialSupported = true,
    initialIsGitRepo = true,
    initialExpandedTurnKey = null,
    initialDiff = null,
    initialConfirmTurnKey = null,
  } = props;
  const { t } = useT();

  const [checkpoints, setCheckpoints] = useState<TurnCheckpointSummary[]>(initialCheckpoints ?? []);
  const [supported, setSupported] = useState(initialSupported);
  const [isGitRepo, setIsGitRepo] = useState(initialIsGitRepo);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');

  const [expandedTurnKey, setExpandedTurnKey] = useState<string | null>(initialExpandedTurnKey);
  const [diffByTurnKey, setDiffByTurnKey] = useState<Record<string, CheckpointDiffResponse>>(
    initialExpandedTurnKey && initialDiff ? { [initialExpandedTurnKey]: initialDiff } : {},
  );
  const [diffLoadingKey, setDiffLoadingKey] = useState<string | null>(null);
  const [diffError, setDiffError] = useState('');

  const [confirmTurnKey, setConfirmTurnKey] = useState<string | null>(initialConfirmTurnKey);
  const [restoring, setRestoring] = useState(false);
  const [statusNotice, setStatusNotice] = useState<{ tone: 'ok' | 'error'; text: string } | null>(
    null,
  );
  const [codexActionBusy, setCodexActionBusy] = useState<CodexSessionActionKind | null>(null);

  const loadCheckpoints = useCallback(async () => {
    setLoading(true);
    setLoadError('');
    try {
      const response = await api.listTurnCheckpoints(hostId, sessionId, cwd);
      setSupported(response.supported);
      setIsGitRepo(response.isGitRepo);
      setCheckpoints(response.checkpoints);
    } catch (error) {
      setLoadError(
        t('checkpoints.state.loadFailed', {
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    } finally {
      setLoading(false);
    }
  }, [hostId, sessionId, cwd, t]);

  useEffect(() => {
    if (!open || initialCheckpoints !== undefined) return;
    setExpandedTurnKey(null);
    setConfirmTurnKey(null);
    setDiffByTurnKey({});
    setDiffError('');
    setStatusNotice(null);
    void loadCheckpoints();
  }, [open, loadCheckpoints, initialCheckpoints]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const turnOrdinals = computeTurnOrdinals(checkpoints);

  const handleToggleDiff = async (turnKey: string) => {
    if (expandedTurnKey === turnKey) {
      setExpandedTurnKey(null);
      return;
    }
    setExpandedTurnKey(turnKey);
    setDiffError('');
    setDiffLoadingKey(turnKey);
    try {
      const result = await api.diffTurnCheckpoint(hostId, sessionId, turnKey, { cwd });
      setDiffByTurnKey((prev) => ({ ...prev, [turnKey]: result }));
    } catch (error) {
      setDiffError(
        t('checkpoints.diff.failed', {
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    } finally {
      setDiffLoadingKey((current) => (current === turnKey ? null : current));
    }
  };

  const handleConfirmRestore = async (turnKey: string) => {
    if (restoring) return;
    setRestoring(true);
    setStatusNotice(null);
    try {
      const outcome = await api.restoreTurnCheckpoint(hostId, sessionId, turnKey, {
        cwd,
        confirm: true,
      });
      setConfirmTurnKey(null);
      setDiffByTurnKey({});
      setStatusNotice({
        tone: 'ok',
        text: t('checkpoints.restore.done', {
          count: outcome.restoredFilesCount,
          turnKey: outcome.restoredTurnKey,
          backup: outcome.backupTurnKey,
        }),
      });
      await loadCheckpoints();
      onRestored?.();
    } catch (error) {
      setStatusNotice({
        tone: 'error',
        text: t('checkpoints.restore.failed', {
          error: error instanceof Error ? error.message : String(error),
        }),
      });
    } finally {
      setRestoring(false);
    }
  };

  const handleCodexAction = async (action: CodexSessionActionKind) => {
    if (codexActionBusy) return;
    setCodexActionBusy(action);
    setStatusNotice(null);
    try {
      await api.runCodexSessionAction(hostId, sessionId, {
        action,
        turnId: action === 'revert' ? latestTurnId : null,
        cwd,
      });
      setStatusNotice({
        tone: 'ok',
        text:
          action === 'compact'
            ? t('checkpoints.codex.compactDone')
            : t('checkpoints.codex.revertDone'),
      });
      onRestored?.();
    } catch (error) {
      setStatusNotice({
        tone: 'error',
        text: t('checkpoints.codex.actionFailed', {
          error: error instanceof Error ? error.message : String(error),
        }),
      });
    } finally {
      setCodexActionBusy(null);
    }
  };

  return (
    <div
      className="checkpoint-layer"
      data-testid="checkpoint-drawer-layer"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <section
        className="checkpoint-drawer"
        role="dialog"
        aria-modal="true"
        aria-label={t('checkpoints.title')}
        data-testid="checkpoint-drawer"
      >
        <header className="checkpoint-drawer__head">
          <div className="checkpoint-drawer__title-group">
            <h2 className="checkpoint-drawer__title">
              <History size={16} aria-hidden="true" />
              <span>{t('checkpoints.title')}</span>
            </h2>
            <p className="checkpoint-drawer__subtitle">{t('checkpoints.subtitle')}</p>
          </div>
          <div className="checkpoint-drawer__head-actions">
            <button
              type="button"
              className="icon-button"
              title={t('checkpoints.action.refresh')}
              aria-label={t('checkpoints.action.refresh')}
              disabled={loading}
              onClick={() => void loadCheckpoints()}
            >
              <RefreshCw size={14} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="icon-button"
              title={t('checkpoints.action.close')}
              aria-label={t('checkpoints.action.close')}
              onClick={onClose}
            >
              <X size={15} aria-hidden="true" />
            </button>
          </div>
        </header>

        {provider === 'codex' ? (
          <div className="checkpoint-drawer__codex-bar" data-testid="checkpoint-codex-actions">
            <span className="checkpoint-drawer__section-label">{t('checkpoints.codex.section')}</span>
            <div className="checkpoint-drawer__codex-actions">
              <button
                type="button"
                className="button button--small"
                disabled={codexActionBusy !== null}
                data-codex-action="compact"
                onClick={() => void handleCodexAction('compact')}
              >
                {codexActionBusy === 'compact' ? <Spinner /> : <Minimize2 size={13} aria-hidden="true" />}
                <span>
                  {codexActionBusy === 'compact'
                    ? t('checkpoints.codex.compactRunning')
                    : t('checkpoints.action.compact')}
                </span>
              </button>
              <button
                type="button"
                className="button button--small"
                disabled={codexActionBusy !== null}
                data-codex-action="revert"
                onClick={() => void handleCodexAction('revert')}
              >
                {codexActionBusy === 'revert' ? <Spinner /> : <Undo2 size={13} aria-hidden="true" />}
                <span>
                  {codexActionBusy === 'revert'
                    ? t('checkpoints.codex.revertRunning')
                    : t('checkpoints.action.revert')}
                </span>
              </button>
            </div>
          </div>
        ) : null}

        <div className="checkpoint-drawer__body">
          {statusNotice ? (
            <div
              className={`checkpoint-drawer__notice checkpoint-drawer__notice--${statusNotice.tone}`}
              role="status"
            >
              <span>{statusNotice.text}</span>
            </div>
          ) : null}

          {loadError ? (
            <div className="checkpoint-drawer__notice checkpoint-drawer__notice--error" role="alert">
              <AlertTriangle size={14} aria-hidden="true" />
              <span>{loadError}</span>
            </div>
          ) : null}

          {loading ? (
            <div className="checkpoint-drawer__empty">
              <Spinner />
              <span>{t('checkpoints.state.loading')}</span>
            </div>
          ) : !supported ? (
            <div className="checkpoint-drawer__empty">
              <GitBranch size={15} aria-hidden="true" />
              <span>{t('checkpoints.state.remoteUnsupported')}</span>
            </div>
          ) : !isGitRepo ? (
            <div className="checkpoint-drawer__empty">
              <GitBranch size={15} aria-hidden="true" />
              <span>{t('checkpoints.state.notGitRepo')}</span>
            </div>
          ) : checkpoints.length === 0 ? (
            <div className="checkpoint-drawer__empty">
              <History size={15} aria-hidden="true" />
              <span>{t('checkpoints.state.empty')}</span>
            </div>
          ) : (
            <ol className="checkpoint-timeline" data-testid="checkpoint-timeline">
              {checkpoints.map((item) => (
                <CheckpointTimelineItem
                  key={item.turnKey}
                  item={item}
                  ordinal={turnOrdinals.get(item.turnKey)}
                  expanded={expandedTurnKey === item.turnKey}
                  diff={diffByTurnKey[item.turnKey] ?? null}
                  diffLoading={diffLoadingKey === item.turnKey}
                  diffError={diffError}
                  confirming={confirmTurnKey === item.turnKey}
                  restoring={restoring}
                  onToggleDiff={(key) => void handleToggleDiff(key)}
                  onToggleConfirm={(key) =>
                    setConfirmTurnKey((current) => (current === key ? null : key))
                  }
                  onCancelConfirm={() => setConfirmTurnKey(null)}
                  onConfirmRestore={(key) => void handleConfirmRestore(key)}
                />
              ))}
            </ol>
          )}
        </div>
      </section>
    </div>
  );
}
