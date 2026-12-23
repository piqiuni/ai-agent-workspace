import {
  useCallback,
  createContext,
  useEffect,
  useContext,
  useMemo,
  useState,
  type PropsWithChildren,
} from 'react';
import { useColorScheme } from 'react-native';
import type { AppearanceMode } from '../theme/tokens';
import { palettes, type SovrelPalette } from '../theme/tokens';
import type { ScenarioId, ThemePreference } from '../domain/types';
import type {
  MobileLanguagePreference,
  MobilePreferencePatch,
  MobileSettingsState,
  MobileSettingsUpdateResult,
} from '../features/settings/types';
import { resolveMobileLocale } from '../features/settings/settingsPolicy';
import { useDeviceSettings } from '../features/settings/useDeviceSettings';
import { copyFor, type AppCopy, type AppLocale } from '../i18n/copy';
import { appShellPreferencesFromSettingsState } from './appShellPreferences';

interface AppShellContextValue {
  palette: SovrelPalette;
  appearance: AppearanceMode;
  themePreference: ThemePreference;
  setThemePreference: (mode: ThemePreference) => void;
  languagePreference: MobileLanguagePreference;
  setLanguagePreference: (mode: MobileLanguagePreference) => void;
  scenarioId: ScenarioId;
  setScenarioId: (scenario: ScenarioId) => void;
  demoPreviewAvailable: boolean;
  demoPreviewEnabled: boolean;
  setDemoPreviewEnabled: (enabled: boolean) => void;
  settingsState: MobileSettingsState;
  updateSettings: (patch: MobilePreferencePatch) => Promise<MobileSettingsUpdateResult>;
  resetSettings: () => Promise<MobileSettingsUpdateResult>;
  reloadSettings: () => Promise<void>;
  locale: AppLocale;
  copy: AppCopy;
}

const AppShellContext = createContext<AppShellContextValue | null>(null);

export function AppShellProvider({
  children,
  demoPreviewAvailable = false,
}: PropsWithChildren<{ readonly demoPreviewAvailable?: boolean }>) {
  const systemScheme = useColorScheme();
  const {
    state: settingsState,
    update: updateSettings,
    reset: resetSettings,
    reload: reloadSettings,
  } = useDeviceSettings(true);
  const { themePreference, languagePreference } =
    appShellPreferencesFromSettingsState(settingsState);
  const setThemePreference = useCallback(
    (mode: ThemePreference) => {
      void updateSettings({ theme: mode });
    },
    [updateSettings],
  );
  const setLanguagePreference = useCallback(
    (mode: MobileLanguagePreference) => {
      void updateSettings({ language: mode });
    },
    [updateSettings],
  );
  const [scenarioId, setScenarioId] = useState<ScenarioId>('loading');
  const [demoPreviewEnabled, setDemoPreviewEnabledState] = useState(false);
  const setDemoPreviewEnabled = useCallback(
    (enabled: boolean) => {
      setDemoPreviewEnabledState(enabled && demoPreviewAvailable);
    },
    [demoPreviewAvailable],
  );
  useEffect(() => {
    if (!demoPreviewAvailable && demoPreviewEnabled) {
      setDemoPreviewEnabledState(false);
    }
  }, [demoPreviewAvailable, demoPreviewEnabled]);
  const appearance: AppearanceMode =
    themePreference === 'system'
      ? systemScheme === 'light'
        ? 'light'
        : 'dark'
      : themePreference;
  const locale: AppLocale = resolveMobileLocale(languagePreference);

  const value = useMemo<AppShellContextValue>(
    () => ({
      palette: palettes[appearance],
      appearance,
      themePreference,
      setThemePreference,
      languagePreference,
      setLanguagePreference,
      scenarioId,
      setScenarioId,
      demoPreviewAvailable,
      demoPreviewEnabled,
      setDemoPreviewEnabled,
      settingsState,
      updateSettings,
      resetSettings,
      reloadSettings,
      locale,
      copy: copyFor(locale),
    }),
    [
      appearance,
      demoPreviewAvailable,
      demoPreviewEnabled,
      languagePreference,
      locale,
      reloadSettings,
      resetSettings,
      scenarioId,
      settingsState,
      themePreference,
      updateSettings,
    ],
  );

  return <AppShellContext.Provider value={value}>{children}</AppShellContext.Provider>;
}

export function useAppShell(): AppShellContextValue {
  const value = useContext(AppShellContext);
  if (!value) {
    throw new Error('useAppShell must be used inside AppShellProvider');
  }
  return value;
}
