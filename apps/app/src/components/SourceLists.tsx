import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { FeedNameForm } from '@/components/FeedNameForm';
import {
  activeListId,
  createList,
  deleteList,
  renameList,
  sourceLists,
  switchList,
  type SavedList,
  type SourcePrefs,
} from '@/sources/prefs';
import { useTheme } from '@/theme/useTheme';

interface Props {
  prefs: SourcePrefs;
  /** False until the saved choice and the sources have loaded; the buttons wait for it. */
  enabled: boolean;
  /** Applies a change to the prefs (and saves it). */
  onChange: (change: (prefs: SourcePrefs) => SourcePrefs) => void;
}

/** The reader's named source lists: pick the one in use, add, rename or delete one. */
export function SourceLists({ prefs, enabled, onChange }: Props) {
  const { t } = useTranslation();
  const { colors, spacing, fontSize, radius } = useTheme();
  // The id of the list being renamed, or `new` while naming a new list.
  const [editing, setEditing] = useState<string>();
  const lists = sourceLists(prefs);
  const active = activeListId(prefs);
  const nameOf = (list: SavedList) => list.name ?? t('sourceLists.defaultName');

  const button = (label: string, a11y: string, onPress: () => void) => (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={a11y}
      accessibilityState={{ disabled: !enabled }}
      disabled={!enabled}
      onPress={onPress}
      style={[
        styles.button,
        { borderColor: colors.primary, paddingHorizontal: spacing.sm, borderRadius: radius.md },
        !enabled && styles.disabled,
      ]}
    >
      <Text style={{ color: colors.primary, fontSize: fontSize.sm }}>{label}</Text>
    </Pressable>
  );

  const row = (list: SavedList) => {
    const name = nameOf(list);
    if (editing === list.id) {
      return (
        <FeedNameForm
          key={list.id}
          initial={list.name ?? ''}
          label={t('sourceLists.nameLabel')}
          placeholder={t('sourceLists.namePlaceholder')}
          submitLabel={t('sourceLists.rename')}
          onCancel={() => setEditing(undefined)}
          onSubmit={(next) => {
            onChange((p) => renameList(p, list.id, next));
            setEditing(undefined);
          }}
        />
      );
    }
    const selected = list.id === active;
    return (
      <View key={list.id} style={[styles.row, { gap: spacing.sm }]}>
        <Pressable
          accessibilityRole="radio"
          accessibilityLabel={name}
          accessibilityState={{ checked: selected, disabled: !enabled }}
          disabled={!enabled}
          onPress={() => onChange((p) => switchList(p, list.id))}
          style={styles.name}
        >
          <Text
            style={{
              color: selected ? colors.primary : colors.text,
              fontSize: fontSize.md,
              fontWeight: selected ? '600' : 'normal',
            }}
          >
            {selected ? `● ${name}` : `○ ${name}`}
          </Text>
        </Pressable>
        {button(t('sourceLists.rename'), t('sourceLists.renameNamed', { name }), () =>
          setEditing(list.id),
        )}
        {lists.length > 1
          ? button(t('sourceLists.delete'), t('sourceLists.deleteNamed', { name }), () =>
              onChange((p) => deleteList(p, list.id)),
            )
          : null}
      </View>
    );
  };

  return (
    <View accessibilityRole="radiogroup" style={{ gap: spacing.sm }}>
      <Text accessibilityRole="header" style={{ color: colors.text, fontSize: fontSize.lg }}>
        {t('sourceLists.title')}
      </Text>
      {lists.map(row)}
      {editing === 'new' ? (
        <FeedNameForm
          label={t('sourceLists.nameLabel')}
          placeholder={t('sourceLists.namePlaceholder')}
          submitLabel={t('sourceLists.create')}
          onCancel={() => setEditing(undefined)}
          onSubmit={(name) => {
            onChange((p) => createList(p, name));
            setEditing(undefined);
          }}
        />
      ) : (
        <View style={styles.row}>
          {button(t('sourceLists.new'), t('sourceLists.new'), () => setEditing('new'))}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center' },
  name: { flexGrow: 1, paddingVertical: 4 },
  button: { borderWidth: 1, paddingVertical: 4 },
  disabled: { opacity: 0.5 },
});
