import { useCanGoBack, useRouter, type Href } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { Pressable, Text } from 'react-native';

import { useTheme } from '@/theme/useTheme';

export type HomeTab = 'feed' | 'events';

const HREF: Record<HomeTab, Href> = { feed: '/', events: '/events' };

/**
 * Header options for a screen that can be opened from a link, or for a whole stack. With
 * history the stack shows its own back button; without it (a shared link, a reload on web)
 * there is nothing to go back to, so the header gets a control that opens the given tab.
 */
export function useHomeBackOptions(tab: HomeTab) {
  const canGoBack = useCanGoBack();
  // Screen options merge, so the default back button has to be restored explicitly.
  if (canGoBack) return { headerLeft: undefined };
  return { headerLeft: () => <HomeBackButton tab={tab} /> };
}

/** "‹ Feed" or "‹ Events": replaces the current screen with that tab. */
export function HomeBackButton({ tab, inline = false }: { tab: HomeTab; inline?: boolean }) {
  const router = useRouter();
  const { t } = useTranslation();
  const { colors, spacing, fontSize } = useTheme();
  const name = tab === 'feed' ? t('tabs.feed') : t('tabs.events');
  // The inline link's label is its visible words, so voice control finds it by what it says.
  const label = inline ? t('nav.goTo', { screen: name }) : t('nav.backTo', { screen: name });
  return (
    <Pressable
      accessibilityRole="link"
      accessibilityLabel={label}
      testID={inline ? `go-to-${tab}` : 'header-home-back'}
      hitSlop={8}
      onPress={() => router.replace(HREF[tab])}
      style={inline ? { paddingVertical: spacing.sm } : { paddingHorizontal: spacing.sm }}
    >
      <Text style={{ color: colors.primary, fontSize: fontSize.md }}>
        {inline ? label : `‹ ${name}`}
      </Text>
    </Pressable>
  );
}
