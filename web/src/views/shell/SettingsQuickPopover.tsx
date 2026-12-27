import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import {
  Command,
  Info,
  Keyboard,
  Mic,
  Minus,
  Monitor,
  Moon,
  Palette,
  Plus,
  Server,
  Settings,
  ShieldCheck,
  Sparkles,
  Sun,
  UserRound,
} from 'lucide-react';
import { setLocale, useT } from '../../i18n/store';
import type { MessageKey } from '../../i18n/types';
import { desktopBridge } from '../../lib/desktop';
import {
  THEME_SKINS,
  UI_FONT_SIZE_MAX,
  UI_FONT_SIZE_MIN,
  loadThemeMode,
  loadThemeSkin,
  loadUiFontSize,
  setThemeMode,
  setThemeSkin,
  setUiFontSize,
  type ThemeMode,
  type ThemeSkin,
} from '../../lib/prefs';
import {
  SIDEBAR_GROUPINGS,
  UI_DENSITIES,
  useAppearanceStudioPrefs,
  type SidebarGrouping,
  type UiDensity,
} from '../../lib/uiAppearancePrefs';
import type { SettingsGroupId } from '../settings/groups';

export interface SettingsPopoverPosition {
  left: number;
  bottom: number;
  maxHeight: number;
}

const POPOVER_WIDTH_PX = 304;
const VIEWPORT_MARGIN_PX = 14;
const TRIGGER_GAP_PX = 8;

/**
 * Compute viewport-clamped fixed positioning anchored above-right of the
 * bottom-left Activity Bar gear trigger so the popover never clips off-screen.
 */
export function computeSettingsPopoverPosition(
  triggerRect: { top: number; right: number; bottom: number; left: number },
  viewport: { width: number; height: number },
  popoverWidth = POPOVER_WIDTH_PX,
): SettingsPopoverPosition {
  const safeWidth = Math.min(popoverWidth, Math.max(200, viewport.width - VIEWPORT_MARGIN_PX * 2));
  const maxLeft = Math.max(VIEWPORT_MARGIN_PX, viewport.width - safeWidth - VIEWPORT_MARGIN_PX);
  const left = Math.round(
    Math.min(Math.max(VIEWPORT_MARGIN_PX, triggerRect.right + TRIGGER_GAP_PX), maxLeft),
  );
  const rawBottom = viewport.height - triggerRect.bottom;
  const minBottom = viewport.height >= 640 ? 44 : VIEWPORT_MARGIN_PX;
  const maxBottom = Math.max(minBottom, viewport.height - 120);
  const bottom = Math.round(Math.min(Math.max(minBottom, rawBottom), maxBottom));
  const maxHeight = Math.round(
    Math.max(200, viewport.height - bottom - VIEWPORT_MARGIN_PX),
  );
  return { left, bottom, maxHeight };
}

const THEME_OPTIONS: readonly {
  value: ThemeMode;
  labelKey: MessageKey;
  Icon: typeof Moon;
}[] = [
  { value: 'system', labelKey: 'shell.settingsMenu.themeSystem', Icon: Monitor },
  { value: 'light', labelKey: 'shell.settingsMenu.themeLight', Icon: Sun },
  { value: 'dark', labelKey: 'shell.settingsMenu.themeDark', Icon: Moon },
];

const SKIN_LABEL_KEYS: Record<ThemeSkin, MessageKey> = {
  'sovrel-cyan': 'shell.settingsMenu.skin.sovrel-cyan',
  'obsidian-slate': 'shell.settingsMenu.skin.obsidian-slate',
  'graphite-mono': 'shell.settingsMenu.skin.graphite-mono',
  'warm-paper': 'shell.settingsMenu.skin.warm-paper',
  'nordic-frost': 'shell.settingsMenu.skin.nordic-frost',
  'emerald-forest': 'shell.settingsMenu.skin.emerald-forest',
  'rose-pine': 'shell.settingsMenu.skin.rose-pine',
  'tokyo-night': 'shell.settingsMenu.skin.tokyo-night',
};

