import { useEffect, useState } from 'react';
import { desktopBridge } from './desktop';

export const SIDEBAR_WIDTH_MIN = 260;
export const SIDEBAR_WIDTH_MAX = 560;
export const SIDEBAR_WIDTH_DEFAULT = 340;
export const RAIL_WIDTH_EVENT = 'sovrel:rail-width-changed';
export const APPEARANCE_STUDIO_EVENT = 'sovrel:appearance-studio-changed';

export type AccentPreset =
  | 'default'
  | 'cyan'
  | 'indigo'
  | 'emerald'
  | 'amber'
  | 'rose'
  | 'violet';

export type UiDensity = 'compact' | 'comfortable' | 'spacious';
export type ChatWidthPreset = 'narrow' | 'standard' | 'wide' | 'full';
export type CornerRadiusPreset = 'sharp' | 'balanced' | 'rounded';
export type MessageStylePreset = 'cards' | 'flat' | 'bubbles';
export type SidebarGrouping = 'by-host' | 'by-project';

export const ACCENT_PRESETS: readonly AccentPreset[] = [
  'default',
  'cyan',
  'indigo',
  'emerald',
  'amber',
  'rose',
  'violet',
];

export const UI_DENSITIES: readonly UiDensity[] = ['compact', 'comfortable', 'spacious'];
export const CHAT_WIDTH_PRESETS: readonly ChatWidthPreset[] = [
  'narrow',
  'standard',
  'wide',
  'full',
];
export const CORNER_RADIUS_PRESETS: readonly CornerRadiusPreset[] = [
  'sharp',
  'balanced',
  'rounded',
];
export const MESSAGE_STYLE_PRESETS: readonly MessageStylePreset[] = [
  'cards',
  'flat',
  'bubbles',
];
export const SIDEBAR_GROUPINGS: readonly SidebarGrouping[] = ['by-host', 'by-project'];

export const CHAT_WIDTH_MAP: Record<ChatWidthPreset, string> = {
  narrow: '740px',
  standard: 'var(--chat-track-max-width, clamp(880px, 68vw, 1280px))',
  wide: '1080px',
  full: '1320px',
};

const CORNER_RADIUS_MAP: Record<
  CornerRadiusPreset,
  { base: string; sm: string; lg: string }
> = {
  sharp: { base: '4px', sm: '2px', lg: '8px' },
  balanced: { base: '8px', sm: '5px', lg: '12px' },
  rounded: { base: '12px', sm: '8px', lg: '16px' },
};

export interface AppearanceStudioPrefs {
  accentPreset: AccentPreset;
  uiDensity: UiDensity;
  chatWidth: ChatWidthPreset;
  cornerRadius: CornerRadiusPreset;
  messageStyle: MessageStylePreset;
  compactSidebarIndent: boolean;
  sidebarGrouping: SidebarGrouping;
  sidebarWidth: number;
  customAccentColor: string;
  customSurfaceColor: string;
}

export const DEFAULT_APPEARANCE_STUDIO_PREFS: AppearanceStudioPrefs = {
  accentPreset: 'default',
  uiDensity: 'comfortable',
  chatWidth: 'standard',
  cornerRadius: 'balanced',
  messageStyle: 'cards',
  compactSidebarIndent: true,
  sidebarGrouping: 'by-host',
  sidebarWidth: SIDEBAR_WIDTH_DEFAULT,
  customAccentColor: '',
  customSurfaceColor: '',
};

const KEYS = {
  accentPreset: 'sovrel.ui.accentPreset',
  uiDensity: 'sovrel.ui.density',
  chatWidth: 'sovrel.ui.chatWidth',
  cornerRadius: 'sovrel.ui.cornerRadius',
  messageStyle: 'sovrel.ui.messageStyle',
  compactSidebarIndent: 'sovrel.ui.compactSidebarIndent',
  sidebarGrouping: 'sovrel.ui.sidebarGrouping',
  sidebarWidth: 'codex.prefs.railWidth',
  railMigrated: 'sovrel.railWidth.migratedV191',
  customAccentColor: 'sovrel.ui.customAccentColor',
  customSurfaceColor: 'sovrel.ui.customSurfaceColor',
} as const;

