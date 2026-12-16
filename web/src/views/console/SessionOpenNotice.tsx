import { AlertCircle, RefreshCw, X } from 'lucide-react';
import { Spinner } from '../../components/ui';
import { useT } from '../../i18n/store';
import {
  isSessionOpenFailure,
  isSessionOpenPending,
  type SessionOpenProgress,
} from '../../lib/sessionOpenLifecycle';

export function SessionOpenNotice({
  progress,
  onRetry,
  onCancel,
}: {
  progress: SessionOpenProgress;
  onRetry?: () => void;
  onCancel?: () => void;
}) {
  const { t } = useT();
  const pending = isSessionOpenPending(progress);
  const failed = isSessionOpenFailure(progress);
  if (!pending && !failed) return null;

  const phaseLabel =
    progress.phase === 'loading-transcript'
      ? t('console.sessionOpen.loadingTranscript')
      : progress.phase === 'restoring'
        ? t('console.sessionOpen.restoring')
        : progress.phase === 'retrying'
          ? t('console.sessionOpen.retrying', { attempt: progress.attempt })
          : progress.phase === 'timed-out'
            ? t('console.sessionOpen.timedOut')
            : progress.phase === 'failed'
              ? t('console.sessionOpen.failed')
              : t('console.sessionOpen.connecting');

  return (
    <div
      className="workbench-empty"
      role="status"
      aria-live="polite"
      data-testid="session-open-state"
      data-session-open-phase={progress.phase}
    >
      <section className="workbench-start session-open-state">
        {pending ? (
          <span className="session-loading">
            <Spinner />
            {phaseLabel}
          </span>
        ) : (
          <>
            <p className="workbench-start__scope">
              <AlertCircle size={13} aria-hidden="true" />
              <span>{phaseLabel}</span>
            </p>
            <p className="workbench-start__detail">
              {progress.detail ||
                (progress.phase === 'timed-out'
                  ? t('console.sessionOpen.timeoutDetail')
                  : t('console.sessionOpen.failedDetail'))}
            </p>
          </>
        )}
        {pending && progress.phase === 'retrying' && progress.detail ? (
          <p className="workbench-start__detail">{progress.detail}</p>
        ) : null}
        <div className="session-open-state__actions">
          {(failed || progress.phase === 'retrying') && onRetry ? (
            <button
              type="button"
              className="button button--small button--accent"
              data-testid="session-open-retry"
              onClick={onRetry}
            >
              <RefreshCw size={12} aria-hidden="true" />
              {t('console.sessionOpen.retry')}
            </button>
          ) : null}
          {onCancel ? (
            <button
              type="button"
              className="button button--small"
              data-testid="session-open-cancel"
              onClick={onCancel}
            >
              <X size={12} aria-hidden="true" />
              {t('console.sessionOpen.cancel')}
            </button>
          ) : null}
        </div>
      </section>
    </div>
  );
}
