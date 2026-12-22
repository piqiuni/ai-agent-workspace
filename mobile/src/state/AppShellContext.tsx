import {
  createContext,
  useContext,
  useMemo,
  useState,
  type PropsWithChildren,
} from 'react';
import { useColorScheme } from 'react-native';
import type { AppearanceMode } from '../theme/tokens';
import { palettes, type SovrelPalette } from '../theme/tokens';
import type { ScenarioId, ThemePreference } from '../domain/types';
import type { MobileLanguagePreference } from '../features/settings/types';
import { resolveMobileLocale } from '../features/settings/settingsPolicy';
import { copyFor, type AppCopy, type AppLocale } from '../i18n/copy';

interface AppShellContextValue {
  palette: SovrelPalette;
  appearance: AppearanceMode;
  themePreference: ThemePreference;
  setThemePreference: (mode: ThemePreference) => void;
  languagePreference: MobileLanguagePreference;
  setLanguagePreference: (mode: MobileLanguagePreference) => void;
  scenarioId: ScenarioId;
  setScenarioId: (scenario: ScenarioId) => void;
  demoPreviewEnabled: boolean;
  setDemoPreviewEnabled: (enabled: boolean) => void;
  locale: AppLocale;
  copy: AppCopy;
}

const AppShellContext = createContext<AppShellContextValue | null>(null);

export function AppShellProvider({ children }: PropsWithChildren) {
  const systemScheme = useColorScheme();
  const [themePreference, setThemePreference] = useState<ThemePreference>('system');
  const [languagePreference, setLanguagePreference] =
    useState<MobileLanguagePreference>('system');
  const [scenarioId, setScenarioId] = useState<ScenarioId>('loading');
  const [demoPreviewEnabled, setDemoPreviewEnabled] = useState(false);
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
      demoPreviewEnabled,
      setDemoPreviewEnabled,
      locale,
      copy: copyFor(locale),
    }),
    [
      appearance,
      demoPreviewEnabled,
      languagePreference,
      locale,
      scenarioId,
      themePreference,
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
