import { useEffect } from 'react';
import { AppState } from 'react-native';

import { demoMode } from '@/api/client';
import { authClient } from '@/auth/client';
import { useSourcePrefs } from '@/sources/useSourcePrefs';
import { useDefaultSources } from '@/sources/useSources';

import { refreshSettings, startSettingsSync, stopSettingsSync } from './sync';

/**
 * Syncs settings with the account while a reader is signed in (see sync.ts). Renders
 * nothing; signed out (or in demo mode) it does nothing at all.
 */
export function SettingsSync() {
  const session = authClient.useSession();
  const userId = session.data?.user.id;
  if (!userId || demoMode) return null;
  return <AccountSync key={userId} />;
}

function AccountSync() {
  const { loaded, prefs } = useSourcePrefs();
  const legacy = prefs.legacySelectedIds !== undefined;
  const ready = loaded && !legacy;

  useEffect(() => {
    if (!ready) return;
    void startSettingsSync();
    return stopSettingsSync;
  }, [ready]);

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
