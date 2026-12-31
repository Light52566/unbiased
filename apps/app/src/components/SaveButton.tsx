import { toggleA11y } from '@unbiased/ui';
import { useTranslation } from 'react-i18next';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { listName, SaveToLists } from '@/components/SaveToLists';
import { DEFAULT_LIST_ID, isSaved, toggleSaved, type SavedArticle } from '@/lists/model';
import { updateLists, useLists } from '@/lists/useLists';
import { useTheme } from '@/theme/useTheme';

export { listName };

interface Props {
  article: SavedArticle;
  /**
   * Show one toggle per list (story screen) instead of the compact feed-card button: a Save
   * toggle with one list, or a button that opens a list picker with several.
   */
  allLists?: boolean;
}

/** Save or unsave a story. Works offline; the change syncs when the API can take it. */
export function SaveButton({ article, allLists = false }: Props) {
  const { t } = useTranslation();
  const { colors, spacing, fontSize, radius } = useTheme();
  const { loaded, state } = useLists();
  if (!loaded) return null;
  if (!allLists && state.lists.length > 1) {
    return <SaveToLists article={article} lists={state.lists} />;
  }
  const lists = allLists ? state.lists : state.lists.filter((l) => l.id === DEFAULT_LIST_ID);
  // With only the default list, its name ("Saved") would read as a state; say Save / Saved ✓.
  const onlyDefault = lists.length === 1 && lists[0]?.id === DEFAULT_LIST_ID;
  return (
    <View style={[styles.row, { gap: spacing.sm }]}>
      {lists.map((list) => {
        const saved = isSaved(list, article.id);
        const name = listName(list, t);
        const label = onlyDefault
          ? t(saved ? 'lists.saved' : 'lists.save')
          : saved
            ? `✓ ${name}`
            : t('lists.saveTo', { name });
        return (
          <Pressable
            key={list.id}
            {...toggleA11y('checkbox', saved)}
            accessibilityLabel={t('lists.saveTo', { name })}
            onPress={() => updateLists((s) => toggleSaved(s, list.id, article))}
            style={[
              styles.pill,
              {
                borderColor: colors.primary,
                backgroundColor: saved ? colors.primary : colors.surface,
                borderRadius: radius.lg,
                paddingHorizontal: spacing.sm,
              },
            ]}
          >
            <Text
              style={{ color: saved ? colors.background : colors.primary, fontSize: fontSize.sm }}
            >
              {label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center' },
  pill: { borderWidth: 1, paddingVertical: 4 },
});