export function sanitizeHexColor(value: unknown): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim().toLowerCase();
  return /^#[0-9a-f]{6}$/.test(trimmed) ? trimmed : '';
}

const memoryStore = new Map<string, string>();

function readPref(key: string): string | null {
  try {
    const val = desktopBridge.storage.getItem(key);
    if (val !== null) return val;
  } catch {
    /* private mode */
  }
  return memoryStore.get(key) ?? null;
}

function writePref(key: string, value: string): void {
  memoryStore.set(key, value);
  try {
    desktopBridge.storage.setItem(key, value);
  } catch {
    /* private mode */
  }
}

export function clampSidebarWidth(value: unknown): number {
  const numeric = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(numeric)) return SIDEBAR_WIDTH_DEFAULT;
  return Math.min(SIDEBAR_WIDTH_MAX, Math.max(SIDEBAR_WIDTH_MIN, Math.round(numeric)));
}

export function loadAppearanceStudioPrefs(): AppearanceStudioPrefs {
  const accentRaw = readPref(KEYS.accentPreset);
  const densityRaw = readPref(KEYS.uiDensity);
  const widthRaw = readPref(KEYS.chatWidth);
  const radiusRaw = readPref(KEYS.cornerRadius);
  const styleRaw = readPref(KEYS.messageStyle);
  const indentRaw = readPref(KEYS.compactSidebarIndent);
  const groupingRaw = readPref(KEYS.sidebarGrouping);
  const railRaw = readPref(KEYS.sidebarWidth);
  const migrated = readPref(KEYS.railMigrated);

  const normalizedRail =
    !migrated && railRaw === '272'
      ? SIDEBAR_WIDTH_DEFAULT
      : railRaw === null
        ? SIDEBAR_WIDTH_DEFAULT
        : clampSidebarWidth(railRaw);

  return {
    accentPreset: ACCENT_PRESETS.includes(accentRaw as AccentPreset)
      ? (accentRaw as AccentPreset)
      : DEFAULT_APPEARANCE_STUDIO_PREFS.accentPreset,
    uiDensity: UI_DENSITIES.includes(densityRaw as UiDensity)
      ? (densityRaw as UiDensity)
      : DEFAULT_APPEARANCE_STUDIO_PREFS.uiDensity,
    chatWidth: CHAT_WIDTH_PRESETS.includes(widthRaw as ChatWidthPreset)
      ? (widthRaw as ChatWidthPreset)
      : DEFAULT_APPEARANCE_STUDIO_PREFS.chatWidth,
    cornerRadius: CORNER_RADIUS_PRESETS.includes(radiusRaw as CornerRadiusPreset)
      ? (radiusRaw as CornerRadiusPreset)
      : DEFAULT_APPEARANCE_STUDIO_PREFS.cornerRadius,
    messageStyle: MESSAGE_STYLE_PRESETS.includes(styleRaw as MessageStylePreset)
      ? (styleRaw as MessageStylePreset)
      : DEFAULT_APPEARANCE_STUDIO_PREFS.messageStyle,
    compactSidebarIndent: indentRaw === null ? true : indentRaw !== '0' && indentRaw !== 'false',
    sidebarGrouping: SIDEBAR_GROUPINGS.includes(groupingRaw as SidebarGrouping)
      ? (groupingRaw as SidebarGrouping)
      : DEFAULT_APPEARANCE_STUDIO_PREFS.sidebarGrouping,
    sidebarWidth: normalizedRail,
    customAccentColor: sanitizeHexColor(readPref(KEYS.customAccentColor)),
    customSurfaceColor: sanitizeHexColor(readPref(KEYS.customSurfaceColor)),
  };
}

