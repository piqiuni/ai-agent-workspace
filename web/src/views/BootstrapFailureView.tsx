import { RefreshCw } from 'lucide-react';
import { useT } from '../i18n/store';

export function BootstrapFailureView({ detail }: { detail: string }) {
  const { t } = useT();
  return (
    <div className="boot-view" data-testid="bootstrap-failure">
      <div className="boot-error" role="alert">
        <span>{t('auth.boot.startupFailed')}</span>
        {detail ? <span className="boot-error__detail">{detail}</span> : null}
        <button
          type="button"
          className="button button--small button--accent"
          onClick={() => window.location.reload()}
        >
          <RefreshCw size={12} aria-hidden="true" />
          {t('auth.boot.reload')}
        </button>
      </div>
    </div>
  );
}
