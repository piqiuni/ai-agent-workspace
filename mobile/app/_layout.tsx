import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { AppShellProvider, useAppShell } from '../src/state/AppShellContext';

export default function RootLayout() {
  return (
    <SafeAreaProvider>
      <AppShellProvider>
        <RootNavigator />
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
        <Stack.Screen name="compose" options={{ presentation: 'modal', animation: 'slide_from_bottom' }} />
      </Stack>
    </>
  );
}
