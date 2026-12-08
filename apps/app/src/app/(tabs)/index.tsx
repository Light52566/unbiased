import type { Article } from '@unbiased/shared';
import { StoryCard } from '@unbiased/ui';
import { router } from 'expo-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ActivityIndicator, FlatList, Pressable, StyleSheet, Text, View } from 'react-native';

import { demoMode } from '@/api/client';
import { useFeed } from '@/feed/useFeed';
import { feedFilterFor } from '@/sources/prefs';
import { useSourcePrefs } from '@/sources/useSourcePrefs';
import { useTheme } from '@/theme/useTheme';

export default function FeedScreen() {
  const { t, i18n } = useTranslation();
  const theme = useTheme();
  const { colors, spacing, fontSize } = theme;
  const sourcePrefs = useSourcePrefs();
  const filter = feedFilterFor(sourcePrefs.prefs);
  const feed = useFeed(filter ?? {}, { enabled: sourcePrefs.loaded && filter !== null });
  const [refreshing, setRefreshing] = useState(false);

  const onRefresh = async () => {
    setRefreshing(true);
    try {
      await feed.refetch();
    } finally {
      setRefreshing(false);
    }
  };

  const message = (text: string, onPress?: () => void, label: string = t('feed.retry')) => (
    <View style={[styles.center, { padding: spacing.lg, gap: spacing.md }]}>
      <Text style={{ color: colors.textMuted, fontSize: fontSize.md, textAlign: 'center' }}>
        {text}
      </Text>
      {onPress ? (
        <Pressable
          accessibilityRole="button"
          onPress={onPress}
          style={[styles.button, { borderColor: colors.primary, paddingHorizontal: spacing.md }]}
        >
          <Text style={{ color: colors.primary, fontSize: fontSize.md }}>{label}</Text>
        </Pressable>
      ) : null}
    </View>
  );

  if (sourcePrefs.loaded && filter === null) {
    return (
      <View style={[styles.fill, { backgroundColor: colors.background }]}>
        {message(t('feed.noSources'), () => router.push('/sources'), t('feed.chooseSources'))}
      </View>
    );
  }

  if (feed.isPending) {
    return (
      <View style={[styles.center, { backgroundColor: colors.background }]}>
        <ActivityIndicator accessibilityLabel={t('feed.loading')} color={colors.primary} />
      </View>
    );
  }

  if (feed.isError && !feed.data) {
    return (
      <View style={[styles.fill, { backgroundColor: colors.background }]}>
        {message(t('feed.error'), () => void feed.refetch())}
      </View>
    );
  }

  const articles = feed.data.pages.flatMap((page) => page.items);

  const footer = feed.isFetchingNextPage ? (
    <ActivityIndicator
      accessibilityLabel={t('feed.loading')}
      color={colors.primary}
      style={{ padding: spacing.md }}
    />
  ) : feed.isFetchNextPageError ? (
    message(t('feed.error'), () => void feed.fetchNextPage())
  ) : undefined;

  const renderItem = ({ item }: { item: Article }) => (
    <StoryCard
      article={item}
      locale={i18n.language}
      colors={colors}
      accessibilityHint={t('feed.openHint')}
      onPress={() => router.push({ pathname: '/story/[id]', params: { id: item.id } })}
    />
  );

  return (
    <FlatList
      testID="feed-list"
      style={{ backgroundColor: colors.background }}
      contentContainerStyle={[
        { padding: spacing.md, gap: spacing.md },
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
      ListHeaderComponent={
        demoMode ? (
          <Text
            accessibilityRole="text"
            style={[
              styles.banner,
              {
                color: colors.text,
                borderColor: colors.primary,
                fontSize: fontSize.sm,
                padding: spacing.sm,
              },
            ]}
          >
            {t('feed.demoBanner')}
          </Text>
        ) : undefined
      }
      ListEmptyComponent={message(t('feed.empty'))}
      ListFooterComponent={footer}
    />
  );
}

const styles = StyleSheet.create({
  fill: { flexGrow: 1 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  button: { borderWidth: 1, borderRadius: 8, paddingVertical: 8 },
  banner: { borderWidth: 1, borderRadius: 8 },
});
