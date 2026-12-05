import { useState, type CSSProperties } from 'react';
import { Check, Code2 } from 'lucide-react';
import {
  CODE_FONT_PRESETS,
  CODE_FONT_SIZE_MAX,
  CODE_FONT_SIZE_MIN,
  CODE_LINE_HEIGHT_MAX,
  CODE_LINE_HEIGHT_MIN,
  CODE_TAB_SIZES,
  CODE_THEMES,
  CODE_WHITESPACE_MODES,
  DIFF_VIEW_MODES,
  type CodeDisplayPrefs,
  type CodeFontPreset,
  type CodeThemeId,
  type CodeWhitespaceMode,
  type DiffViewMode,
} from '../../lib/prefs';
import { renderHighlightedCodeLines } from '../../lib/markdown';
import { useT } from '../../i18n/store';
import '../../i18n/settingsCatalogs';
import type { MessageKey } from '../../i18n/types';

type PreviewLanguage = 'typescript' | 'python' | 'diff';

const CODE_FONT_LABELS: Record<CodeFontPreset, MessageKey> = {
  cascadia: 'settings.general.codeFontCascadia',
  jetbrains: 'settings.general.codeFontJetbrains',
  fira: 'settings.general.codeFontFira',
  consolas: 'settings.general.codeFontConsolas',
  maple: 'settings.general.codeFontMaple',
  'system-mono': 'settings.general.codeFontSystem',
  custom: 'settings.general.codeFontCustom',
};

const CODE_THEME_LABELS: Record<CodeThemeId, MessageKey> = {
  'dark-plus': 'settings.code.themeDarkPlus',
  'github-dark': 'settings.code.themeGithubDark',
  'one-dark': 'settings.code.themeOneDark',
  monokai: 'settings.code.themeMonokai',
  'github-light': 'settings.code.themeGithubLight',
};

const WHITESPACE_LABELS: Record<CodeWhitespaceMode, MessageKey> = {
  none: 'settings.code.whitespaceNone',
  selection: 'settings.code.whitespaceSelection',
  all: 'settings.code.whitespaceAll',
};

const DIFF_MODE_LABELS: Record<DiffViewMode, MessageKey> = {
  inline: 'settings.code.diffInline',
  split: 'settings.code.diffSplit',
};

const TS_SAMPLE: readonly string[] = [
  '// Ligatures: => !== === >= <= -> ??',
  'export async function connectHost(target: string, port = 22): Promise<boolean> {',
  '\tconst endpoint = `ssh://${target}:${port}/codex-app-server`;',
  '\tif (port !== 22 && port >= 1024) {',
  '\t\treturn endpoint.length > 0;',
  '\t}',
  '\treturn true;',
  '}',
];

const PYTHON_SAMPLE: readonly string[] = [
  '# Trim off-screen DOM & WebView2 working set',
  'def trim_session_window(turns: list[str], limit: int = 40) -> list[str]:',
  '\tif len(turns) <= limit:',
  '\t\treturn turns',
  '\treturn turns[-limit:]',
];

const DIFF_INLINE_SAMPLE: readonly string[] = [
  '@@ -10,5 +10,6 @@ export function resolveWindow(turns: TurnView[]) {',
  ' \tconst pageSize = 80;',
  '-\treturn sliceByRows(turns, pageSize * 2);',
  '+\tconst maxTurns = 40;',
  '+\treturn sliceByTurnsAndRows(turns, maxTurns, pageSize * 2);',
  ' }',
];

const DIFF_SPLIT_LEFT: readonly string[] = [
  '@@ -10,4 @@',
  ' \tconst pageSize = 80;',
  '-\treturn sliceByRows(turns, pageSize * 2);',
  ' ',
  ' }',
];

const DIFF_SPLIT_RIGHT: readonly string[] = [
  '@@ +10,5 @@',
  ' \tconst pageSize = 80;',
  '+\tconst maxTurns = 40;',
  '+\treturn sliceByTurnsAndRows(turns, maxTurns, pageSize * 2);',
  ' }',
];

export interface CodeDisplaySettingsCardProps {
  codeDisplay: CodeDisplayPrefs;
  onChange: (patch: Partial<CodeDisplayPrefs>) => void;
}

