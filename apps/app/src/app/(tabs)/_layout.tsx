import Ionicons from '@expo/vector-icons/Ionicons';
import { Link, Tabs } from 'expo-router';
import type { ComponentProps } from 'react';
import { useTranslation } from 'react-i18next';
import { Text, type ColorValue } from 'react-native';

import { scrollToTopHeader } from '@/components/scrollToTopHeader';
import { useTheme } from '@/theme/useTheme';

type IconProps = ComponentProps<typeof Ionicons>;
type IconName = IconProps['name'];

// Decorative: the tab's title already names it, so the glyph is hidden from screen readers.
function tabIcon(active: IconName, inactive: IconName, testID: string) {
  return function TabIcon({
    focused,
    color,
    size,
  }: {
    focused: boolean;
    color: ColorValue;
    size: number;
  }) {
    return (
      <Ionicons
        testID={testID}
        name={focused ? active : inactive}
        // The tab bar passes our tabActive/tabInactive theme strings through.
        color={color as IconProps['color']}
        size={size}
        accessible={false}
        aria-hidden
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
      />
    );
  };
}

export default function TabsLayout() {
  const { colors, spacing, fontSize } = useTheme();
  const { t } = useTranslation();

  return (
    <Tabs
      screenOptions={{
        ...scrollToTopHeader,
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
      <Tabs.Screen
        name="index"
        options={{
          title: t('tabs.feed'),
          tabBarIcon: tabIcon('newspaper', 'newspaper-outline', 'tab-icon-feed'),
        }}
      />
      <Tabs.Screen
        name="events"
        options={{
          title: t('tabs.events'),
          tabBarIcon: tabIcon('layers', 'layers-outline', 'tab-icon-events'),
        }}
      />
      <Tabs.Screen
        name="score"
        options={{
          title: t('tabs.score'),
          tabBarIcon: tabIcon('speedometer', 'speedometer-outline', 'tab-icon-score'),
        }}
      />
      <Tabs.Screen
        name="saved"
        options={{
          title: t('tabs.saved'),
          tabBarIcon: tabIcon('bookmark', 'bookmark-outline', 'tab-icon-saved'),
        }}
      />
    </Tabs>
  );
}
