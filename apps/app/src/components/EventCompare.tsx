import type { Axis, EventDetail } from '@unbiased/shared';
import { localize } from '@unbiased/ui';
import { router } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { useEffect, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { layoutDots, placementsOn } from '@/events/compare';
import { useTheme } from '@/theme/useTheme';

/**
 * One axis of an event: every scored article as a dot on a track from the negative pole to
 * the positive one, then a row per article naming its outlet, country and language. The
 * track is a picture of the rows, so screen readers skip it and read the rows.
 *
 * Each outlet's dot and its row swatch share the outlet's colour (`colorOf`, the same on
 * every axis). Highlighting the outlet grows its dots, fades the others and marks its rows,
 * so the link does not rest on colour alone.
 *
 * One rule for dots and rows: an outlet is highlighted only while something is on one of
 * its dots or rows. That means a hovering pointer, keyboard focus or a finger held down.
 * The highlight clears when the last of these leaves. Tapping never toggles, so a click
 * under a hovering pointer keeps the highlight. On touch it lasts as long as the finger
 * stays down, so nothing is left highlighted after a row opens its story and the reader
 * comes back.
 */
export function EventAxisCompare({
  axis,
  event,
  colorOf,
  highlighted,
  onHighlight,
}: {
  axis: Axis;
  event: Pick<EventDetail, 'articles' | 'spread'>;
  /** The outlet colour for a source id. */
  colorOf: (sourceId: string) => string;
  /** Source id of the highlighted outlet, if any. */
  highlighted: string | null;
  /**
   * The outlet this axis holds a trigger on, or null when it holds none. Reports only this
   * axis's own triggers; the parent combines axes, so one axis letting go or unmounting does
   * not clear an outlet another axis still holds.
   */
  onHighlight: (sourceId: string | null) => void;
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
  // Dots are laid out in pixels so close scores stack instead of covering each other.
  const [trackWidth, setTrackWidth] = useState<number | null>(null);
  const slots =
    trackWidth === null
      ? []
      : layoutDots(
          placed.map((p) => p.value),
          trackWidth,
          DOT,
        );
  const lanes = slots.reduce((max, s) => Math.max(max, s.lane), 0);
  // What is on each dot or row right now, by element key. A trigger leaving one element
  // only clears the highlight when nothing is left on any element.
  const active = useRef(new Map<string, { sourceId: string; on: Set<Trigger> }>());
  const remaining = () => [...active.current.values()].at(-1)?.sourceId ?? null;
  const set = (key: string, sourceId: string, trigger: Trigger, isOn: boolean) => {
    const entry = active.current.get(key) ?? { sourceId, on: new Set<Trigger>() };
    if (isOn) entry.on.add(trigger);
    else entry.on.delete(trigger);
    if (entry.on.size > 0) active.current.set(key, entry);
    else active.current.delete(key);
    if (isOn) return onHighlight(sourceId);
    onHighlight(remaining());
  };
  // A dot or row that unmounts while something is on it never gets its hoverOut or blur,
  // so drop its triggers here. Runs after every render, against the elements now drawn.
  const mounted = new Set([
    ...slots.map((_, i) => `dot-${placed[i]!.articleId}`),
    ...placed.map((p) => `row-${p.articleId}`),
  ]);
  useEffect(() => {
    let dropped = false;
    for (const key of [...active.current.keys()]) {
      if (mounted.has(key)) continue;
      active.current.delete(key);
      dropped = true;
    }
    if (dropped) onHighlight(remaining());
  });
  // The same when the whole axis unmounts, e.g. the reader turns it off mid-hover.
  const latest = useRef(onHighlight);
  useEffect(() => {
    latest.current = onHighlight;
  });
  useEffect(() => {
    const map = active.current;
    return () => {
      if (map.size > 0) latest.current(null);
    };
  }, []);
  const highlightHandlers = (key: string, sourceId: string) => ({
    onHoverIn: () => set(key, sourceId, 'hover', true),
    onHoverOut: () => set(key, sourceId, 'hover', false),
    onPressIn: () => set(key, sourceId, 'press', true),
    onPressOut: () => set(key, sourceId, 'press', false),
    onFocus: () => set(key, sourceId, 'focus', true),
    onBlur: () => set(key, sourceId, 'focus', false),
  });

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
              {
                backgroundColor: colors.surface,
                borderColor: colors.border,
                marginTop: 6,
                marginBottom: 6 + lanes * LANE,
              },
            ]}
            testID={`track-${axis.id}`}
            onLayout={(e) => setTrackWidth(e.nativeEvent.layout.width)}
          >
            <View style={[styles.centre, { backgroundColor: colors.border }]} />
            {slots.map((slot, i) => {
              const p = placed[i]!;
              const color = colorOf(p.sourceId);
              const on = highlighted === p.sourceId;
              return (
                <Pressable
                  key={p.articleId}
                  testID={`dot-${p.articleId}`}
                  // The rows are the accessible path; the dots are a picture of them.
                  focusable={false}
                  {...highlightHandlers(`dot-${p.articleId}`, p.sourceId)}
                  hitSlop={4}
                  style={[
                    styles.dot,
                    { left: slot.x, top: DOT_TOP + slot.lane * LANE, borderColor: color },
                    p.calibrated ? { backgroundColor: color } : null,
                    on ? styles.dotOn : highlighted !== null ? styles.dotOff : null,
                  ]}
                />
              );
            })}
          </View>
          <View style={styles.poles}>
            <Text style={muted}>{negative}</Text>
            <Text style={muted}>{positive}</Text>
          </View>
        </View>
      ) : null}
      {placed.map((p) => {
        const color = colorOf(p.sourceId);
        const on = highlighted === p.sourceId;
        return (
          <Pressable
            key={p.articleId}
            testID={`row-${p.articleId}`}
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
            {...highlightHandlers(`row-${p.articleId}`, p.sourceId)}
            style={[
              styles.row,
              styles.between,
              {
                gap: spacing.sm,
                paddingHorizontal: spacing.xs,
                paddingVertical: spacing.xxs,
                borderRadius: radius.sm,
              },
              on ? { backgroundColor: colors.surface } : null,
            ]}
          >
            <View style={[styles.row, styles.grow, { flexWrap: 'nowrap', gap: spacing.sm }]}>
              <View
                testID={`swatch-${p.articleId}`}
                style={[
                  styles.swatch,
                  { borderColor: color },
                  p.calibrated ? { backgroundColor: color } : null,
                ]}
              />
              <Text
                style={[
                  styles.grow,
                  { color: colors.text, fontSize: fontSize.sm },
                  on ? { fontWeight: '700' } : null,
                ]}
              >
                {p.sourceName}
                <Text style={[muted, { fontWeight: 'normal' }]}>
                  {`  ${p.country} · ${p.language}`}
                </Text>
              </Text>
            </View>
            <Text
              style={{ color: colors.text, fontSize: fontSize.sm, fontVariant: ['tabular-nums'] }}
            >
              {number.format(p.value)}
            </Text>
          </Pressable>
        );
      })}
      {unscored > 0 ? (
        <Text style={muted}>{t('events.compare.unscored', { count: unscored })}</Text>
      ) : null}
    </View>
  );
}

