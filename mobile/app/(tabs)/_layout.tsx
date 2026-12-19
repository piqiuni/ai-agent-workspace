import { Tabs } from 'expo-router';
import { Activity, Inbox, LayoutGrid, MoreHorizontal } from 'lucide-react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useAppShell } from '../../src/state/AppShellContext';
import { typeScale } from '../../src/theme/tokens';

export default function TabsLayout() {
  const { palette, copy } = useAppShell();
  const insets = useSafeAreaInsets();
  return (
    <Tabs
      screenOptions={{
        headerShown: false,
        tabBarActiveTintColor: palette.accentText,
        tabBarInactiveTintColor: palette.muted,
        tabBarStyle: {
          height: 58 + insets.bottom,
          paddingTop: 5,
          paddingBottom: insets.bottom + 4,
          backgroundColor: palette.canvasMuted,
          borderTopColor: palette.border,
        },
        tabBarLabelStyle: {
          fontSize: typeScale.caption,
          fontWeight: '600',
        },
        tabBarItemStyle: {
          minHeight: 48,
        },
      }}
    >
      <Tabs.Screen
        name="index"
        options={{
          title: copy.tabs.work,
          tabBarAccessibilityLabel: copy.tabs.work,
          tabBarIcon: ({ color, size }) => <LayoutGrid color={color} size={size - 2} strokeWidth={1.9} />,
        }}
      />
      <Tabs.Screen
        name="inbox"
        options={{
          title: copy.tabs.inbox,
          tabBarAccessibilityLabel: copy.tabs.inbox,
          tabBarIcon: ({ color, size }) => <Inbox color={color} size={size - 2} strokeWidth={1.9} />,
        }}
      />
      <Tabs.Screen
        name="runs"
        options={{
          title: copy.tabs.runs,
          tabBarAccessibilityLabel: copy.tabs.runs,
          tabBarIcon: ({ color, size }) => <Activity color={color} size={size - 2} strokeWidth={1.9} />,
        }}
      />
      <Tabs.Screen
        name="more"
        options={{
          title: copy.tabs.more,
          tabBarAccessibilityLabel: copy.tabs.more,
          tabBarIcon: ({ color, size }) => <MoreHorizontal color={color} size={size - 2} strokeWidth={1.9} />,
        }}
      />
    </Tabs>
  );
}
