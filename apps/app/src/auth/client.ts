// Better Auth client (docs/decisions/0004-auth-provider.md). On iOS and Android the session
// cookie lives in expo-secure-store; on the web the browser keeps it as a cookie.
// Tests replace this whole module with src/test-utils/fakeAuth.ts.
import { expoClient, getSetCookie, storageAdapter } from '@better-auth/expo/client';
import { magicLinkClient } from 'better-auth/client/plugins';
import { createAuthClient } from 'better-auth/react';
import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';

import { authBaseUrl, AUTH_CALLBACK_PATH } from './urls';

/** Prefix of the secure-store keys that hold the session. */
const STORAGE_PREFIX = 'unbiased';
const COOKIE_KEY = `${STORAGE_PREFIX}_cookie`;

export const authClient = createAuthClient({
  baseURL: authBaseUrl,
  // The web app in local dev calls the API on another port; send its cookie there too.
  // The Expo plugin turns this off on native, where it sends the stored cookie itself.
  fetchOptions: { credentials: 'include' },
  plugins: [
    expoClient({ scheme: 'unbiased', storagePrefix: STORAGE_PREFIX, storage: SecureStore }),
    magicLinkClient(),
  ],
});

/**
 * Where sign-in sends the reader back to. Native: a path the Expo plugin turns into
 * unbiased://auth-callback. Web: an absolute URL on the app's origin, which in local dev
 * differs from the API's.
 */
export function authCallbackUrl(): string {
  if (Platform.OS === 'web' && typeof window !== 'undefined') {
    return `${window.location.origin}${AUTH_CALLBACK_PATH}`;
  }
  return AUTH_CALLBACK_PATH;
}

/**
 * Stores the session cookie the API put on the unbiased:// redirect after an email link
 * (the Expo plugin does this itself for Apple and Google), then reloads the session.
 */
export async function storeSessionCookie(cookie: string | undefined): Promise<void> {
  if (cookie && Platform.OS !== 'web') {
    // Same raw storage as the client, so writes are queued with the client's own.
    const storage = storageAdapter(SecureStore);
    const previous = await storage.getItemAsync(COOKIE_KEY);
    await storage.setItemAsync(COOKIE_KEY, getSetCookie(cookie, previous ?? undefined));
  }
  authClient.$store.notify('$sessionSignal');
}
