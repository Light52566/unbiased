import type { Axis, LocalizedText } from '@unbiased/shared';
import { useState } from 'react';
import { Platform, Pressable, StyleSheet, Text, View } from 'react-native';

import { type BiasMeterStrings, getBiasMeterStrings, interpolate } from './biasMeterStrings';
import { toggleA11y } from './toggleA11y';
import { fontSize, radius, spacing } from './tokens';

export type BiasMeterMode = 'global' | 'relative';

export interface BiasMeterColors {
  track: string;
  band: string;
  marker: string;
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

export interface BiasMeterProps {
  /** Axis name and pole labels, localized per language. */
  axis: Pick<Axis, 'name' | 'negativePole' | 'positivePole'>;
  /** Position on the axis, -1 to 1. */
  value: number;
  /** Uncertainty band around `value`, -1 to 1. Leave out to hide the band. */
  band?: { low: number; high: number };
  /** False when the scorer has no labelled evaluation set for this country/language yet. */
  calibrated: boolean;
  /**
   * Reference point for the relative scale, e.g. the average for the article's country.
   * When given, a Global / Relative toggle is shown; relative mode shows `value - reference.value`.
   */
  reference?: { value: number; label: string };
  /** Scale shown first. Ignored without `reference`. */
  defaultMode?: BiasMeterMode;
  onModeChange?: (mode: BiasMeterMode) => void;
  /** UI locale, e.g. `en` or `tr`; picks pole labels, number format and strings. */
  locale: string;
  /** Override the built-in strings, e.g. with the app's own translations. */
  strings?: BiasMeterStrings;
  colors: BiasMeterColors;
}

/** Text for `locale`, then its base language, then English, then whatever language exists. */
export function localize(text: LocalizedText, locale: string): string {
  const base = locale.split('-')[0] ?? locale;
  return text[locale] ?? text[base] ?? text.en ?? Object.values(text)[0] ?? '';
}

function clamp(value: number): number {
  return Math.min(1, Math.max(-1, value));
}

/** Left offset on the track, 0 to 100, for a value from -1 to 1. */
function toPercent(value: number): number {
  // Rounded to 0.01% so 0.55 - 0.35 lands on 60%, not 60.00000000000001%.
  return Math.round(((clamp(value) + 1) / 2) * 10000) / 100;
}

/** Builds the sentence a screen reader reads for the meter. */
export function describeBiasMeter(
  props: Pick<BiasMeterProps, 'axis' | 'value' | 'band' | 'calibrated' | 'reference' | 'locale'> & {
    mode: BiasMeterMode;
    strings: BiasMeterStrings;
  },
): string {
  const { axis, band, calibrated, reference, locale, mode, strings } = props;
  const shift = mode === 'relative' && reference ? reference.value : 0;
  const number = new Intl.NumberFormat(locale, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });

  // Below this a position is read as "centre", matching the two-decimal number format.
  const CENTRE = 0.005;
  const position = (raw: number): string => {
    const value = clamp(raw - shift);
    if (Math.abs(value) < CENTRE) return strings.centre;
    const pole = value < 0 ? axis.negativePole : axis.positivePole;
    return interpolate(strings.toward, {
      amount: number.format(Math.abs(value)),
      pole: localize(pole, locale),
    });
  };

  const parts = [
    interpolate(strings.summary, {
      axis: localize(axis.name, locale),
      position: position(props.value),
    }),
  ];
  if (band) {
    // Same ordering as the drawn band, so a band given as high-to-low still reads low-to-high.
    const low = Math.min(band.low, band.high);
    const high = Math.max(band.low, band.high);
    // A band with one end on each side of the centre (common in relative mode) says so up
    // front, so "0.20 toward Left to 0.10 toward Right" doesn't read like a contradiction.
    const acrossCentre = clamp(low - shift) <= -CENTRE && clamp(high - shift) >= CENTRE;
    parts.push(
      interpolate(acrossCentre ? strings.bandAcrossCentre : strings.band, {
        low: position(low),
        high: position(high),
      }),
    );
  }
  if (mode === 'relative' && reference) {
    parts.push(interpolate(strings.relativeTo, { reference: reference.label }));
  }
  if (!calibrated) parts.push(`${strings.uncalibrated}. ${strings.uncalibratedHint}`);
  return parts.join(' ');
}

/**
 * Where a story sits on one bias axis: a marker on a track between the two poles, an
 * optional uncertainty band, and an "uncalibrated" badge when the score is unverified.
 * The whole meter is one accessible element whose label says the same in words.
 */
