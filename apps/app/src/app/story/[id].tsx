import { formatPublishedAt } from '@unbiased/ui';
import { Link, Stack, useLocalSearchParams } from 'expo-router';
import type { GenerateMetadataFunction } from 'expo-router/server';
import { useTranslation } from 'react-i18next';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';

import { useDocumentTitle } from '@/a11y/useDocumentTitle';
import { authClient } from '@/auth/client';
import { HomeBackButton } from '@/components/HomeBack';
import { PageScrollView } from '@/components/PageScroll';
import { PlansLink } from '@/components/PlansLink';
import { SaveButton } from '@/components/SaveButton';
import { StoryScores } from '@/components/StoryScores';
import { isWebUrl, openStory } from '@/feed/openStory';
import { toSavedArticle } from '@/lists/model';
import { genericMetadata, loadStoryMetadata, storyMetadataCache } from '@/story/metadata';
import { firstParam, isStoryId } from '@/story/params';
import { isNotFound, isPlanRequired, useArticle } from '@/story/useArticle';
import { layout } from '@/theme/layout';
import { useTheme } from '@/theme/useTheme';

/**
 * Link previews: the web server renders the `og:`/`twitter:` tags on each request,
 * because crawlers do not run JavaScript. `API_INTERNAL_URL` is only read on the server.
 * An id that is not a UUID gets the generic tags without touching the API or the cache,
 * so requests for random ids cannot evict real entries.
 */
export const generateMetadata: GenerateMetadataFunction = async (_request, params) => {
  const id = firstParam(params.id);
  if (!isStoryId(id)) return genericMetadata;
  return loadStoryMetadata(id, {
    apiUrl: process.env.API_INTERNAL_URL,
    cache: storyMetadataCache,
  });
};

export default function StoryScreen() {
  const params = useLocalSearchParams<{ id?: string | string[] }>();
  const id = firstParam(params.id);
  const { t, i18n } = useTranslation();
  const { colors, spacing, fontSize, radius } = useTheme();
  const article = useArticle(id);
  const notFound = id === undefined || (article.isError && isNotFound(article.error));
  const locked = article.isError && isPlanRequired(article.error);
  const signedIn = !!authClient.useSession().data;
  const unavailable = notFound
    ? t('story.unavailableTitle')
    : locked
      ? t('story.lockedTitle')
      : undefined;
  // Matches the server-rendered title, and keeps it right after in-app navigation.
  useDocumentTitle(article.data?.title ?? unavailable);

  // The root layout adds the "‹ Feed" header control when there is no history.
  const header = (
    <Stack.Screen options={{ title: article.data?.source.name ?? unavailable ?? '' }} />
  );

  // No usable id: the query is skipped, so show not-found rather than a spinner.
  if (id === undefined || article.isError) {
    return (
      <View
        style={[
          styles.center,
          { backgroundColor: colors.background, padding: spacing.lg, gap: spacing.md },
        ]}
      >
        {header}
        {unavailable ? (
          <Text
            accessibilityRole="header"
            style={{ color: colors.text, fontSize: fontSize.lg, fontWeight: '700' }}
          >
            {unavailable}
          </Text>
        ) : null}
        <Text style={{ color: colors.textMuted, fontSize: fontSize.md, textAlign: 'center' }}>
          {notFound ? t('story.notFound') : locked ? t('story.locked') : t('story.error')}
        </Text>
        {locked && !signedIn ? (
          <Link
            href="/sign-in"
            accessibilityRole="link"
            style={{ color: colors.primary, fontSize: fontSize.md }}
          >
            {t('auth.signIn')}
          </Link>
        ) : null}
        {locked ? <PlansLink /> : null}
        {notFound || locked ? (
          <HomeBackButton tab="feed" inline />
        ) : (
          <Pressable
            accessibilityRole="button"
            onPress={() => void article.refetch()}
            style={[
              styles.outline,
              {
                borderColor: colors.primary,
                borderRadius: radius.md,
                paddingHorizontal: spacing.md,
              },
            ]}
          >
            <Text style={{ color: colors.primary, fontSize: fontSize.md }}>{t('story.retry')}</Text>
          </Pressable>
        )}
      </View>
    );
  }

  if (article.isPending) {
    return (
      <View style={[styles.center, { backgroundColor: colors.background }]}>
        {header}
        <ActivityIndicator accessibilityLabel={t('story.loading')} color={colors.primary} />
      </View>
    );
  }

  const story = article.data;
  const canOpen = isWebUrl(story.url);

  return (
    <PageScrollView
      contentInsetAdjustmentBehavior="automatic"
      style={{ backgroundColor: colors.background }}
      contentContainerStyle={[layout.page, { padding: spacing.lg, gap: spacing.md }]}
    >
      {header}
      <Text
        accessibilityRole="header"
        style={{ color: colors.text, fontSize: fontSize.xl, fontWeight: '700' }}
      >
        {story.title}
      </Text>
      <Text style={{ color: colors.textMuted, fontSize: fontSize.sm }}>
        {[story.source.name, formatPublishedAt(story.publishedAt, i18n.language)].join(' · ')}
      </Text>
      {story.summary ? (
        <Text style={{ color: colors.text, fontSize: fontSize.md, lineHeight: 24 }}>
          {story.summary}
        </Text>
      ) : null}
      {canOpen ? (
        <Pressable
          accessibilityRole="link"
          accessibilityHint={t('story.readHint')}
          onPress={() => openStory(story.url)}
          style={[
            styles.button,
            { backgroundColor: colors.primary, borderRadius: radius.md, padding: spacing.md },
          ]}
        >
          <Text style={{ color: colors.background, fontSize: fontSize.md, fontWeight: '600' }}>
            {t('story.readOn', { source: story.source.name })}
          </Text>
        </Pressable>
      ) : null}
      <SaveButton article={toSavedArticle(story)} allLists />
      <StoryScores scores={story.scores} unscoredTopic={story.unscoredTopic} />
    </PageScrollView>
  );
}

const styles = StyleSheet.create({
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  outline: { borderWidth: 1, paddingVertical: 8 },
  button: { alignItems: 'center' },
});
