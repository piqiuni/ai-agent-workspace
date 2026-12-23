import { useMemo } from 'react';
import { useRouter } from 'expo-router';
import { useGatewaySource } from '../src/features/connect';
import { useGatewayConnection } from '../src/features/connect/ConnectionProvider';
import { LightSettingsView } from '../src/features/settings/LightSettingsView';
import { useDeviceSettings } from '../src/features/settings/useDeviceSettings';
import type {
  MobilePreferencePatch,
  MobileSettingsUpdateResult,
} from '../src/features/settings/types';
import { useAppShell } from '../src/state/AppShellContext';
import { demoRuntime } from '@sovrel-mobile-demo/runtime';

export default function SettingsRoute() {
  const router = useRouter();
  const {
    copy,
    languagePreference,
    setLanguagePreference,
    setThemePreference,
    themePreference,
    demoPreviewAvailable,
  } = useAppShell();
  const gatewaySource = useGatewaySource();
  const { records } = useGatewayConnection();
  const demoEnabled = demoPreviewAvailable && gatewaySource.mode === 'demo';
  const demo = demoRuntime.useDemoSettings(demoEnabled, {
    theme: themePreference,
    language: languagePreference,
  });
  const device = useDeviceSettings(!demoEnabled);
  const active = demoEnabled ? demo : device;
  const { state } = active;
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
    const result = await active.update(patch);
    if (result.ok) {
      if (patch.theme) setThemePreference(patch.theme);
      if (patch.language) setLanguagePreference(patch.language);
    }
    return result;
  };

  const handleReset = async (): Promise<MobileSettingsUpdateResult> => {
    const result = await active.reset();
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
      onReload={active.reload}
      backAction={{ label: copy.common.back, onPress: () => router.back() }}
    />
  );
}
