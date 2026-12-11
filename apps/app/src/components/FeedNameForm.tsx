import { SAVED_FEED_NAME_MAX } from '@unbiased/shared';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';

import { useTheme } from '@/theme/useTheme';

interface Props {
  /** The name the field starts with (the current one when renaming). */
  initial?: string;
  /** Label of the confirm button. */
  submitLabel: string;
  /** Label and placeholder of the field; a saved feed's name by default. */
  label?: string;
  placeholder?: string;
  onSubmit: (name: string) => void;
  onCancel: () => void;
}

/** A name field with confirm and cancel, for saving or renaming a feed or source list. */
export function FeedNameForm({
  initial = '',
  submitLabel,
  label,
  placeholder,
  onSubmit,
  onCancel,
}: Props) {
  const { t } = useTranslation();
  const { colors, spacing, fontSize, radius } = useTheme();
  const [name, setName] = useState(initial);
  const blank = name.trim() === '';
  const button = (label: string, onPress: () => void, disabled = false) => (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={[
        styles.button,
        { borderColor: colors.primary, paddingHorizontal: spacing.md, borderRadius: radius.md },
        disabled && styles.disabled,
      ]}
    >
      <Text style={{ color: colors.primary, fontSize: fontSize.md }}>{label}</Text>
    </Pressable>
  );
  return (
    <View style={[styles.row, { gap: spacing.sm }]}>
      <TextInput
        accessibilityLabel={label ?? t('savedFeeds.nameLabel')}
        placeholder={placeholder ?? t('savedFeeds.namePlaceholder')}
        placeholderTextColor={colors.textMuted}
        value={name}
        onChangeText={setName}
        maxLength={SAVED_FEED_NAME_MAX}
        autoFocus
        onSubmitEditing={() => (blank ? undefined : onSubmit(name))}
        style={[
          styles.input,
          {
            color: colors.text,
            borderColor: colors.border,
            backgroundColor: colors.surface,
            paddingHorizontal: spacing.sm,
            borderRadius: radius.md,
            fontSize: fontSize.md,
          },
        ]}
      />
      {button(submitLabel, () => onSubmit(name), blank)}
      {button(t('savedFeeds.cancel'), onCancel)}
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center' },
  input: { flexGrow: 1, minWidth: 160, borderWidth: 1, paddingVertical: 8 },
  button: { borderWidth: 1, paddingVertical: 8 },
  disabled: { opacity: 0.5 },
});
