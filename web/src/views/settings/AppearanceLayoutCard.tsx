import { Check, Sliders } from 'lucide-react';
import {
  ACCENT_PRESETS,
  CHAT_WIDTH_PRESETS,
  CORNER_RADIUS_PRESETS,
  MESSAGE_STYLE_PRESETS,
  SIDEBAR_GROUPINGS,
  SIDEBAR_WIDTH_MAX,
  SIDEBAR_WIDTH_MIN,
  UI_DENSITIES,
  type AccentPreset,
  type ChatWidthPreset,
  type CornerRadiusPreset,
  type MessageStylePreset,
  type SidebarGrouping,
  type UiDensity,
  useAppearanceStudioPrefs,
} from '../../lib/uiAppearancePrefs';
import { useT } from '../../i18n/store';
import '../../i18n/settingsCatalogs';
import type { MessageKey } from '../../i18n/types';
import { AppearanceLivePreview } from './AppearanceLivePreview';

const ACCENT_LABELS: Record<AccentPreset, MessageKey> = {
  default: 'settings.appearance.accentDefault',
  cyan: 'settings.appearance.accentCyan',
  indigo: 'settings.appearance.accentIndigo',
  emerald: 'settings.appearance.accentEmerald',
  amber: 'settings.appearance.accentAmber',
  rose: 'settings.appearance.accentRose',
  violet: 'settings.appearance.accentViolet',
};

const DENSITY_LABELS: Record<UiDensity, MessageKey> = {
  compact: 'settings.appearance.densityCompact',
  comfortable: 'settings.appearance.densityComfortable',
  spacious: 'settings.appearance.densitySpacious',
};

const WIDTH_LABELS: Record<ChatWidthPreset, MessageKey> = {
  narrow: 'settings.appearance.chatWidthNarrow',
  standard: 'settings.appearance.chatWidthStandard',
  wide: 'settings.appearance.chatWidthWide',
  full: 'settings.appearance.chatWidthFull',
};

const RADIUS_LABELS: Record<CornerRadiusPreset, MessageKey> = {
  sharp: 'settings.appearance.cornerSharp',
  balanced: 'settings.appearance.cornerBalanced',
  rounded: 'settings.appearance.cornerRounded',
};

const STYLE_LABELS: Record<MessageStylePreset, MessageKey> = {
  cards: 'settings.appearance.messageCards',
  flat: 'settings.appearance.messageFlat',
  bubbles: 'settings.appearance.messageBubbles',
};

const GROUPING_LABELS: Record<SidebarGrouping, MessageKey> = {
  'by-host': 'settings.appearance.sidebarGroupingByHost',
  'by-project': 'settings.appearance.sidebarGroupingByProject',
};

