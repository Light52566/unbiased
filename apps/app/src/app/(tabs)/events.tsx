import type { EventSummary } from '@unbiased/shared';
import { formatPublishedAt } from '@unbiased/ui';
import { router } from 'expo-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';

import { useDocumentTitle } from '@/a11y/useDocumentTitle';
import { PageFlatList } from '@/components/PageScroll';
import { useTopBar } from '@/components/TopBar';
import { eventScope } from '@/events/compare';
import { useEvents } from '@/feed/useEvents';
import { feedFilterFor, pickerSources } from '@/sources/prefs';
import { useDefaultSources } from '@/sources/useSources';
import { layout } from '@/theme/layout';
import { useTheme } from '@/theme/useTheme';

/** Recent events for the reader's countries and languages; each opens the compare screen. */
export default function EventsScreen() {
  const { t, i18n } = useTranslation();
  useDocumentTitle(t('tabs.events'));
  const { colors, spacing, fontSize, radius } = useTheme();
  const topBar = useTopBar();
  const { ready, prefs, defaults, known, sources } = useDefaultSources();
  const sourceIds = feedFilterFor(prefs, defaults, known)?.sourceIds;
  const scope = eventScope(pickerSources(sources.data ?? [], prefs), sourceIds);
  const events = useEvents(scope, { enabled: ready });
  const [refreshing, setRefreshing] = useState(false);

  const onRefresh = async () => {
    setRefreshing(true);
    try {
      await events.refetch();
    } finally {
      setRefreshing(false);
    }
  };

  const message = (text: string, onRetry?: () => void) => (
    <View style={[styles.center, { padding: spacing.lg, gap: spacing.md }]}>
      <Text style={{ color: colors.textMuted, fontSize: fontSize.md, textAlign: 'center' }}>
        {text}
      </Text>
      {onRetry ? (
        <Pressable
          accessibilityRole="button"
          onPress={onRetry}
          style={[
            styles.outline,
            { borderColor: colors.primary, borderRadius: radius.md, paddingHorizontal: spacing.md },
          ]}
        >
          <Text style={{ color: colors.primary, fontSize: fontSize.md }}>{t('events.retry')}</Text>
        </Pressable>
      ) : null}
    </View>
  );

  if (!ready || events.isPending) {
    return (
      <View style={[styles.center, { backgroundColor: colors.background }]}>
        <ActivityIndicator accessibilityLabel={t('events.loading')} color={colors.primary} />
      </View>
    );
  }

  if (events.isError && !events.data) {
    return (
      <View style={[styles.fill, { backgroundColor: colors.background }]}>
        {message(t('events.error'), () => void events.refetch())}
      </View>
    );
  }

  const items = events.data.pages.flatMap((page) => page.items);

  const renderItem = ({ item }: { item: EventSummary }) => {
    const title = item.title ?? t('events.untitled');
    const meta = [
      t('events.articleCount', { count: item.articleCount }),
      formatPublishedAt(item.lastSeenAt, i18n.language),
    ].join(' · ');
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${title}, ${meta}`}
        accessibilityHint={t('events.openHint')}
        onPress={() => router.push({ pathname: '/event/[id]', params: { id: item.id } })}
        style={{
          backgroundColor: colors.surface,
          borderRadius: radius.md,
          padding: spacing.md,
          gap: spacing.xs,
        }}
      >
        <Text style={{ color: colors.text, fontSize: fontSize.md, fontWeight: '600' }}>
          {title}
        </Text>
        <Text style={{ color: colors.textMuted, fontSize: fontSize.sm }}>{meta}</Text>
      </Pressable>
    );
  };

  return (
    <PageFlatList
      {...topBar.scrollProps}
      testID="events-list"
      style={{ backgroundColor: colors.background }}
      contentContainerStyle={[
        layout.page,
        { padding: spacing.md, paddingTop: topBar.height + spacing.md, gap: spacing.md },
        items.length === 0 && styles.fill,
      ]}
      data={items}
      keyExtractor={(item) => item.id}
      renderItem={renderItem}
      onEndReached={() => {
        if (events.hasNextPage && !events.isFetchingNextPage && !events.isFetchNextPageError) {
          void events.fetchNextPage();
        }
      }}
      onEndReachedThreshold={0.5}
      refreshing={refreshing}
      onRefresh={onRefresh}
      progressViewOffset={topBar.height}
      ListEmptyComponent={message(t('events.empty'))}
      ListFooterComponent={
        events.isFetchingNextPage ? (
          <ActivityIndicator accessibilityLabel={t('events.loading')} color={colors.primary} />
        ) : events.isFetchNextPageError ? (
          message(t('events.error'), () => void events.fetchNextPage())
        ) : undefined
      }
    />
  );
}

const styles = StyleSheet.create({
  fill: { flexGrow: 1 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  outline: { borderWidth: 1, paddingVertical: 8 },
});
