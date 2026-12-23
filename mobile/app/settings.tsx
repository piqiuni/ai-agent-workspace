import { useMemo } from 'react';
import { useRouter } from 'expo-router';
import { useGatewayConnection } from '../src/features/connect/ConnectionProvider';
import { LightSettingsView } from '../src/features/settings/LightSettingsView';
import { useAppShell } from '../src/state/AppShellContext';

export default function SettingsRoute() {
  const router = useRouter();
  const {
    copy,
    settingsState,
    updateSettings,
    resetSettings,
    reloadSettings,
  } = useAppShell();
  const { records } = useGatewayConnection();
  const gateways = useMemo(
    () =>
      records.map((record) => ({
        id: record.gateway.id,
        label: record.gateway.displayName,
      })),
    [records],
  );

  return (
    <LightSettingsView
      state={settingsState}
      gateways={gateways}
      onUpdate={updateSettings}
      onReset={resetSettings}
      onReload={reloadSettings}
      backAction={{ label: copy.common.back, onPress: () => router.back() }}
    />
  );
}
