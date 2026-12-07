import { StyleSheet, Text, View } from 'react-native';

import { useTheme } from '@/theme/useTheme';

interface Props {
  title: string;
  message: string;
}

/** Temporary body for tabs whose real screens are built in later issues. */
export function PlaceholderScreen({ title, message }: Props) {
  const { colors, spacing, fontSize } = useTheme();
  return (
    <View style={[styles.container, { backgroundColor: colors.background, padding: spacing.lg }]}>
      <Text
        accessibilityRole="header"
        style={{ color: colors.text, fontSize: fontSize.xl, marginBottom: spacing.sm }}
      >
        {title}
      </Text>
      <Text style={{ color: colors.textMuted, fontSize: fontSize.md, textAlign: 'center' }}>
        {message}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, alignItems: 'center', justifyContent: 'center' },
});
