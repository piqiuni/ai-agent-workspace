import { useMemo } from 'react';
import { useRouter } from 'expo-router';
import { useGatewayConnection } from '../src/features/connect/ConnectionProvider';
import { LightSettingsView } from '../src/features/settings/LightSettingsView';
import { useFixtureSettings } from '../src/features/settings/useFixtureSettings';
import type {
  MobilePreferencePatch,
  MobileSettingsUpdateResult,
} from '../src/features/settings/types';
import { useAppShell } from '../src/state/AppShellContext';

export default function SettingsRoute() {
  const router = useRouter();
  const {
    copy,
    languagePreference,
    setLanguagePreference,
    setThemePreference,
    themePreference,
  } = useAppShell();
  const { records } = useGatewayConnection();
  const { state, update, reset, reload } = useFixtureSettings({
    theme: themePreference,
    language: languagePreference,
  });
  const gateways = useMemo(
    () =>
      records.map((record) => ({
        id: record.gateway.id,
        label: record.gateway.displayName,
      })),
    [records],
  );

  const handleUpdate = async (
    patch: MobilePreferencePatch,
  ): Promise<MobileSettingsUpdateResult> => {
    const result = await update(patch);
    if (result.ok) {
      if (patch.theme) setThemePreference(patch.theme);
      if (patch.language) setLanguagePreference(patch.language);
    }
    return result;
  };

  const handleReset = async (): Promise<MobileSettingsUpdateResult> => {
    const result = await reset();
    if (result.ok) {
      setThemePreference(result.preferences.theme);
      setLanguagePreference(result.preferences.language);
    }
    return result;
  };

  return (
    <LightSettingsView
      state={state}
      gateways={gateways}
      onUpdate={handleUpdate}
      onReset={handleReset}
      onReload={reload}
      backAction={{ label: copy.common.back, onPress: () => router.back() }}
    />
  );
}
