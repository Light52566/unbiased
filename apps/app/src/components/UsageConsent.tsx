import { useTranslation } from 'react-i18next';
import { Pressable, ScrollView, Text, View } from 'react-native';

import { layout } from '@/theme/layout';
import { useTheme } from '@/theme/useTheme';

/**
 * The one-time question about usage events (#920), in plain words. "Yes" and "No" share one
 * style, size and position weight, so neither is pushed. Calls `onAnswer` with the choice.
 */
export function UsageConsent({ onAnswer }: { onAnswer: (yes: boolean) => void }) {
  const { t } = useTranslation();
  const { colors, spacing, fontSize, lineHeight, radius } = useTheme();
  const button = {
    flex: 1,
    alignItems: 'center' as const,
    justifyContent: 'center' as const,
    minHeight: 44,
    padding: spacing.md,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.primary,
    backgroundColor: colors.surface,
  };
  const label = { color: colors.primary, fontSize: fontSize.md, fontWeight: '600' as const };

  return (
    <ScrollView
      testID="usage-consent"
      // The modal is white by default; without this, dark-mode text sits on white.
      style={{ flex: 1, backgroundColor: colors.background }}
      contentContainerStyle={[
        layout.page,
        { flexGrow: 1, justifyContent: 'center', padding: spacing.lg, gap: spacing.md },
      ]}
    >
      <Text accessibilityRole="header" style={{ color: colors.text, fontSize: fontSize.xl }}>
        {t('usageEvents.question')}
      </Text>
      <Text style={{ color: colors.text, fontSize: fontSize.md, lineHeight: lineHeight.md }}>
        {t('usageEvents.explain')}
      </Text>
      <Text style={{ color: colors.textMuted, fontSize: fontSize.sm }}>
        {t('usageEvents.later')}
      </Text>
      <View style={{ flexDirection: 'row', gap: spacing.md, marginTop: spacing.sm }}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('usageEvents.noLabel')}
          onPress={() => onAnswer(false)}
          style={button}
        >
          <Text style={label}>{t('usageEvents.no')}</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('usageEvents.yesLabel')}
          onPress={() => onAnswer(true)}
          style={button}
        >
          <Text style={label}>{t('usageEvents.yes')}</Text>
        </Pressable>
      </View>
    </ScrollView>
  );
}
