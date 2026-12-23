import { router, useLocalSearchParams } from 'expo-router';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ActivityIndicator, Pressable, Text, View } from 'react-native';

import { useDocumentTitle } from '@/a11y/useDocumentTitle';
import { storeSessionCookie } from '@/auth/client';
import { useTheme } from '@/theme/useTheme';

/**
 * Where the API sends the reader after an email link or a provider: unbiased://auth-callback
 * on iOS and Android (with the session cookie in `cookie`), /auth-callback on the web (the
 * browser already has the cookie). Better Auth adds `error` when the link was bad.
 */
export default function AuthCallbackScreen() {
  const { t } = useTranslation();
  useDocumentTitle(t('auth.title'));
  const { colors, spacing, fontSize, radius } = useTheme();
  const { cookie, error } = useLocalSearchParams<{ cookie?: string; error?: string }>();
  const [failed, setFailed] = useState(Boolean(error));

  useEffect(() => {
    if (error) return;
    let cancelled = false;
    storeSessionCookie(cookie)
      .then(() => {
        // Back to the tabs already open under this screen, if any, instead of a second set.
        if (!cancelled) router.dismissTo('/settings');
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [cookie, error]);

  return (
    <View
      style={{
        flex: 1,
        justifyContent: 'center',
        padding: spacing.lg,
        gap: spacing.md,
        backgroundColor: colors.background,
      }}
    >
      {failed ? (
        <>
          <Text accessibilityRole="alert" style={{ color: colors.text, fontSize: fontSize.md }}>
            {t('auth.callbackError')}
          </Text>
          <Pressable
            accessibilityRole="button"
            onPress={() => router.replace('/sign-in')}
            style={{
              padding: spacing.md,
              borderRadius: radius.md,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: colors.surface,
            }}
          >
            <Text style={{ color: colors.primary, fontSize: fontSize.md, textAlign: 'center' }}>
              {t('auth.backToSignIn')}
            </Text>
          </Pressable>
        </>
      ) : (
        <ActivityIndicator accessibilityLabel={t('auth.finishing')} />
      )}
    </View>
  );
}
