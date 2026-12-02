import { desktopBridge } from './desktop';

export type FontPreset = 'small' | 'medium' | 'large' | 'xlarge';
export type ThemeMode = 'system' | 'light' | 'dark';
export type ResolvedTheme = 'light' | 'dark';

const SIZES: Record<
  FontPreset,
  { body: number; meta: number; title: number; code: number; head: number; input: number }
> = {
  small: { body: 12, meta: 10, title: 12, code: 11, head: 13, input: 12 },
  medium: { body: 13, meta: 11, title: 13, code: 12, head: 14, input: 13 },
  large: { body: 15, meta: 12, title: 15, code: 13, head: 16, input: 15 },
  xlarge: { body: 16, meta: 13, title: 16, code: 14, head: 17, input: 16 },
};

const KEY = 'codex.prefs.font';
const THEME_KEY = 'codex.prefs.theme';
const THEME_EVENT = 'codex:themechange';

export const FONT_PRESETS: { value: FontPreset; label: string }[] = [
  { value: 'small', label: 'Small' },
  { value: 'medium', label: 'Default' },
  { value: 'large', label: 'Large' },
  { value: 'xlarge', label: 'XL' },
];

export const THEME_MODES: { value: ThemeMode; label: string }[] = [
  { value: 'system', label: 'Follow system' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
];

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

let watchingSystemTheme = false;

/** Apply the saved preference and keep `system` in sync with the OS. */
export function initTheme(): void {
  applyThemeMode(loadThemeMode());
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

export function loadFontPreset(): FontPreset {
  try {
    const raw = desktopBridge.storage.getItem(KEY);
    if (raw === 'small' || raw === 'large' || raw === 'xlarge' || raw === 'medium') return raw;
  } catch {
    /* private mode */
  }
  return 'medium';
}

export function applyFontPreset(preset: FontPreset): void {
  const size = SIZES[preset];
  const root = document.documentElement.style;
  root.setProperty('--fs-body', `${size.body}px`);
  root.setProperty('--fs-meta', `${size.meta}px`);
  root.setProperty('--fs-title', `${size.title}px`);
  root.setProperty('--fs-code', `${size.code}px`);
  root.setProperty('--fs-head', `${size.head}px`);
  root.setProperty('--fs-input', `${size.input}px`);
}

export function setFontPreset(preset: FontPreset): void {
  try {
    desktopBridge.storage.setItem(KEY, preset);
  } catch {
    /* private mode */
  }
  applyFontPreset(preset);
}
