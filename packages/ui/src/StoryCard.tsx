import type { Article } from '@unbiased/shared';
import { Pressable, StyleSheet, Text, View } from 'react-native';

export interface StoryCardColors {
  surface: string;
  text: string;
  textMuted: string;
  border: string;
}

export interface StoryCardProps {
  article: Pick<Article, 'title' | 'summary' | 'country' | 'language' | 'publishedAt'>;
  /** UI locale used to format the date, e.g. `en` or `tr`. */
  locale: string;
  colors: StoryCardColors;
  onPress?: () => void;
  /** Screen reader hint for the press action, already translated. */
  accessibilityHint?: string;
}

/** Formats an ISO timestamp for the reader's locale; falls back to the raw value. */
export function formatPublishedAt(iso: string, locale: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(
      date,
    );
  } catch {
    return date.toISOString();
  }
}

/**
 * One story in a list: headline, summary and where/when it was published.
 * Holds no UI strings of its own; colours and hints come from the app, so it follows
 * the app's theme and language.
 */
export function StoryCard({ article, locale, colors, onPress, accessibilityHint }: StoryCardProps) {
  const meta = [
    article.country,
    article.language,
    formatPublishedAt(article.publishedAt, locale),
  ].join(' · ');
  return (
    <Pressable
      accessibilityRole="link"
      accessibilityHint={accessibilityHint}
      onPress={onPress}
      style={({ pressed }) => [
        styles.card,
        { backgroundColor: colors.surface, borderColor: colors.border, opacity: pressed ? 0.7 : 1 },
      ]}
    >
      <Text style={[styles.title, { color: colors.text }]}>{article.title}</Text>
      {article.summary ? (
        <Text numberOfLines={3} style={[styles.summary, { color: colors.textMuted }]}>
          {article.summary}
        </Text>
      ) : null}
      <View style={styles.metaRow}>
        <Text style={[styles.meta, { color: colors.textMuted }]}>{meta}</Text>
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  card: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 8, padding: 16, gap: 8 },
  title: { fontSize: 17, fontWeight: '600', lineHeight: 22 },
  summary: { fontSize: 15, lineHeight: 20 },
  metaRow: { flexDirection: 'row' },
  meta: { fontSize: 13 },
});
