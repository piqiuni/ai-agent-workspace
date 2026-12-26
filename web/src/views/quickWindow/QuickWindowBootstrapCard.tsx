import * as React from 'react';
import { AlertCircle, RefreshCw } from 'lucide-react';
import { useT } from '../../i18n/store';
import '../../i18n/dialogCatalogs';
import '../../i18n/quickWindowCatalogs';

export function QuickWindowLoadingSkeleton() {
  const { t } = useT();
  return (
    <div
      className="quick-window__skeleton"
      role="status"
      aria-live="polite"
      aria-label={t('quickWindow.bootstrap.loading')}
      data-qw-loading-skeleton="true"
    >
      <div className="quick-window__skeleton-row">
        <span className="quick-window__skeleton-bar quick-window__skeleton-bar--short" />
        <span className="quick-window__skeleton-bar quick-window__skeleton-bar--pill" />
      </div>
      <div className="quick-window__skeleton-bar quick-window__skeleton-bar--wide" />
      <div className="quick-window__skeleton-bar quick-window__skeleton-bar--mid" />
    </div>
  );
}

export interface QuickWindowBootstrapErrorCardProps {
  message: string;
  onRetry: () => void;
}

export function QuickWindowBootstrapErrorCard({
  message,
  onRetry,
}: QuickWindowBootstrapErrorCardProps) {
  const { t } = useT();
  const isRestarting = /restarting|sidecar|failed to fetch|econnrefused|502|503|504/i.test(message);
  const friendlyMessage = isRestarting
    ? t('quickWindow.bootstrap.restarting')
    : message;
  return (
    <div
      className="quick-compose__error quick-window__bootstrap-card"
      role="alert"
      data-qw-bootstrap-error="true"
    >
      <div className="quick-window__bootstrap-icon" aria-hidden="true">
        <AlertCircle size={15} strokeWidth={1.75} />
      </div>
      <div className="quick-window__bootstrap-copy">
        <strong className="quick-window__bootstrap-title">
          {t('quickWindow.bootstrap.errorTitle')}
        </strong>
        <span className="quick-window__bootstrap-detail">{friendlyMessage}</span>
        {isRestarting && message ? (
          <details className="quick-window__bootstrap-details">
            <summary>{t('quickWindow.bootstrap.showDetails')}</summary>
            <code>{message}</code>
          </details>
        ) : null}
      </div>
      <button
        type="button"
        className="button button--small quick-window__bootstrap-retry"
        onClick={onRetry}
      >
        <RefreshCw size={12} strokeWidth={1.75} aria-hidden="true" />
        <span>{t('auth.boot.retryConnection')}</span>
      </button>
    </div>
  );
}
