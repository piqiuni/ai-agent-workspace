import { AlertTriangle, RefreshCw, X } from 'lucide-react';
import { desktopBridge } from '../lib/desktop';
import type { PopoutRouteErrorCode } from '../lib/popoutRoute';
import { useT } from '../i18n/store';
import type { MessageKey } from '../i18n/types';

function errorDetailKey(error: PopoutRouteErrorCode | null): MessageKey {
  switch (error) {
    case 'missing_host':
      return 'popout.error.missingHost';
    case 'missing_session':
      return 'popout.error.missingSession';
    case 'invalid_host':
      return 'popout.error.invalidHost';
    case 'invalid_session':
      return 'popout.error.invalidSession';
    default:
      return 'popout.error.invalidLink';
  }
}

export function PopoutRouteErrorView({
  error,
  onRetry,
}: {
  error: PopoutRouteErrorCode | null;
  onRetry?: () => void;
}) {
  const { t } = useT();
  const retry = () => {
    if (onRetry) onRetry();
    else window.location.reload();
  };
  return (
    <div className="popout-shell" data-testid="popout-route-error">
      <header className="popout-shell__header" data-tauri-drag-region>
        <div className="popout-shell__identity" data-tauri-drag-region>
          <span className="popout-shell__title">{t('popout.error.title')}</span>
        </div>
        <div className="popout-shell__actions" data-tauri-drag-region="false">
          <button
            type="button"
            className="button button--small button--ghost"
            onClick={() => void desktopBridge.window.close()}
          >
            <X size={12} aria-hidden="true" />
            <span>{t('popout.error.close')}</span>
          </button>
        </div>
      </header>
      <main className="popout-shell__body popout-shell__route-error">
        <section className="workbench-start session-open-state" role="alert">
          <p className="workbench-start__scope">
            <AlertTriangle size={13} aria-hidden="true" />
            <span>{t('popout.error.title')}</span>
          </p>
          <p className="workbench-start__detail">{t(errorDetailKey(error))}</p>
          <div className="session-open-state__actions">
            <button
              type="button"
              className="button button--small button--accent"
              data-testid="popout-route-retry"
              onClick={retry}
            >
              <RefreshCw size={12} aria-hidden="true" />
              {t('popout.error.retry')}
            </button>
          </div>
        </section>
      </main>
    </div>
  );
}
