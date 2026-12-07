import { desktopBridge } from './desktop';
import { initAppearanceStudioPrefs } from './uiAppearancePrefs';

export type FontPreset = 'small' | 'medium' | 'large' | 'xlarge';
export type ThemeMode = 'system' | 'light' | 'dark';
export type ResolvedTheme = 'light' | 'dark';
export type ThemeSkin =
  | 'sovrel-cyan'
  | 'obsidian-slate'
  | 'graphite-mono'
  | 'warm-paper'
  | 'nordic-frost'
  | 'emerald-forest'
  | 'rose-pine'
  | 'tokyo-night';
export type UiFontPreset = 'system' | 'cjk-sans' | 'inter' | 'noto-sans' | 'custom';
export type CodeFontPreset =
  | 'cascadia'
  | 'jetbrains'
  | 'fira'
  | 'consolas'
  | 'maple'
  | 'system-mono'
  | 'custom';
export type CodeTabSize = 2 | 4 | 8;
export type CodeWhitespaceMode = 'none' | 'selection' | 'all';
export type DiffViewMode = 'inline' | 'split';
export type CodeThemeId =
  | 'dark-plus'
  | 'github-dark'
  | 'one-dark'
  | 'monokai'
  | 'github-light';

export interface CodeDisplayPrefs {
  font: CodeFontPreset;
  customFont: string;
  size: number;
  lineHeight: number;
  wrap: boolean;
  tabSize: CodeTabSize;
  ligatures: boolean;
  lineNumbers: boolean;
  whitespace: CodeWhitespaceMode;
  diffViewMode: DiffViewMode;
  codeTheme: CodeThemeId;
}

export interface HostSshExtras {
  proxyJump: string;
  forwardAgent: boolean;
  connectTimeout: string;
  serverAliveInterval: string;
  strictHostKeyChecking: '' | 'yes' | 'accept-new' | 'no';
  defaultWorkdir: string;
}

export const UI_FONT_SIZE_MIN = 12;
export const UI_FONT_SIZE_MAX = 26;
export const UI_FONT_SIZE_DEFAULT = 18;
export const DEFAULT_UI_FONT_SIZE = UI_FONT_SIZE_DEFAULT;
export const CODE_FONT_SIZE_MIN = 11;
export const CODE_FONT_SIZE_MAX = 22;
export const CODE_LINE_HEIGHT_MIN = 1.3;
export const CODE_LINE_HEIGHT_MAX = 1.9;
export const CODE_TAB_SIZES: readonly CodeTabSize[] = [2, 4, 8];
export const CODE_WHITESPACE_MODES: readonly CodeWhitespaceMode[] = ['none', 'selection', 'all'];
export const DIFF_VIEW_MODES: readonly DiffViewMode[] = ['inline', 'split'];
export const CODE_THEMES: readonly CodeThemeId[] = [
  'dark-plus',
  'github-dark',
  'one-dark',
  'monokai',
  'github-light',
];

export const FONT_PRESET_SIZES: Record<FontPreset, number> = {
  small: 14,
  medium: 18,
  large: 21,
  xlarge: 24,
};

export const DEFAULT_CODE_DISPLAY: CodeDisplayPrefs = {
  font: 'cascadia',
  customFont: '',
  size: 13,
  lineHeight: 1.55,
  wrap: false,
  tabSize: 2,
  ligatures: true,
  lineNumbers: true,
  whitespace: 'none',
  diffViewMode: 'inline',
  codeTheme: 'dark-plus',
};

export const DEFAULT_HOST_SSH_EXTRAS: HostSshExtras = {
  proxyJump: '',
  forwardAgent: false,
  connectTimeout: '',
  serverAliveInterval: '',
  strictHostKeyChecking: '',
  defaultWorkdir: '',
};

const KEY = 'codex.prefs.font';
const UI_FONT_SIZE_KEY = 'codex.prefs.uiFontSize';
const UI_FONT_KEY = 'codex.prefs.uiFont';
const UI_FONT_CUSTOM_KEY = 'codex.prefs.uiFontCustom';
const CODE_DISPLAY_KEY = 'codex.prefs.codeDisplay';
const THEME_KEY = 'codex.prefs.theme';
const SKIN_KEY = 'codex.prefs.skin';
const HOST_SSH_EXTRAS_KEY = 'codex.prefs.hostSshExtras.v1';
const THEME_EVENT = 'codex:themechange';
export const CODE_DISPLAY_EVENT = 'codex:codedisplaychange';