/** What can hold an outlet's highlight on a dot or row. */
type Trigger = 'hover' | 'press' | 'focus';

const DOT = 12;
/** Vertical step between stacked lanes: a dot plus a 2px gap, so stacked dots never touch. */
const LANE = DOT + 2;
/** Top of a lane-0 dot, centred on the 8px track. */
const DOT_TOP = (8 - DOT) / 2 - 1;

const styles = StyleSheet.create({
  row: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center' },
  between: { justifyContent: 'space-between', flexWrap: 'nowrap' },
  grow: { flexShrink: 1 },
  badge: { borderWidth: 1 },
  track: { height: 8, borderRadius: 4, borderWidth: StyleSheet.hairlineWidth },
  centre: { position: 'absolute', left: '50%', top: -4, bottom: -4, width: 1 },
  dot: {
    position: 'absolute',
    width: DOT,
    height: DOT,
    marginLeft: -DOT / 2,
    borderRadius: DOT / 2,
    borderWidth: 2,
    opacity: 0.85,
  },
  // The highlighted outlet's dots grow and come to the front; the others fade.
  dotOn: { opacity: 1, transform: [{ scale: 1.5 }], zIndex: 1 },
  dotOff: { opacity: 0.3 },
  swatch: { width: 10, height: 10, borderRadius: 5, borderWidth: 2 },
  poles: { flexDirection: 'row', justifyContent: 'space-between' },
});
