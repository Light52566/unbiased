import type { FeedOrder, Filter } from '@unbiased/shared';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { FeedNameForm } from '@/components/FeedNameForm';
import { makeSavedFeed } from '@/savedFeeds/feeds';
import { updateSavedFeeds } from '@/savedFeeds/useSavedFeeds';
import { useTheme } from '@/theme/useTheme';

interface Props {
  /** The filter the feed is requesting, source choice included. */
  filter: Filter;
  order: FeedOrder;
}

/** "Save this feed": names the current filter, sort and balance target and keeps them on the device. */
export function SaveFeed({ filter, order }: Props) {
  const { t } = useTranslation();
  const { colors, spacing, fontSize, radius } = useTheme();
  const [naming, setNaming] = useState(false);
  const [savedAs, setSavedAs] = useState<string>();

  if (naming) {
    return (
      <FeedNameForm
        submitLabel={t('savedFeeds.save')}
        onCancel={() => setNaming(false)}
        onSubmit={(name) => {
          const feed = makeSavedFeed(name, filter, order);
          if (!feed) return;
          updateSavedFeeds((feeds) => [...feeds, feed]);
          setSavedAs(feed.name);
          setNaming(false);
        }}
      />
    );
  }
  return (
    <View style={[styles.row, { gap: spacing.sm }]}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t('savedFeeds.saveCurrent')}
        onPress={() => {
          setSavedAs(undefined);
          setNaming(true);
        }}
        style={[
          styles.pill,
          {
            borderColor: colors.primary,
            backgroundColor: colors.surface,
            borderRadius: radius.lg,
            paddingHorizontal: spacing.sm,
          },
        ]}
      >
        <Text style={{ color: colors.primary, fontSize: fontSize.sm }}>
          {t('savedFeeds.saveCurrent')}
        </Text>
      </Pressable>
      {savedAs ? (
        <Text
          accessibilityLiveRegion="polite"
          style={{ color: colors.textMuted, fontSize: fontSize.sm }}
        >
          {t('savedFeeds.savedAs', { name: savedAs })}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center' },
  pill: { borderWidth: 1, paddingVertical: 4 },
});
