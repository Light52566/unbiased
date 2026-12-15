import type { Axis, EventDetail } from '@unbiased/shared';
import { localize } from '@unbiased/ui';
import { router } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { placementsOn } from '@/events/compare';
import { useTheme } from '@/theme/useTheme';

/** Left offset on the track, 0 to 100, for a value from -1 to 1. */
const toPercent = (value: number) => ((Math.min(1, Math.max(-1, value)) + 1) / 2) * 100;

/**
 * One axis of an event: every scored article as a dot on a track from the negative pole to
 * the positive one, then a row per article naming its outlet, country and language. The
 * track is a picture of the rows, so screen readers skip it and read the rows.
 */
export function EventAxisCompare({
  axis,
  event,
}: {
  axis: Axis;
  event: Pick<EventDetail, 'articles' | 'spread'>;
}) {
  const { t, i18n } = useTranslation();
  const { colors, spacing, fontSize, radius } = useTheme();
  const locale = i18n.language;
  const { placed, unscored } = placementsOn(event.articles, axis.id);
  const spread = event.spread.find((s) => s.axis === axis.id);
  const negative = localize(axis.negativePole, locale);
  const positive = localize(axis.positivePole, locale);
  const number = new Intl.NumberFormat(locale, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
    signDisplay: 'exceptZero',
  });
  const muted = { color: colors.textMuted, fontSize: fontSize.sm };

  return (
    <View testID={`compare-${axis.id}`} style={{ gap: spacing.sm }}>
      <View style={[styles.row, { gap: spacing.sm }]}>
        <Text
          accessibilityRole="header"
          style={{ color: colors.text, fontSize: fontSize.md, fontWeight: '600' }}
        >
          {localize(axis.name, locale)}
        </Text>
        {spread?.blindspot ? (
          <Text
            testID={`blindspot-${axis.id}`}
            style={[
              styles.badge,
              {
                borderColor: colors.primary,
                color: colors.primary,
                borderRadius: radius.sm,
                fontSize: fontSize.xs,
                paddingHorizontal: spacing.xs,
                paddingVertical: spacing.xxs,
              },
            ]}
          >
            {spread.blindspot === 'both'
              ? t('events.compare.blindspotBoth')
              : t('events.compare.blindspotSide', {
                  pole: spread.blindspot === 'negative' ? negative : positive,
                })}
          </Text>
        ) : null}
      </View>
      {placed.length > 0 ? (
        <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
          <View
            style={[
              styles.track,
              { backgroundColor: colors.surface, borderColor: colors.border, marginVertical: 6 },
            ]}
          >
            <View style={[styles.centre, { backgroundColor: colors.border }]} />
            {placed.map((p) => (
              <View
                key={p.articleId}
                style={[
                  styles.dot,
                  { left: `${toPercent(p.value)}%`, borderColor: colors.primary },
                  p.calibrated ? { backgroundColor: colors.primary } : null,
                ]}
              />
            ))}
          </View>
          <View style={styles.poles}>
            <Text style={muted}>{negative}</Text>
            <Text style={muted}>{positive}</Text>
          </View>
        </View>
      ) : null}
      {placed.map((p) => (
        <Pressable
          key={p.articleId}
          accessibilityRole="link"
          accessibilityLabel={t('events.compare.placement', {
            source: p.sourceName,
            country: p.country,
            language: p.language,
            value: number.format(p.value),
            negative,
            positive,
          })}
          onPress={() => router.push({ pathname: '/story/[id]', params: { id: p.articleId } })}
          style={[styles.row, styles.between, { gap: spacing.sm }]}
        >
          <Text style={[styles.grow, { color: colors.text, fontSize: fontSize.sm }]}>
            {p.sourceName}
            <Text style={muted}>{`  ${p.country} · ${p.language}`}</Text>
          </Text>
          <Text
            style={{ color: colors.text, fontSize: fontSize.sm, fontVariant: ['tabular-nums'] }}
          >
            {number.format(p.value)}
          </Text>
        </Pressable>
      ))}
      {unscored > 0 ? (
        <Text style={muted}>{t('events.compare.unscored', { count: unscored })}</Text>
      ) : null}
    </View>
  );
}

const DOT = 12;

const styles = StyleSheet.create({
  row: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center' },
  between: { justifyContent: 'space-between', flexWrap: 'nowrap' },
  grow: { flexShrink: 1 },
  badge: { borderWidth: 1 },
  track: { height: 8, borderRadius: 4, borderWidth: StyleSheet.hairlineWidth },
  centre: { position: 'absolute', left: '50%', top: -4, bottom: -4, width: 1 },
  dot: {
    position: 'absolute',
    top: (8 - DOT) / 2 - 1,
    width: DOT,
    height: DOT,
    marginLeft: -DOT / 2,
    borderRadius: DOT / 2,
    borderWidth: 2,
    opacity: 0.85,
  },
  poles: { flexDirection: 'row', justifyContent: 'space-between' },
});
