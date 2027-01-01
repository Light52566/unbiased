import { Link, useFocusEffect } from 'expo-router';
import { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, Text, View } from 'react-native';

import { deleteAccount, exportAccount, exportFileName } from '@/account/api';
import { saveJsonFile } from '@/account/save';
import { usePlanUsage } from '@/account/usePlanUsage';
import { authClient } from '@/auth/client';
import { useTheme } from '@/theme/useTheme';

type Busy = 'signOut' | 'export' | 'delete' | null;
type Notice = 'signOutError' | 'exported' | 'exportError' | 'deleteError' | 'deleted' | null;

/**
 * Settings section: who is signed in, sign out, download my data and delete my account
 * (with a confirmation step), or a way to sign in. Links to the legal pages either way.
 */
export function AccountSettings() {
  const { t } = useTranslation();
  const { colors, spacing, fontSize, radius } = useTheme();
  const session = authClient.useSession();
  const [busy, setBusy] = useState<Busy>(null);
  const [notice, setNotice] = useState<Notice>(null);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  // Settings is a tab and stays open in the background: don't leave the delete question up.
  useFocusEffect(useCallback(() => () => setConfirmingDelete(false), []));
  const user = session.data?.user;
  // Deleting the account does not end a store subscription: the confirmation says so.
  const { usage } = usePlanUsage();

  const run = async (kind: Exclude<Busy, null>, action: () => Promise<Notice>) => {
    setBusy(kind);
    setNotice(null);
    try {
      setNotice(await action());
    } finally {
      setBusy(null);
    }
  };

  const signOut = () =>
    run('signOut', async () => {
      try {
        const { error } = await authClient.signOut();
        return error ? 'signOutError' : null;
      } catch {
        return 'signOutError';
      }
    });

  const download = () =>
    run('export', async () => {
      try {
        const saved = await saveJsonFile(exportFileName(), await exportAccount());
        return saved ? 'exported' : null;
      } catch {
        return 'exportError';
      }
    });

  const erase = () =>
    run('delete', async () => {
      try {
        await deleteAccount();
      } catch {
        return 'deleteError';
      }
      setConfirmingDelete(false);
      // The API already ended every session; this clears the one kept on this device.
      try {
        await authClient.signOut();
      } catch {
        // Nothing left to sign out of on the server.
      }
      return 'deleted';
    });

  const box = {
    marginTop: spacing.sm,
    padding: spacing.md,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
  };
  const muted = { color: colors.textMuted, fontSize: fontSize.sm, marginTop: spacing.xs };

  const button = (label: string, onPress: () => void, disabled = busy !== null) => (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={{ ...box, opacity: disabled ? 0.6 : 1 }}
    >
      <Text style={{ color: colors.primary, fontSize: fontSize.md }}>{label}</Text>
    </Pressable>
  );

  const message = notice && (
    <Text
      accessibilityRole={notice.endsWith('Error') ? 'alert' : undefined}
      accessibilityLiveRegion="polite"
      style={{ color: colors.text, fontSize: fontSize.sm, marginTop: spacing.xs }}
    >
      {t(`auth.${notice}`)}
    </Text>
  );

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
          <Text style={muted}>{t('auth.signedInAs', { email: user.email })}</Text>
          {button(t('auth.signOut'), () => void signOut())}
          {button(
            busy === 'export' ? t('auth.exporting') : t('auth.export'),
            () => void download(),
          )}
          <Text style={muted}>{t('auth.exportHint')}</Text>
          {confirmingDelete ? (
            <View accessibilityLiveRegion="polite" style={box}>
              <Text style={{ color: colors.text, fontSize: fontSize.md }}>
                {t('auth.deleteConfirm')}
              </Text>
              {usage?.storeSubscription ? (
                <Text
                  accessibilityRole="alert"
                  style={{ color: colors.text, fontSize: fontSize.md, marginTop: spacing.sm }}
                >
                  {t('auth.deleteStoreWarning')}
                </Text>
              ) : !usage ? (
                // The plan isn't known (still loading, or GET /me/usage failed): say it anyway.
                <Text style={{ color: colors.text, fontSize: fontSize.md, marginTop: spacing.sm }}>
                  {t('auth.deleteStoreNote')}
                </Text>
              ) : null}
              {button(
                busy === 'delete' ? t('auth.deleting') : t('auth.deleteForGood'),
                () => void erase(),
              )}
              {button(t('auth.cancel'), () => setConfirmingDelete(false))}
            </View>
          ) : (
            button(t('auth.delete'), () => {
              setNotice(null);
              setConfirmingDelete(true);
            })
          )}
          {message}
        </>
      ) : (
        <>
          <Text style={muted}>{t('auth.anonymous')}</Text>
          {message}
          <Link
            href="/sign-in"
            accessibilityRole="button"
            style={{ ...box, color: colors.primary, fontSize: fontSize.md }}
          >
            {t('auth.signIn')}
          </Link>
        </>
      )}
      <Link
        href="/privacy"
        accessibilityRole="link"
        style={{ color: colors.primary, fontSize: fontSize.sm, marginTop: spacing.md }}
      >
        {t('privacy.link')}
      </Link>
      <Link
        href="/kvkk"
        accessibilityRole="link"
        style={{ color: colors.primary, fontSize: fontSize.sm, marginTop: spacing.md }}
      >
        {t('privacy.kvkkLink')}
      </Link>
      <Link
        href="/terms"
        accessibilityRole="link"
        style={{ color: colors.primary, fontSize: fontSize.sm, marginTop: spacing.md }}
      >
        {t('terms.link')}
      </Link>
    </View>
  );
}
