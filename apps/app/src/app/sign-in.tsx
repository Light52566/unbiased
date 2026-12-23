import { Link, router } from 'expo-router';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ActivityIndicator, Pressable, Text, TextInput, View } from 'react-native';

import { useDocumentTitle } from '@/a11y/useDocumentTitle';
import { authCallbackUrl, authClient } from '@/auth/client';
import { hasAnyMethod, useAuthMethods } from '@/auth/methods';
import { PageScrollView } from '@/components/PageScroll';
import { layout } from '@/theme/layout';
import { useTheme } from '@/theme/useTheme';

/** Loose check; the server sends the link only if the address is real. */
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

type EmailState =
  | { step: 'form'; error?: 'invalidEmail' | 'sendError' }
  | { step: 'sending' }
  | { step: 'sent'; email: string };

/** Email link, plus Apple and Google when the server has them on. Reading needs none of this. */
export default function SignInScreen() {
  const { t } = useTranslation();
  useDocumentTitle(t('auth.title'));
  const { colors, spacing, fontSize, radius } = useTheme();
  const methods = useAuthMethods();
  const session = authClient.useSession();
  const [email, setEmail] = useState('');
  const [state, setState] = useState<EmailState>({ step: 'form' });
  const [providerError, setProviderError] = useState(false);

  const muted = { color: colors.textMuted, fontSize: fontSize.md };
  const alert = (text: string) => (
    <Text accessibilityRole="alert" style={{ color: colors.text, fontSize: fontSize.sm }}>
      {text}
    </Text>
  );
  const button = (label: string, onPress: () => void, disabled = false, primary = false) => (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={{
        padding: spacing.md,
        marginTop: spacing.sm,
        borderRadius: radius.md,
        borderWidth: 1,
        borderColor: primary ? colors.primary : colors.border,
        backgroundColor: primary ? colors.primary : colors.surface,
        opacity: disabled ? 0.6 : 1,
      }}
    >
      <Text
        style={{
          color: primary ? colors.background : colors.text,
          fontSize: fontSize.md,
          textAlign: 'center',
        }}
      >
        {label}
      </Text>
    </Pressable>
  );
  const page = (children: ReactNode) => (
    <PageScrollView
      contentInsetAdjustmentBehavior="automatic"
      keyboardShouldPersistTaps="handled"
      style={{ flex: 1, backgroundColor: colors.background }}
      contentContainerStyle={[layout.page, { padding: spacing.lg, gap: spacing.sm }]}
    >
      {children}
    </PageScrollView>
  );

  const sendLink = async () => {
    const address = email.trim();
    if (!EMAIL.test(address)) {
      setState({ step: 'form', error: 'invalidEmail' });
      return;
    }
    setState({ step: 'sending' });
    try {
      const { error } = await authClient.signIn.magicLink({
        email: address,
        callbackURL: authCallbackUrl(),
      });
      setState(error ? { step: 'form', error: 'sendError' } : { step: 'sent', email: address });
    } catch {
      setState({ step: 'form', error: 'sendError' });
    }
  };

  const social = async (provider: 'apple' | 'google') => {
    setProviderError(false);
    try {
      // Web: the page goes to the provider. Native: a browser sheet, then the session reloads.
      const { error } = await authClient.signIn.social({
        provider,
        callbackURL: authCallbackUrl(),
      });
      if (error) setProviderError(true);
    } catch {
      setProviderError(true);
    }
  };

  if (session.data) {
    return page(
      <>
        <Text style={muted}>{t('auth.signedInAs', { email: session.data.user.email })}</Text>
        {button(t('auth.continue'), () => router.dismissTo('/settings'), false, true)}
      </>,
    );
  }

  if (methods.isPending || session.isPending) {
    return page(<ActivityIndicator accessibilityLabel={t('auth.loading')} />);
  }

  if (methods.isError) {
    return page(
      <>
        {alert(t('auth.loadError'))}
        {button(t('auth.retry'), () => void methods.refetch())}
      </>,
    );
  }

  if (!hasAnyMethod(methods.data)) {
    return page(<Text style={muted}>{t('auth.unavailable')}</Text>);
  }

  const { emailLink, apple, google } = methods.data;
  const sending = state.step === 'sending';

  return page(
    <>
      <Text style={muted}>{t('auth.intro')}</Text>
      {emailLink &&
        (state.step === 'sent' ? (
          <View accessibilityLiveRegion="polite">
            <Text style={{ color: colors.text, fontSize: fontSize.md }}>
              {t('auth.sent', { email: state.email })}
            </Text>
            {button(t('auth.otherEmail'), () => setState({ step: 'form' }))}
          </View>
        ) : (
          <View>
            <Text style={{ color: colors.text, fontSize: fontSize.md, marginBottom: spacing.xs }}>
              {t('auth.email')}
            </Text>
            <TextInput
              accessibilityLabel={t('auth.email')}
              value={email}
              onChangeText={setEmail}
              onSubmitEditing={() => void sendLink()}
              placeholder={t('auth.emailPlaceholder')}
              placeholderTextColor={colors.textMuted}
              autoCapitalize="none"
              autoComplete="email"
              autoCorrect={false}
              inputMode="email"
              keyboardType="email-address"
              editable={!sending}
              style={{
                padding: spacing.md,
                borderRadius: radius.md,
                borderWidth: 1,
                borderColor: colors.border,
                backgroundColor: colors.surface,
                color: colors.text,
                fontSize: fontSize.md,
              }}
            />
            {state.step === 'form' && state.error && alert(t(`auth.${state.error}`))}
            {button(
              sending ? t('auth.sending') : t('auth.sendLink'),
              () => void sendLink(),
              sending,
              true,
            )}
          </View>
        ))}
      {emailLink && (apple || google) && (
        <Text style={{ ...muted, textAlign: 'center', marginTop: spacing.sm }}>{t('auth.or')}</Text>
      )}
      {apple && button(t('auth.apple'), () => void social('apple'))}
      {google && button(t('auth.google'), () => void social('google'))}
      {providerError && alert(t('auth.providerError'))}
      <Link
        href="/privacy"
        accessibilityRole="link"
        style={{ color: colors.primary, fontSize: fontSize.sm, marginTop: spacing.md }}
      >
        {t('privacy.link')}
      </Link>
    </>,
  );
}