export function CodeDisplaySettingsCard({
  codeDisplay,
  onChange,
}: CodeDisplaySettingsCardProps) {
  const { t } = useT();
  const [previewLang, setPreviewLang] = useState<PreviewLanguage>('typescript');

  const previewStyle: CSSProperties = {
    fontSize: `${codeDisplay.size}px`,
    lineHeight: codeDisplay.lineHeight,
    tabSize: codeDisplay.tabSize,
    whiteSpace: codeDisplay.wrap ? 'pre-wrap' : 'pre',
    fontVariantLigatures: codeDisplay.ligatures ? 'contextual common-ligatures' : 'none',
    fontFeatureSettings: codeDisplay.ligatures ? '"calt" 1, "liga" 1' : '"calt" 0, "liga" 0',
  };

  const sampleLines =
    previewLang === 'python'
      ? PYTHON_SAMPLE
      : previewLang === 'diff'
        ? DIFF_INLINE_SAMPLE
        : TS_SAMPLE;

  return (
    <div className="appearance-card" data-testid="code-display-settings-card">
      <div className="appearance-card-head">
        <Code2 size={14} aria-hidden="true" />
        <span className="appearance-card-title">{t('settings.general.codeHeading')}</span>
        <span className="chip">{`${codeDisplay.size}px / ${codeDisplay.lineHeight.toFixed(2)}`}</span>
      </div>

      <div className="settings-pref-row">
        <span className="settings-pref-label">{t('settings.code.theme')}</span>
      </div>
      <div className="code-theme-grid" role="radiogroup" aria-label={t('settings.code.theme')}>
        {CODE_THEMES.map((themeId) => {
          const active = codeDisplay.codeTheme === themeId;
          return (
            <button
              type="button"
              key={themeId}
              role="radio"
              aria-checked={active}
              data-code-theme-option={themeId}
              className={`code-theme-card${active ? ' code-theme-card--active' : ''}`}
              onClick={() => onChange({ codeTheme: themeId })}
            >
              <span className="code-theme-card__top">
                <span className="skin-swatches" aria-hidden="true">
                  <span className={`skin-dot code-swatch--${themeId}-1`} />
                  <span className={`skin-dot code-swatch--${themeId}-2`} />
                  <span className={`skin-dot code-swatch--${themeId}-3`} />
                </span>
                {active ? <Check size={12} className="skin-card-check" aria-hidden="true" /> : null}
              </span>
              <span className="code-theme-card__name">{t(CODE_THEME_LABELS[themeId])}</span>
            </button>
          );
        })}
      </div>

      <div className="settings-pref-row">
        <label className="settings-pref-label" htmlFor="settings-code-font">
          {t('settings.general.codeFont')}
        </label>
        <select
          id="settings-code-font"
          className="settings-select"
          value={codeDisplay.font}
          onChange={(event) => onChange({ font: event.target.value as CodeFontPreset })}
        >
          {CODE_FONT_PRESETS.map((preset) => (
            <option key={preset} value={preset}>
              {t(CODE_FONT_LABELS[preset])}
            </option>
          ))}
        </select>
      </div>

      {codeDisplay.font === 'custom' ? (
        <div className="settings-pref-row">
          <label className="settings-pref-label" htmlFor="settings-code-font-custom">
            {t('settings.code.customFontLabel')}
          </label>
          <input
            id="settings-code-font-custom"
            className="settings-text-input"
            value={codeDisplay.customFont}
            placeholder={t('settings.code.customFontPlaceholder')}
            onChange={(event) => onChange({ font: 'custom', customFont: event.target.value })}
          />
        </div>
      ) : null}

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
          value={codeDisplay.size}
          aria-label={t('settings.general.codeSize')}
          onChange={(event) => onChange({ size: Number(event.target.value) })}
        />
        <span className="settings-range-value">{`${codeDisplay.size}px`}</span>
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
          value={codeDisplay.lineHeight}
          aria-label={t('settings.general.codeLineHeight')}
          onChange={(event) => onChange({ lineHeight: Number(event.target.value) })}
        />
        <span className="settings-range-value">{codeDisplay.lineHeight.toFixed(2)}</span>
      </div>

      <div className="settings-pref-row">
        <span className="settings-pref-label">{t('settings.general.codeTabSize')}</span>
        <div className="segmented">
          {CODE_TAB_SIZES.map((spaces) => (
            <button
              type="button"
              key={spaces}
              className={`segment${codeDisplay.tabSize === spaces ? ' segment--active' : ''}`}
              aria-pressed={codeDisplay.tabSize === spaces}
              onClick={() => onChange({ tabSize: spaces })}
            >
              {t('settings.general.codeSpaces', { count: spaces })}
            </button>
          ))}
        </div>
      </div>

      <div className="settings-pref-row">
        <span className="settings-pref-label">{t('settings.general.codeWrap')}</span>
        <span className="settings-pref-state">
          {codeDisplay.wrap ? t('settings.general.on') : t('settings.general.off')}
        </span>
        <button
          type="button"
          className={`toggle${codeDisplay.wrap ? ' is-on' : ''}`}
          aria-pressed={codeDisplay.wrap}
          aria-label={t('settings.general.codeWrap')}
          onClick={() => onChange({ wrap: !codeDisplay.wrap })}
        >
          <span className="toggle-knob" aria-hidden="true" />
        </button>
      </div>

      <div className="settings-pref-row">
        <span className="settings-pref-label">{t('settings.code.ligatures')}</span>
        <span className="settings-pref-state">
          {codeDisplay.ligatures ? t('settings.general.on') : t('settings.general.off')}
        </span>
        <button
          type="button"
          className={`toggle${codeDisplay.ligatures ? ' is-on' : ''}`}
          aria-pressed={codeDisplay.ligatures}
          aria-label={t('settings.code.ligatures')}
          onClick={() => onChange({ ligatures: !codeDisplay.ligatures })}
        >
          <span className="toggle-knob" aria-hidden="true" />
        </button>
      </div>

      <div className="settings-pref-row">
        <span className="settings-pref-label">{t('settings.code.lineNumbers')}</span>
        <span className="settings-pref-state">
          {codeDisplay.lineNumbers ? t('settings.general.on') : t('settings.general.off')}
        </span>
        <button
          type="button"
          className={`toggle${codeDisplay.lineNumbers ? ' is-on' : ''}`}
          aria-pressed={codeDisplay.lineNumbers}
          aria-label={t('settings.code.lineNumbers')}
          onClick={() => onChange({ lineNumbers: !codeDisplay.lineNumbers })}
        >
          <span className="toggle-knob" aria-hidden="true" />
        </button>
      </div>

      <div className="settings-pref-row">
        <span className="settings-pref-label">{t('settings.code.whitespace')}</span>
        <div className="segmented">
          {CODE_WHITESPACE_MODES.map((mode) => (
            <button
              type="button"
              key={mode}
              className={`segment${codeDisplay.whitespace === mode ? ' segment--active' : ''}`}
              aria-pressed={codeDisplay.whitespace === mode}
              onClick={() => onChange({ whitespace: mode })}
            >
              {t(WHITESPACE_LABELS[mode])}
            </button>
          ))}
        </div>
      </div>

      <div className="settings-pref-row">
        <span className="settings-pref-label">{t('settings.code.diffMode')}</span>
        <div className="segmented">
          {DIFF_VIEW_MODES.map((mode) => (
            <button
              type="button"
              key={mode}
              className={`segment${codeDisplay.diffViewMode === mode ? ' segment--active' : ''}`}
              aria-pressed={codeDisplay.diffViewMode === mode}
              onClick={() => onChange({ diffViewMode: mode })}
            >
              {t(DIFF_MODE_LABELS[mode])}
            </button>
          ))}
        </div>
      </div>

      <div className="settings-code-preview-box">
        <div className="code-preview-head">
          <span className="settings-code-preview-label">{t('settings.general.codePreview')}</span>
          <div className="code-preview-tabs" role="tablist" aria-label={t('settings.general.codePreview')}>
            {(['typescript', 'python', 'diff'] as const).map((lang) => (
              <button
                type="button"
                key={lang}
                role="tab"
                aria-selected={previewLang === lang}
                className={`code-preview-tab${previewLang === lang ? ' is-active' : ''}`}
                onClick={() => setPreviewLang(lang)}
              >
                {lang === 'typescript' ? 'TypeScript' : lang === 'python' ? 'Python' : 'Diff'}
              </button>
            ))}
          </div>
        </div>

        {previewLang === 'diff' && codeDisplay.diffViewMode === 'split' ? (
          <div
            className="code-diff-split settings-code-preview"
            data-line-numbers={codeDisplay.lineNumbers ? 'on' : 'off'}
            data-diff-mode="split"
            style={previewStyle}
          >
            <div className="code-diff-split__col">
              {renderHighlightedCodeLines(
                DIFF_SPLIT_LEFT,
                'diff',
                'preview-diff-left',
                codeDisplay.whitespace,
              )}
            </div>
            <div className="code-diff-split__col">
              {renderHighlightedCodeLines(
                DIFF_SPLIT_RIGHT,
                'diff',
                'preview-diff-right',
                codeDisplay.whitespace,
              )}
            </div>
          </div>
        ) : (
          <pre
            className="settings-code-preview code-preview-surface"
            data-line-numbers={codeDisplay.lineNumbers ? 'on' : 'off'}
            data-diff-mode={codeDisplay.diffViewMode}
            style={previewStyle}
          >
            <code>
              {renderHighlightedCodeLines(
                sampleLines,
                previewLang,
                `preview-${previewLang}`,
                codeDisplay.whitespace,
              )}
            </code>
          </pre>
        )}
      </div>
    </div>
  );
}
