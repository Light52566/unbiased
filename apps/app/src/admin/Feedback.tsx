import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Text, View } from 'react-native';

import { adminApi } from '@/admin/api';
import { Button, Card } from '@/admin/ui';
import { useTheme } from '@/theme/useTheme';

/** Messages added per "Load more". */
export const FEEDBACK_PAGE_SIZE = 50;
/** Largest `limit` GET /admin/feedback accepts. */
export const FEEDBACK_MAX = 1000;

/**
 * What follows the list: `end` when fewer than `limit` messages came back (there are no
 * more), `max` when the API's largest limit is reached, otherwise `more`.
 */
export function feedbackFooter(count: number, limit: number): 'more' | 'end' | 'max' {
  if (count < limit) return 'end';
  return limit >= FEEDBACK_MAX ? 'max' : 'more';
}

/**
 * Readers' feedback from the app (GET /admin/feedback), newest first. The API pages by
 * `limit` only, so "Load more" asks for a larger limit; a short page means the list ended.
 */
export function FeedbackList({ token }: { token: string }) {
  const { t } = useTranslation();
  const { colors, spacing, fontSize } = useTheme();
  const [limit, setLimit] = useState(FEEDBACK_PAGE_SIZE);
  const feedback = useQuery({
    queryKey: ['admin', 'feedback', token, limit],
    // Keep the limit with the rows: while the next page loads, the previous rows are shown
    // and must be judged against the limit they were fetched with.
    queryFn: async () => ({ items: await adminApi.feedback(token, limit), limit }),
    placeholderData: keepPreviousData,
  });
  const footer = feedback.data && feedbackFooter(feedback.data.items.length, feedback.data.limit);

  return (
    <Card title={t('admin.feedback.title')}>
      {feedback.isPending ? (
        <Text style={{ color: colors.textMuted }}>{t('admin.loading')}</Text>
      ) : feedback.isError && !feedback.data ? (
        <Text style={{ color: colors.text }}>{t('admin.error')}</Text>
      ) : feedback.data.items.length === 0 ? (
        <Text style={{ color: colors.textMuted, fontSize: fontSize.sm }}>
          {t('admin.feedback.empty')}
        </Text>
      ) : (
        <View style={{ gap: spacing.sm }}>
          <View accessibilityRole="list" style={{ gap: spacing.sm }}>
            {feedback.data.items.map((f) => (
              <View
                key={f.id}
                testID={`feedback-${f.id}`}
                style={{
                  gap: spacing.xs,
                  paddingBottom: spacing.sm,
                  borderBottomWidth: 1,
                  borderBottomColor: colors.border,
                }}
              >
                <Text style={{ color: colors.textMuted, fontSize: fontSize.sm }}>
                  {t('admin.feedback.row', {
                    date: new Date(f.createdAt).toLocaleString(),
                    version: f.appVersion,
                    platform: f.platform,
                    language: f.language,
                    who: t(f.userId ? 'admin.feedback.account' : 'admin.feedback.anonymous'),
                  })}
                </Text>
                <Text selectable style={{ color: colors.text, fontSize: fontSize.md }}>
                  {f.text}
                </Text>
              </View>
            ))}
          </View>
          {feedback.isError ? <Text style={{ color: colors.text }}>{t('admin.error')}</Text> : null}
          {footer === 'end' ? (
            <Text style={{ color: colors.textMuted, fontSize: fontSize.sm }}>
              {t('admin.feedback.end')}
            </Text>
          ) : footer === 'max' ? (
            <Text style={{ color: colors.textMuted, fontSize: fontSize.sm }}>
              {t('admin.feedback.max', { max: FEEDBACK_MAX })}
            </Text>
          ) : (
            <Button
              label={t(feedback.isFetching ? 'admin.loading' : 'admin.feedback.more')}
              disabled={feedback.isFetching}
              onPress={() => setLimit((l) => Math.min(l + FEEDBACK_PAGE_SIZE, FEEDBACK_MAX))}
            />
          )}
        </View>
      )}
    </Card>
  );
}
