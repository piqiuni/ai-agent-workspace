import { useEffect, useState, type JSX } from 'react';
import { RefreshCw, WifiOff, X } from 'lucide-react';
import { useT } from '../i18n/store';
import {
  pwaUpdateController,
  type PwaUpdateController,
  type PwaUpdateState,
} from '../lib/pwaUpdate';

if (typeof import.meta !== 'undefined' && import.meta.env) {
  void import('../styles/components/37-pwa-update.css');
}

export interface PwaUpdateBannerProps {
  controller?: PwaUpdateController;
  stateOverride?: PwaUpdateState;
  onApplyUpdate?: () => void;
  onDismissUpdate?: () => void;
}

export function PwaUpdateBanner({
  controller = pwaUpdateController,
  stateOverride,
  onApplyUpdate,
  onDismissUpdate,
}: PwaUpdateBannerProps): JSX.Element | null {
  const { t } = useT();
  const [liveState, setLiveState] = useState<PwaUpdateState>(() => controller.getState());

  useEffect(() => {
    if (stateOverride) return;
    setLiveState(controller.getState());
    return controller.subscribe(setLiveState);
  }, [controller, stateOverride]);

  const state = stateOverride ?? liveState;

  if (!state.online) {
    return (
      <aside
        className="pwa-banner pwa-banner--offline"
        role="status"
        aria-live="polite"
        data-pwa-banner="offline"
      >
        <div className="pwa-banner__lead">
          <WifiOff size={15} className="pwa-banner__icon" aria-hidden="true" />
          <div className="pwa-banner__copy">
            <span className="pwa-banner__title">{t('common.pwa.offlineTitle')}</span>
            <span className="pwa-banner__detail">{t('common.pwa.offlineDetail')}</span>
            {state.offlineDraftCount > 0 ? (
              <span className="pwa-banner__badge">
                {t('common.pwa.offlineDraftsCount', { count: state.offlineDraftCount })}
              </span>
            ) : null}
          </div>
        </div>
      </aside>
    );
  }

  if (!state.updateAvailable || state.dismissed) {
    return null;
  }

  const handleApply = () => {
    if (onApplyUpdate) {
      onApplyUpdate();
      return;
    }
    controller.applyUpdate();
  };

  const handleDismiss = () => {
    if (onDismissUpdate) {
      onDismissUpdate();
      return;
    }
    controller.dismissUpdate();
  };

  return (
    <aside
      className="pwa-banner pwa-banner--update"
      role="status"
      aria-live="polite"
      data-pwa-banner="update"
    >
      <div className="pwa-banner__lead">
        <RefreshCw size={15} className="pwa-banner__icon" aria-hidden="true" />
        <div className="pwa-banner__copy">
          <span className="pwa-banner__title">{t('common.pwa.updateReadyTitle')}</span>
          <span className="pwa-banner__detail">{t('common.pwa.updateReadyDetail')}</span>
        </div>
      </div>
      <div className="pwa-banner__actions">
        <button
          type="button"
          className="pwa-banner__btn"
          disabled={state.applyingUpdate}
          onClick={handleApply}
          data-pwa-action="refresh-update"
        >
          {state.applyingUpdate ? t('common.pwa.updating') : t('common.pwa.refreshUpdate')}
        </button>
        <button
          type="button"
          className="pwa-banner__dismiss"
          aria-label={t('common.pwa.dismissUpdate')}
          title={t('common.pwa.dismissUpdate')}
          onClick={handleDismiss}
          data-pwa-action="dismiss-update"
        >
          <X size={14} aria-hidden="true" />
        </button>
      </div>
    </aside>
  );
}