export const FONT_PRESETS: { value: FontPreset; label: string; px: number }[] = [
  { value: 'small', label: 'Small', px: 14 },
  { value: 'medium', label: 'Default', px: 18 },
  { value: 'large', label: 'Large', px: 21 },
  { value: 'xlarge', label: 'XL', px: 24 },
];

export const THEME_MODES: { value: ThemeMode; label: string }[] = [
  { value: 'system', label: 'Follow system' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
];

export const THEME_SKINS: readonly {
  value: ThemeSkin;
  swatches: readonly [string, string, string];
}[] = [
  { value: 'sovrel-cyan', swatches: ['#18181b', '#4b9bf0', '#4cd4f0'] },
  { value: 'obsidian-slate', swatches: ['#0d1117', '#7c8cf8', '#a78bfa'] },
  { value: 'graphite-mono', swatches: ['#141414', '#a1a1aa', '#e4e4e7'] },
  { value: 'warm-paper', swatches: ['#f3ede2', '#b45309', '#d99b43'] },
  { value: 'nordic-frost', swatches: ['#1b212c', '#78b8c9', '#88c0d0'] },
  { value: 'emerald-forest', swatches: ['#0c1814', '#10b981', '#2dd4bf'] },
  { value: 'rose-pine', swatches: ['#17141f', '#eb6f92', '#f6c177'] },
  { value: 'tokyo-night', swatches: ['#121524', '#7aa2f7', '#bb9af7'] },
];

export const UI_FONT_STACKS: Record<Exclude<UiFontPreset, 'custom'>, string> = {
  system:
    '"Segoe UI Variable Text", "Segoe UI", -apple-system, BlinkMacSystemFont, Inter, Roboto, Helvetica, Arial, sans-serif',
  'cjk-sans':
    '"PingFang SC", "Microsoft YaHei UI", "Microsoft YaHei", "Hiragino Sans GB", "Noto Sans SC", -apple-system, sans-serif',
  inter:
    '"Inter", "Segoe UI", -apple-system, BlinkMacSystemFont, Roboto, Helvetica, Arial, sans-serif',
  'noto-sans':
    '"Noto Sans SC", "Noto Sans", "Segoe UI", "PingFang SC", Helvetica, Arial, sans-serif',
};

export const UI_FONT_PRESETS: readonly UiFontPreset[] = [
  'system',
  'cjk-sans',
  'inter',
  'noto-sans',
  'custom',
];

export const CODE_FONT_STACKS: Record<Exclude<CodeFontPreset, 'custom'>, string> = {
  cascadia:
    '"Cascadia Code", "Cascadia Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
  jetbrains:
    '"JetBrains Mono", "Cascadia Code", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
  fira:
    '"Fira Code", "Cascadia Code", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
  consolas: '"Consolas", "Courier New", ui-monospace, SFMono-Regular, Menlo, monospace',
  maple:
    '"Maple Mono", "Maple Mono NF", "Cascadia Code", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
  'system-mono':
    'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace',
};

export const CODE_FONT_PRESETS: readonly CodeFontPreset[] = [
  'cascadia',
  'jetbrains',
  'fira',
  'consolas',
  'maple',
  'system-mono',
  'custom',
];

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

function roundTenth(value: number): number {
  return Math.round(value * 10) / 10;
}

function sanitizeCustomFontStack(raw: string, fallback = UI_FONT_STACKS.system): string {
  const cleaned = raw
    .replace(/[;{}<>\\]/g, '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, 180);
  if (!cleaned) return fallback;
  return `${cleaned}, ${fallback}`;
}

export function isCodeThemeId(value: string | null | undefined): value is CodeThemeId {
  return CODE_THEMES.includes(value as CodeThemeId);
}

export function isCodeWhitespaceMode(
  value: string | null | undefined,
): value is CodeWhitespaceMode {
  return CODE_WHITESPACE_MODES.includes(value as CodeWhitespaceMode);
}

export function isDiffViewMode(value: string | null | undefined): value is DiffViewMode {
  return DIFF_VIEW_MODES.includes(value as DiffViewMode);
}

function normalizeCodeTabSize(value: unknown): CodeTabSize {
  if (value === 4 || value === 8) return value;
  return 2;
}

export function isThemeSkin(value: string | null | undefined): value is ThemeSkin {
  return THEME_SKINS.some((skin) => skin.value === value);
}

export function isUiFontPreset(value: string | null | undefined): value is UiFontPreset {
  return UI_FONT_PRESETS.includes(value as UiFontPreset);
}

export function isCodeFontPreset(value: string | null | undefined): value is CodeFontPreset {
  return CODE_FONT_PRESETS.includes(value as CodeFontPreset);
}

export function uiScalePercent(fontSizePx: number): number {
  const clamped = clamp(Math.round(fontSizePx), UI_FONT_SIZE_MIN, UI_FONT_SIZE_MAX);
  return Math.round((clamped / UI_FONT_SIZE_DEFAULT) * 100);
}

export function closestFontPreset(fontSizePx: number): FontPreset {
  if (fontSizePx <= 15) return 'small';
  if (fontSizePx <= 19) return 'medium';
  if (fontSizePx <= 22) return 'large';
  return 'xlarge';
}

export function loadThemeMode(): ThemeMode {
  try {
    const raw = desktopBridge.storage.getItem(THEME_KEY);
    if (raw === 'system' || raw === 'light' || raw === 'dark') return raw;
  } catch {
    /* private mode */
  }
  return 'system';
}

export function resolveThemeMode(mode: ThemeMode, prefersLight: boolean): ResolvedTheme {
  if (mode === 'light' || mode === 'dark') return mode;
  return prefersLight ? 'light' : 'dark';
}

function systemPrefersLight(): boolean {
  return typeof window !== 'undefined' && 'matchMedia' in window
    ? window.matchMedia('(prefers-color-scheme: light)').matches
    : false;
}

export function currentResolvedTheme(mode = loadThemeMode()): ResolvedTheme {
  return resolveThemeMode(mode, systemPrefersLight());
}

export function applyThemeMode(mode: ThemeMode): ResolvedTheme {
  const resolved = currentResolvedTheme(mode);
  if (typeof document !== 'undefined') {
    const root = document.documentElement;
    root.dataset.theme = resolved;
    root.style.colorScheme = resolved;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', resolved === 'light' ? '#ffffff' : '#141416');
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(THEME_EVENT, { detail: resolved }));
  }
  return resolved;
}

export function setThemeMode(mode: ThemeMode): void {
  try {
    desktopBridge.storage.setItem(THEME_KEY, mode);
  } catch {
    /* private mode */
  }
  applyThemeMode(mode);
}

export function loadThemeSkin(): ThemeSkin {
  try {
    const raw = desktopBridge.storage.getItem(SKIN_KEY);
    if (isThemeSkin(raw)) return raw;
  } catch {
    /* private mode */
  }
  return 'sovrel-cyan';
}

export function applyThemeSkin(skin: ThemeSkin): ThemeSkin {
  const safeSkin: ThemeSkin = isThemeSkin(skin) ? skin : 'sovrel-cyan';
  if (typeof document !== 'undefined') {
    document.documentElement.dataset.skin = safeSkin;
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(THEME_EVENT, { detail: currentResolvedTheme() }));
  }
  return safeSkin;
}

