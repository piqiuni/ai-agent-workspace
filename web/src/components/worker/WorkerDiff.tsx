import type { CodexWorkerDiff, CodexWorkerSnapshot } from '../../lib/api';
import { useT } from '../../i18n/store';
import { Spinner } from '../ui';

export function WorkerDiff({
  worker,
  diff,
  error,
  loading,
  onClose,
}: {
  worker: CodexWorkerSnapshot;
  diff: CodexWorkerDiff | null;
  error: string;
  loading: boolean;
  onClose: () => void;
}) {
  const { t } = useT();
  return (
    <section className="worker-diff" aria-label={t('worker.diffTitle')}>
      <header className="worker-diff__head">
        <span>
          {t('worker.diffTitle')} · {worker.execution.executionId.slice(0, 8)}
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
        <div className="worker-diff__loading">
          <Spinner />
          {t('worker.diffLoading')}
        </div>
      ) : null}
      {diff ? (
        <>
          <div className="worker-diff__meta">
            <span>{t('worker.diffBranch', { branch: diff.branch })}</span>
            <span>{t('worker.diffFiles', { count: diff.changedFiles.length })}</span>
            <span>{t('worker.diffBytes', { bytes: diff.bytes })}</span>
          </div>
          {diff.truncated ? (
            <div className="field-hint">{t('worker.diffTruncated')}</div>
          ) : null}
          <pre className="worker-diff__stat">
            {diff.stat || t('worker.diffNoStat')}
          </pre>
          <pre className="worker-diff__text">
            {diff.patch || t('worker.diffEmpty')}
          </pre>
        </>
      ) : null}
    </section>
  );
}
