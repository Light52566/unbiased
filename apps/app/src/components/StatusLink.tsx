import { useTranslation } from 'react-i18next';
import { Linking, Pressable, Text } from 'react-native';

import { useTheme } from '@/theme/useTheme';

/**
 * The public status page from `EXPO_PUBLIC_STATUS_URL` (#319), or null when it is unset or
 * not an http(s) address. Read on each render (inlined at build time in release builds).
 */
export function statusPageUrl(value = process.env.EXPO_PUBLIC_STATUS_URL): string | null {
  const url = value?.trim();
  return url && /^https?:\/\//i.test(url) ? url : null;
}

/** "Service status" in Settings: opens the status page; hidden when none is set. */
export function StatusLink() {
  const { t } = useTranslation();
  const { colors, spacing, fontSize, radius } = useTheme();
  const url = statusPageUrl();
  if (!url) return null;
  return (
    <Pressable
      accessibilityRole="link"
      accessibilityHint={t('settings.statusHint')}
      onPress={() => void Linking.openURL(url)}
      style={{
        marginTop: spacing.sm,
        padding: spacing.md,
        borderRadius: radius.md,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface,
      }}
    >
      <Text style={{ color: colors.primary, fontSize: fontSize.md }}>{t('settings.status')}</Text>
    </Pressable>
  );
}
