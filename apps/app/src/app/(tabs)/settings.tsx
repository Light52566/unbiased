import { toggleA11y } from '@unbiased/ui';
import { Link } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { useDocumentTitle } from '@/a11y/useDocumentTitle';
import { AccountSettings } from '@/components/AccountSettings';
import { AxisSettings } from '@/components/AxisSettings';
import { FeedbackForm } from '@/components/FeedbackForm';
import { PageScrollView } from '@/components/PageScroll';
import { PlansLink } from '@/components/PlansLink';
import { RegionPicker } from '@/components/RegionPicker';
import { StatusLink } from '@/components/StatusLink';
import { useTopBar } from '@/components/TopBar';
import { UsageCountSetting } from '@/components/UsageCountSetting';
import { UsageEventsSetting } from '@/components/UsageEventsSetting';
import { UsageMeter } from '@/components/UsageMeter';
import { resources, setLocale, supportedLocales, type Locale } from '@/i18n';
import { layout } from '@/theme/layout';
import { useTheme } from '@/theme/useTheme';

export default function SettingsScreen() {
  const { t, i18n } = useTranslation();
  useDocumentTitle(t('settings.title'));
  const { colors, spacing, fontSize, radius } = useTheme();
  const topBar = useTopBar();
  const current = i18n.resolvedLanguage as Locale;

  return (
    <PageScrollView
      {...topBar.scrollProps}
      testID="settings-scroll"
      style={[styles.container, { backgroundColor: colors.background }]}
      contentContainerStyle={[
        layout.page,
        { padding: spacing.lg, paddingTop: topBar.height + spacing.lg },
      ]}
    >
      <Text
        accessibilityRole="header"
        style={{ color: colors.text, fontSize: fontSize.lg, marginBottom: spacing.sm }}
      >
        {t('settings.language')}
      </Text>
      <View accessibilityRole="radiogroup">
        {supportedLocales.map((locale) => {
          const selected = locale === current;
          return (
            <Pressable
              key={locale}
              {...toggleA11y('radio', selected)}
              // Endonym, so each language is findable whatever the UI language.
              accessibilityLabel={resources[locale].language.name}
              onPress={() => void setLocale(locale)}
              style={{
                padding: spacing.md,
                marginBottom: spacing.xs,
                borderRadius: radius.md,
                borderWidth: 1,
                borderColor: selected ? colors.primary : colors.border,
                backgroundColor: colors.surface,
              }}
            >
              <Text
                style={{ color: selected ? colors.primary : colors.text, fontSize: fontSize.md }}
              >
                {resources[locale].language.name}
              </Text>
            </Pressable>
          );
        })}
      </View>
      <Text
        accessibilityRole="header"
        style={{
          color: colors.text,
          fontSize: fontSize.lg,
          marginTop: spacing.lg,
          marginBottom: spacing.xs,
        }}
      >
        {t('region.title')}
      </Text>
      <Text style={{ color: colors.textMuted, fontSize: fontSize.sm, marginBottom: spacing.sm }}>
        {t('region.intro')}
      </Text>
      <RegionPicker />
      <Link
        href="/sources"
        accessibilityRole="button"
        style={{
          marginTop: spacing.lg,
          padding: spacing.md,
          borderRadius: radius.md,
          borderWidth: 1,
          borderColor: colors.border,
          backgroundColor: colors.surface,
          color: colors.primary,
          fontSize: fontSize.md,
        }}
      >
        {t('settings.sources')}
      </Link>
      <Link
        href="/intro"
        accessibilityRole="button"
        style={{
          marginTop: spacing.sm,
          padding: spacing.md,
          borderRadius: radius.md,
          borderWidth: 1,
          borderColor: colors.border,
          backgroundColor: colors.surface,
          color: colors.primary,
          fontSize: fontSize.md,
        }}
      >
        {t('settings.intro')}
      </Link>
      <StatusLink />
      <AxisSettings />
      <AccountSettings />
      <UsageMeter />
      <View style={{ marginTop: spacing.sm }}>
        <PlansLink />
      </View>
      <UsageCountSetting />
      <UsageEventsSetting />
      <FeedbackForm />
    </PageScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
});
