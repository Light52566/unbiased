import { createApiClient } from '@unbiased/shared';
import { Platform } from 'react-native';

import { apiBaseUrl } from '@/api/client';
import { authClient } from '@/auth/client';

/**
 * `fetch` that sends the reader's session. The web build's browser sends the cookie itself
 * (`credentials: 'include'` covers local dev, where the API is on another port); on iOS and
 * Android the Expo auth plugin keeps it in the secure store, so it is added by hand.
 */
export const sessionFetch: typeof fetch = async (input, init) => {
  const headers: Record<string, string> = { ...(init?.headers as Record<string, string>) };
  if (Platform.OS !== 'web') {
    const cookie = await authClient.getCookie();
    if (cookie) headers.cookie = cookie;
  }
  return globalThis.fetch(input, { ...init, headers, credentials: 'include' });
};

/** The API client for `/me/*` routes, which need a signed-in reader. */
export const accountApi = createApiClient({ baseUrl: apiBaseUrl, fetch: sessionFetch });
