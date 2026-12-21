import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { AppShellProvider, useAppShell } from '../src/state/AppShellContext';
import { GatewayConnectionProvider } from '../src/features/connect/ConnectionProvider';
import { installExpoCryptoRuntime } from '../src/shared/expoCryptoRuntime';

installExpoCryptoRuntime();

export default function RootLayout() {
  return (
    <SafeAreaProvider>
      <AppShellProvider>
        <GatewayConnectionProvider>
          <RootNavigator />
        </GatewayConnectionProvider>
      </AppShellProvider>
    </SafeAreaProvider>
  );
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
        <Stack.Screen name="compose" options={{ presentation: 'modal', animation: 'slide_from_bottom' }} />
      </Stack>
    </>
  );
}
