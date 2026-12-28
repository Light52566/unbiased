import type { FeedItem, FeedOrder, Filter } from '@unbiased/shared';
import { StoryCard, type StoryCardBias } from '@unbiased/ui';
import { getLocales } from 'expo-localization';
import { router, useLocalSearchParams } from 'expo-router';
import { type ReactNode, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';

import { useDocumentTitle } from '@/a11y/useDocumentTitle';
import { demoMode } from '@/api/client';
import { biasDisplay, selectedAxes } from '@/axes/prefs';
import { useAxes, useAxisPrefs } from '@/axes/useAxisPrefs';
import { anyScored, feedMeters } from '@/feed/meters';
import { useFeed } from '@/feed/useFeed';
import { filterFromParams, filterToParams, orderFromParams, orderToParams } from '@/feed/urlFilter';
import { scoredBy } from '@/story/models';
import { FeedFilters } from '@/components/FeedFilters';
import { PageFlatList } from '@/components/PageScroll';
import { RefreshControl } from '@/components/RefreshControl';
import { useRegionName } from '@/components/RegionPicker';
import { SaveButton } from '@/components/SaveButton';
import { SaveFeed } from '@/components/SaveFeed';
import { useTopBar } from '@/components/TopBar';
import { refreshSettings } from '@/settings/sync';
import { toSavedArticle } from '@/lists/model';
import { feedFilterFor, pickerSources, setRegion } from '@/sources/prefs';
import { detectRegion, fallbackRegion, noFreeOutlet } from '@/sources/region';
import { useDefaultSources } from '@/sources/useSources';
import { updateSourcePrefs } from '@/sources/useSourcePrefs';
import { layout } from '@/theme/layout';
import { useTheme } from '@/theme/useTheme';
import { onUsageConsentChange, sendUsageEvent } from '@/usage/events';

export default function FeedScreen() {
  const { t, i18n } = useTranslation();
  useDocumentTitle(t('tabs.feed'));
  const theme = useTheme();
  const { colors, spacing, fontSize } = theme;
  const topBar = useTopBar();
  const regionName = useRegionName();
  const { loaded, ready, prefs, defaults, known, region, chosen, sources, defaultsFailed } =
    useDefaultSources();
  // The reader's filter lives in the URL, so a filtered feed can be shared on web.
  const params = useLocalSearchParams();
  const urlFilter = filterFromParams(params);
  const order = orderFromParams(params);
  const navigate = (nextFilter: Filter, nextOrder: FeedOrder) =>
    router.replace({
      pathname: '/',
      params: { ...filterToParams(nextFilter), ...orderToParams(nextOrder) },
    });
  const choice = feedFilterFor(prefs, defaults, known);
  // Sources picked in the filter replace the saved source choice; the rest narrows it.
  const filter = urlFilter.sourceIds
    ? { ...choice, ...urlFilter }
    : choice && { ...choice, ...urlFilter };
  // Filters and "Save this feed" share one row, which wraps on narrow screens.
  // Save this feed keeps the filter the feed requests, so a saved feed asks for the same stories later.
  const filterBar = (
    <FeedFilters
      filter={urlFilter}
      onChange={(next) => navigate(next, order)}
      order={order}
      onOrderChange={(next) => navigate(urlFilter, next)}
      orderUnavailable={demoMode}
      sources={pickerSources(sources.data ?? [], prefs).filter((s) => !s.locked)}
      actions={ready && filter ? <SaveFeed filter={filter} order={order} /> : null}
    />
  );
  const feed = useFeed(filter ?? {}, { enabled: ready && filter !== null, order });
  // Usage event (#920): only sent if the reader agreed; at most once a day.
  useEffect(() => {
    if (!feed.isSuccess) return;
    void sendUsageEvent('feed_open');
    // On first start the feed usually loads before the reader answers: send it on a yes.
    return onUsageConsentChange((consent) => {
      if (consent === 'yes') void sendUsageEvent('feed_open');
    });
  }, [feed.isSuccess]);
  const [refreshing, setRefreshing] = useState(false);
  // Axes load only once a story has a score: an unscored feed needs no meters.
  const scored = anyScored(feed.data?.pages.flatMap((page) => page.items) ?? []);
  const axes = useAxes({ enabled: scored });
  const axisPrefs = useAxisPrefs();

  const onRefresh = async () => {
    setRefreshing(true);
    try {
      // Signed in, a pull also picks up settings changed on another device.
      await Promise.all([feed.refetch(), refreshSettings()]);
    } finally {
      setRefreshing(false);
    }
  };

  // `pending` disables the button and shows a spinner while the work it started runs.
  const button = (label: string, onPress: () => void, pending = false) => (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: pending, busy: pending }}
      disabled={pending}
      onPress={onPress}
      style={[
        styles.button,
        styles.row,
        { borderColor: colors.primary, paddingHorizontal: spacing.md, gap: spacing.sm },
        pending && styles.pending,
      ]}
    >
      {pending ? (
        <ActivityIndicator accessibilityLabel={t('feed.loading')} color={colors.primary} />
      ) : null}
      <Text style={{ color: colors.primary, fontSize: fontSize.md }}>{label}</Text>
    </Pressable>
  );

  const message = (text: string, onPress?: () => void, label: string = t('feed.retry')) => (
    <View style={[styles.center, { padding: spacing.lg, gap: spacing.md }]}>
      <Text style={{ color: colors.textMuted, fontSize: fontSize.md, textAlign: 'center' }}>
        {text}
      </Text>
      {onPress ? button(label, onPress) : null}
    </View>
  );

  // First run: the region comes from the device until the reader keeps or changes it.
  const firstRun = loaded && !chosen;
  const banner = { borderColor: colors.primary, padding: spacing.sm };
  const firstRunCard = firstRun ? (
    <View style={[styles.banner, banner, { gap: spacing.sm }]}>
      <Text style={{ color: colors.text, fontSize: fontSize.md }}>
        {t('region.firstRun', { region: regionName(region) })}
      </Text>
      <View style={[styles.row, { gap: spacing.sm }]}>
        {button(t('region.keep'), () => updateSourcePrefs((p) => setRegion(p, region)))}
        {button(t('region.change'), () => router.push('/settings'))}
      </View>
    </View>
  ) : null;
  // Loading, error and no-sources screens keep the first-run card on top, so the region can be settled there too.
  const withFirstRun = (body: ReactNode) => (
    <View style={[styles.fill, { backgroundColor: colors.background, paddingTop: topBar.height }]}>
      <View style={{ padding: spacing.md, gap: spacing.md }}>
        {filterBar}
        {firstRunCard}
      </View>
      {body}
    </View>
  );

  if (ready && filter === null) {
    return withFirstRun(
      message(t('feed.noSources'), () => router.push('/sources'), t('feed.chooseSources')),
    );
  }

  if (feed.isPending) {
    return withFirstRun(
      <View style={styles.center}>
        <ActivityIndicator accessibilityLabel={t('feed.loading')} color={colors.primary} />
      </View>,
    );
  }

  if (feed.isError && !feed.data) {
    return withFirstRun(
      message(t('feed.error'), () => {
        if (defaultsFailed) void sources.refetch();
        void feed.refetch();
      }),
    );
  }

  const articles = feed.data.pages.flatMap((page) => page.items);

  // On a plan without every outlet, a region whose outlets are all locked has an empty
  // feed: say why, and offer a region the plan covers.
  const lockedOut = !urlFilter.sourceIds && !!sources.data && noFreeOutlet(sources.data, region);
  const fallback =
    lockedOut && sources.data
      ? fallbackRegion(sources.data, region, detectRegion(getLocales()))
      : null;
  const emptyState = lockedOut
    ? message(
        t('feed.noFreeOutlet', { region: regionName(region) }),
        fallback ? () => updateSourcePrefs((p) => setRegion(p, fallback)) : undefined,
        fallback ? t('feed.switchRegion', { region: regionName(fallback) }) : undefined,
      )
    : message(t('feed.empty'));

  const footer = feed.isFetchingNextPage ? (
    <ActivityIndicator
      accessibilityLabel={t('feed.loading')}
      color={colors.primary}
      style={{ padding: spacing.md }}
    />
  ) : feed.isFetchNextPageError ? (
    message(t('feed.error'), () => void feed.fetchNextPage())
  ) : undefined;

  // The track uses the page background so it stands out on the card's surface.
  const meterColors = {
    track: colors.background,
    band: colors.border,
    marker: colors.primary,
    text: colors.text,
    textMuted: colors.textMuted,
    border: colors.border,
  };
  const visibleAxes = selectedAxes(axisPrefs.prefs);
  const tags: StoryCardBias['tags'] =
    biasDisplay(axisPrefs.prefs) === 'tags'
      ? (axis, bucket) => t(`axes.tags.${axis}.${bucket}`)
      : undefined;
  const biasFor = (item: FeedItem): StoryCardBias | undefined => {
    if (!axisPrefs.loaded || !axes.data) return undefined;
    const meters = feedMeters(item.scores, axes.data);
    const by = scoredBy(item.scores, visibleAxes);
    const note = by ? t(`feed.scoredBy.${by}`) : undefined;
    return meters.length > 0 ? { meters, visibleAxes, colors: meterColors, note, tags } : undefined;
  };

  const renderItem = ({ item }: { item: FeedItem }) => (
    <StoryCard
      article={item}
      sourceName={item.source.name}
      locale={i18n.language}
      colors={colors}
      accessibilityHint={t('feed.openHint')}
      onPress={() => router.push({ pathname: '/story/[id]', params: { id: item.id } })}
      bias={biasFor(item)}
      footer={<SaveButton article={toSavedArticle(item)} />}
    />
  );

  return (
    <PageFlatList
      {...topBar.scrollProps}
      testID="feed-list"
      style={{ backgroundColor: colors.background }}
      contentContainerStyle={[
        layout.page,
        { padding: spacing.md, paddingTop: topBar.height + spacing.md, gap: spacing.md },
        articles.length === 0 && styles.fill,
      ]}
      data={articles}
      keyExtractor={(item) => item.id}
      renderItem={renderItem}
      onEndReached={() => {
        if (feed.hasNextPage && !feed.isFetchingNextPage && !feed.isFetchNextPageError) {
          void feed.fetchNextPage();
        }
      }}
      onEndReachedThreshold={0.5}
      refreshing={refreshing}
      onRefresh={onRefresh}
      refreshControl={
        <RefreshControl
          refreshing={refreshing}
          onRefresh={onRefresh}
          progressViewOffset={topBar.height}
        />
      }
      ListHeaderComponent={
        <View style={{ gap: spacing.md }}>
          {filterBar}
          {demoMode ? (
            <Text
              accessibilityRole="text"
              style={[styles.banner, banner, { color: colors.text, fontSize: fontSize.sm }]}
            >
              {t('feed.demoBanner')}
            </Text>
          ) : null}
          {defaultsFailed ? (
            <View style={[styles.banner, banner, { gap: spacing.sm }]}>
              <Text style={{ color: colors.text, fontSize: fontSize.md }}>
                {t('feed.defaultsFailed', { region: regionName(region) })}
              </Text>
              <View style={styles.row}>
                {button(t('feed.retry'), () => void sources.refetch(), sources.isFetching)}
              </View>
            </View>
          ) : null}
          {firstRunCard}
        </View>
      }
      ListEmptyComponent={emptyState}
      ListFooterComponent={footer}
    />
  );
}

const styles = StyleSheet.create({
  fill: { flexGrow: 1 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  button: { borderWidth: 1, borderRadius: 8, paddingVertical: 8 },
  banner: { borderWidth: 1, borderRadius: 8 },
  row: { flexDirection: 'row', flexWrap: 'wrap' },
  pending: { opacity: 0.6 },
});
