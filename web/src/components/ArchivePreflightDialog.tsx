import { useEffect } from 'react';
import { AlertTriangle, CheckCircle2, X } from 'lucide-react';
import type { ArchivePreflightResult } from '../lib/api';
import { IconButton, Spinner } from './ui';
import { useT } from '../i18n/store';

export interface ArchivePreflightDialogProps {
  open: boolean;
  targetName: string;
  preflight: ArchivePreflightResult | null;
  loading: boolean;
  busy: boolean;
  error?: string;
  onCancel: () => void;
  onConfirm: () => void;
}

export function ArchivePreflightDialog({
  open,
  targetName,
  preflight,
  loading,
  busy,
  error,
  onCancel,
  onConfirm,
}: ArchivePreflightDialogProps) {
  const { t } = useT();

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onCancel();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onCancel]);

  if (!open) return null;

  const hasWarnings = Boolean(preflight && !preflight.safeToArchive);

  return (
    <div
      className="dialog-layer"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onCancel();
      }}
    >
      <div
        className="dialog archive-preflight-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={t('workspace.archivePreflight.title')}
        data-testid="archive-preflight-dialog"
      >
        <header className="dialog-head">
          <h2>{t('workspace.archivePreflight.title')}</h2>
          <IconButton icon={X} label={t('common.action.close')} onClick={onCancel} />
        </header>
        <div className="dialog-body archive-preflight__body">
          <div className="archive-preflight__target">{targetName}</div>

          {loading ? (
            <div className="archive-preflight__status">
              <Spinner />
              <span>{t('workspace.archivePreflight.checking')}</span>
            </div>
          ) : preflight ? (
            <div className="archive-preflight__summary">
              {preflight.safeToArchive && preflight.warnings.length === 0 ? (
                <div className="archive-preflight__safe">
                  <CheckCircle2 size={15} aria-hidden="true" />
                  <span>{t('workspace.archivePreflight.safeNotice')}</span>
                </div>
              ) : (
                <ul className="archive-preflight__warnings">
                  {preflight.warnings.map((warning, idx) => {
                    const text =
                      warning.code === 'uncommitted_changes'
                        ? t('workspace.archivePreflight.dirtyWarning', {
                            count: warning.count ?? preflight.git.totalChanged,
                          })
                        : warning.code === 'active_agents'
                          ? t('workspace.archivePreflight.activeAgentsWarning', {
                              count: warning.count ?? preflight.activeAgents.length,
                            })
                          : warning.code === 'worktree_bound'
                            ? t('workspace.archivePreflight.worktreeWarning')
                            : t('workspace.archivePreflight.unknownGitWarning');
                    return (
                      <li key={`${warning.code}-${idx}`} className="archive-preflight__warning-item">
                        <AlertTriangle size={14} aria-hidden="true" />
                        <span>{text}</span>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          ) : null}

          {error ? <div className="field-error">{error}</div> : null}

          <div className="dialog-foot">
            <button
              type="button"
              className="button button--small"
              disabled={busy}
              onClick={onCancel}
            >
              {t('common.action.cancel')}
            </button>
            <button
              type="button"
              className={`button button--small${hasWarnings ? ' button--danger' : ' button--accent'}`}
              disabled={loading || busy}
              data-testid="archive-preflight-confirm"
              onClick={onConfirm}
            >
              {busy ? <Spinner /> : null}
              {hasWarnings
                ? t('workspace.archivePreflight.confirmAnyway')
                : t('workspace.archivePreflight.confirm')}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