const DENSITY_LABEL_KEYS: Record<UiDensity, MessageKey> = {
  compact: 'shell.settingsMenu.densityCompact',
  comfortable: 'shell.settingsMenu.densityComfortable',
  spacious: 'shell.settingsMenu.densitySpacious',
};

const GROUPING_LABEL_KEYS: Record<SidebarGrouping, MessageKey> = {
  'by-host': 'shell.settingsMenu.groupingByHost',
  'by-project': 'shell.settingsMenu.groupingByProject',
};

interface SectionShortcut {
  id: string;
  labelKey: MessageKey;
  Icon: typeof Palette;
  group: SettingsGroupId;
  section?: string;
}

const LEVEL1_SHORTCUTS: readonly SectionShortcut[] = [
  {
    id: 'appearance',
    labelKey: 'shell.settingsMenu.sectionAppearance',
    Icon: Palette,
    group: 'general',
    section: 'preferences',
  },
  {
    id: 'models',
    labelKey: 'shell.settingsMenu.sectionModels',
    Icon: Sparkles,
    group: 'provider-accounts',
    section: 'provider-accounts',
  },
  {
    id: 'account',
    labelKey: 'shell.settingsMenu.sectionAccount',
    Icon: UserRound,
    group: 'account',
    section: 'account-profile',
  },
  {
    id: 'hosts',
    labelKey: 'shell.settingsMenu.sectionHosts',
    Icon: Server,
    group: 'hosts',
    section: 'hosts',
  },
  {
    id: 'security',
    labelKey: 'shell.settingsMenu.sectionSecurity',
    Icon: ShieldCheck,
    group: 'security',
  },
  {
    id: 'voice',
    labelKey: 'shell.settingsMenu.sectionVoice',
    Icon: Mic,
    group: 'voice',
    section: 'voice-input',
  },
];

function formatVersionBadge(raw: string | null | undefined): string | null {
  const cleaned = raw?.trim();
  if (!cleaned) return null;
  return /^v/i.test(cleaned) ? cleaned : `v${cleaned}`;
}

export interface SettingsQuickPopoverProps {
  style?: CSSProperties;
  /** Optional runtime version label override (used by SSR/tests). */
  versionLabel?: string | null;
  onOpenSettings: (group?: SettingsGroupId, section?: string) => void;
  onOpenCommandPalette?: () => void;
  onClose: () => void;
}

/**
 * VS Code-style quick settings menu anchored above-right of the bottom-left
 * Activity Bar gear button. Upper controls apply instantly without closing;
 * middle Level-1 shortcuts and lower utilities close and navigate directly.
 */
