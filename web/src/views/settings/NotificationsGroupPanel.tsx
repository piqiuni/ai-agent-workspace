import { BellRing } from 'lucide-react';
import type { SettingsPanelProps } from './view';
import { NotificationSettingsPanel } from './NotificationSettingsPanel';
import { useT } from '../../i18n/store';
import '../../i18n/settingsCatalogs';

export function NotificationsGroupPanel({ snapshot, actions }: SettingsPanelProps) {
  const { t } = useT();
  return (
    <div data-testid="notifications-group-panel">
      <section className="settings-section" data-settings-section="tray-alerts">
        <div className="settings-section-head">
          <BellRing size={14} aria-hidden="true" />
          <h3 className="settings-section-title">
            {t('settings.notifications.traySectionHeading')}
          </h3>
        </div>
        <div className="appearance-card appearance-card--compact">
          <div className="settings-pref-row">
            <span className="settings-pref-label">{t('settings.general.trayAlerts')}</span>
            <button
              type="button"
              className={`toggle${snapshot.attentionMuted ? '' : ' is-on'}`}
              aria-pressed={!snapshot.attentionMuted}
              aria-label={
                snapshot.attentionMuted
                  ? t('common.action.enableTray')
                  : t('common.action.muteTray')
              }
              title={
                snapshot.attentionMuted
                  ? t('common.action.enableTray')
                  : t('common.action.muteTray')
              }
              onClick={() => {
                const next = !snapshot.attentionMuted;
                actions.setAttentionMuted(next);
                actions.onAttentionMutedChange(next);
              }}
            >
              <span className="toggle-knob" aria-hidden="true" />
            </button>
          </div>
        </div>
      </section>

      <NotificationSettingsPanel />
    </div>
  );
}