function removeRootProp(root: HTMLElement, prop: string): void {
  if (typeof root.style.removeProperty === 'function') {
    root.style.removeProperty(prop);
  }
}

export function applyAppearanceStudioPrefs(
  prefs: AppearanceStudioPrefs,
): AppearanceStudioPrefs {
  if (typeof document === 'undefined') return prefs;
  const root = document.documentElement;

  if (prefs.accentPreset === 'default') {
    delete root.dataset.accent;
  } else {
    root.dataset.accent = prefs.accentPreset;
  }
  root.dataset.density = prefs.uiDensity;
  if (prefs.chatWidth === 'standard') {
    delete root.dataset.chatWidth;
  } else {
    root.dataset.chatWidth = prefs.chatWidth;
  }
  root.dataset.radius = prefs.cornerRadius;
  root.dataset.messageStyle = prefs.messageStyle;
  root.dataset.sidebarIndent = prefs.compactSidebarIndent ? 'compact' : 'relaxed';
  root.dataset.sidebarGrouping = prefs.sidebarGrouping;

  const radii = CORNER_RADIUS_MAP[prefs.cornerRadius];
  if (prefs.chatWidth === 'standard') {
    root.style.removeProperty('--chat-max-width');
  } else {
    root.style.setProperty('--chat-max-width', CHAT_WIDTH_MAP[prefs.chatWidth]);
  }
  root.style.setProperty('--radius', radii.base);
  root.style.setProperty('--radius-sm', radii.sm);
  root.style.setProperty('--radius-lg', radii.lg);
  root.style.setProperty('--rail-row-indent', prefs.compactSidebarIndent ? '8px' : '16px');
  root.style.setProperty('--rail-row-gutter', prefs.compactSidebarIndent ? '22px' : '28px');

  const customAccent = sanitizeHexColor(prefs.customAccentColor);
  if (customAccent) {
    root.style.setProperty('--accent', customAccent);
    root.style.setProperty('--accent-strong', customAccent);
    root.style.setProperty('--accent-hover', customAccent);
    root.style.setProperty('--line-accent', customAccent);
    root.style.setProperty('--accent-soft', `color-mix(in srgb, ${customAccent} 14%, transparent)`);
    root.style.setProperty('--accent-border', `color-mix(in srgb, ${customAccent} 36%, transparent)`);
    root.dataset.customAccent = 'true';
  } else {
    delete root.dataset.customAccent;
    for (const prop of ['--accent', '--accent-strong', '--accent-hover', '--line-accent', '--accent-soft', '--accent-border']) {
      removeRootProp(root, prop);
    }
  }

  const customSurface = sanitizeHexColor(prefs.customSurfaceColor);
  if (customSurface) {
    root.style.setProperty('--bg', customSurface);
    root.style.setProperty('--surface', customSurface);
    root.style.setProperty('--surface-raised', `color-mix(in srgb, ${customSurface} 92%, var(--text))`);
    root.style.setProperty('--surface-recessed', `color-mix(in srgb, ${customSurface} 90%, var(--topbar-bg))`);
    root.dataset.customSurface = 'true';
  } else {
    delete root.dataset.customSurface;
    for (const prop of ['--bg', '--surface', '--surface-raised', '--surface-recessed']) {
      removeRootProp(root, prop);
    }
  }
  return prefs;
}

