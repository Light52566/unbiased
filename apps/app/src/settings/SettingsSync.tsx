import { useEffect } from 'react';
import { AppState } from 'react-native';

import { useRefetchOnAccountChange } from '@/account/useRefetchOnAccountChange';
import { demoMode } from '@/api/client';
import { authClient } from '@/auth/client';
import { useSourcePrefs } from '@/sources/useSourcePrefs';
import { useDefaultSources } from '@/sources/useSources';
import { onUsageConsentChange, sendSignUp } from '@/usage/events';

import {
  claimAccountSettings,
  forgetAccountSettings,
  noteSignIn,
  refreshSettings,
  startSettingsSync,
  stopSettingsSync,
} from './sync';

/**
 * Syncs settings with the account while a reader is signed in (see sync.ts). Renders
 * nothing. Signed out, it resets choices left by an account and otherwise does nothing;
 * in demo mode it does nothing at all.
 */
export function SettingsSync() {
  useRefetchOnAccountChange();
  const session = authClient.useSession();
  const userId = session.data?.user.id;
  // Only a settled answer with no session counts: not while loading or after a failed check.
  const signedOut = !session.isPending && !session.error && !session.data;
  useEffect(() => {
    if (signedOut && !demoMode) void forgetAccountSettings();
  }, [signedOut]);
  useEffect(() => {
    if (userId && !demoMode) noteSignIn();
  }, [userId]);
  // Usage event (#920): a sign-up is the session the API flagged as the one that created the
  // account (#932). Only sent if the reader agreed, also when that is after signing in (#945).
  const signedIn = session.data?.session as { id: string; newAccount?: unknown } | undefined;
  const sessionId = signedIn?.id;
  const newAccount = signedIn?.newAccount;
  useEffect(() => {
    if (!sessionId) return;
    const send = () => void sendSignUp({ id: sessionId, newAccount });
    send();
    const unsubscribe = onUsageConsentChange((consent) => {
      if (consent === 'yes') send();
    });
    return () => {
      unsubscribe();
    };
  }, [sessionId, newAccount]);

  if (!userId || demoMode) return null;
  return <AccountSync key={userId} userId={userId} />;
}

function AccountSync({ userId }: { userId: string }) {
  const { loaded, prefs } = useSourcePrefs();
  const legacy = prefs.legacySelectedIds !== undefined;
  const ready = loaded && !legacy;
  // Before the sync starts, so a sign-out in between still resets the device.
  useEffect(() => {
    void claimAccountSettings(userId);
  }, [userId]);

  useEffect(() => {
    if (!ready) return;
    void startSettingsSync(userId);
    return stopSettingsSync;
  }, [ready, userId]);

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (status) => {
      if (status === 'active') void refreshSettings();
    });
    return () => subscription.remove();
  }, []);

  return legacy ? <LegacyConversion /> : null;
}

/** A v1 allow list is converted once the sources load (`fromLegacy`), then uploaded. */
function LegacyConversion() {
  useDefaultSources();
  return null;
}
