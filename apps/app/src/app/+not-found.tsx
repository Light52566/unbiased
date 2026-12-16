import { useTranslation } from 'react-i18next';
import { StyleSheet, Text, View } from 'react-native';

import { useDocumentTitle } from '@/a11y/useDocumentTitle';
import { HomeBackButton } from '@/components/HomeBack';
import { useTheme } from '@/theme/useTheme';

/** Any URL that matches no route: replaces Expo Router's untranslated "Unmatched Route" page. */
export default function NotFoundScreen() {
  const { t } = useTranslation();
  useDocumentTitle(t('notFound.title'));
  const { colors, spacing, fontSize } = useTheme();
  return (
    <View
      testID="not-found"
      style={[styles.container, { backgroundColor: colors.background, padding: spacing.lg }]}
    >
      <Text
        accessibilityRole="header"
        style={{ color: colors.text, fontSize: fontSize.xl, marginBottom: spacing.sm }}
      >
        {t('notFound.title')}
      </Text>
      <Text
        style={{
          color: colors.textMuted,
          fontSize: fontSize.md,
          textAlign: 'center',
          marginBottom: spacing.md,
        }}
      >
        {t('notFound.message')}
      </Text>
      <HomeBackButton tab="feed" inline />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, alignItems: 'center', justifyContent: 'center' },
});
