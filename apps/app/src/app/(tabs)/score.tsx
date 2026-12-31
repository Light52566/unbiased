import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ApiError, type Axis, countSnippetWords, MAX_SNIPPET_CHARS } from '@unbiased/shared';
import { BiasMeter } from '@unbiased/ui';
import { Link } from 'expo-router';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ActivityIndicator, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';

import { useDocumentTitle } from '@/a11y/useDocumentTitle';
import { usageQueryKey, usePlanUsage } from '@/account/usePlanUsage';
import { readerApi } from '@/api/reader';
import { useAxes } from '@/axes/useAxisPrefs';
import { PageScrollView } from '@/components/PageScroll';
import { PlansLink } from '@/components/PlansLink';
import { useTopBar } from '@/components/TopBar';
import { highlightSegments } from '@/score/highlight';
import { layout } from '@/theme/layout';
import { useTheme } from '@/theme/useTheme';
import { sendUsageEvent } from '@/usage/events';

/** Paste a snippet, score it on every axis and see the quotes behind the scores. */
export default function ScoreScreen() {
  const { t, i18n } = useTranslation();
  useDocumentTitle(t('tabs.score'));
  /** Polite words for a failed `POST /score`, above all the rate limit and a missing scorer. */
  const errorMessage = (error: unknown) => {
    if (error instanceof ApiError) {
      if (error.status === 429) {
        return error.retryAfter === undefined
          ? t('score.rateLimited')
          : t('score.rateLimitedIn', { count: error.retryAfter });
      }
      if (error.code === 'account_required') return t('score.accountRequired');
      if (error.code === 'plan_limit_reached') return t('score.limitReached');
      if (error.code === 'scorer_busy') return t('score.busy');
      if (error.status === 503) return t('score.unavailable');
      if (error.status === 400) return t('score.invalid');
    }
    return t('score.error');
  };
  const { colors, spacing, fontSize, radius } = useTheme();
  const topBar = useTopBar();
  const [text, setText] = useState('');
  const queryClient = useQueryClient();
  const { needsAccount, usage } = usePlanUsage();
  const score = useMutation({
    mutationFn: (snippet: string) => readerApi.scoreSnippet({ text: snippet }),
    onSettled: () => queryClient.invalidateQueries({ queryKey: usageQueryKey() }),
    // Usage events (#920): only sent if the reader agreed.
    onSuccess: () => void sendUsageEvent('snippet_scored'),
    onError: (error) => {
      if (error instanceof ApiError && error.code === 'plan_limit_reached') {
        void sendUsageEvent('limit_reached');
      }
    },
  });
  const axes = useAxes({ enabled: score.isSuccess });

  const blank = text.trim().length === 0;
  const words = usage?.snippetWords;
  const left = words ? Math.max(0, words.limit - words.used) : Infinity;
  const count = countSnippetWords(text);
  const noneLeft = !!words && left === 0;
  useEffect(() => {
    if (noneLeft) void sendUsageEvent('limit_reached');
  }, [noneLeft]);
  const disabled = blank || score.isPending || needsAccount || count > left;
  const muted = { color: colors.textMuted, fontSize: fontSize.sm };
  const meterColors = {
    track: colors.surface,
    band: colors.border,
    marker: colors.primary,
    text: colors.text,
    textMuted: colors.textMuted,
    border: colors.border,
  };
  const byId = new Map<string, Axis>((axes.data ?? []).map((a) => [a.id, a]));
  const scored = score.variables ?? '';
  const spans = score.data?.scores.flatMap((s) => s.evidence) ?? [];

  return (
    <PageScrollView
      {...topBar.scrollProps}
      style={{ backgroundColor: colors.background }}
      contentContainerStyle={[
        layout.page,
        { padding: spacing.lg, paddingTop: topBar.height + spacing.lg, gap: spacing.md },
      ]}
      keyboardShouldPersistTaps="handled"
    >
      <Text accessibilityRole="header" style={{ color: colors.text, fontSize: fontSize.xl }}>
        {t('score.title')}
      </Text>
      <Text style={muted}>{t('score.intro')}</Text>
      <TextInput
        accessibilityLabel={t('score.inputLabel')}
        placeholder={t('score.placeholder')}
        placeholderTextColor={colors.textMuted}
        value={text}
        onChangeText={setText}
        maxLength={MAX_SNIPPET_CHARS}
        multiline
        textAlignVertical="top"
        style={[
          styles.input,
          {
            borderColor: colors.border,
            borderRadius: radius.md,
            color: colors.text,
            fontSize: fontSize.md,
            padding: spacing.sm,
          },
        ]}
      />
      {needsAccount ? (
        <View style={{ gap: spacing.xs }}>
          <Text style={{ color: colors.text, fontSize: fontSize.md }}>
            {t('score.accountRequired')}
          </Text>
          <Link
            href="/sign-in"
            accessibilityRole="link"
            style={{ color: colors.primary, fontSize: fontSize.md }}
          >
            {t('auth.signIn')}
          </Link>
        </View>
      ) : null}
      {words && usage ? (
        <Text accessibilityLiveRegion="polite" style={muted}>
          {t('score.wordsLeft', {
            plan: t(`plan.${usage.plan.id}`),
            left: left.toLocaleString(i18n.language),
            limit: words.limit.toLocaleString(i18n.language),
            count: count.toLocaleString(i18n.language),
          })}
        </Text>
      ) : null}
      {words && (count > left || left === 0) ? (
        <View style={{ gap: spacing.xs }}>
          <Text accessibilityRole="alert" style={{ color: colors.text, fontSize: fontSize.md }}>
            {t(left === 0 ? 'score.noWordsLeft' : 'score.tooLong', {
              day: new Date(words.resetsAt).toLocaleDateString(i18n.language, {
                day: 'numeric',
                month: 'long',
                timeZone: 'UTC',
              }),
            })}
          </Text>
          <PlansLink />
        </View>
      ) : null}
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ disabled }}
        disabled={disabled}
        onPress={() => score.mutate(text)}
        style={[
          styles.button,
          { backgroundColor: colors.primary, borderRadius: radius.md, padding: spacing.sm },
          disabled ? styles.disabled : null,
        ]}
      >
        <Text style={{ color: colors.background, fontSize: fontSize.md, fontWeight: '600' }}>
          {t('score.submit')}
        </Text>
      </Pressable>
      {score.isPending ? (
        <ActivityIndicator accessibilityLabel={t('score.loading')} color={colors.primary} />
      ) : null}
      {score.isError ? (
        <Text accessibilityRole="alert" style={{ color: colors.text, fontSize: fontSize.md }}>
          {errorMessage(score.error)}
        </Text>
      ) : null}
      {score.error instanceof ApiError && score.error.code === 'plan_limit_reached' ? (
        <PlansLink />
      ) : null}
      {score.data && axes.isPending ? (
        <ActivityIndicator accessibilityLabel={t('score.axesLoading')} color={colors.primary} />
      ) : null}
      {score.data && !axes.data && axes.isError ? (
        <Text accessibilityRole="alert" style={{ color: colors.text, fontSize: fontSize.md }}>
          {t('score.axesError')}
        </Text>
      ) : null}
      {score.data && axes.data ? (
        <View testID="score-result" style={{ gap: spacing.md }}>
          {score.data.scores.map((s) => {
            const axis = byId.get(s.axis);
            return axis ? (
              <BiasMeter
                key={s.axis}
                axis={axis}
                value={s.score}
                band={{ low: s.low, high: s.high }}
                calibrated={s.calibrated}
                locale={i18n.language}
                colors={meterColors}
              />
            ) : null;
          })}
          {score.data.scores.some((s) => !s.calibrated) ? (
            <Text style={muted}>{t('score.uncalibratedNote')}</Text>
          ) : null}
          <Text style={[muted, { fontWeight: '600' }]}>
            {spans.length > 0 ? t('score.evidence') : t('score.noEvidence')}
          </Text>
          <Text testID="score-text" style={{ color: colors.text, fontSize: fontSize.md }}>
            {highlightSegments(scored, spans).map((segment, i) =>
              segment.highlighted ? (
                <Text
                  key={i}
                  testID="evidence-highlight"
                  style={{ backgroundColor: colors.border, fontWeight: '600' }}
                >
                  {segment.text}
                </Text>
              ) : (
                segment.text
              ),
            )}
          </Text>
        </View>
      ) : null}
    </PageScrollView>
  );
}

const styles = StyleSheet.create({
  input: { borderWidth: StyleSheet.hairlineWidth, minHeight: 140 },
  button: { alignItems: 'center' },
  disabled: { opacity: 0.5 },
});