export function BiasMeter(props: BiasMeterProps) {
  const { axis, value, band, calibrated, reference, locale, colors, onModeChange } = props;
  const strings = props.strings ?? getBiasMeterStrings(locale);
  const [mode, setMode] = useState<BiasMeterMode>(
    reference ? (props.defaultMode ?? 'global') : 'global',
  );
  const activeMode: BiasMeterMode = reference ? mode : 'global';
  const shift = activeMode === 'relative' && reference ? reference.value : 0;

  const select = (next: BiasMeterMode) => {
    if (next === mode) return;
    setMode(next);
    onModeChange?.(next);
  };

  const label = describeBiasMeter({
    axis,
    value,
    band,
    calibrated,
    reference,
    locale,
    mode: activeMode,
    strings,
  });
  const markerLeft = toPercent(value - shift);
  const bandLeft = band ? toPercent(Math.min(band.low, band.high) - shift) : 0;
  const bandRight = band ? toPercent(Math.max(band.low, band.high) - shift) : 0;

  return (
    <View style={styles.container}>
      <View
        accessible
        // On web "text" renders a plain div, where screen readers may ignore the label
        // (axe's aria-prohibited-attr); role="img" allows one. The apps keep "text".
        accessibilityRole={Platform.OS === 'web' ? 'image' : 'text'}
        accessibilityLabel={label}
        testID="bias-meter"
        style={styles.meter}
      >
        <View style={styles.header}>
          <Text style={[styles.axisName, { color: colors.text }]}>
            {localize(axis.name, locale)}
          </Text>
          {calibrated ? null : (
            <Text style={[styles.badge, { color: colors.textMuted, borderColor: colors.border }]}>
              {strings.uncalibrated}
            </Text>
          )}
        </View>
        <View style={[styles.track, { backgroundColor: colors.track }]}>
          <View style={[styles.centreLine, { backgroundColor: colors.border }]} />
          {band ? (
            <View
              testID="bias-meter-band"
              style={[
                styles.band,
                {
                  left: `${bandLeft}%`,
                  width: `${bandRight - bandLeft}%`,
                  backgroundColor: colors.band,
                },
              ]}
            />
          ) : null}
          <View
            testID="bias-meter-marker"
            style={[
              styles.marker,
              { left: `${markerLeft}%`, borderColor: colors.marker },
              // Uncalibrated scores get a hollow marker so they never look as sure as calibrated ones.
              { backgroundColor: calibrated ? colors.marker : 'transparent' },
            ]}
          />
        </View>
        <View style={styles.poles}>
          <Text style={[styles.pole, { color: colors.textMuted }]}>
            {localize(axis.negativePole, locale)}
          </Text>
          <Text style={[styles.pole, styles.poleEnd, { color: colors.textMuted }]}>
            {localize(axis.positivePole, locale)}
          </Text>
        </View>
      </View>
      {reference ? (
        <View
          accessibilityRole="radiogroup"
          accessibilityLabel={strings.scale}
          style={styles.toggle}
        >
          {(['global', 'relative'] as const).map((option) => {
            const selected = option === activeMode;
            return (
              <Pressable
                key={option}
                {...toggleA11y('radio', selected)}
                onPress={() => select(option)}
                style={[
                  styles.option,
                  { borderColor: colors.border },
                  selected ? { backgroundColor: colors.track } : null,
                ]}
              >
                <Text
                  style={[styles.optionText, { color: selected ? colors.text : colors.textMuted }]}
                >
                  {strings[option]}
                </Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}
    </View>
  );
}

const MARKER = 14;

const styles = StyleSheet.create({
  container: { gap: spacing.sm },
  meter: { gap: spacing.xs },
  header: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  axisName: { fontSize: fontSize.md, fontWeight: '600' },
  badge: {
    fontSize: fontSize.xs,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radius.sm,
    paddingHorizontal: spacing.xs,
    paddingVertical: spacing.xxs,
  },
  track: { height: 8, borderRadius: radius.sm, justifyContent: 'center' },
  centreLine: { position: 'absolute', left: '50%', width: 1, height: 12 },
  band: { position: 'absolute', height: 8, borderRadius: radius.sm },
  marker: {
    position: 'absolute',
    width: MARKER,
    height: MARKER,
    marginLeft: -MARKER / 2,
    borderRadius: MARKER / 2,
    borderWidth: 2,
  },
  poles: { flexDirection: 'row', justifyContent: 'space-between' },
  pole: { fontSize: fontSize.xs },
  poleEnd: { textAlign: 'right' },
  toggle: { flexDirection: 'row', alignSelf: 'flex-start' },
  option: {
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
  },
  optionText: { fontSize: fontSize.sm },
});
