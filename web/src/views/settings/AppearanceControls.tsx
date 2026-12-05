import { Check, Code2, Palette, RotateCcw, Type } from 'lucide-react';
import {
  CODE_FONT_PRESETS,
  CODE_FONT_SIZE_MAX,
  CODE_FONT_SIZE_MIN,
  CODE_LINE_HEIGHT_MAX,
  CODE_LINE_HEIGHT_MIN,
  FONT_PRESETS,
  THEME_SKINS,
  UI_FONT_PRESETS,
  UI_FONT_SIZE_MAX,
  UI_FONT_SIZE_MIN,
  uiScalePercent,
  type CodeFontPreset,
  type ThemeSkin,
  type UiFontPreset,
} from '../../lib/prefs';
import type { SettingsPanelProps } from './view';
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
};

const SKIN_DESCS: Record<ThemeSkin, MessageKey> = {
  'sovrel-cyan': 'settings.general.skinSovrelCyanDesc',
  'obsidian-slate': 'settings.general.skinObsidianSlateDesc',
  'graphite-mono': 'settings.general.skinGraphiteMonoDesc',
  'warm-paper': 'settings.general.skinWarmPaperDesc',
  'nordic-frost': 'settings.general.skinNordicFrostDesc',
};

const UI_FONT_LABELS: Record<UiFontPreset, MessageKey> = {
  system: 'settings.general.uiFontSystem',
  'cjk-sans': 'settings.general.uiFontCjk',
  inter: 'settings.general.uiFontInter',
  'noto-sans': 'settings.general.uiFontNoto',
  custom: 'settings.general.uiFontCustom',
};

const CODE_FONT_LABELS: Record<CodeFontPreset, MessageKey> = {
  cascadia: 'settings.general.codeFontCascadia',
  jetbrains: 'settings.general.codeFontJetbrains',
  fira: 'settings.general.codeFontFira',
  consolas: 'settings.general.codeFontConsolas',
  'system-mono': 'settings.general.codeFontSystem',
};

const CODE_PREVIEW_SAMPLE = [
  'export async function connectHost(target: string, port = 22) {',
  '\tconst endpoint = `ssh://${target}:${port}/codex-app-server`;',
  '\treturn { ok: true, endpoint, latencyMs: 14 };',
  '}',
].join('\n');

export function AppearanceControls({ snapshot, actions }: SettingsPanelProps) {
  const { t } = useT();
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
                <span className="skin-card-desc">{t(SKIN_DESCS[skin.value])}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="appearance-card">
        <div className="appearance-card-head">
          <Type size={14} aria-hidden="true" />
          <span className="appearance-card-title">{t('settings.general.typographyHeading')}</span>
          <span className="chip">{`${snapshot.uiFontSize}px · ${scalePercent}%`}</span>
        </div>

        <div className="settings-pref-row">
          <span className="settings-pref-label">{t('settings.general.textSize')}</span>
          <div className="segmented">
            {FONT_PRESETS.map((preset) => (
              <button
                type="button"
                key={preset.value}
                className={`segment${
                  snapshot.uiFontSize === preset.px ? ' segment--active' : ''
                }`}
                onClick={() => actions.setFontPreset(preset.value)}
              >
                {t(FONT_LABELS[preset.value] ?? 'settings.general.fontMedium')}
              </button>
            ))}
          </div>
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
      </div>

      <div className="appearance-card">
        <div className="appearance-card-head">
          <Code2 size={14} aria-hidden="true" />
          <span className="appearance-card-title">{t('settings.general.codeHeading')}</span>
          <span className="chip">{`${snapshot.codeDisplay.size}px / ${snapshot.codeDisplay.lineHeight.toFixed(2)}`}</span>
        </div>

        <div className="settings-pref-row">
          <label className="settings-pref-label" htmlFor="settings-code-font">
            {t('settings.general.codeFont')}
          </label>
          <select
            id="settings-code-font"
            className="settings-select"
            value={snapshot.codeDisplay.font}
            onChange={(event) =>
              actions.setCodeDisplay({ font: event.target.value as CodeFontPreset })
            }
          >
            {CODE_FONT_PRESETS.map((preset) => (
              <option key={preset} value={preset}>
                {t(CODE_FONT_LABELS[preset])}
              </option>
            ))}
          </select>
        </div>

        <div className="settings-slider-row">
          <label className="settings-pref-label" htmlFor="settings-code-size">
            {t('settings.general.codeSize')}
          </label>
          <input
            id="settings-code-size"
            className="settings-range"
            type="range"
            min={CODE_FONT_SIZE_MIN}
            max={CODE_FONT_SIZE_MAX}
            step={1}
            value={snapshot.codeDisplay.size}
            aria-label={t('settings.general.codeSize')}
            onChange={(event) => actions.setCodeDisplay({ size: Number(event.target.value) })}
          />
          <span className="settings-range-value">{`${snapshot.codeDisplay.size}px`}</span>
        </div>

        <div className="settings-slider-row">
          <label className="settings-pref-label" htmlFor="settings-code-line-height">
            {t('settings.general.codeLineHeight')}
          </label>
          <input
            id="settings-code-line-height"
            className="settings-range"
            type="range"
            min={CODE_LINE_HEIGHT_MIN}
            max={CODE_LINE_HEIGHT_MAX}
            step={0.05}
            value={snapshot.codeDisplay.lineHeight}
            aria-label={t('settings.general.codeLineHeight')}
            onChange={(event) =>
              actions.setCodeDisplay({ lineHeight: Number(event.target.value) })
            }
          />
          <span className="settings-range-value">
            {snapshot.codeDisplay.lineHeight.toFixed(2)}
          </span>
        </div>

        <div className="settings-pref-row">
          <span className="settings-pref-label">{t('settings.general.codeTabSize')}</span>
          <div className="segmented">
            {([2, 4] as const).map((spaces) => (
              <button
                type="button"
                key={spaces}
                className={`segment${
                  snapshot.codeDisplay.tabSize === spaces ? ' segment--active' : ''
                }`}
                aria-pressed={snapshot.codeDisplay.tabSize === spaces}
                onClick={() => actions.setCodeDisplay({ tabSize: spaces })}
              >
                {t('settings.general.codeSpaces', { count: spaces })}
              </button>
            ))}
          </div>
        </div>

        <div className="settings-pref-row">
          <span className="settings-pref-label">{t('settings.general.codeWrap')}</span>
          <span className="settings-pref-state">
            {snapshot.codeDisplay.wrap ? t('settings.general.on') : t('settings.general.off')}
          </span>
          <button
            type="button"
            className={`toggle${snapshot.codeDisplay.wrap ? ' is-on' : ''}`}
            aria-pressed={snapshot.codeDisplay.wrap}
            aria-label={t('settings.general.codeWrap')}
            onClick={() => actions.setCodeDisplay({ wrap: !snapshot.codeDisplay.wrap })}
          >
            <span className="toggle-knob" aria-hidden="true" />
          </button>
        </div>

        <div className="settings-code-preview-box">
          <span className="settings-code-preview-label">{t('settings.general.codePreview')}</span>
          <pre className="settings-code-preview">
            <code>{CODE_PREVIEW_SAMPLE}</code>
          </pre>
        </div>
      </div>
    </div>
  );
}
