import type { AxisId } from '@unbiased/shared';
import { StyleSheet, Text, View } from 'react-native';

import { localize, type BiasMeterColors } from './BiasMeter';
import { getBiasMeterStrings } from './biasMeterStrings';
import type { StoryCardMeter } from './StoryCard';
import { fontSize, radius, spacing } from './tokens';

/**
 * The general region of a score on one axis, from the negative pole to the positive one,
 * e.g. far left, left, centre, right, far right on the economic axis.
 */
export const BIAS_BUCKETS = [
  'farNegative',
  'negative',
  'centre',
  'positive',
  'farPositive',
] as const;
export type BiasBucket = (typeof BIAS_BUCKETS)[number];

/** Where one bucket ends and the next begins; a value on a cut point goes to the outer one. */
export const BIAS_BUCKET_CUTS = { far: 0.6, lean: 0.2 } as const;

/**
 * The bucket a score from -1 to 1 falls in. Centre is strictly between -0.2 and 0.2; from
 * ±0.2 a story leans to that side, and from ±0.6 it is far to that side. Symmetric, so
 * both poles are treated alike.
 */
export function biasBucket(value: number): BiasBucket {
  const size = Math.abs(value);
  if (Number.isNaN(size) || size < BIAS_BUCKET_CUTS.lean) return 'centre';
  if (size < BIAS_BUCKET_CUTS.far) return value < 0 ? 'negative' : 'positive';
  return value < 0 ? 'farNegative' : 'farPositive';
}

export interface BiasTagsProps {
  meters: readonly StoryCardMeter[];
  /** The tag text for an axis and bucket, already translated, e.g. "Far left". */
  label: (axis: AxisId, bucket: BiasBucket) => string;
  /** UI locale, used for the axis names read by screen readers. */
  locale: string;
  colors: BiasMeterColors;
}

/**
 * One tag per axis naming the region of the story's bias, on a line that wraps on narrow
 * screens. Uncalibrated scores get a hollow, dashed, muted tag, like the meter's hollow marker.
 */
export function BiasTags({ meters, label, locale, colors }: BiasTagsProps) {
  const strings = getBiasMeterStrings(locale);
  return (
    <View testID="bias-tags" style={styles.row}>
      {meters.map((meter) => {
        const text = label(meter.axis.id, biasBucket(meter.value));
        const axisName = localize(meter.axis.name, locale);
        const description = meter.calibrated
          ? `${axisName}: ${text}`
          : `${axisName}: ${text}. ${strings.uncalibrated}`;
        return (
          <View
            key={meter.axis.id}
            testID={`bias-tag-${meter.axis.id}`}
            accessible
            accessibilityRole="text"
            accessibilityLabel={description}
            style={[
              styles.tag,
              meter.calibrated
                ? { backgroundColor: colors.track, borderColor: colors.marker }
                : {
                    backgroundColor: 'transparent',
                    borderColor: colors.border,
                    borderStyle: 'dashed',
                  },
            ]}
          >
            <Text
              numberOfLines={1}
              style={[styles.text, { color: meter.calibrated ? colors.text : colors.textMuted }]}
            >
              {text}
            </Text>
          </View>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs },
  tag: {
    borderWidth: 1,
    borderRadius: radius.sm,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xxs,
  },
  text: { fontSize: fontSize.sm },
});
