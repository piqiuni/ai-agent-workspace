import { ChevronDown, ChevronRight, RotateCcw, ShieldAlert } from 'lucide-react';
import type { CheckpointDiffResponse, TurnCheckpointSummary } from '../lib/api';
import { useT } from '../i18n/store';
import { Spinner } from './ui';

export type DiffLineKind = 'add' | 'del' | 'hunk' | 'ctx';

export function classifyDiffLine(line: string): DiffLineKind {
  if (line.startsWith('@@')) return 'hunk';
  if (line.startsWith('+') && !line.startsWith('+++')) return 'add';
  if (line.startsWith('-') && !line.startsWith('---')) return 'del';
  return 'ctx';
}

export function formatCheckpointTime(createdAt: number, locale: string): string {
  try {
    return new Intl.DateTimeFormat(locale, {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).format(new Date(createdAt));
  } catch {
    return new Date(createdAt).toISOString();
  }
}

export interface CheckpointTimelineItemProps {
  item: TurnCheckpointSummary;
  ordinal?: number;
  expanded: boolean;
  diff: CheckpointDiffResponse | null;
  diffLoading: boolean;
  diffError: string;
  confirming: boolean;
  restoring: boolean;
  onToggleDiff: (turnKey: string) => void;
  onToggleConfirm: (turnKey: string) => void;
  onCancelConfirm: () => void;
  onConfirmRestore: (turnKey: string) => void;
}

export function CheckpointTimelineItem(props: CheckpointTimelineItemProps) {
  const {
    item,
    ordinal,
    expanded,
    diff,
    diffLoading,
    diffError,
    confirming,
    restoring,
    onToggleDiff,
    onToggleConfirm,
    onCancelConfirm,
    onConfirmRestore,
  } = props;
  const { t, locale } = useT();

  return (
    <li
      className={`checkpoint-card${expanded ? ' is-expanded' : ''}`}
      data-checkpoint-key={item.turnKey}
    >
      <div className="checkpoint-card__top">
        <div className="checkpoint-card__meta">
          <div className="checkpoint-card__badges">
            <span
              className={`checkpoint-badge${
                item.kind === 'pre-restore' ? ' checkpoint-badge--backup' : ''
              }`}
            >
              {item.kind === 'pre-restore'
                ? t('checkpoints.badge.backup')
                : t('checkpoints.badge.turn', { index: ordinal ?? 1 })}
            </span>
            <span className="checkpoint-card__time">
              {formatCheckpointTime(item.createdAt, locale)}
            </span>
            <span className="checkpoint-card__files">
              {t('checkpoints.meta.filesChanged', { count: item.filesChanged })}
            </span>
          </div>
          {item.label ? <p className="checkpoint-card__label">{item.label}</p> : null}
          <span className="checkpoint-card__ref" title={item.ref}>
            {item.turnKey} · {item.commitOid.slice(0, 8)}
          </span>
        </div>
      </div>

      <div className="checkpoint-card__actions">
        <button
          type="button"
          className="button button--small"
          aria-expanded={expanded}
          onClick={() => onToggleDiff(item.turnKey)}
        >
          {expanded ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
          <span>{expanded ? t('checkpoints.action.hideDiff') : t('checkpoints.action.viewDiff')}</span>
        </button>
        <button
          type="button"
          className="button button--small"
          disabled={restoring}
          data-restore-trigger={item.turnKey}
          onClick={() => onToggleConfirm(item.turnKey)}
        >
          <RotateCcw size={13} aria-hidden="true" />
          <span>{t('checkpoints.action.restore')}</span>
        </button>
      </div>

      {confirming ? (
        <div
          className="checkpoint-confirm"
          role="alertdialog"
          aria-label={t('checkpoints.confirm.title')}
          data-testid="checkpoint-restore-confirm"
        >
          <p className="checkpoint-confirm__title">
            <ShieldAlert size={14} aria-hidden="true" />
            <span>{t('checkpoints.confirm.title')}</span>
          </p>
          <p className="checkpoint-confirm__body">
            {t('checkpoints.confirm.body', { turnKey: item.turnKey })}
          </p>
          <div className="checkpoint-confirm__actions">
            <button
              type="button"
              className="button button--small button--danger"
              disabled={restoring}
              data-confirm-restore={item.turnKey}
              onClick={() => onConfirmRestore(item.turnKey)}
            >
              {restoring ? <Spinner /> : <RotateCcw size={13} aria-hidden="true" />}
              <span>
                {restoring ? t('checkpoints.confirm.restoring') : t('checkpoints.action.confirmRestore')}
              </span>
            </button>
            <button
              type="button"
              className="button button--small"
              disabled={restoring}
              onClick={onCancelConfirm}
            >
              {t('checkpoints.action.cancelRestore')}
            </button>
          </div>
        </div>
      ) : null}

      {expanded ? (
        <div className="checkpoint-diff" data-testid="checkpoint-diff-panel">
          {diffLoading ? (
            <div className="checkpoint-drawer__empty">
              <Spinner />
              <span>{t('checkpoints.diff.loading')}</span>
            </div>
          ) : diffError ? (
            <div className="checkpoint-drawer__notice checkpoint-drawer__notice--error">
              <span>{diffError}</span>
            </div>
          ) : diff && diff.files.length === 0 ? (
            <div className="checkpoint-drawer__notice">
              <span>{t('checkpoints.diff.empty')}</span>
            </div>
          ) : diff ? (
            <>
              <span className="checkpoint-diff__summary">
                {t('checkpoints.diff.summary', {
                  files: diff.stats.filesChanged,
                  insertions: diff.stats.insertions,
                  deletions: diff.stats.deletions,
                })}
              </span>
              <ul className="checkpoint-diff__files">
                {diff.files.map((file) => (
                  <li key={file.path} className="checkpoint-diff__file">
                    <span className="checkpoint-diff__file-path" title={file.path}>
                      [{file.status}] {file.path}
                    </span>
                    <span className="checkpoint-diff__file-stat">
                      <span className="checkpoint-diff__add">+{file.additions}</span>
                      <span className="checkpoint-diff__del">-{file.deletions}</span>
                    </span>
                  </li>
                ))}
              </ul>
              {diff.truncated ? (
                <div className="checkpoint-drawer__notice checkpoint-drawer__notice--warn">
                  <span>
                    {t('checkpoints.diff.truncated', {
                      shown: diff.diff.length,
                      total: diff.totalBytes,
                    })}
                  </span>
                </div>
              ) : null}
              <pre className="checkpoint-diff__code">
                <code>
                  {diff.diff.split('\n').map((line, index) => {
                    const kind = classifyDiffLine(line);
                    const cls =
                      kind === 'ctx'
                        ? 'checkpoint-diff__line'
                        : `checkpoint-diff__line checkpoint-diff__line--${kind}`;
                    return (
                      <span key={index} className={cls}>
                        {line}
                      </span>
                    );
                  })}
                </code>
              </pre>
            </>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}
