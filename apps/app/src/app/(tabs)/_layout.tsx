import { Tabs } from 'expo-router';

import { strings } from '@/i18n';
import { useTheme } from '@/theme/useTheme';

export default function TabsLayout() {
  const { colors } = useTheme();
  const t = strings();

  return (
    <Tabs
      screenOptions={{
        tabBarActiveTintColor: colors.tabActive,
        tabBarInactiveTintColor: colors.tabInactive,
        tabBarStyle: { backgroundColor: colors.surface, borderTopColor: colors.border },
        headerStyle: { backgroundColor: colors.surface },
        headerTintColor: colors.text,
      }}
    >
      <Tabs.Screen name="index" options={{ title: t.tabs.feed }} />
      <Tabs.Screen name="events" options={{ title: t.tabs.events }} />
      <Tabs.Screen name="score" options={{ title: t.tabs.score }} />
      <Tabs.Screen name="saved" options={{ title: t.tabs.saved }} />
    </Tabs>
  );
}
