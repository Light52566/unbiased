import type { Article, Axis, AxisId } from '@unbiased/shared';
import type { ReactNode } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { BiasMeter, type BiasMeterColors } from './BiasMeter';
import { type BiasBucket, BiasTags } from './BiasTags';
import { fontSize, lineHeight, radius, spacing } from './tokens';

export interface StoryCardColors {
  surface: string;
  text: string;
  textMuted: string;
  border: string;
}

/** One axis score to show on a card. */
export interface StoryCardMeter {
  axis: Pick<Axis, 'id' | 'name' | 'negativePole' | 'positivePole'>;
  /** Position on the axis, -1 to 1. */
  value: number;
  band?: { low: number; high: number };
  calibrated: boolean;
}

export interface StoryCardBias {
  meters: readonly StoryCardMeter[];
  /** Axes the reader chose to see; leave out to show every meter. */
  visibleAxes?: readonly AxisId[];
  colors: BiasMeterColors;
  /** A note under the meters, already translated, e.g. which model scored the story. */
  note?: string;
  /**
   * Show one line of tags instead of the meters. Gives each tag's text, already
   * translated, e.g. "Far left" for `economic` / `farNegative`.
   */
  tags?: (axis: AxisId, bucket: BiasBucket) => string;
}

/** The meters for the axes the reader chose, in the order given. */
export function visibleMeters(
  meters: readonly StoryCardMeter[],
  visibleAxes?: readonly AxisId[],
): StoryCardMeter[] {
  return visibleAxes ? meters.filter((m) => visibleAxes.includes(m.axis.id)) : [...meters];
}

/** Most lines of summary a card shows before it ends the text with an ellipsis. */
export const SUMMARY_MAX_LINES = 6;

export interface StoryCardProps {
  article: Pick<Article, 'title' | 'summary' | 'country' | 'language' | 'publishedAt'>;
  /** Name of the outlet that published the story, shown above the headline. */
  sourceName?: string;
  /** UI locale used to format the date, e.g. `en` or `tr`. */
  locale: string;
  colors: StoryCardColors;
  onPress?: () => void;
  /** Screen reader hint for the press action, already translated. */
  accessibilityHint?: string;
  /** Bias scores; only the axes in `bias.visibleAxes` are shown. */
  bias?: StoryCardBias;
  /**
   * Actions at the bottom of the card, e.g. a Save button. They sit inside the card's
   * border but outside its press area, so tapping them never opens the story.
   */
  footer?: ReactNode;
}

/** Formats an ISO timestamp for the reader's locale; falls back to the raw value. */
export function formatPublishedAt(iso: string, locale: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(
      date,
    );
  } catch {
    return date.toISOString();
  }
}

/**
 * One story in a list: outlet, headline, summary and where/when it was published.
 * Holds no UI strings of its own; colours and hints come from the app, so it follows
 * the app's theme and language.
 */
export function StoryCard({
  article,
  sourceName,
  locale,
  colors,
  onPress,
  accessibilityHint,
  bias,
  footer,
}: StoryCardProps) {
  const meters = bias ? visibleMeters(bias.meters, bias.visibleAxes) : [];
  const meta = [
    article.country,
    article.language,
    formatPublishedAt(article.publishedAt, locale),
  ].join(' · ');
  return (
    <View
      testID="story-card"
      style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }]}
    >
      <Pressable
        accessibilityRole="link"
        accessibilityHint={accessibilityHint}
        onPress={onPress}
        style={({ pressed }) => [styles.body, { opacity: pressed ? 0.7 : 1 }]}
      >
        {sourceName ? (
          <Text
            testID="story-card-source"
            numberOfLines={1}
            style={[styles.source, { color: colors.textMuted }]}
          >
            {sourceName}
          </Text>
        ) : null}
        <Text style={[styles.title, { color: colors.text }]}>{article.title}</Text>
        {article.summary ? (
          <Text
            numberOfLines={SUMMARY_MAX_LINES}
            style={[styles.summary, { color: colors.textMuted }]}
          >
            {article.summary}
          </Text>
        ) : null}
        <View style={styles.metaRow}>
          <Text style={[styles.meta, { color: colors.textMuted }]}>{meta}</Text>
        </View>
        {bias && meters.length > 0 ? (
          <View style={styles.meters}>
            {bias.tags ? (
              <BiasTags meters={meters} label={bias.tags} locale={locale} colors={bias.colors} />
            ) : (
              meters.map((meter) => (
                <BiasMeter
                  key={meter.axis.id}
                  axis={meter.axis}
                  value={meter.value}
                  band={meter.band}
                  calibrated={meter.calibrated}
                  locale={locale}
                  colors={bias.colors}
                />
              ))
            )}
            {bias.note ? (
              <Text testID="story-card-note" style={[styles.meta, { color: colors.textMuted }]}>
                {bias.note}
              </Text>
            ) : null}
          </View>
        ) : null}
      </Pressable>
      {footer ? (
        <View testID="story-card-footer" style={styles.footer}>
          {footer}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radius.md,
    overflow: 'hidden',
  },
  body: { padding: spacing.md, gap: spacing.sm },
  // Pulled up so the footer reads as the card's last row, not a block below it.
  footer: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingBottom: spacing.md,
    marginTop: -spacing.xs,
  },
  source: { fontSize: fontSize.sm, fontWeight: '600', marginBottom: -spacing.xs },
  title: { fontSize: fontSize.lg, fontWeight: '600', lineHeight: lineHeight.lg },
  summary: { fontSize: fontSize.md, lineHeight: lineHeight.md },
  metaRow: { flexDirection: 'row' },
  meta: { fontSize: fontSize.sm, lineHeight: lineHeight.sm },
  meters: { gap: spacing.md, paddingTop: spacing.xs },
});
