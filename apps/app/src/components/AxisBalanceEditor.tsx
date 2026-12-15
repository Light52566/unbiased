import type { AxisBalance, AxisId } from '@unbiased/shared';
import { localize } from '@unbiased/ui';
import { useTranslation } from 'react-i18next';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';

import { useAxes } from '@/axes/useAxisPrefs';
import { BALANCE_PRESETS, presetWithWeights } from '@/feed/balance';
import { useTheme } from '@/theme/useTheme';

interface Props {
  /** The per-axis targets the feed has now. */
  value: AxisBalance | undefined;
  /** Set one axis's target, or clear it (undefined) so the axis follows the feed's target. */
  onChange: (axis: AxisId, weights: readonly number[] | undefined) => void;
}

/** One row per axis: follow the feed's balance target, or pick a target of its own. */
export function AxisBalanceEditor({ value, onChange }: Props) {
  const { t, i18n } = useTranslation();
  const { colors, spacing, fontSize, radius } = useTheme();
  const axesQuery = useAxes();

  if (!axesQuery.data) {
    return axesQuery.isError ? (
      <Text style={{ color: colors.textMuted, fontSize: fontSize.sm }}>
        {t('filters.axesError')}
      </Text>
    ) : (
      <ActivityIndicator accessibilityLabel={t('filters.axesLoading')} color={colors.primary} />
    );
  }

  const pill = (label: string, a11y: string, checked: boolean, onPress: () => void) => (
    <Pressable
      key={a11y}
      accessibilityRole="checkbox"
      accessibilityState={{ checked }}
      aria-checked={checked}
      accessibilityLabel={a11y}
      onPress={onPress}
      style={[
        styles.pill,
        {
          borderColor: checked ? colors.primary : colors.border,
          backgroundColor: colors.surface,
          borderRadius: radius.lg,
          paddingHorizontal: spacing.sm,
        },
      ]}
    >
      <Text style={{ color: checked ? colors.primary : colors.text, fontSize: fontSize.sm }}>
        {label}
      </Text>
    </Pressable>
  );

  return (
    <View testID="axis-balance-editor" style={{ gap: spacing.sm }}>
      {axesQuery.data.map((axis) => {
        const name = localize(axis.name, i18n.language);
        const weights = value?.[axis.id];
        const preset = weights ? presetWithWeights(weights) : undefined;
        const option = (label: string, checked: boolean, next: readonly number[] | undefined) =>
          pill(label, t('savedFeeds.axisTarget', { axis: name, target: label }), checked, () =>
            onChange(axis.id, next),
          );
        return (
          <View key={axis.id} style={{ gap: spacing.xs }}>
            <Text style={{ color: colors.text, fontSize: fontSize.sm, fontWeight: '600' }}>
              {name}
            </Text>
            <View style={[styles.row, { gap: spacing.sm }]}>
              {option(t('savedFeeds.followFeedTarget'), weights === undefined, undefined)}
              {BALANCE_PRESETS.map(([key, label, w]) => option(t(label), preset?.[0] === key, w))}
              {weights && !preset ? (
                <Text style={{ color: colors.textMuted, fontSize: fontSize.sm }}>
                  {t('filters.balanceCustom')}
                </Text>
              ) : null}
            </View>
          </View>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center' },
  pill: { borderWidth: 1, paddingVertical: 4 },
});
