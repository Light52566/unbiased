import type { StatsPoint } from '@unbiased/shared';
import { useState } from 'react';
import { Pressable, Text, View } from 'react-native';

import { useTheme } from '@/theme/useTheme';

interface Props {
  points: StatsPoint[];
  value: (point: StatsPoint) => number;
  /** Text for a bar's value; gets the bucket too, for charts that show more than the value. */
  format: (value: number, point: StatsPoint) => string;
  /** Accessible name of the chart, e.g. "Cost per day". */
  label: string;
  height?: number;
}

/**
 * One series of bars, oldest bucket left. Bars rise from a shared baseline with rounded
 * tops and a 2px gap; pressing (or hovering on web) a bar shows its bucket and value
 * under the chart. Each bar is labelled for screen readers.
 */
export function BarChart({ points, value, format, label, height = 120 }: Props) {
  const { colors, spacing, fontSize } = useTheme();
  const [picked, setPicked] = useState<number | null>(null);
  const values = points.map(value);
  const max = Math.max(0, ...values);
  const shown = picked ?? points.length - 1;
  const point = points[shown];

  return (
    <View accessibilityLabel={label}>
      <View
        style={{
          height,
          flexDirection: 'row',
          alignItems: 'flex-end',
          gap: 2,
          borderBottomWidth: 1,
          borderBottomColor: colors.border,
        }}
      >
        {points.map((p, i) => {
          const v = values[i] ?? 0;
          return (
            <Pressable
              key={p.start}
              accessibilityRole="button"
              accessibilityLabel={`${p.start}: ${format(v, p)}`}
              onPress={() => setPicked(i)}
              onHoverIn={() => setPicked(i)}
              style={{ flex: 1, height: '100%', justifyContent: 'flex-end' }}
            >
              <View
                style={{
                  height: max > 0 ? Math.max(v > 0 ? 2 : 0, (v / max) * height) : 0,
                  backgroundColor: colors.primary,
                  opacity: i === shown ? 1 : 0.55,
                  borderTopLeftRadius: 4,
                  borderTopRightRadius: 4,
                }}
              />
            </Pressable>
          );
        })}
      </View>
      {point ? (
        <Text style={{ color: colors.textMuted, fontSize: fontSize.sm, marginTop: spacing.xs }}>
          {point.start}:{' '}
          <Text style={{ color: colors.text }}>{format(values[shown] ?? 0, point)}</Text>
        </Text>
      ) : null}
    </View>
  );
}
