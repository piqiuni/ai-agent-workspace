import { LogOut, Type, UserRound } from 'lucide-react';
import { Spinner } from '../../components/ui';
import { THEME_MODES } from '../../lib/prefs';
import { shortId } from '../../lib/format';
import type { SettingsPanelProps } from './view';
import { AppearanceControls } from './AppearanceControls';
import { NotificationSettingsPanel } from './NotificationSettingsPanel';
import { VoiceSettingsPanel } from './VoiceSettingsPanel';
import { AutomationPolicyPanel } from './AutomationPolicyPanel';
import { openSpotlightTour, reopenOnboardingWizard } from '../onboarding/onboardingState';
import { useT } from '../../i18n/store';
import '../../i18n/settingsCatalogs';
import type { MessageKey } from '../../i18n/types';

const THEME_LABELS: Record<string, MessageKey> = {
  system: 'settings.general.themeSystem',
  light: 'settings.general.themeLight',
  dark: 'settings.general.themeDark',
};

export function GeneralPanel({ snapshot, actions }: SettingsPanelProps) {
  const { t } = useT();
  const admin = snapshot.user.role === 'admin';
  return (
    <>
      <section className="settings-section" data-settings-section="preferences">
        <div className="settings-section-head">
          <Type size={14} aria-hidden="true" />
          <h3 className="settings-section-title">{t('settings.section.preferences')}</h3>
        </div>

        <div className="appearance-card appearance-card--compact">
          <div className="settings-pref-row">
            <span className="settings-pref-label">{t('settings.general.theme')}</span>
            <div className="segmented">
              {THEME_MODES.map((mode) => (
                <button
                  type="button"
                  key={mode.value}
                  className={`segment${snapshot.themeMode === mode.value ? ' segment--active' : ''}`}
                  aria-pressed={snapshot.themeMode === mode.value}
                  onClick={() => actions.setThemeMode(mode.value)}
                >
                  {t(THEME_LABELS[mode.value] ?? 'settings.general.themeSystem')}
                </button>
              ))}
            </div>
          </div>

          <div className="settings-pref-row">
            <span className="settings-pref-label">{t('settings.general.language')}</span>
            <div className="segmented">
              <button
                type="button"
                className={`segment${snapshot.locale === 'zh-CN' ? ' segment--active' : ''}`}
                aria-pressed={snapshot.locale === 'zh-CN'}
                onClick={() => actions.setLocale('zh-CN')}
              >
                {t('settings.general.languageZh')}
              </button>
              <button
                type="button"
                className={`segment${snapshot.locale === 'en-US' ? ' segment--active' : ''}`}
                aria-pressed={snapshot.locale === 'en-US'}
                onClick={() => actions.setLocale('en-US')}
              >
                {t('settings.general.languageEn')}
              </button>
            </div>
          </div>

          <div className="settings-pref-row">
            <span className="settings-pref-label">{t('settings.general.trayAlerts')}</span>
            <span className="settings-pref-state">
              {snapshot.attentionMuted ? t('settings.general.muted') : t('settings.general.on')}
            </span>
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

        <AppearanceControls snapshot={snapshot} actions={actions} />
      </section>

      <NotificationSettingsPanel />
      <VoiceSettingsPanel />
      <AutomationPolicyPanel />

      <section className="settings-section" data-settings-section="onboarding-guide">
        <div className="settings-section-head">
          <Type size={14} aria-hidden="true" />
          <h3 className="settings-section-title">{t('onboarding.dialogLabel')}</h3>
        </div>
        <div className="appearance-card appearance-card--compact">
          <div className="settings-pref-row">
            <span className="settings-pref-label">{t('onboarding.dialogLabel')}</span>
            <div className="segmented">
              <button
                type="button"
                className="button button--small"
                onClick={() => reopenOnboardingWizard()}
              >
                {t('onboarding.dialogLabel')}
              </button>
              <button
                type="button"
                className="button button--small button--accent"
                onClick={() => openSpotlightTour()}
              >
                {t('onboarding.action.startTour')}
              </button>
            </div>
          </div>
        </div>
      </section>

      <section className="settings-section" data-settings-section="account">
        <div className="settings-section-head">
          <UserRound size={14} aria-hidden="true" />
          <h3 className="settings-section-title">{t('settings.section.account')}</h3>
        </div>
        <div className="account-row">
          <div className="account-avatar">
            <UserRound size={16} aria-hidden="true" />
          </div>
          <div className="account-copy">
            <div className="account-name">{snapshot.user.username}</div>
            <div className="account-meta">
              <span className={`chip${admin ? ' chip--accent' : ''}`}>
                {snapshot.user.role}
              </span>
              <span className="muted">{shortId(snapshot.user.id, 10)}</span>
            </div>
          </div>
          <button
            type="button"
            className="button button--small button--ghost"
            disabled={snapshot.busy}
            onClick={actions.signOut}
          >
            {snapshot.busy ? <Spinner /> : <LogOut size={13} aria-hidden="true" />}
            {t('common.action.signOut')}
          </button>
        </div>
      </section>
    </>
  );
}
