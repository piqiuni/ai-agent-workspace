import { desktopBridge } from './desktop';

export type FontPreset = 'small' | 'medium' | 'large' | 'xlarge';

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

export const FONT_PRESETS: { value: FontPreset; label: string }[] = [
  { value: 'small', label: 'Small' },
  { value: 'medium', label: 'Default' },
  { value: 'large', label: 'Large' },
  { value: 'xlarge', label: 'XL' },
];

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
