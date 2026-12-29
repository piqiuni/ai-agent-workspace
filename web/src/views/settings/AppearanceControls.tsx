import { Check, Palette, RotateCcw, Type } from 'lucide-react';
import {
  FONT_PRESETS,
  THEME_SKINS,
  UI_FONT_PRESETS,
  UI_FONT_SIZE_MAX,
  UI_FONT_SIZE_MIN,
  uiScalePercent,
  type ThemeSkin,
  type UiFontPreset,
} from '../../lib/prefs';
import type { SettingsPanelProps } from './view';
import { AppearanceLayoutCard } from './AppearanceLayoutCard';
import { CodeDisplaySettingsCard } from './CodeDisplaySettingsCard';
import { useAppearanceStudioPrefs } from '../../lib/uiAppearancePrefs';
import { useT } from '../../i18n/store';
import '../../i18n/settingsCatalogs';
import type { MessageKey } from '../../i18n/types';

const FONT_LABELS: Record<string, MessageKey> = {
  small: 'settings.general.fontSmall',
  medium: 'settings.general.fontMedium',
  large: 'settings.general.fontLarge',
  xlarge: 'settings.general.fontXlarge',
};

const SKIN_NAMES: Record<ThemeSkin, MessageKey> = {
  'sovrel-cyan': 'settings.general.skinSovrelCyan',
  'obsidian-slate': 'settings.general.skinObsidianSlate',
  'graphite-mono': 'settings.general.skinGraphiteMono',
  'warm-paper': 'settings.general.skinWarmPaper',
  'nordic-frost': 'settings.general.skinNordicFrost',
  'emerald-forest': 'settings.general.skinEmeraldForest',
  'rose-pine': 'settings.general.skinRosePine',
  'tokyo-night': 'settings.general.skinTokyoNight',
};

const SKIN_DESCS: Record<ThemeSkin, MessageKey> = {
  'sovrel-cyan': 'settings.general.skinSovrelCyanDesc',
  'obsidian-slate': 'settings.general.skinObsidianSlateDesc',
  'graphite-mono': 'settings.general.skinGraphiteMonoDesc',
  'warm-paper': 'settings.general.skinWarmPaperDesc',
  'nordic-frost': 'settings.general.skinNordicFrostDesc',
  'emerald-forest': 'settings.general.skinEmeraldForestDesc',
  'rose-pine': 'settings.general.skinRosePineDesc',
  'tokyo-night': 'settings.general.skinTokyoNightDesc',
};

const UI_FONT_LABELS: Record<UiFontPreset, MessageKey> = {
  system: 'settings.general.uiFontSystem',
  'cjk-sans': 'settings.general.uiFontCjk',
  inter: 'settings.general.uiFontInter',
  'noto-sans': 'settings.general.uiFontNoto',
  custom: 'settings.general.uiFontCustom',
};

