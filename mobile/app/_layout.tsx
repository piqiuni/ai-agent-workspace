import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { useMemo, type ReactNode } from 'react';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { AppShellProvider, useAppShell } from '../src/state/AppShellContext';
import { GatewayConnectionProvider } from '../src/features/connect/ConnectionProvider';
import {
  GatewaySourceProvider,
  offlinePartitionForGatewaySource,
  useGatewaySource,
} from '../src/features/connect';
import { MOBILE_RUNTIME_CONFIG } from '../src/config/runtime';
import { OfflineDataProvider } from '../src/features/drafts/OfflineDataProvider';
import { DirectAssistantProvider } from '../src/features/models/DirectAssistantProvider';
import { installExpoCryptoRuntime } from '../src/shared/expoCryptoRuntime';
import { demoRuntime } from '@sovrel-mobile-demo/runtime';

installExpoCryptoRuntime();

export default function RootLayout() {
  return (
    <SafeAreaProvider>
      <AppShellProvider
        demoPreviewAvailable={
          MOBILE_RUNTIME_CONFIG.demoPreviewEnabled && demoRuntime.available
        }
      >
        <GatewayConnectionProvider
          gatewayHttpPort={MOBILE_RUNTIME_CONFIG.gatewayHttpPort}
          gatewayHttpOrigin={MOBILE_RUNTIME_CONFIG.gatewayHttpOrigin}
        >
          <GatewaySourceProvider>
            <DirectAssistantProvider>
              <ScopedOfflineDataProvider>
                <RootNavigator />
              </ScopedOfflineDataProvider>
            </DirectAssistantProvider>
          </GatewaySourceProvider>
        </GatewayConnectionProvider>
      </AppShellProvider>
    </SafeAreaProvider>
  );
}

function ScopedOfflineDataProvider({ children }: { children: ReactNode }) {
  const source = useGatewaySource();
  const scope = useMemo(
    () => offlinePartitionForGatewaySource(source),
    [source.cacheScope.kind, source.cacheScope],
  );
  return <OfflineDataProvider scope={scope}>{children}</OfflineDataProvider>;
}

function RootNavigator() {
  const { palette, appearance } = useAppShell();
  return (
    <>
      <StatusBar style={appearance === 'dark' ? 'light' : 'dark'} />
      <Stack
        screenOptions={{
          headerShown: false,
          contentStyle: { backgroundColor: palette.canvas },
          animation: 'slide_from_right',
        }}
      >
        <Stack.Screen name="(tabs)" />
        <Stack.Screen name="session/[sessionId]" />
        <Stack.Screen name="connect" />
        <Stack.Screen name="assistant" />
        <Stack.Screen name="usage" />
        <Stack.Screen name="templates" />
        <Stack.Screen name="services" />
        <Stack.Screen name="diagnostics" />
        <Stack.Screen name="settings" />
        <Stack.Screen name="compose" options={{ presentation: 'modal', animation: 'slide_from_bottom' }} />
      </Stack>
    </>
  );
}
