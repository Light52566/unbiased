import { toggleA11y } from '@unbiased/ui';
import { Pressable, Text, View } from 'react-native';

import { useTheme } from '@/theme/useTheme';

export function Card({ title, children }: { title: string; children: React.ReactNode }) {
  const { colors, spacing, fontSize, radius } = useTheme();
  return (
    <View
      style={{
        gap: spacing.sm,
        padding: spacing.md,
        borderRadius: radius.md,
        borderWidth: 1,
        borderColor: colors.border,
      }}
    >
      <Text accessibilityRole="header" style={{ color: colors.text, fontSize: fontSize.lg }}>
        {title}
      </Text>
      {children}
    </View>
  );
}

export function Chip({
  label,
  selected,
  onPress,
}: {
  label: string;
  selected: boolean;
  onPress: () => void;
}) {
  const { colors, spacing, fontSize, radius } = useTheme();
  return (
    <Pressable
      {...toggleA11y('radio', selected)}
      onPress={onPress}
      style={{
        paddingVertical: spacing.xs,
        paddingHorizontal: spacing.sm,
        borderRadius: radius.lg,
        borderWidth: 1,
        borderColor: selected ? colors.primary : colors.border,
        backgroundColor: colors.surface,
      }}
    >
      <Text style={{ color: selected ? colors.primary : colors.text, fontSize: fontSize.sm }}>
        {label}
      </Text>
    </Pressable>
  );
}

export function Button({
  label,
  onPress,
  disabled,
}: {
  label: string;
  onPress: () => void;
  disabled?: boolean;
}) {
  const { colors, spacing, fontSize, radius } = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled: !!disabled }}
      disabled={disabled}
      onPress={onPress}
      style={{
        paddingVertical: spacing.sm,
        paddingHorizontal: spacing.md,
        borderRadius: radius.md,
        borderWidth: 1,
        borderColor: colors.primary,
        opacity: disabled ? 0.5 : 1,
      }}
    >
      <Text style={{ color: colors.primary, fontSize: fontSize.md }}>{label}</Text>
    </Pressable>
  );
}