export function AppearanceControls({ snapshot, actions }: SettingsPanelProps) {
  const { t } = useT();
  const { studio, updateStudio } = useAppearanceStudioPrefs();
  const scalePercent = uiScalePercent(snapshot.uiFontSize);

  return (
    <div className="appearance-groups">
      <div className="appearance-card">
        <div className="appearance-card-head">
          <Palette size={14} aria-hidden="true" />
          <span className="appearance-card-title">{t('settings.general.skinHeading')}</span>
          <button
            type="button"
            className="button button--small button--ghost settings-head-action"
            onClick={actions.resetAppearance}
          >
            <RotateCcw size={12} aria-hidden="true" />
            {t('settings.general.resetAppearance')}
          </button>
        </div>
        <p className="settings-note">{t('settings.general.skinHint')}</p>
        <div className="skin-grid" role="radiogroup" aria-label={t('settings.general.skinHeading')}>
          {THEME_SKINS.map((skin) => {
            const active = snapshot.themeSkin === skin.value;
            return (
              <button
                type="button"
                key={skin.value}
                role="radio"
                aria-checked={active}
                title={t(SKIN_DESCS[skin.value])}
                data-skin-option={skin.value}
                className={`skin-card${active ? ' skin-card--active' : ''}`}
                onClick={() => actions.setThemeSkin(skin.value)}
              >
                <span className="skin-card-top">
                  <span className="skin-swatches" aria-hidden="true">
                    <span className={`skin-dot skin-dot--${skin.value}-1`} />
                    <span className={`skin-dot skin-dot--${skin.value}-2`} />
                    <span className={`skin-dot skin-dot--${skin.value}-3`} />
                  </span>
                  {active ? <Check size={13} className="skin-card-check" aria-hidden="true" /> : null}
                </span>
                <span className="skin-card-name">{t(SKIN_NAMES[skin.value])}</span>
              </button>
            );
          })}
        </div>

        <div className="appearance-custom-colors" data-testid="appearance-custom-colors">
          <div className="appearance-custom-colors__head">
            <span className="settings-pref-label">{t('settings.appearance.customColorsTitle')}</span>
            {studio.customAccentColor || studio.customSurfaceColor ? (
              <button
                type="button"
                className="button button--small button--ghost"
                onClick={() => updateStudio({ customAccentColor: '', customSurfaceColor: '' })}
              >
                <RotateCcw size={11} aria-hidden="true" />
                <span>{t('settings.appearance.customColorReset')}</span>
              </button>
            ) : null}
          </div>
          <p className="settings-note">{t('settings.appearance.customColorsHint')}</p>
          <div className="appearance-custom-colors__grid">
            <label className="appearance-color-field">
              <span>{t('settings.appearance.customAccentLabel')}</span>
              <div className="appearance-color-field__controls">
                <input
                  type="color"
                  aria-label={t('settings.appearance.customAccentLabel')}
                  value={studio.customAccentColor || '#4b9bf0'}
                  onChange={(e) => updateStudio({ customAccentColor: e.target.value })}
                />
                <input
                  type="text"
                  className="settings-text-input"
                  data-testid="appearance-custom-accent-input"
                  value={studio.customAccentColor}
                  placeholder={t('settings.appearance.customColorPlaceholder')}
                  onChange={(e) => updateStudio({ customAccentColor: e.target.value })}
                />
              </div>
            </label>
            <label className="appearance-color-field">
              <span>{t('settings.appearance.customSurfaceLabel')}</span>
              <div className="appearance-color-field__controls">
                <input
                  type="color"
                  aria-label={t('settings.appearance.customSurfaceLabel')}
                  value={studio.customSurfaceColor || '#15171c'}
                  onChange={(e) => updateStudio({ customSurfaceColor: e.target.value })}
                />
                <input
                  type="text"
                  className="settings-text-input"
                  data-testid="appearance-custom-surface-input"
                  value={studio.customSurfaceColor}
                  placeholder="#15171c"
                  onChange={(e) => updateStudio({ customSurfaceColor: e.target.value })}
                />
              </div>
            </label>
          </div>
        </div>
      </div>

      <div className="appearance-card">
        <div className="appearance-card-head">
          <Type size={14} aria-hidden="true" />
          <span className="appearance-card-title">{t('settings.general.typographyHeading')}</span>
          <span className="chip">{`${snapshot.uiFontSize}px · ${scalePercent}%`}</span>
        </div>

        <div className="settings-slider-row">
          <label className="settings-pref-label" htmlFor="settings-ui-font-size">
            {t('settings.general.globalScale')}
          </label>
          <input
            id="settings-ui-font-size"
            className="settings-range"
            type="range"
            min={UI_FONT_SIZE_MIN}
            max={UI_FONT_SIZE_MAX}
            step={1}
            value={snapshot.uiFontSize}
            aria-label={t('settings.general.globalScale')}
            onChange={(event) => actions.setUiFontSize(Number(event.target.value))}
          />
          <span className="settings-range-value">{`${snapshot.uiFontSize}px (${scalePercent}%)`}</span>
        </div>

        <div className="settings-pref-row">
          <label className="settings-pref-label" htmlFor="settings-ui-font">
            {t('settings.general.uiFont')}
          </label>
          <select
            id="settings-ui-font"
            className="settings-select"
            value={snapshot.uiFont}
            onChange={(event) => actions.setUiFont(event.target.value as UiFontPreset)}
          >
            {UI_FONT_PRESETS.map((preset) => (
              <option key={preset} value={preset}>
                {t(UI_FONT_LABELS[preset])}
              </option>
            ))}
          </select>
        </div>

        {snapshot.uiFont === 'custom' ? (
          <div className="settings-pref-row">
            <label className="settings-pref-label" htmlFor="settings-ui-font-custom">
              {t('settings.general.uiFontCustomStack')}
            </label>
            <input
              id="settings-ui-font-custom"
              className="settings-text-input"
              value={snapshot.customUiFont}
              placeholder={t('settings.general.uiFontCustomPlaceholder')}
              onChange={(event) => actions.setUiFont('custom', event.target.value)}
            />
          </div>
        ) : null}
        <p className="settings-note">{t('common.fontAttribution')}</p>
      </div>

      <AppearanceLayoutCard />

      <CodeDisplaySettingsCard
        codeDisplay={snapshot.codeDisplay}
        onChange={actions.setCodeDisplay}
      />
    </div>
  );
}