export function AppearanceLayoutCard() {
  const { t } = useT();
  const { studio, updateStudio } = useAppearanceStudioPrefs();

  return (
    <div className="appearance-card appearance-studio-card" data-testid="appearance-studio-card">
      <div className="appearance-card-head">
        <Sliders size={13} aria-hidden="true" />
        <span className="appearance-card-title">{t('settings.appearance.studioTitle')}</span>
      </div>

      <div className="appearance-studio-block">
        <span className="settings-pref-label">{t('settings.appearance.accentLabel')}</span>
        <div className="appearance-accent-list" role="radiogroup" aria-label={t('settings.appearance.accentLabel')}>
          {ACCENT_PRESETS.map((preset) => {
            const active = studio.accentPreset === preset;
            return (
              <button
                type="button"
                key={preset}
                role="radio"
                aria-checked={active}
                data-accent-option={preset}
                className={`appearance-accent-pill${active ? ' is-selected' : ''}`}
                onClick={() => updateStudio({ accentPreset: preset })}
              >
                <span
                  className={`appearance-accent-dot appearance-accent-dot--${preset}`}
                  aria-hidden="true"
                />
                <span>{t(ACCENT_LABELS[preset])}</span>
                {active ? <Check size={11} aria-hidden="true" /> : null}
              </button>
            );
          })}
        </div>
      </div>

      <div className="settings-pref-row">
        <span className="settings-pref-label">{t('settings.appearance.densityLabel')}</span>
        <div className="segmented">
          {UI_DENSITIES.map((density) => (
            <button
              type="button"
              key={density}
              data-density-option={density}
              className={`segment${studio.uiDensity === density ? ' segment--active' : ''}`}
              aria-pressed={studio.uiDensity === density}
              onClick={() => updateStudio({ uiDensity: density })}
            >
              {t(DENSITY_LABELS[density])}
            </button>
          ))}
        </div>
      </div>

      <div className="settings-pref-row">
        <span className="settings-pref-label">{t('settings.appearance.chatWidthLabel')}</span>
        <div className="segmented">
          {CHAT_WIDTH_PRESETS.map((preset) => (
            <button
              type="button"
              key={preset}
              data-chat-width-option={preset}
              className={`segment${studio.chatWidth === preset ? ' segment--active' : ''}`}
              aria-pressed={studio.chatWidth === preset}
              onClick={() => updateStudio({ chatWidth: preset })}
            >
              {t(WIDTH_LABELS[preset])}
            </button>
          ))}
        </div>
      </div>

      <div className="settings-pref-row">
        <span className="settings-pref-label">{t('settings.appearance.cornerLabel')}</span>
        <div className="segmented">
          {CORNER_RADIUS_PRESETS.map((radius) => (
            <button
              type="button"
              key={radius}
              data-radius-option={radius}
              className={`segment${studio.cornerRadius === radius ? ' segment--active' : ''}`}
              aria-pressed={studio.cornerRadius === radius}
              onClick={() => updateStudio({ cornerRadius: radius })}
            >
              {t(RADIUS_LABELS[radius])}
            </button>
          ))}
        </div>
      </div>

      <div className="settings-pref-row">
        <span className="settings-pref-label">{t('settings.appearance.messageStyleLabel')}</span>
        <div className="segmented">
          {MESSAGE_STYLE_PRESETS.map((style) => (
            <button
              type="button"
              key={style}
              data-message-style-option={style}
              className={`segment${studio.messageStyle === style ? ' segment--active' : ''}`}
              aria-pressed={studio.messageStyle === style}
              onClick={() => updateStudio({ messageStyle: style })}
            >
              {t(STYLE_LABELS[style])}
            </button>
          ))}
        </div>
      </div>

      <div className="settings-pref-row">
        <label className="settings-pref-label" htmlFor="settings-sidebar-width">
          {t('settings.appearance.sidebarWidthLabel')}
        </label>
        <div className="appearance-slider-wrap">
          <input
            id="settings-sidebar-width"
            type="range"
            min={SIDEBAR_WIDTH_MIN}
            max={SIDEBAR_WIDTH_MAX}
            step={4}
            value={studio.sidebarWidth}
            onChange={(event) => updateStudio({ sidebarWidth: Number(event.target.value) })}
          />
          <span className="settings-pref-state appearance-width-badge">
            {t('settings.appearance.sidebarWidthVal', { width: studio.sidebarWidth })}
          </span>
        </div>
      </div>

      <div className="settings-pref-row">
        <span className="settings-pref-label">{t('settings.appearance.sidebarGroupingLabel')}</span>
        <div
          className="segmented"
          data-testid="settings-sidebar-grouping"
          aria-label={t('settings.appearance.sidebarGroupingLabel')}
        >
          {SIDEBAR_GROUPINGS.map((grouping) => (
            <button
              type="button"
              key={grouping}
              data-sidebar-grouping-option={grouping}
              className={`segment${studio.sidebarGrouping === grouping ? ' segment--active' : ''}`}
              aria-pressed={studio.sidebarGrouping === grouping}
              onClick={() => updateStudio({ sidebarGrouping: grouping })}
            >
              {t(GROUPING_LABELS[grouping])}
            </button>
          ))}
        </div>
      </div>

      <div className="settings-pref-row">
        <span className="settings-pref-label">{t('settings.appearance.compactIndentLabel')}</span>
        <span className="settings-pref-state">
          {studio.compactSidebarIndent
            ? t('settings.appearance.compactIndentOn')
            : t('settings.appearance.compactIndentOff')}
        </span>
        <button
          type="button"
          className={`toggle${studio.compactSidebarIndent ? ' is-on' : ''}`}
          data-testid="settings-compact-indent-toggle"
          aria-pressed={studio.compactSidebarIndent}
          onClick={() =>
            updateStudio({ compactSidebarIndent: !studio.compactSidebarIndent })
          }
        >
          <span className="toggle-knob" aria-hidden="true" />
        </button>
      </div>

      <AppearanceLivePreview />
    </div>
  );
}