export function setThemeSkin(skin: ThemeSkin): void {
  const safeSkin: ThemeSkin = isThemeSkin(skin) ? skin : 'sovrel-cyan';
  try {
    desktopBridge.storage.setItem(SKIN_KEY, safeSkin);
  } catch {
    /* private mode */
  }
  applyThemeSkin(safeSkin);
}

export function loadFontPreset(): FontPreset {
  try {
    const raw = desktopBridge.storage.getItem(KEY);
    if (raw === 'small' || raw === 'large' || raw === 'xlarge' || raw === 'medium') return raw;
  } catch {
    /* private mode */
  }
  return 'medium';
}

export function loadUiFontSize(): number {
  try {
    const raw = desktopBridge.storage.getItem(UI_FONT_SIZE_KEY);
    if (raw !== null) {
      const parsed = Number(raw);
      if (Number.isFinite(parsed)) {
        return clamp(Math.round(parsed), UI_FONT_SIZE_MIN, UI_FONT_SIZE_MAX);
      }
    }
  } catch {
    /* private mode */
  }
  return FONT_PRESET_SIZES[loadFontPreset()];
}

export function applyUiFontSize(sizePx: number): number {
  const clamped = clamp(Math.round(sizePx), UI_FONT_SIZE_MIN, UI_FONT_SIZE_MAX);
  if (typeof document !== 'undefined') {
    const scale = Number((clamped / UI_FONT_SIZE_DEFAULT).toFixed(3));
    const root = document.documentElement.style;
    const xs = `${Math.max(9, roundTenth(12.5 * scale))}px`;
    const sm = `${Math.max(9.5, roundTenth(14.5 * scale))}px`;
    const md = `${clamped}px`;
    const lg = `${roundTenth(21 * scale)}px`;
    const xl = `${roundTenth(26 * scale)}px`;
    const head = `${roundTenth(19 * scale)}px`;
    const railTitle = `${Math.max(10, roundTenth(15 * scale))}px`;
    root.setProperty('--ui-scale', String(scale));
    root.setProperty('--fs-xs', xs);
    root.setProperty('--fs-sm', sm);
    root.setProperty('--fs-body', md);
    root.setProperty('--fs-md', md);
    root.setProperty('--fs-lg', lg);
    root.setProperty('--fs-xl', xl);
    root.setProperty('--fs-meta', xs);
    root.setProperty('--fs-title', md);
    root.setProperty('--fs-head', head);
    root.setProperty('--fs-input', md);
    root.setProperty('--rail-row-title', railTitle);
    root.setProperty('--rail-row-meta', xs);
  }
  return clamped;
}

