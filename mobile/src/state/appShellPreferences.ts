import type { ThemePreference } from '../domain/types';
import type {
  MobileLanguagePreference,
  MobileSettingsState,
} from '../features/settings/types';

export function appShellPreferencesFromSettingsState(state: MobileSettingsState): {
  readonly themePreference: ThemePreference;
  readonly languagePreference: MobileLanguagePreference;
} {
  return Object.freeze({
    themePreference: state.preferences.theme,
    languagePreference: state.preferences.language,
  });
}
