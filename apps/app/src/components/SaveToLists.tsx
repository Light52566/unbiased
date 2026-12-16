import type { TFunction } from 'i18next';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Modal, Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { useDialogFocus } from '@/a11y/useDialogFocus';
import { randomId } from '@/api/clientId';
import { FeedNameForm } from '@/components/FeedNameForm';
import {
  createList,
  DEFAULT_LIST_ID,
  isSaved,
  toggleSaved,
  type LocalList,
  type SavedArticle,
} from '@/lists/model';
import { updateLists } from '@/lists/useLists';
import { useTheme } from '@/theme/useTheme';

/** A list's name as shown: the default list is named in the reader's language until renamed. */
export const listName = (list: LocalList, t: TFunction) => list.name ?? t('lists.defaultName');

/** Where a story is saved, as the feed card's button says it: "Save", "Saved ✓", "In 2 lists". */
export function savedLabel(lists: readonly LocalList[], articleId: string, t: TFunction): string {
  const holding = lists.filter((l) => isSaved(l, articleId));
  const [only] = holding;
  if (!only) return t('lists.save');
  if (holding.length > 1) return t('lists.inLists', { count: holding.length });
  return only.id === DEFAULT_LIST_ID && only.name === null
    ? t('lists.saved')
    : t('lists.inList', { name: listName(only, t) });
}

interface Props {
  article: SavedArticle;
  lists: readonly LocalList[];
}

/**
 * A feed card's Save button for a reader with several lists: it says where the story is and
 * opens a pop-up with one toggle per list, plus New list. Edits go through the same offline
 * outbox as the story screen's toggles.
 */
export function SaveToLists({ article, lists }: Props) {
  const { t } = useTranslation();
  const { colors, spacing, fontSize, radius } = useTheme();
  const [open, setOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const web = Platform.OS === 'web';
  const anySaved = lists.some((l) => isSaved(l, article.id));
  const label = savedLabel(lists, article.id, t);
  const close = () => (setOpen(false), setCreating(false));
  const { dialogRef, openerRef } = useDialogFocus(open);

  const pill = (text: string, active: boolean) => (
    <Text style={{ color: active ? colors.background : colors.primary, fontSize: fontSize.sm }}>
      {text}
    </Text>
  );
  const pillStyle = (active: boolean) => [
    styles.pill,
    {
      borderColor: colors.primary,
      backgroundColor: active ? colors.primary : colors.surface,
      borderRadius: radius.lg,
      paddingHorizontal: spacing.sm,
    },
  ];

  return (
    <View>
      <Pressable
        ref={openerRef}
        accessibilityRole="button"
        accessibilityLabel={t('lists.chooseLists', { status: label })}
        aria-haspopup="dialog"
        onPress={() => setOpen(true)}
        style={pillStyle(anySaved)}
      >
        {pill(label, anySaved)}
      </Pressable>
      <Modal visible={open} transparent animationType="fade" onRequestClose={close}>
        <View style={[styles.backdrop, { padding: spacing.md }]}>
          {/* Behind the dialog, not around it, so taps inside never reach it. */}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('lists.closePicker')}
            onPress={close}
            style={StyleSheet.absoluteFill}
          />
          <View
            ref={dialogRef}
            testID="save-to-lists"
            accessibilityViewIsModal
            aria-modal
            role="dialog"
            aria-label={t('lists.pickerTitle')}
            style={[
              styles.dialog,
              web && styles.dialogWeb,
              {
                backgroundColor: colors.background,
                padding: spacing.md,
                gap: spacing.md,
                borderRadius: radius.lg,
              },
            ]}
          >
            <Text
              accessibilityRole="header"
              style={{ color: colors.text, fontSize: fontSize.lg, fontWeight: '600' }}
            >
              {t('lists.pickerTitle')}
            </Text>
            <ScrollView contentContainerStyle={{ gap: spacing.sm }}>
              {lists.map((list) => {
                const saved = isSaved(list, article.id);
                const name = listName(list, t);
                return (
                  <Pressable
                    key={list.id}
                    accessibilityRole="checkbox"
                    accessibilityState={{ checked: saved }}
                    // React Native Web ignores accessibilityState; it needs aria-checked.
                    aria-checked={saved}
                    accessibilityLabel={t('lists.saveTo', { name })}
                    onPress={() => updateLists((s) => toggleSaved(s, list.id, article))}
                    style={[styles.row, { gap: spacing.sm, paddingVertical: spacing.xs }]}
                  >
                    <Text style={{ color: colors.primary, fontSize: fontSize.md, width: 20 }}>
                      {saved ? '☑' : '☐'}
                    </Text>
                    <Text style={{ color: colors.text, fontSize: fontSize.md }}>{name}</Text>
                  </Pressable>
                );
              })}
            </ScrollView>
            {creating ? (
              <FeedNameForm
                submitLabel={t('lists.create')}
                label={t('lists.nameLabel')}
                placeholder={t('lists.namePlaceholder')}
                onCancel={() => setCreating(false)}
                onSubmit={(name) => {
                  // The reader made the list for this story, so it goes straight in.
                  const id = randomId();
                  updateLists((s) => toggleSaved(createList(s, name, id), id, article));
                  setCreating(false);
                }}
              />
            ) : (
              <View style={[styles.row, { gap: spacing.sm, justifyContent: 'space-between' }]}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t('lists.new')}
                  onPress={() => setCreating(true)}
                  style={pillStyle(false)}
                >
                  {pill(t('lists.new'), false)}
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t('lists.done')}
                  onPress={close}
                  style={pillStyle(true)}
                >
                  {pill(t('lists.done'), true)}
                </Pressable>
              </View>
            )}
          </View>
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.4)',
    justifyContent: 'center',
    alignItems: 'center',
  },
  dialog: { width: '100%', maxHeight: '80%' },
  dialogWeb: { maxWidth: 420 },
  row: { flexDirection: 'row', alignItems: 'center' },
  pill: { borderWidth: 1, paddingVertical: 4, alignSelf: 'flex-start' },
});
