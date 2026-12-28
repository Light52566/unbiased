import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { layout } from '@/theme/layout';
import { useTheme } from '@/theme/useTheme';

/** The pages, in order. Each has `intro.pages.<page>.title` and `.body` strings. */
export const INTRO_PAGES = ['axes', 'scales', 'beta'] as const;

interface Props {
  /** Called when the reader skips or finishes. */
  onClose: () => void;
}

/**
 * The introduction to bias scores (#889): the axes, global vs relative scores and the beta
 * label, one page at a time. Shown once on first run (FirstRunIntro) and from Settings
 * (the /intro route). Everything wraps and scrolls, so long Turkish lines fit at 320px.
 */
export function Intro({ onClose }: Props) {
  const { t } = useTranslation();
  const { colors, spacing, fontSize, lineHeight, radius } = useTheme();
  const [index, setIndex] = useState(0);
  const page = INTRO_PAGES[index] ?? INTRO_PAGES[0];
  const last = index === INTRO_PAGES.length - 1;

  const button = (label: string, onPress: () => void, primary = false) => (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      style={{
        paddingVertical: spacing.sm,
        paddingHorizontal: spacing.md,
        minHeight: 44,
        justifyContent: 'center',
        borderRadius: radius.md,
        borderWidth: 1,
        borderColor: colors.primary,
        backgroundColor: primary ? colors.primary : colors.surface,
        flexShrink: 1,
      }}
    >
      <Text
        style={{
          color: primary ? colors.background : colors.primary,
          fontSize: fontSize.md,
          textAlign: 'center',
        }}
      >
        {label}
      </Text>
    </Pressable>
  );

  return (
    <ScrollView
      testID="intro"
      style={[styles.container, { backgroundColor: colors.background }]}
      contentContainerStyle={[layout.page, { padding: spacing.lg, gap: spacing.md }]}
    >
      {/* Announced again on every page change, so screen readers hear where they are. */}
      <View accessibilityLiveRegion="polite" aria-live="polite" style={{ gap: spacing.xs }}>
        <Text style={{ color: colors.textMuted, fontSize: fontSize.sm }}>
          {t('intro.step', { current: index + 1, total: INTRO_PAGES.length })}
        </Text>
        <Text
          accessibilityRole="header"
          style={{
            color: colors.text,
            fontSize: fontSize.xl,
            lineHeight: lineHeight.xl,
            fontWeight: '600',
          }}
        >
          {t(`intro.pages.${page}.title`)}
        </Text>
      </View>
      <Text style={{ color: colors.text, fontSize: fontSize.md, lineHeight: lineHeight.md }}>
        {t(`intro.pages.${page}.body`)}
      </Text>
      <View testID="intro-actions" style={[styles.actions, { gap: spacing.sm }]}>
        {last ? null : button(t('intro.skip'), onClose)}
        <View style={[styles.actions, styles.end, { gap: spacing.sm }]}>
          {index > 0 ? button(t('intro.back'), () => setIndex(index - 1)) : null}
          {last
            ? button(t('intro.done'), onClose, true)
            : button(t('intro.next'), () => setIndex(index + 1), true)}
        </View>
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  // Wraps onto a second line when the labels don't fit side by side (Turkish at 320px).
  actions: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center' },
  end: { flexGrow: 1, justifyContent: 'flex-end' },
});
