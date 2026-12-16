import { Link } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { useDocumentTitle } from '@/a11y/useDocumentTitle';
import { AccountSettings } from '@/components/AccountSettings';
import { AxisSettings } from '@/components/AxisSettings';
import { RegionPicker } from '@/components/RegionPicker';
import { UsageCountSetting } from '@/components/UsageCountSetting';
import { resources, setLocale, supportedLocales, type Locale } from '@/i18n';
import { layout } from '@/theme/layout';
import { useTheme } from '@/theme/useTheme';

export default function SettingsScreen() {
  const { t, i18n } = useTranslation();
  useDocumentTitle(t('settings.title'));
  const { colors, spacing, fontSize, radius } = useTheme();
  const current = i18n.resolvedLanguage as Locale;

  return (
    // On iOS the native header floats over the screen; automatic insets keep the
    // content below it instead of hiding the first rows behind it.
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      style={[styles.container, { backgroundColor: colors.background }]}
      contentContainerStyle={[layout.page, { padding: spacing.lg }]}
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
              accessibilityRole="radio"
              accessibilityState={{ checked: selected }}
              aria-checked={selected}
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
      <AxisSettings />
      <AccountSettings />
      <UsageCountSetting />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
});
