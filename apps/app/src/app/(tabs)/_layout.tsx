import Ionicons from '@expo/vector-icons/Ionicons';
import { Tabs } from 'expo-router';
import type { ComponentProps } from 'react';
import { useTranslation } from 'react-i18next';
import { Platform, type ColorValue } from 'react-native';

import { mainScreenLayout } from '@/components/ScreenMain';
import { scrollToTopHeader } from '@/components/scrollToTopHeader';
import { TabHeader, TopBarProvider } from '@/components/TopBar';
import { useTheme } from '@/theme/useTheme';

type IconProps = ComponentProps<typeof Ionicons>;
type IconName = IconProps['name'];

// The default 49 leaves a label 10 px for its 12 px line, and browsers cut off the rest: the
// tail of the "g" in Settings. The apps keep the system height, which also depends on the
// home indicator.
const webTabBar = Platform.OS === 'web' ? { height: 53 } : null;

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
  const { colors } = useTheme();
  const { t } = useTranslation();

  return (
    <TopBarProvider>
      {(topBar) => (
        <Tabs
          screenListeners={{ focus: topBar.onTabFocus }}
          screenLayout={mainScreenLayout}
          screenOptions={{
            ...scrollToTopHeader,
            tabBarActiveTintColor: colors.tabActive,
            tabBarInactiveTintColor: colors.tabInactive,
            tabBarStyle: {
              backgroundColor: colors.surface,
              borderTopColor: colors.border,
              ...webTabBar,
            },
            headerStyle: { backgroundColor: colors.surface },
            headerTintColor: colors.text,
            // The bar floats over the screen; each screen leaves room for it with `useTopBar`.
            headerTransparent: true,
            header: (props) => <TabHeader {...props} />,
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
          <Tabs.Screen
            name="settings"
            options={{
              title: t('settings.title'),
              tabBarIcon: tabIcon('settings', 'settings-outline', 'tab-icon-settings'),
            }}
          />
        </Tabs>
      )}
    </TopBarProvider>
  );
}
