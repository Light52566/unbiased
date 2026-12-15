import { useEffect, useRef, useState, type Ref } from 'react';
import { useTranslation } from 'react-i18next';
import {
  AccessibilityInfo,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
  type HostInstance,
} from 'react-native';

import { FeedNameForm } from '@/components/FeedNameForm';
import {
  activeListId,
  createList,
  deleteList,
  listNameTaken,
  renameList,
  sourceLists,
  switchList,
  type SavedList,
  type SourcePrefs,
} from '@/sources/prefs';
import { useTheme } from '@/theme/useTheme';

/** The control that gets focus after the delete prompt opens or closes. */
type FocusTarget =
  | { control: 'cancel' | 'delete'; id: string }
  // The radio of whichever list is in use (after the prompt deleted a list).
  | { control: 'active' };

/** Moves keyboard focus (web) or screen-reader focus (iOS, Android) to `target`. */
function moveFocus(target: HostInstance | null) {
  if (!target) return;
  if (Platform.OS === 'web') target.focus();
  else AccessibilityInfo.sendAccessibilityEvent(target, 'focus');
}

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
  // The name refused because another list has it; shown until the form closes or succeeds.
  const [taken, setTaken] = useState<string>();
  // The id of the list waiting for the reader to confirm its deletion.
  const [confirming, setConfirming] = useState<string>();
  const [focus, setFocus] = useState<FocusTarget>();
  const focusRef = useRef<HostInstance>(null);
  useEffect(() => {
    if (focus) moveFocus(focusRef.current);
  }, [focus]);
  /** `focusRef` for the control `focus` points at, nothing for the others. */
  const refFor = (control: FocusTarget['control'], id?: string) =>
    focus?.control === control && (focus.control === 'active' || focus.id === id)
      ? focusRef
      : undefined;
  const lists = sourceLists(prefs);
  const active = activeListId(prefs);
  const defaultName = t('sourceLists.defaultName');
  const nameOf = (list: SavedList) => list.name ?? defaultName;

  const edit = (id: string | undefined) => {
    setEditing(id);
    setTaken(undefined);
    setConfirming(undefined);
  };

  /** Applies `change` unless another list (not `except`) already shows `name`. */
  const submit = (name: string, change: (p: SourcePrefs) => SourcePrefs, except?: string) => {
    if (listNameTaken(prefs, name, { except })) {
      setTaken(name.trim());
      return;
    }
    onChange(change);
    edit(undefined);
  };

  const takenMessage = taken ? (
    <Text accessibilityRole="alert" style={{ color: colors.text, fontSize: fontSize.sm }}>
      {t('sourceLists.nameTaken', { name: taken })}
    </Text>
  ) : null;

  const button = (label: string, a11y: string, onPress: () => void, ref?: Ref<HostInstance>) => (
    <Pressable
      ref={ref}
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
        <View key={list.id} style={{ gap: spacing.xs }}>
          <FeedNameForm
            initial={list.name ?? ''}
            label={t('sourceLists.nameLabel')}
            placeholder={t('sourceLists.namePlaceholder')}
            submitLabel={t('sourceLists.rename')}
            onCancel={() => edit(undefined)}
            onSubmit={(next) => submit(next, (p) => renameList(p, list.id, next), list.id)}
          />
          {takenMessage}
        </View>
      );
    }
    const selected = list.id === active;
    if (confirming === list.id) {
      return (
        <View key={list.id} style={[styles.row, { gap: spacing.sm }]}>
          <Text
            accessibilityRole="alert"
            style={[styles.name, { color: colors.text, fontSize: fontSize.md }]}
          >
            {t('sourceLists.confirmDelete', { name })}
          </Text>
          {button(t('sourceLists.delete'), t('sourceLists.confirmDeleteNamed', { name }), () => {
            setConfirming(undefined);
            setFocus({ control: 'active' });
            onChange((p) => deleteList(p, list.id));
          })}
          {button(
            t('sourceLists.cancel'),
            t('sourceLists.cancelDeleteNamed', { name }),
            () => {
              setConfirming(undefined);
              setFocus({ control: 'delete', id: list.id });
            },
            refFor('cancel', list.id),
          )}
        </View>
      );
    }
    return (
      <View key={list.id} style={[styles.row, { gap: spacing.sm }]}>
        <Pressable
          ref={selected ? refFor('active') : undefined}
          accessibilityRole="radio"
          accessibilityLabel={name}
          accessibilityState={{ checked: selected, disabled: !enabled }}
          aria-checked={selected}
          disabled={!enabled}
          onPress={() => {
            setConfirming(undefined);
            onChange((p) => switchList(p, list.id));
          }}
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
          edit(list.id),
        )}
        {lists.length > 1
          ? button(
              t('sourceLists.delete'),
              t('sourceLists.deleteNamed', { name }),
              () => {
                edit(undefined);
                setConfirming(list.id);
                setFocus({ control: 'cancel', id: list.id });
              },
              refFor('delete', list.id),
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
        <View style={{ gap: spacing.xs }}>
          <FeedNameForm
            label={t('sourceLists.nameLabel')}
            placeholder={t('sourceLists.namePlaceholder')}
            submitLabel={t('sourceLists.create')}
            onCancel={() => edit(undefined)}
            onSubmit={(name) => submit(name, (p) => createList(p, name))}
          />
          {takenMessage}
        </View>
      ) : (
        <View style={styles.row}>
          {button(t('sourceLists.new'), t('sourceLists.new'), () => edit('new'))}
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
