import type { SavedFeed } from '@unbiased/shared';
import { router } from 'expo-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';

import { useDocumentTitle } from '@/a11y/useDocumentTitle';
import { AxisBalanceEditor } from '@/components/AxisBalanceEditor';
import { FeedNameForm } from '@/components/FeedNameForm';
import { PageFlatList } from '@/components/PageScroll';
import { SavedLists } from '@/components/SavedLists';
import { useTopBar } from '@/components/TopBar';
import {
  followsSourceChoice,
  removeSavedFeed,
  renameSavedFeed,
  savedFeedParams,
  setSavedFeedAxisBalance,
} from '@/savedFeeds/feeds';
import { updateSavedFeeds, useSavedFeeds } from '@/savedFeeds/useSavedFeeds';
import { layout } from '@/theme/layout';
import { useTheme } from '@/theme/useTheme';

/** The reader's lists of saved stories, then their saved feeds (open, rename, delete). */
export default function SavedScreen() {
  const { t } = useTranslation();
  useDocumentTitle(t('tabs.saved'));
  const { colors, spacing, fontSize, radius } = useTheme();
  const topBar = useTopBar();
  const { loaded, feeds } = useSavedFeeds();
  const [renaming, setRenaming] = useState<string>();
  // The feed whose per-axis balance targets are open for editing.
  const [balancing, setBalancing] = useState<string>();

  const button = (label: string, a11y: string, onPress: () => void) => (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={a11y}
      onPress={onPress}
      style={[
        styles.button,
        { borderColor: colors.primary, paddingHorizontal: spacing.sm, borderRadius: radius.md },
      ]}
    >
      <Text style={{ color: colors.primary, fontSize: fontSize.sm }}>{label}</Text>
    </Pressable>
  );

  const renderItem = ({ item }: { item: SavedFeed }) => (
    <View
      style={[
        styles.card,
        {
          borderColor: colors.border,
          backgroundColor: colors.surface,
          borderRadius: radius.md,
          padding: spacing.md,
          gap: spacing.sm,
        },
      ]}
    >
      {renaming === item.id ? (
        <FeedNameForm
          initial={item.name}
          submitLabel={t('savedFeeds.rename')}
          onCancel={() => setRenaming(undefined)}
          onSubmit={(name) => {
            updateSavedFeeds((list) => renameSavedFeed(list, item.id, name));
            setRenaming(undefined);
          }}
        />
      ) : (
        <>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('savedFeeds.open', { name: item.name })}
            accessibilityHint={t('savedFeeds.openHint')}
            onPress={() => router.navigate({ pathname: '/', params: savedFeedParams(item) })}
          >
            <Text style={{ color: colors.text, fontSize: fontSize.md, fontWeight: '600' }}>
              {item.name}
            </Text>
            <Text style={{ color: colors.textMuted, fontSize: fontSize.sm }}>
              {item.sort === 'balanced' ? t('filters.balanced') : t('filters.newest')}
            </Text>
            {followsSourceChoice(item) ? (
              <Text style={{ color: colors.textMuted, fontSize: fontSize.sm }}>
                {t('savedFeeds.followsSourceChoice')}
              </Text>
            ) : null}
          </Pressable>
          <View style={[styles.row, { gap: spacing.sm }]}>
            {button(t('savedFeeds.rename'), t('savedFeeds.renameNamed', { name: item.name }), () =>
              setRenaming(item.id),
            )}
            {item.sort === 'balanced'
              ? button(
                  t(balancing === item.id ? 'savedFeeds.balanceDone' : 'savedFeeds.editBalance'),
                  t(
                    balancing === item.id
                      ? 'savedFeeds.balanceDoneNamed'
                      : 'savedFeeds.editBalanceNamed',
                    { name: item.name },
                  ),
                  () => setBalancing(balancing === item.id ? undefined : item.id),
                )
              : null}
            {button(t('savedFeeds.delete'), t('savedFeeds.deleteNamed', { name: item.name }), () =>
              updateSavedFeeds((list) => removeSavedFeed(list, item.id)),
            )}
          </View>
          {balancing === item.id && item.sort === 'balanced' ? (
            <AxisBalanceEditor
              value={item.axisBalance}
              onChange={(axis, weights) =>
                updateSavedFeeds((list) => setSavedFeedAxisBalance(list, item.id, axis, weights))
              }
            />
          ) : null}
        </>
      )}
    </View>
  );

  if (!loaded) {
    return (
      <View style={[styles.center, { backgroundColor: colors.background }]}>
        <ActivityIndicator accessibilityLabel={t('savedFeeds.loading')} color={colors.primary} />
      </View>
    );
  }

  return (
    <PageFlatList
      {...topBar.scrollProps}
      testID="saved-feeds"
      style={{ backgroundColor: colors.background }}
      contentContainerStyle={[
        layout.page,
        { padding: spacing.md, paddingTop: topBar.height + spacing.md, gap: spacing.md },
      ]}
      data={feeds}
      keyExtractor={(feed) => feed.id}
      renderItem={renderItem}
      ListHeaderComponent={
        <>
          <SavedLists />
          <Text accessibilityRole="header" style={{ color: colors.text, fontSize: fontSize.lg }}>
            {t('savedFeeds.title')}
          </Text>
        </>
      }
      ListEmptyComponent={
        <Text style={{ color: colors.textMuted, fontSize: fontSize.md }}>
          {t('savedFeeds.empty')}
        </Text>
      }
    />
  );
}

const styles = StyleSheet.create({
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  card: { borderWidth: 1 },
  row: { flexDirection: 'row', flexWrap: 'wrap' },
  button: { borderWidth: 1, paddingVertical: 4 },
});