export function setUiFontSize(sizePx: number): number {
  const clamped = applyUiFontSize(sizePx);
  try {
    desktopBridge.storage.setItem(UI_FONT_SIZE_KEY, String(clamped));
    desktopBridge.storage.setItem(KEY, closestFontPreset(clamped));
  } catch {
    /* private mode */
  }
  return clamped;
}

export function applyFontPreset(preset: FontPreset): void {
  let hasExplicitSize = false;
  try {
    hasExplicitSize = desktopBridge.storage.getItem(UI_FONT_SIZE_KEY) !== null;
  } catch {
    hasExplicitSize = false;
  }
  const targetSize =
    hasExplicitSize && preset === loadFontPreset()
      ? loadUiFontSize()
      : FONT_PRESET_SIZES[preset];
  applyUiFontSize(targetSize);
}

export function setFontPreset(preset: FontPreset): void {
  const px = FONT_PRESET_SIZES[preset];
  try {
    desktopBridge.storage.setItem(KEY, preset);
    desktopBridge.storage.setItem(UI_FONT_SIZE_KEY, String(px));
  } catch {
    /* private mode */
  }
  applyUiFontSize(px);
}

export function loadUiFont(): UiFontPreset {
  try {
    const raw = desktopBridge.storage.getItem(UI_FONT_KEY);
    if (isUiFontPreset(raw)) return raw;
  } catch {
    /* private mode */
  }
  return 'system';
}

export function loadCustomUiFont(): string {
  try {
    return desktopBridge.storage.getItem(UI_FONT_CUSTOM_KEY) ?? '';
  } catch {
    /* private mode */
  }
  return '';
}

export function applyUiFont(preset: UiFontPreset, customStack = loadCustomUiFont()): void {
  if (typeof document === 'undefined') return;
  const stack =
    preset === 'custom'
      ? sanitizeCustomFontStack(customStack)
      : UI_FONT_STACKS[preset] ?? UI_FONT_STACKS.system;
  document.documentElement.style.setProperty('--ui-font', stack);
}

export function setUiFont(preset: UiFontPreset, customStack?: string): void {
  const safePreset: UiFontPreset = isUiFontPreset(preset) ? preset : 'system';
  const nextCustom = customStack !== undefined ? customStack : loadCustomUiFont();
  try {
    desktopBridge.storage.setItem(UI_FONT_KEY, safePreset);
    if (customStack !== undefined) {
      desktopBridge.storage.setItem(UI_FONT_CUSTOM_KEY, nextCustom.slice(0, 180));
    }
  } catch {
    /* private mode */
  }
  applyUiFont(safePreset, nextCustom);
}