export function setAppearanceStudioPrefs(
  patch: Partial<AppearanceStudioPrefs>,
): AppearanceStudioPrefs {
  const current = loadAppearanceStudioPrefs();
  const next: AppearanceStudioPrefs = {
    accentPreset: patch.accentPreset ?? current.accentPreset,
    uiDensity: patch.uiDensity ?? current.uiDensity,
    chatWidth: patch.chatWidth ?? current.chatWidth,
    cornerRadius: patch.cornerRadius ?? current.cornerRadius,
    messageStyle: patch.messageStyle ?? current.messageStyle,
    compactSidebarIndent:
      patch.compactSidebarIndent !== undefined
        ? Boolean(patch.compactSidebarIndent)
        : current.compactSidebarIndent,
    sidebarGrouping:
      patch.sidebarGrouping && SIDEBAR_GROUPINGS.includes(patch.sidebarGrouping)
        ? patch.sidebarGrouping
        : current.sidebarGrouping,
    sidebarWidth:
      patch.sidebarWidth !== undefined
        ? clampSidebarWidth(patch.sidebarWidth)
        : current.sidebarWidth,
    customAccentColor:
      patch.customAccentColor !== undefined
        ? sanitizeHexColor(patch.customAccentColor)
        : current.customAccentColor,
    customSurfaceColor:
      patch.customSurfaceColor !== undefined
        ? sanitizeHexColor(patch.customSurfaceColor)
        : current.customSurfaceColor,
  };

  writePref(KEYS.accentPreset, next.accentPreset);
  writePref(KEYS.uiDensity, next.uiDensity);
  writePref(KEYS.chatWidth, next.chatWidth);
  writePref(KEYS.cornerRadius, next.cornerRadius);
  writePref(KEYS.messageStyle, next.messageStyle);
  writePref(KEYS.compactSidebarIndent, next.compactSidebarIndent ? '1' : '0');
  writePref(KEYS.sidebarGrouping, next.sidebarGrouping);
  writePref(KEYS.customAccentColor, next.customAccentColor);
  writePref(KEYS.customSurfaceColor, next.customSurfaceColor);
  if (patch.sidebarWidth !== undefined) {
    writePref(KEYS.sidebarWidth, String(next.sidebarWidth));
    writePref(KEYS.railMigrated, '1');
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent<number>(RAIL_WIDTH_EVENT, { detail: next.sidebarWidth }));
    }
  }

  applyAppearanceStudioPrefs(next);
  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent<AppearanceStudioPrefs>(APPEARANCE_STUDIO_EVENT, { detail: next }),
    );
  }
  return next;
}

export function initAppearanceStudioPrefs(): AppearanceStudioPrefs {
  return applyAppearanceStudioPrefs(loadAppearanceStudioPrefs());
}

export function resetAppearanceStudioPrefs(): AppearanceStudioPrefs {
  return setAppearanceStudioPrefs({ ...DEFAULT_APPEARANCE_STUDIO_PREFS });
}

export function useAppearanceStudioPrefs() {
  const [studio, setStudio] = useState<AppearanceStudioPrefs>(() =>
    loadAppearanceStudioPrefs(),
  );

  useEffect(() => {
    const sync = () => setStudio(loadAppearanceStudioPrefs());
    const onCustom = (event: Event) => {
      const detail = (event as CustomEvent<AppearanceStudioPrefs | undefined>).detail;
      if (detail) setStudio(detail);
      else sync();
    };
    const onRail = (event: Event) => {
      const width = (event as CustomEvent<number | undefined>).detail;
      if (typeof width === 'number' && Number.isFinite(width)) {
        setStudio((prev) => ({ ...prev, sidebarWidth: clampSidebarWidth(width) }));
      }
    };
    window.addEventListener(APPEARANCE_STUDIO_EVENT, onCustom);
    window.addEventListener(RAIL_WIDTH_EVENT, onRail);
    window.addEventListener('storage', sync);
    return () => {
      window.removeEventListener(APPEARANCE_STUDIO_EVENT, onCustom);
      window.removeEventListener(RAIL_WIDTH_EVENT, onRail);
      window.removeEventListener('storage', sync);
    };
  }, []);

  return {
    studio,
    updateStudio: (patch: Partial<AppearanceStudioPrefs>) =>
      setStudio(setAppearanceStudioPrefs(patch)),
    resetStudio: () => setStudio(resetAppearanceStudioPrefs()),
  };
}
