import { LIST_NOTE_MAX } from '@unbiased/shared';
import { router } from 'expo-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';

import { FeedNameForm } from '@/components/FeedNameForm';
import { listName } from '@/components/SaveButton';
import {
  createList,
  DEFAULT_LIST_ID,
  deleteList,
  renameList,
  setNote,
  toggleSaved,
  type LocalList,
} from '@/lists/model';
import { updateLists, useLists } from '@/lists/useLists';
import { useTheme } from '@/theme/useTheme';

/** The Saved tab's lists: create and rename lists, open, annotate or remove saved stories. */
export function SavedLists() {
  const { t } = useTranslation();
  const { colors, spacing, fontSize, radius } = useTheme();
  const { loaded, state } = useLists();
  const [creating, setCreating] = useState(false);
  const [renaming, setRenaming] = useState<string>();
  // The id of the list waiting for the reader to confirm its deletion.
  const [confirming, setConfirming] = useState<string>();
  // `${listId}/${articleId}` of the note being edited, and its draft text.
  const [editing, setEditing] = useState<string>();
  const [draft, setDraft] = useState('');
  if (!loaded) return null;

  const muted = { color: colors.textMuted, fontSize: fontSize.sm };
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
  const nameForm = (submitLabel: string, onSubmit: (name: string) => void, initial?: string) => (
    <FeedNameForm
      initial={initial}
      submitLabel={submitLabel}
      label={t('lists.nameLabel')}
      placeholder={t('lists.namePlaceholder')}
      onCancel={() => (setCreating(false), setRenaming(undefined))}
      onSubmit={(name) => {
        onSubmit(name);
        setCreating(false);
        setRenaming(undefined);
      }}
    />
  );

  const renderList = (list: LocalList) => {
    const name = listName(list, t);
    return (
      <View
        key={list.id}
        testID={`list-${list.id}`}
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
        {renaming === list.id ? (
          nameForm(
            t('lists.rename'),
            (next) => updateLists((s) => renameList(s, list.id, next)),
            name,
          )
        ) : confirming === list.id ? (
          <View style={[styles.row, { gap: spacing.sm }]}>
            <Text accessibilityRole="alert" style={{ color: colors.text, fontSize: fontSize.md }}>
              {t('lists.confirmDelete', { name })}
            </Text>
            {button(t('lists.delete'), t('lists.confirmDeleteNamed', { name }), () => {
              setConfirming(undefined);
              updateLists((s) => deleteList(s, list.id));
            })}
            {button(t('savedFeeds.cancel'), t('lists.cancelDeleteNamed', { name }), () =>
              setConfirming(undefined),
            )}
          </View>
        ) : (
          <View style={[styles.row, { gap: spacing.sm }]}>
            <Text style={{ color: colors.text, fontSize: fontSize.md, fontWeight: '600' }}>
              {name}
            </Text>
            <Text style={muted}>{t('lists.count', { count: list.items.length })}</Text>
            {button(t('lists.rename'), t('lists.renameNamed', { name }), () =>
              setRenaming(list.id),
            )}
            {list.id === DEFAULT_LIST_ID
              ? null
              : button(t('lists.delete'), t('lists.deleteNamed', { name }), () =>
                  setConfirming(list.id),
                )}
          </View>
        )}
        {list.items.length === 0 ? <Text style={muted}>{t('lists.empty')}</Text> : null}
        {list.items.map(({ article, note }) => {
          const key = `${list.id}/${article.id}`;
          return (
            <View key={key} style={{ gap: spacing.xs }}>
              <Pressable
                accessibilityRole="link"
                accessibilityHint={t('feed.openHint')}
                onPress={() => router.push({ pathname: '/story/[id]', params: { id: article.id } })}
              >
                <Text style={{ color: colors.text, fontSize: fontSize.md }}>{article.title}</Text>
                <Text style={muted}>{article.sourceName}</Text>
              </Pressable>
              {editing === key ? (
                <View style={[styles.row, { gap: spacing.sm }]}>
                  <TextInput
                    accessibilityLabel={t('lists.noteLabel', { title: article.title })}
                    placeholder={t('lists.notePlaceholder')}
                    placeholderTextColor={colors.textMuted}
                    value={draft}
                    onChangeText={setDraft}
                    maxLength={LIST_NOTE_MAX}
                    multiline
                    autoFocus
                    style={[
                      styles.input,
                      {
                        color: colors.text,
                        borderColor: colors.border,
                        borderRadius: radius.md,
                        paddingHorizontal: spacing.sm,
                        fontSize: fontSize.md,
                      },
                    ]}
                  />
                  {button(t('lists.saveNote'), t('lists.saveNote'), () => {
                    updateLists((s) => setNote(s, list.id, article.id, draft));
                    setEditing(undefined);
                  })}
                  {button(t('savedFeeds.cancel'), t('savedFeeds.cancel'), () =>
                    setEditing(undefined),
                  )}
                </View>
              ) : (
                <>
                  {note ? (
                    <Text style={{ color: colors.text, fontSize: fontSize.sm }}>{note}</Text>
                  ) : null}
                  <View style={[styles.row, { gap: spacing.sm }]}>
                    {button(
                      t(note ? 'lists.editNote' : 'lists.addNote'),
                      t(note ? 'lists.editNoteFor' : 'lists.addNoteFor', { title: article.title }),
                      () => {
                        setDraft(note ?? '');
                        setEditing(key);
                      },
                    )}
                    {button(
                      t('lists.remove'),
                      t('lists.removeFrom', { title: article.title, name }),
                      () => updateLists((s) => toggleSaved(s, list.id, article)),
                    )}
                  </View>
                </>
              )}
            </View>
          );
        })}
      </View>
    );
  };

  return (
    <View style={{ gap: spacing.md, marginBottom: spacing.lg }}>
      <Text accessibilityRole="header" style={{ color: colors.text, fontSize: fontSize.lg }}>
        {t('lists.title')}
      </Text>
      {state.lists.map(renderList)}
      {creating ? (
        nameForm(t('lists.create'), (name) => updateLists((s) => createList(s, name)))
      ) : (
        <View style={styles.row}>
          {button(t('lists.new'), t('lists.new'), () => setCreating(true))}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  card: { borderWidth: 1 },
  row: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center' },
  button: { borderWidth: 1, paddingVertical: 4 },
  input: { flexGrow: 1, minWidth: 160, borderWidth: 1, paddingVertical: 8 },
});
