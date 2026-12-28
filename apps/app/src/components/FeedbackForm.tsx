import { FEEDBACK_MAX_LENGTH } from '@unbiased/shared';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, Text, TextInput, View } from 'react-native';

import { appVersion, feedbackPlatform, sendFeedback, type FeedbackResult } from '@/feedback/api';
import { fallbackLocale, isLocale } from '@/i18n';
import { useTheme } from '@/theme/useTheme';

/**
 * Settings section for open-beta feedback: a text box and a send button. Works signed in or
 * not; the app version, platform and UI language go with the text.
 */
export function FeedbackForm() {
  const { t, i18n } = useTranslation();
  const { colors, spacing, fontSize, radius } = useTheme();
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [result, setResult] = useState<FeedbackResult | null>(null);
  const length = text.trim().length;
  const tooLong = length > FEEDBACK_MAX_LENGTH;
  const canSend = length > 0 && !tooLong && !sending;
  const notice: FeedbackResult | null = tooLong ? 'tooLong' : result;

  const send = async () => {
    if (!canSend) return;
    setSending(true);
    setResult(null);
    const outcome = await sendFeedback({
      text: text.trim(),
      appVersion: appVersion(),
      platform: feedbackPlatform(),
      language: isLocale(i18n.resolvedLanguage) ? i18n.resolvedLanguage : fallbackLocale,
    });
    setSending(false);
    setResult(outcome);
    if (outcome === 'sent') setText('');
  };

  return (
    <View testID="feedback-form" style={{ marginTop: spacing.lg, gap: spacing.sm }}>
      <Text accessibilityRole="header" style={{ color: colors.text, fontSize: fontSize.lg }}>
        {t('feedback.title')}
      </Text>
      <Text style={{ color: colors.textMuted, fontSize: fontSize.sm }}>{t('feedback.intro')}</Text>
      <TextInput
        accessibilityLabel={t('feedback.label')}
        accessibilityHint={t('feedback.count', { count: length, max: FEEDBACK_MAX_LENGTH })}
        placeholder={t('feedback.placeholder')}
        placeholderTextColor={colors.textMuted}
        value={text}
        onChangeText={(value) => {
          setText(value);
          if (result !== null) setResult(null);
        }}
        multiline
        textAlignVertical="top"
        style={{
          color: colors.text,
          minHeight: 120,
          borderWidth: 1,
          borderColor: tooLong ? colors.primary : colors.border,
          borderRadius: radius.md,
          padding: spacing.md,
          fontSize: fontSize.md,
        }}
      />
      <Text style={{ color: colors.textMuted, fontSize: fontSize.sm }}>
        {t('feedback.count', { count: length, max: FEEDBACK_MAX_LENGTH })}
      </Text>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ disabled: !canSend, busy: sending }}
        disabled={!canSend}
        onPress={() => void send()}
        style={{
          alignSelf: 'flex-start',
          padding: spacing.md,
          borderRadius: radius.md,
          borderWidth: 1,
          borderColor: colors.border,
          backgroundColor: colors.surface,
          opacity: canSend ? 1 : 0.6,
        }}
      >
        <Text style={{ color: colors.primary, fontSize: fontSize.md }}>
          {sending ? t('feedback.sending') : t('feedback.send')}
        </Text>
      </Pressable>
      {notice ? (
        <Text
          accessibilityLiveRegion="polite"
          accessibilityRole={notice === 'sent' ? undefined : 'alert'}
          style={{ color: colors.text, fontSize: fontSize.sm }}
        >
          {notice === 'tooLong'
            ? t('feedback.tooLong', { max: FEEDBACK_MAX_LENGTH })
            : t(`feedback.${notice}`)}
        </Text>
      ) : null}
    </View>
  );
}
