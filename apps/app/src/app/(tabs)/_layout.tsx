import { Link, Tabs } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { Text } from 'react-native';

import { useTheme } from '@/theme/useTheme';

export default function TabsLayout() {
  const { colors, spacing, fontSize } = useTheme();
  const { t } = useTranslation();

  return (
    <Tabs
      screenOptions={{
        tabBarActiveTintColor: colors.tabActive,
        tabBarInactiveTintColor: colors.tabInactive,
        tabBarStyle: { backgroundColor: colors.surface, borderTopColor: colors.border },
        headerStyle: { backgroundColor: colors.surface },
        headerTintColor: colors.text,
        headerRight: () => (
          <Link href="/settings" accessibilityRole="button" style={{ marginRight: spacing.md }}>
            <Text style={{ color: colors.primary, fontSize: fontSize.md }}>
              {t('settings.title')}
            </Text>
          </Link>
        ),
      }}
    >
      <Tabs.Screen name="index" options={{ title: t('tabs.feed') }} />
      <Tabs.Screen name="events" options={{ title: t('tabs.events') }} />
      <Tabs.Screen name="score" options={{ title: t('tabs.score') }} />
      <Tabs.Screen name="saved" options={{ title: t('tabs.saved') }} />
    </Tabs>
  );
}
