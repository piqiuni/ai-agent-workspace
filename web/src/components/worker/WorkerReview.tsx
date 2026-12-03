import { Check, GitBranch, X } from 'lucide-react';
import type { CodexWorkerReview, CodexWorkerSnapshot } from '../../lib/api';
import { useT } from '../../i18n/store';
import { Spinner } from '../ui';

export function WorkerReview({
  worker,
  review,
  error,
  loading,
  busy,
  checked,
  onChecked,
  onConfirm,
  onCreateCandidate,
  onAbandon,
  onClose,
}: {
  worker: CodexWorkerSnapshot;
  review: CodexWorkerReview | null;
  error: string;
  loading: boolean;
  busy: boolean;
  checked: boolean;
  onChecked: (value: boolean) => void;
  onConfirm: () => void;
  onCreateCandidate: () => void;
  onAbandon: () => void;
  onClose: () => void;
}) {
  const { t } = useT();
  return (
    <section className="worker-review" aria-label={t('worker.reviewTitle')}>
      <header className="worker-review__head">
        <span>
          {t('worker.reviewTitle')} · {worker.execution.executionId.slice(0, 8)}
        </span>
        <button
          type="button"
          className="button button--small"
          onClick={onClose}
        >
          {t('common.action.close')}
        </button>
      </header>
      {error ? <div className="field-error">{error}</div> : null}
      {loading ? (
        <div className="worker-review__loading">
          <Spinner />
          {t('worker.reviewLoading')}
        </div>
      ) : null}
      {review ? (
        <>
          <div className="worker-review__meta">
            <span className={`worker-review__state worker-review__state--${review.state}`}>
              {t(`worker.review.state.${review.state}`)}
            </span>
            <span>
              {t('worker.review.files', {
                count: worker.worker?.worktree?.changedFiles.length ?? 0,
              })}
            </span>
          </div>
          <div className="worker-review__grid">
            <div className="worker-review__field">
              <span>{t('worker.review.treeHash')}</span>
              <code>{review.treeHash}</code>
            </div>
            <div className="worker-review__field">
              <span>{t('worker.review.source')}</span>
              <code>{review.sourceBranch} · {review.sourceHead}</code>
            </div>
            <div className="worker-review__field">
              <span>{t('worker.review.worker')}</span>
              <code>{review.workerBranch} · {review.workerHead}</code>
            </div>
            <div className="worker-review__field">
              <span>{t('worker.review.workerBase')}</span>
              <code>{review.workerBaseCommit}</code>
            </div>
            {review.candidateBranch ? (
              <div className="worker-review__field is-wide">
                <span>{t('worker.review.candidate')}</span>
                <code>
                  {review.candidateBranch}
                  {review.candidateCommit ? ` · ${review.candidateCommit}` : ''}
                </code>
              </div>
            ) : null}
          </div>
          {review.error ? (
            <div className="field-error">{review.error}</div>
          ) : null}
          {review.state === 'draft' ? (
            <label className="worker-review__check">
              <input
                type="checkbox"
                checked={checked}
                onChange={(event) => onChecked(event.target.checked)}
              />
              {t('worker.review.checked')}
            </label>
          ) : null}
          <div className="worker-review__actions">
            {review.state === 'draft' ? (
              <button
                type="button"
                className="button button--small button--accent"
                disabled={!checked || busy}
                onClick={onConfirm}
              >
                {busy ? <Spinner /> : <Check size={12} aria-hidden="true" />}
                {t('worker.review.confirm')}
              </button>
            ) : null}
            {review.state === 'confirmed' ? (
              <button
                type="button"
                className="button button--small button--accent"
                disabled={busy}
                onClick={onCreateCandidate}
              >
                {busy ? <Spinner /> : <GitBranch size={12} aria-hidden="true" />}
                {t('worker.review.createCandidate')}
              </button>
            ) : null}
            {review.state === 'draft' || review.state === 'confirmed' ? (
              <button
                type="button"
                className="button button--small button--danger"
                disabled={busy}
                onClick={onAbandon}
              >
                <X size={12} aria-hidden="true" />
                {t('worker.review.abandon')}
              </button>
            ) : null}
          </div>
        </>
      ) : null}
    </section>
  );
}