export function SettingsQuickPopover({
  style,
  versionLabel,
  onOpenSettings,
  onOpenCommandPalette,
  onClose,
}: SettingsQuickPopoverProps) {
  const { t, locale } = useT();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [themeMode, setThemeModeState] = useState<ThemeMode>(() => loadThemeMode());
  const [themeSkin, setThemeSkinState] = useState<ThemeSkin>(() => loadThemeSkin());
  const [uiFontSize, setUiFontSizeState] = useState<number>(() => loadUiFontSize());
  const [runtimeVersion, setRuntimeVersion] = useState<string | null>(
    () => formatVersionBadge(versionLabel),
  );
  const { studio, updateStudio } = useAppearanceStudioPrefs();

  useEffect(() => {
    const first = rootRef.current?.querySelector<HTMLButtonElement>(
      'button:not([disabled])',
    );
    first?.focus();
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const syncTheme = () => {
      setThemeModeState(loadThemeMode());
      setThemeSkinState(loadThemeSkin());
    };
    window.addEventListener('codex:themechange', syncTheme);
    return () => window.removeEventListener('codex:themechange', syncTheme);
  }, []);

  useEffect(() => {
    if (versionLabel !== undefined) {
      setRuntimeVersion(formatVersionBadge(versionLabel));
      return;
    }
    if (typeof window === 'undefined') return;
    let active = true;
    const controller = new AbortController();

    const loadVersion = async () => {
      try {
        const status = await desktopBridge.gatewayStatus();
        const nativeVer = formatVersionBadge(status?.productVersion ?? status?.version);
        if (nativeVer) {
          if (active) setRuntimeVersion(nativeVer);
          return;
        }
      } catch {
        /* fallback to health endpoint */
      }
      if (typeof fetch !== 'function') return;
      try {
        const res = await fetch('/api/health', { signal: controller.signal });
        if (!res.ok) return;
        const data = (await res.json()) as { version?: unknown };
        if (active && typeof data.version === 'string') {
          setRuntimeVersion(formatVersionBadge(data.version));
        }
      } catch {
        /* offline / aborted */
      }
    };

    void loadVersion();
    return () => {
      active = false;
      controller.abort();
    };
  }, [versionLabel]);

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const container = rootRef.current;
    if (!container) return;
    const items = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button:not([disabled])'),
    );
    if (items.length === 0) return;
    const currentIndex = items.indexOf(document.activeElement as HTMLButtonElement);
    let nextIndex = 0;
    if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = items.length - 1;
    else if (event.key === 'ArrowDown') {
      nextIndex = currentIndex < 0 ? 0 : (currentIndex + 1) % items.length;
    } else if (event.key === 'ArrowUp') {
      nextIndex = currentIndex <= 0 ? items.length - 1 : currentIndex - 1;
    }
    event.preventDefault();
    items[nextIndex]?.focus();
  };

  const applyTheme = (mode: ThemeMode) => {
    setThemeMode(mode);
    setThemeModeState(mode);
  };

  const applySkin = (skin: ThemeSkin) => {
    setThemeSkin(skin);
    setThemeSkinState(skin);
  };

  const stepFontSize = (delta: number) => {
    const applied = setUiFontSize(uiFontSize + delta);
    setUiFontSizeState(applied);
  };

  const openSection = (group?: SettingsGroupId, section?: string) => {
    onClose();
    onOpenSettings(group, section);
  };

  const handleCommandPalette = () => {
    onClose();
    if (onOpenCommandPalette) {
      onOpenCommandPalette();
    } else {
      onOpenSettings('shortcuts', 'shortcuts');
    }
  };

  return (
    <div
      ref={rootRef}
      id="settings-quick-popover"
      className="settings-quick-popover"
      role="menu"
      aria-label={t('shell.settingsMenu.title')}
      data-testid="settings-quick-popover"
      style={style}
      onKeyDown={handleKeyDown}
    >
      <div className="settings-quick-popover__group" data-testid="settings-quick-instant">
        <div className="settings-quick-popover__row">
          <span className="settings-quick-popover__label">{t('shell.settingsMenu.theme')}</span>
          <div
            className="settings-quick-popover__segmented"
            role="group"
            aria-label={t('shell.settingsMenu.theme')}
          >
            {THEME_OPTIONS.map(({ value, labelKey, Icon }) => {
              const active = themeMode === value;
              return (
                <button
                  key={value}
                  type="button"
                  role="menuitemradio"
                  aria-checked={active}
                  data-quick-theme={value}
                  className={`settings-quick-popover__seg${active ? ' is-active' : ''}`}
                  onClick={() => applyTheme(value)}
                >
                  <Icon size={12} aria-hidden="true" />
                  <span>{t(labelKey)}</span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="settings-quick-popover__row">
          <div className="settings-quick-popover__inline-row">
            <span className="settings-quick-popover__label">{t('shell.settingsMenu.skin')}</span>
            <span
              className="settings-quick-popover__active-skin"
              data-testid="settings-quick-active-skin"
            >
              {t(SKIN_LABEL_KEYS[themeSkin])}
            </span>
          </div>
          <div
            className="settings-quick-popover__swatches"
            role="group"
            aria-label={t('shell.settingsMenu.skin')}
          >
            {THEME_SKINS.map((skin) => {
              const active = themeSkin === skin.value;
              const name = t(SKIN_LABEL_KEYS[skin.value]);
              return (
                <button
                  key={skin.value}
                  type="button"
                  role="menuitemradio"
                  aria-checked={active}
                  aria-label={name}
                  title={name}
                  data-quick-skin={skin.value}
                  className={`settings-quick-popover__swatch settings-quick-popover__swatch--${skin.value}${
                    active ? ' is-active' : ''
                  }`}
                  onClick={() => applySkin(skin.value)}
                />
              );
            })}
          </div>
        </div>

        <div className="settings-quick-popover__divider" role="separator" />

        <div className="settings-quick-popover__row">
          <span className="settings-quick-popover__label">{t('shell.settingsMenu.density')}</span>
          <div
            className="settings-quick-popover__segmented"
            role="group"
            aria-label={t('shell.settingsMenu.density')}
          >
            {UI_DENSITIES.map((density) => {
              const active = studio.uiDensity === density;
              return (
                <button
                  key={density}
                  type="button"
                  role="menuitemradio"
                  aria-checked={active}
                  data-quick-density={density}
                  className={`settings-quick-popover__seg${active ? ' is-active' : ''}`}
                  onClick={() => updateStudio({ uiDensity: density })}
                >
                  <span>{t(DENSITY_LABEL_KEYS[density])}</span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="settings-quick-popover__inline-row">
          <span className="settings-quick-popover__label">{t('shell.settingsMenu.fontSize')}</span>
          <div
            className="settings-quick-popover__stepper"
            role="group"
            aria-label={t('shell.settingsMenu.fontSize')}
          >
            <button
              type="button"
              role="menuitem"
              className="settings-quick-popover__step-btn"
              data-quick-font="decrease"
              aria-label={t('shell.settingsMenu.fontSizeDecrease')}
              title={t('shell.settingsMenu.fontSizeDecrease')}
              disabled={uiFontSize <= UI_FONT_SIZE_MIN}
              onClick={() => stepFontSize(-1)}
            >
              <Minus size={11} aria-hidden="true" />
              <span>A</span>
            </button>
            <span
              className="settings-quick-popover__font-val"
              data-testid="settings-quick-font-value"
            >
              {`${uiFontSize}px`}
            </span>
            <button
              type="button"
              role="menuitem"
              className="settings-quick-popover__step-btn"
              data-quick-font="increase"
              aria-label={t('shell.settingsMenu.fontSizeIncrease')}
              title={t('shell.settingsMenu.fontSizeIncrease')}
              disabled={uiFontSize >= UI_FONT_SIZE_MAX}
              onClick={() => stepFontSize(1)}
            >
              <span>A</span>
              <Plus size={11} aria-hidden="true" />
            </button>
          </div>
        </div>

        <div className="settings-quick-popover__divider" role="separator" />

        <div className="settings-quick-popover__row">
          <span className="settings-quick-popover__label">
            {t('shell.settingsMenu.sidebarGrouping')}
          </span>
          <div
            className="settings-quick-popover__segmented"
            role="group"
            aria-label={t('shell.settingsMenu.sidebarGrouping')}
            data-testid="settings-quick-grouping"
          >
            {SIDEBAR_GROUPINGS.map((grouping) => {
              const active = studio.sidebarGrouping === grouping;
              return (
                <button
                  key={grouping}
                  type="button"
                  role="menuitemradio"
                  aria-checked={active}
                  data-quick-grouping={grouping}
                  className={`settings-quick-popover__seg${active ? ' is-active' : ''}`}
                  onClick={() => updateStudio({ sidebarGrouping: grouping })}
                >
                  <span>{t(GROUPING_LABEL_KEYS[grouping])}</span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="settings-quick-popover__inline-row">
          <span className="settings-quick-popover__label">
            {t('shell.settingsMenu.language')}
          </span>
          <div
            className="settings-quick-popover__segmented settings-quick-popover__segmented--compact"
            role="group"
            aria-label={t('shell.settingsMenu.language')}
          >
            <button
              type="button"
              role="menuitemradio"
              aria-checked={locale === 'zh-CN'}
              data-quick-locale="zh-CN"
              className={`settings-quick-popover__seg${locale === 'zh-CN' ? ' is-active' : ''}`}
              onClick={() => setLocale('zh-CN')}
            >
              {t('shell.settingsMenu.languageZh')}
            </button>
            <button
              type="button"
              role="menuitemradio"
              aria-checked={locale === 'en-US'}
              data-quick-locale="en-US"
              className={`settings-quick-popover__seg${locale === 'en-US' ? ' is-active' : ''}`}
              onClick={() => setLocale('en-US')}
            >
              {t('shell.settingsMenu.languageEn')}
            </button>
          </div>
        </div>
      </div>

      <div className="settings-quick-popover__sep" role="separator" />

      <div
        className="settings-quick-popover__list"
        role="group"
        aria-label={t('shell.settingsMenu.sectionsHeading')}
        data-testid="settings-quick-sections"
      >
        <div className="settings-quick-popover__section-heading" aria-hidden="true">
          {t('shell.settingsMenu.sectionsHeading')}
        </div>
        {LEVEL1_SHORTCUTS.map(({ id, labelKey, Icon, group, section }) => (
          <button
            key={id}
            type="button"
            role="menuitem"
            className="settings-quick-popover__item"
            data-quick-section={id}
            data-target-group={group}
            data-target-section={section}
            onClick={() => openSection(group, section)}
          >
            <Icon size={14} aria-hidden="true" className="settings-quick-popover__item-icon" />
            <span className="settings-quick-popover__item-label">{t(labelKey)}</span>
          </button>
        ))}
      </div>

      <div className="settings-quick-popover__sep" role="separator" />

      <div className="settings-quick-popover__list" data-testid="settings-quick-utilities">
        <button
          type="button"
          role="menuitem"
          className="settings-quick-popover__item"
          data-quick-action="command-palette"
          onClick={handleCommandPalette}
        >
          <Command size={14} aria-hidden="true" className="settings-quick-popover__item-icon" />
          <span className="settings-quick-popover__item-label">
            {t('shell.settingsMenu.commandPalette')}
          </span>
          <kbd className="settings-quick-popover__kbd">{t('common.label.commandShortcut')}</kbd>
        </button>

        <button
          type="button"
          role="menuitem"
          className="settings-quick-popover__item"
          data-quick-action="shortcuts"
          onClick={() => openSection('shortcuts', 'shortcuts')}
        >
          <Keyboard size={14} aria-hidden="true" className="settings-quick-popover__item-icon" />
          <span className="settings-quick-popover__item-label">
            {t('shell.settingsMenu.shortcuts')}
          </span>
        </button>

        <button
          type="button"
          role="menuitem"
          className="settings-quick-popover__item"
          data-quick-action="open-all-settings"
          onClick={() => openSection()}
        >
          <Settings size={14} aria-hidden="true" className="settings-quick-popover__item-icon" />
          <span className="settings-quick-popover__item-label">
            {t('shell.settingsMenu.openAllSettings')}
          </span>
          <kbd className="settings-quick-popover__kbd">{t('shell.settingsMenu.settingsShortcut')}</kbd>
        </button>

        <button
          type="button"
          role="menuitem"
          className="settings-quick-popover__item"
          data-quick-action="about"
          onClick={() => openSection('diagnostics', 'diagnostics')}
        >
          <Info size={14} aria-hidden="true" className="settings-quick-popover__item-icon" />
          <span className="settings-quick-popover__item-label">
            {t('shell.settingsMenu.about')}
          </span>
          <span
            className="settings-quick-popover__version"
            data-testid="settings-quick-version"
          >
            {runtimeVersion ?? t('shell.settingsMenu.versionUnknown')}
          </span>
        </button>
      </div>
    </div>
  );
}
