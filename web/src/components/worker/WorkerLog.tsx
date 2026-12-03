import { RefreshCw } from 'lucide-react';
import type { CodexWorkerSnapshot } from '../../lib/api';
import { useT } from '../../i18n/store';

export function WorkerLog({
  worker,
  stream,
  text,
  truncated,
  onRefresh,
  onClose,
}: {
  worker: CodexWorkerSnapshot;
  stream: 'stdout' | 'stderr' | 'result';
  text: string;
  truncated: boolean;
  onRefresh: () => void;
  onClose: () => void;
}) {
  const { t } = useT();
  return (
    <section className="worker-log" aria-label={t('worker.logTitle')}>
      <header className="worker-log__head">
        <span>
          {t('worker.logTitle')} · {stream} · {worker.execution.executionId.slice(0, 8)}
        </span>
        <button
          type="button"
          className="button button--small"
          onClick={onRefresh}
        >
          <RefreshCw size={12} aria-hidden="true" />
          {t('common.action.refresh')}
        </button>
        <button
          type="button"
          className="button button--small"
          onClick={onClose}
        >
          {t('common.action.close')}
        </button>
      </header>
      {truncated ? (
        <div className="field-hint">{t('worker.logTruncated')}</div>
      ) : null}
      <pre className="worker-log__text">{text}</pre>
    </section>
  );
}
