import { createApiClient } from '@unbiased/shared';
import { Platform } from 'react-native';

import { authClient } from '@/auth/client';

import { api, apiBaseUrl, demoMode } from './client';
import { withClientId } from './clientId';

/**
 * `fetch` for routes that answer everyone but depend on the reader's plan. Browsers send the
 * session cookie to their own origin; on iOS and Android it is added from the secure store.
 * Unlike `sessionFetch`, it asks for no cross-origin cookies, so local web development
 * (API on another port) keeps working signed out.
 */
const readerFetch: typeof fetch = async (input, init) => {
  const cookie = Platform.OS === 'web' ? null : await authClient.getCookie();
  if (!cookie) return globalThis.fetch(input, init);
  const headers = new Headers(init?.headers);
  headers.set('cookie', cookie);
  return globalThis.fetch(input, { ...init, headers });
};

/** `api` that also tells the server who is reading, when they are signed in. */
export const readerApi = demoMode
  ? api
  : createApiClient({ baseUrl: apiBaseUrl, fetch: withClientId(() => readerFetch) });
