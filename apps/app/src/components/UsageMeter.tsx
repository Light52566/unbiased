import { useTranslation } from 'react-i18next';
import { Text, View } from 'react-native';

import { usePlanUsage } from '@/account/usePlanUsage';
import { useTheme } from '@/theme/useTheme';

/** A bar for `used` of `limit`, read out by screen readers as `label`. */
function Bar({ label, used, limit }: { label: string; used: number; limit: number }) {
  const { colors, spacing, radius } = useTheme();
  const share = limit > 0 ? Math.min(1, used / limit) : 1;
  return (
    <View
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel={label}
      accessibilityValue={{ min: 0, max: limit, now: Math.min(used, limit) }}
      style={{
        height: spacing.sm,
        marginTop: spacing.xs,
        borderRadius: radius.md,
        backgroundColor: colors.border,
        overflow: 'hidden',
      }}
    >
      <View
        style={{
          width: `${share * 100}%`,
          height: '100%',
          backgroundColor: colors.primary,
        }}
      />
    </View>
  );
}

/**
 * Settings section: the signed-in reader's plan, snippet words and own sources used this
 * month (from GET /me/usage) and when the words reset. Hidden without an account.
 */
export function UsageMeter() {
  const { t, i18n } = useTranslation();
  const { colors, spacing, fontSize } = useTheme();
  const { usage } = usePlanUsage();
  if (!usage) return null;

  const n = (value: number) => value.toLocaleString(i18n.language);
  const words = usage.snippetWords;
  const own = usage.customSources;
  const day = new Date(words.resetsAt).toLocaleDateString(i18n.language, {
    day: 'numeric',
    month: 'long',
    timeZone: 'UTC',
  });
  const wordsText = t('usage.words', { used: n(words.used), limit: n(words.limit) });
  const ownText =
    own.limit === 0
      ? t('usage.ownNotInPlan')
      : t('usage.own', { used: n(own.used), limit: n(own.limit) });
  const text = { color: colors.text, fontSize: fontSize.md, marginTop: spacing.md };
  const muted = { color: colors.textMuted, fontSize: fontSize.sm, marginTop: spacing.xs };

  return (
    <View testID="usage-meter">
      <Text
        accessibilityRole="header"
        style={{ color: colors.text, fontSize: fontSize.lg, marginTop: spacing.lg }}
      >
        {t('usage.title')}
      </Text>
      <Text style={muted}>{t('usage.plan', { plan: t(`plan.${usage.plan.id}`) })}</Text>
      <Text style={text}>{wordsText}</Text>
      <Bar label={wordsText} used={words.used} limit={words.limit} />
      <Text style={muted}>
        {words.used >= words.limit ? `${t('usage.wordsFull')} ` : ''}
        {t('usage.resets', { day })}
      </Text>
      <Text style={text}>{ownText}</Text>
      {own.limit > 0 ? (
        <>
          <Bar label={ownText} used={own.used} limit={own.limit} />
          {own.used >= own.limit ? <Text style={muted}>{t('usage.ownFull')}</Text> : null}
        </>
      ) : null}
    </View>
  );
}
