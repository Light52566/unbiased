import { Link } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { Text, View } from 'react-native';

import { useDocumentTitle } from '@/a11y/useDocumentTitle';
import { PageScrollView } from '@/components/PageScroll';
import { fallbackLocale, isLocale, resources } from '@/i18n';
import { layout } from '@/theme/layout';
import { useTheme } from '@/theme/useTheme';

/**
 * The privacy policy (`policy`) or the KVKK information notice (`kvkk`), from the i18n
 * files, one header and paragraph per section. Each links to the other.
 */
export function LegalPage({ doc }: { doc: 'policy' | 'kvkk' }) {
  const { t, i18n } = useTranslation();
  const { colors, spacing, fontSize, lineHeight } = useTheme();
  const title = doc === 'policy' ? t('privacy.title') : t('privacy.kvkkTitle');
  useDocumentTitle(title);
  const locale = isLocale(i18n.resolvedLanguage) ? i18n.resolvedLanguage : fallbackLocale;
  const sections = resources[locale].privacy[doc];

  return (
    <PageScrollView
      contentInsetAdjustmentBehavior="automatic"
      style={{ flex: 1, backgroundColor: colors.background }}
      contentContainerStyle={[layout.page, { padding: spacing.lg }]}
    >
      <Text accessibilityRole="header" style={{ color: colors.text, fontSize: fontSize.xl }}>
        {title}
      </Text>
      <Text style={{ color: colors.textMuted, fontSize: fontSize.sm, marginTop: spacing.xs }}>
        {t('privacy.updated')}
      </Text>
      <Text style={{ color: colors.text, fontSize: fontSize.sm, marginTop: spacing.sm }}>
        {t('privacy.draft')}
      </Text>
      {sections.map((section) => (
        <View key={section.title} style={{ marginTop: spacing.lg, gap: spacing.xs }}>
          <Text accessibilityRole="header" style={{ color: colors.text, fontSize: fontSize.lg }}>
            {section.title}
          </Text>
          <Text style={{ color: colors.text, fontSize: fontSize.md, lineHeight: lineHeight.md }}>
            {section.body}
          </Text>
        </View>
      ))}
      <Link
        href={doc === 'policy' ? '/kvkk' : '/privacy'}
        accessibilityRole="link"
        style={{ color: colors.primary, fontSize: fontSize.md, marginTop: spacing.lg }}
      >
        {doc === 'policy' ? t('privacy.kvkkLink') : t('privacy.link')}
      </Link>
    </PageScrollView>
  );
}
