import { Type } from 'lucide-react';
import { THEME_MODES } from '../../lib/prefs';
import type { SettingsPanelProps } from './view';
import { AppearanceControls } from './AppearanceControls';
import { openSpotlightTour, reopenOnboardingWizard } from '../onboarding/onboardingState';
import { ConversationNamingCard } from './ConversationNamingCard';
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
        </div>

        <AppearanceControls snapshot={snapshot} actions={actions} />
      </section>

      <ConversationNamingCard scope="app" />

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
    </>
  );
}
