import { Link } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { Linking, Pressable, Text, View } from 'react-native';

import { useDocumentTitle } from '@/a11y/useDocumentTitle';
import { PageScrollView } from '@/components/PageScroll';
import { fallbackLocale, isLocale, resources } from '@/i18n';
import { layout } from '@/theme/layout';
import { useTheme } from '@/theme/useTheme';

/** The stores' own refund pages, linked under the refunds section of the terms. */
export const REFUND_PAGES = {
  apple: 'https://support.apple.com/118223',
  google: 'https://support.google.com/googleplay/answer/2479637',
} as const;

type Doc = 'policy' | 'kvkk' | 'terms';

interface Section {
  title: string;
  body: string;
  /** Set on the terms' sections; `refunds` gets the stores' refund pages under it. */
  id?: string;
}

const TITLE = { policy: 'privacy.title', kvkk: 'privacy.kvkkTitle', terms: 'terms.title' } as const;
/** The page each one links to at the bottom: the policy and the notice each other, terms privacy. */
const NEXT = {
  policy: { href: '/kvkk', label: 'privacy.kvkkLink' },
  kvkk: { href: '/privacy', label: 'privacy.link' },
  terms: { href: '/privacy', label: 'privacy.link' },
} as const;

/**
 * The privacy policy (`policy`), the KVKK information notice (`kvkk`) or the terms of service
 * (`terms`), from the i18n files, one header and paragraph per section. All are drafts until
 * approved; the [brackets] are filled in together before launch.
 */
export function LegalPage({ doc }: { doc: Doc }) {
  const { t, i18n } = useTranslation();
  const { colors, spacing, fontSize, lineHeight } = useTheme();
  const title = t(TITLE[doc]);
  useDocumentTitle(title);
  const locale = isLocale(i18n.resolvedLanguage) ? i18n.resolvedLanguage : fallbackLocale;
  const strings = resources[locale];
  const sections: readonly Section[] =
    doc === 'terms' ? strings.terms.sections : strings.privacy[doc];
  const next = NEXT[doc];
  const external = (label: string, url: string) => (
    <Pressable accessibilityRole="link" onPress={() => void Linking.openURL(url)}>
      <Text style={{ color: colors.primary, fontSize: fontSize.md }}>{label}</Text>
    </Pressable>
  );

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
          {section.id === 'refunds' ? (
            <>
              {external(t('terms.appleRefunds'), REFUND_PAGES.apple)}
              {external(t('terms.googleRefunds'), REFUND_PAGES.google)}
            </>
          ) : null}
        </View>
      ))}
      <Link
        href={next.href}
        accessibilityRole="link"
        style={{ color: colors.primary, fontSize: fontSize.md, marginTop: spacing.lg }}
      >
        {t(next.label)}
      </Link>
    </PageScrollView>
  );
}