function normalizeCodeDisplay(parsed: Partial<CodeDisplayPrefs>): CodeDisplayPrefs {
  const font = isCodeFontPreset(parsed.font) ? parsed.font : DEFAULT_CODE_DISPLAY.font;
  const customFont =
    typeof parsed.customFont === 'string' ? parsed.customFont.slice(0, 180) : '';
  return {
    font,
    customFont,
    size: clamp(
      Math.round(Number(parsed.size ?? DEFAULT_CODE_DISPLAY.size)),
      CODE_FONT_SIZE_MIN,
      CODE_FONT_SIZE_MAX,
    ),
    lineHeight: Number(
      clamp(
        Number(parsed.lineHeight ?? DEFAULT_CODE_DISPLAY.lineHeight),
        CODE_LINE_HEIGHT_MIN,
        CODE_LINE_HEIGHT_MAX,
      ).toFixed(2),
    ),
    wrap: Boolean(parsed.wrap),
    tabSize: normalizeCodeTabSize(parsed.tabSize),
    ligatures:
      parsed.ligatures === undefined ? DEFAULT_CODE_DISPLAY.ligatures : Boolean(parsed.ligatures),
    lineNumbers:
      parsed.lineNumbers === undefined
        ? DEFAULT_CODE_DISPLAY.lineNumbers
        : Boolean(parsed.lineNumbers),
    whitespace: isCodeWhitespaceMode(parsed.whitespace)
      ? parsed.whitespace
      : DEFAULT_CODE_DISPLAY.whitespace,
    diffViewMode: isDiffViewMode(parsed.diffViewMode)
      ? parsed.diffViewMode
      : DEFAULT_CODE_DISPLAY.diffViewMode,
    codeTheme: isCodeThemeId(parsed.codeTheme)
      ? parsed.codeTheme
      : DEFAULT_CODE_DISPLAY.codeTheme,
  };
}

export function loadCodeDisplay(): CodeDisplayPrefs {
  try {
    const raw = desktopBridge.storage.getItem(CODE_DISPLAY_KEY);
    if (!raw) return { ...DEFAULT_CODE_DISPLAY };
    return normalizeCodeDisplay(JSON.parse(raw) as Partial<CodeDisplayPrefs>);
  } catch {
    return { ...DEFAULT_CODE_DISPLAY };
  }
}

export function applyCodeDisplay(prefs: Partial<CodeDisplayPrefs>): CodeDisplayPrefs {
  const normalized = normalizeCodeDisplay(prefs);
  if (typeof document !== 'undefined') {
    const root = document.documentElement;
    const monoStack =
      normalized.font === 'custom'
        ? sanitizeCustomFontStack(normalized.customFont, CODE_FONT_STACKS['system-mono'])
        : CODE_FONT_STACKS[normalized.font];
    root.style.setProperty('--mono-font', monoStack);
    root.style.setProperty('--fs-code', `${normalized.size}px`);
    root.style.setProperty('--code-line-height', String(normalized.lineHeight));
    root.style.setProperty('--code-tab-size', String(normalized.tabSize));
    root.style.setProperty('--code-white-space', normalized.wrap ? 'pre-wrap' : 'pre');
    root.style.setProperty(
      '--code-ligatures',
      normalized.ligatures ? 'contextual common-ligatures' : 'none',
    );
    root.style.setProperty(
      '--code-font-features',
      normalized.ligatures ? '"calt" 1, "liga" 1' : '"calt" 0, "liga" 0',
    );
    root.dataset.codeWrap = normalized.wrap ? 'on' : 'off';
    root.dataset.codeLigatures = normalized.ligatures ? 'on' : 'off';
    root.dataset.codeLineNumbers = normalized.lineNumbers ? 'on' : 'off';
    root.dataset.codeWhitespace = normalized.whitespace;
    root.dataset.diffViewMode = normalized.diffViewMode;
    root.dataset.codeTheme = normalized.codeTheme;
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent<CodeDisplayPrefs>(CODE_DISPLAY_EVENT, { detail: normalized }),
    );
  }
  return normalized;
}

export function setCodeDisplay(patch: Partial<CodeDisplayPrefs>): CodeDisplayPrefs {
  const next = applyCodeDisplay({ ...loadCodeDisplay(), ...patch });
  try {
    desktopBridge.storage.setItem(CODE_DISPLAY_KEY, JSON.stringify(next));
  } catch {
    /* private mode */
  }
  return next;
}

function readAllHostSshExtras(): Record<string, HostSshExtras> {
  try {
    const raw = desktopBridge.storage.getItem(HOST_SSH_EXTRAS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, Partial<HostSshExtras>>;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, HostSshExtras>) : {};
  } catch {
    return {};
  }
}

