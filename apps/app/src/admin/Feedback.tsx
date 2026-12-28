import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Text, View } from 'react-native';

import { adminApi } from '@/admin/api';
import { Card } from '@/admin/ui';
import { useTheme } from '@/theme/useTheme';

/** Readers' feedback from the app (GET /admin/feedback), newest first. */
export function FeedbackList({ token }: { token: string }) {
  const { t } = useTranslation();
  const { colors, spacing, fontSize } = useTheme();
  const feedback = useQuery({
    queryKey: ['admin', 'feedback', token],
    queryFn: () => adminApi.feedback(token),
  });

  return (
    <Card title={t('admin.feedback.title')}>
      {feedback.isPending ? (
        <Text style={{ color: colors.textMuted }}>{t('admin.loading')}</Text>
      ) : feedback.isError ? (
        <Text style={{ color: colors.text }}>{t('admin.error')}</Text>
      ) : feedback.data.length === 0 ? (
        <Text style={{ color: colors.textMuted, fontSize: fontSize.sm }}>
          {t('admin.feedback.empty')}
        </Text>
      ) : (
        <View accessibilityRole="list" style={{ gap: spacing.sm }}>
          {feedback.data.map((f) => (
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
      )}
    </Card>
  );
}
