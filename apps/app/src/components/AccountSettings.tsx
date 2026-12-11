import { Link } from 'expo-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, Text, View } from 'react-native';

import { authClient } from '@/auth/client';
import { useTheme } from '@/theme/useTheme';

/** Settings section: who is signed in and a sign-out button, or a way to sign in. */
export function AccountSettings() {
  const { t } = useTranslation();
  const { colors, spacing, fontSize, radius } = useTheme();
  const session = authClient.useSession();
  const [signingOut, setSigningOut] = useState(false);
  const [signOutFailed, setSignOutFailed] = useState(false);
  const user = session.data?.user;

  const signOut = async () => {
    setSigningOut(true);
    setSignOutFailed(false);
    try {
      const { error } = await authClient.signOut();
      if (error) setSignOutFailed(true);
    } catch {
      setSignOutFailed(true);
    } finally {
      setSigningOut(false);
    }
  };

  const box = {
    marginTop: spacing.sm,
    padding: spacing.md,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
  };

  return (
    <View>
      <Text
        accessibilityRole="header"
        style={{ color: colors.text, fontSize: fontSize.lg, marginTop: spacing.lg }}
      >
        {t('auth.account')}
      </Text>
      {user ? (
        <>
          <Text style={{ color: colors.textMuted, fontSize: fontSize.sm, marginTop: spacing.xs }}>
            {t('auth.signedInAs', { email: user.email })}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ disabled: signingOut }}
            disabled={signingOut}
            onPress={() => void signOut()}
            style={box}
          >
            <Text style={{ color: colors.primary, fontSize: fontSize.md }}>
              {t('auth.signOut')}
            </Text>
          </Pressable>
          {signOutFailed && (
            <Text accessibilityRole="alert" style={{ color: colors.text, fontSize: fontSize.sm }}>
              {t('auth.signOutError')}
            </Text>
          )}
        </>
      ) : (
        <>
          <Text style={{ color: colors.textMuted, fontSize: fontSize.sm, marginTop: spacing.xs }}>
            {t('auth.anonymous')}
          </Text>
          <Link
            href="/sign-in"
            accessibilityRole="button"
            style={{ ...box, color: colors.primary, fontSize: fontSize.md }}
          >
            {t('auth.signIn')}
          </Link>
        </>
      )}
    </View>
  );
}
