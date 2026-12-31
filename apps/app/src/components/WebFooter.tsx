import { Link } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { Platform, View } from 'react-native';

import { useTheme } from '@/theme/useTheme';

/** The footer's element id, for the rule in `+html.tsx` that hides it on narrow windows. */
export const WEB_FOOTER_ID = 'web-footer';

/**
 * A thin footer under every page of the web build with the legal links. Nothing on phones,
 * in the apps or in a browser: there the links are in Settings and the row goes to the stories.
 */
export function WebFooter() {
  const { t } = useTranslation();
  const { colors, spacing, fontSize } = useTheme();
  if (Platform.OS !== 'web') return null;
  const link = { color: colors.textMuted, fontSize: fontSize.xs };

  return (
    <View
      id={WEB_FOOTER_ID}
      role="contentinfo"
      style={{
        flexDirection: 'row',
        justifyContent: 'center',
        gap: spacing.md,
        paddingVertical: spacing.xs,
        borderTopWidth: 1,
        borderTopColor: colors.border,
        backgroundColor: colors.surface,
      }}
    >
      <Link href="/privacy" style={link}>
        {t('privacy.link')}
      </Link>
      <Link href="/kvkk" style={link}>
        {t('privacy.kvkkLink')}
      </Link>
      <Link href="/terms" style={link}>
        {t('terms.link')}
      </Link>
    </View>
  );
}