export function loadHostSshExtras(hostId: string | null | undefined): HostSshExtras {
  if (!hostId) return { ...DEFAULT_HOST_SSH_EXTRAS };
  const entry = readAllHostSshExtras()[hostId];
  if (!entry) return { ...DEFAULT_HOST_SSH_EXTRAS };
  const strict =
    entry.strictHostKeyChecking === 'yes' ||
    entry.strictHostKeyChecking === 'accept-new' ||
    entry.strictHostKeyChecking === 'no'
      ? entry.strictHostKeyChecking
      : '';
  return {
    proxyJump: typeof entry.proxyJump === 'string' ? entry.proxyJump : '',
    forwardAgent: Boolean(entry.forwardAgent),
    connectTimeout: typeof entry.connectTimeout === 'string' ? entry.connectTimeout : '',
    serverAliveInterval:
      typeof entry.serverAliveInterval === 'string' ? entry.serverAliveInterval : '',
    strictHostKeyChecking: strict,
    defaultWorkdir: typeof entry.defaultWorkdir === 'string' ? entry.defaultWorkdir : '',
  };
}

export function saveHostSshExtras(hostId: string, extras: HostSshExtras): void {
  if (!hostId) return;
  const all = readAllHostSshExtras();
  const hasAny =
    extras.proxyJump.trim() !== '' ||
    extras.forwardAgent ||
    extras.connectTimeout.trim() !== '' ||
    extras.serverAliveInterval.trim() !== '' ||
    extras.strictHostKeyChecking !== '' ||
    extras.defaultWorkdir.trim() !== '';
  if (hasAny) {
    all[hostId] = {
      proxyJump: extras.proxyJump.trim().slice(0, 200),
      forwardAgent: Boolean(extras.forwardAgent),
      connectTimeout: extras.connectTimeout.trim().slice(0, 12),
      serverAliveInterval: extras.serverAliveInterval.trim().slice(0, 12),
      strictHostKeyChecking: extras.strictHostKeyChecking,
      defaultWorkdir: extras.defaultWorkdir.trim().slice(0, 400),
    };
  } else {
    delete all[hostId];
  }
  try {
    desktopBridge.storage.setItem(HOST_SSH_EXTRAS_KEY, JSON.stringify(all));
  } catch {
    /* private mode */
  }
}

export function removeHostSshExtras(hostId: string): void {
  if (!hostId) return;
  const all = readAllHostSshExtras();
  if (!(hostId in all)) return;
  delete all[hostId];
  try {
    desktopBridge.storage.setItem(HOST_SSH_EXTRAS_KEY, JSON.stringify(all));
  } catch {
    /* private mode */
  }
}

let watchingSystemTheme = false;

/** Apply saved appearance preferences and keep `system` theme in sync with the OS. */
export function initTheme(): void {
  applyThemeMode(loadThemeMode());
  applyThemeSkin(loadThemeSkin());
  applyUiFontSize(loadUiFontSize());
  applyUiFont(loadUiFont(), loadCustomUiFont());
  applyCodeDisplay(loadCodeDisplay());
  initAppearanceStudioPrefs();
  if (watchingSystemTheme || typeof window === 'undefined' || !('matchMedia' in window)) return;
  watchingSystemTheme = true;
  const media = window.matchMedia('(prefers-color-scheme: light)');
  const onSystemThemeChange = () => {
    if (loadThemeMode() === 'system') applyThemeMode('system');
  };
  media.addEventListener('change', onSystemThemeChange);
}

export interface TerminalTheme {
  background: string;
  foreground: string;
  cursor: string;
  selectionBackground: string;
}

/** xterm owns canvas colors, so its theme is resolved from CSS tokens. */
export function terminalTheme(): TerminalTheme {
  const fallback: TerminalTheme = {
    background: currentResolvedTheme() === 'light' ? '#fbfbfc' : '#111111',
    foreground: currentResolvedTheme() === 'light' ? '#1f1f24' : '#d7d7d7',
    cursor: currentResolvedTheme() === 'light' ? '#1f6fd0' : '#d7d7d7',
    selectionBackground: currentResolvedTheme() === 'light' ? '#d3e6fb' : '#36516b',
  };
  if (typeof document === 'undefined') return fallback;
  const style = getComputedStyle(document.documentElement);
  const read = (name: string, value: string) =>
    style.getPropertyValue(name).trim() || value;
  return {
    background: read('--xterm-background', fallback.background),
    foreground: read('--xterm-foreground', fallback.foreground),
    cursor: read('--xterm-cursor', fallback.cursor),
    selectionBackground: read('--xterm-selection', fallback.selectionBackground),
  };
}
