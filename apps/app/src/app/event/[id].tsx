import { Stack, useLocalSearchParams } from 'expo-router';
import { useCallback, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';

import { useDocumentTitle } from '@/a11y/useDocumentTitle';
import { selectedAxes } from '@/axes/prefs';
import { useAxes, useAxisPrefs } from '@/axes/useAxisPrefs';
import { EventAxisCompare } from '@/components/EventCompare';
import { HomeBackButton, useHomeBackOptions } from '@/components/HomeBack';
import { PageScrollView } from '@/components/PageScroll';
import { blindspotsOn, eventCoverage, outletColorIndex } from '@/events/compare';
import { useEvent } from '@/events/useEvent';
import { firstParam, isStoryId } from '@/story/params';
import { isNotFound } from '@/story/useArticle';
import { layout } from '@/theme/layout';
import { useTheme } from '@/theme/useTheme';

/**
 * The same event across outlets: on each axis the reader picked, where every outlet's story
 * sits, with the countries and languages covering it and a badge when a side is missing.
 */
export default function EventScreen() {
  const params = useLocalSearchParams<{ id?: string | string[] }>();
  const raw = firstParam(params.id);
  // Event ids are UUIDs; anything else cannot exist, so it is not looked up.
  const id = isStoryId(raw) ? raw : undefined;
  const { t } = useTranslation();
  const { colors, spacing, fontSize, radius } = useTheme();
  const event = useEvent(id);
  const axes = useAxes();
  const axisPrefs = useAxisPrefs();
  const backOptions = useHomeBackOptions('events');
  const failed = id === undefined || (event.isError && !event.data);
  const notFound = id === undefined || (failed && isNotFound(event.error));
  const title = event.data
    ? (event.data.title ?? t('events.untitled'))
    : notFound
      ? t('events.unavailableTitle')
      : '';
  useDocumentTitle(title);
  const header = <Stack.Screen options={{ ...backOptions, title }} />;
  const muted = { color: colors.textMuted, fontSize: fontSize.sm };
  // The outlet each axis holds a trigger on, by axis id, most recent last. The highlighted
  // outlet, on every axis at once, is the most recent; an axis letting go or unmounting
  // only drops its own entry, so another axis still holding an outlet keeps it highlighted.
  const [held, setHeld] = useState<ReadonlyMap<string, string>>(new Map());
  const highlighted = [...held.values()].at(-1) ?? null;
  const hold = useCallback((axisId: string, sourceId: string | null) => {
    setHeld((prev) => {
      const last = [...prev].at(-1);
      const unchanged =
        sourceId === null ? !prev.has(axisId) : last?.[0] === axisId && last[1] === sourceId;
      if (unchanged) return prev;
      const next = new Map(prev);
      next.delete(axisId);
      if (sourceId !== null) next.set(axisId, sourceId);
      return next;
    });
  }, []);
  const articles = event.data?.articles;
  const colorIndex = useMemo(
    () => outletColorIndex(articles ?? [], colors.outlets.length),
    [articles, colors.outlets.length],
  );
  const colorOf = (sourceId: string) => colors.outlets[colorIndex.get(sourceId) ?? 0]!;

  // A failed next page keeps the loaded articles; only a failed first page replaces the screen.
  if (failed) {
    return (
      <View
        style={[
          styles.center,
          { backgroundColor: colors.background, padding: spacing.lg, gap: spacing.md },
        ]}
      >
        {header}
        {notFound ? (
          <Text
            accessibilityRole="header"
            style={{ color: colors.text, fontSize: fontSize.lg, fontWeight: '700' }}
          >
            {title}
          </Text>
        ) : null}
        <Text style={{ color: colors.textMuted, fontSize: fontSize.md, textAlign: 'center' }}>
          {notFound ? t('events.notFound') : t('events.error')}
        </Text>
        {notFound ? (
          <HomeBackButton tab="events" inline />
        ) : (
          <Pressable
            accessibilityRole="button"
            onPress={() => void event.refetch()}
            style={[
              styles.outline,
              {
                borderColor: colors.primary,
                borderRadius: radius.md,
                paddingHorizontal: spacing.md,
              },
            ]}
          >
            <Text style={{ color: colors.primary, fontSize: fontSize.md }}>
              {t('events.retry')}
            </Text>
          </Pressable>
        )}
      </View>
    );
  }

  if (!event.data || !axes.data || !axisPrefs.loaded) {
    return (
      <View style={[styles.center, { backgroundColor: colors.background }]}>
        {header}
        <ActivityIndicator accessibilityLabel={t('events.loading')} color={colors.primary} />
      </View>
    );
  }

  const data = event.data;
  const picked = selectedAxes(axisPrefs.prefs);
  const shown = axes.data.filter((a) => picked.includes(a.id));
  const { countries, languages } = eventCoverage(data.articles);
  const blindspot = blindspotsOn(data.spread, picked).length > 0;
  const loadMore = () => {
    if (event.hasNextPage && !event.isFetchingNextPage && !event.isFetchNextPageError) {
      void event.fetchNextPage();
    }
  };
  const button = (label: string, onPress: () => void) => (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      style={[
        styles.outline,
        { borderColor: colors.primary, borderRadius: radius.md, paddingHorizontal: spacing.md },
      ]}
    >
      <Text style={{ color: colors.primary, fontSize: fontSize.md }}>{label}</Text>
    </Pressable>
  );

  return (
    <PageScrollView
      contentInsetAdjustmentBehavior="automatic"
      style={{ backgroundColor: colors.background }}
      contentContainerStyle={[layout.page, { padding: spacing.lg, gap: spacing.lg }]}
      scrollEventThrottle={200}
      onScroll={({ nativeEvent: { layoutMeasurement, contentOffset, contentSize } }) => {
        // Near the end of the screen, fetch the next page of articles.
        if (layoutMeasurement.height + contentOffset.y >= contentSize.height - 200) loadMore();
      }}
    >
      {header}
      <View style={{ gap: spacing.xs }}>
        <Text
          accessibilityRole="header"
          style={{ color: colors.text, fontSize: fontSize.xl, fontWeight: '700' }}
        >
          {title}
        </Text>
        <Text style={muted}>{t('events.articleCount', { count: data.articleCount })}</Text>
        {data.lockedArticleCount ? (
          <Text testID="event-locked" style={muted}>
            {t('events.locked', { count: data.lockedArticleCount })}
          </Text>
        ) : null}
        <Text testID="event-countries" style={muted}>
          {t('events.compare.countries', { list: countries.join(', ') })}
        </Text>
        <Text testID="event-languages" style={muted}>
          {t('events.compare.languages', { list: languages.join(', ') })}
        </Text>
      </View>
      {blindspot ? (
        <View
          testID="blindspot-badge"
          accessible
          style={[
            styles.banner,
            { borderColor: colors.primary, borderRadius: radius.md, padding: spacing.sm },
          ]}
        >
          <Text style={{ color: colors.primary, fontSize: fontSize.md, fontWeight: '700' }}>
            {t('events.compare.blindspot')}
          </Text>
          <Text style={{ color: colors.text, fontSize: fontSize.sm }}>
            {t('events.compare.blindspotHint')}
          </Text>
        </View>
      ) : null}
      {shown.length === 0 ? <Text style={muted}>{t('events.compare.noAxes')}</Text> : null}
      {shown.map((axis) => (
        <EventAxisCompare
          key={axis.id}
          axis={axis}
          event={data}
          colorOf={colorOf}
          highlighted={highlighted}
          onHighlight={(sourceId) => hold(axis.id, sourceId)}
        />
      ))}
      {data.articles.some((a) => a.scores.some((s) => s.score !== null && !s.calibrated)) ? (
        <Text style={muted}>{t('events.compare.uncalibratedNote')}</Text>
      ) : null}
      {event.hasNextPage ? (
        <View testID="event-more" style={{ alignItems: 'center', gap: spacing.sm }}>
          <Text style={muted}>
            {t('events.shownOf', {
              shown: data.articles.length,
              count: data.articleCount - (data.lockedArticleCount ?? 0),
            })}
          </Text>
          {event.isFetchingNextPage ? (
            <ActivityIndicator
              accessibilityLabel={t('events.loadingMore')}
              color={colors.primary}
            />
          ) : event.isFetchNextPageError ? (
            <>
              <Text style={[muted, { textAlign: 'center' }]}>{t('events.moreError')}</Text>
              {button(t('events.retry'), () => void event.fetchNextPage())}
            </>
          ) : (
            button(t('events.loadMore'), loadMore)
          )}
        </View>
      ) : null}
    </PageScrollView>
  );
}

const styles = StyleSheet.create({
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  outline: { borderWidth: 1, paddingVertical: 8 },
  banner: { borderWidth: 1, gap: 4 },
});
