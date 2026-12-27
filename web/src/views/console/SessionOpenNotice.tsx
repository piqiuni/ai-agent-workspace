import { AlertCircle, RefreshCw } from 'lucide-react';
import { Spinner } from '../../components/ui';
import { useT } from '../../i18n/store';
import type { MessageKey } from '../../i18n/types';
import { describeStreamDetail } from '../../lib/streamNotice';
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

  const showStreamNotice = failed || progress.phase === 'retrying';
  if (showStreamNotice) {
    const model = describeStreamDetail(progress.detail);
    const description =
      progress.phase === 'timed-out'
        ? t('console.sessionOpen.timeoutDetail')
        : model.kind === 'unknown' || model.kind === 'ended'
          ? model.kind === 'ended'
            ? t('console.streamNotice.desc.ended')
            : t('console.sessionOpen.failedDetail')
          : t(model.descriptionKey as MessageKey);
    return (
      <div
        className="stream-notice-wrap"
        role="status"
        aria-live="polite"
        data-testid="session-open-state"
        data-session-open-phase={progress.phase}
      >
        <section className="stream-notice" data-kind={model.kind}>
          <AlertCircle size={16} className="stream-notice__icon" aria-hidden="true" />
          <div className="stream-notice__body">
            <p className="stream-notice__title">{phaseLabel}</p>
            <p className="stream-notice__desc">{description}</p>
            {model.technical ? (
              <details className="stream-notice__tech">
                <summary>{t('console.streamNotice.technical')}</summary>
                <code>{model.technical}</code>
              </details>
            ) : null}
          </div>
          <div className="stream-notice__actions">
            {onRetry ? (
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
                className="button button--small button--ghost"
                data-testid="session-open-cancel"
                onClick={onCancel}
              >
                {t('console.sessionOpen.cancel')}
              </button>
            ) : null}
          </div>
        </section>
      </div>
    );
  }

  return (
    <div
      className="workbench-empty"
      role="status"
      aria-live="polite"
      data-testid="session-open-state"
      data-session-open-phase={progress.phase}
    >
      <section className="workbench-start session-open-state">
        <span className="session-loading">
          <Spinner />
          {phaseLabel}
        </span>
        <div className="session-open-state__actions">
          {onCancel ? (
            <button
              type="button"
              className="button button--small button--ghost"
              data-testid="session-open-cancel"
              onClick={onCancel}
            >
              {t('console.sessionOpen.cancel')}
            </button>
          ) : null}
        </div>
      </section>
    </div>
  );
}

