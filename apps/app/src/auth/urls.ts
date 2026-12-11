import { Platform } from 'react-native';

import { apiBaseUrl } from '@/api/client';

/** App route the API redirects to after sign-in (unbiased://auth-callback on native). */
export const AUTH_CALLBACK_PATH = '/auth-callback';

/**
 * Better Auth's routes, absolute. The web build's API URL is relative (`/api`), which the
 * auth client can't use, so it is resolved against the page's origin.
 */
export function resolveAuthBaseUrl(apiUrl: string, origin: string | undefined): string {
  const base = apiUrl.replace(/\/+$/, '');
  if (/^https?:\/\//.test(base)) return `${base}/auth`;
  return `${origin ?? 'http://localhost'}${base}/auth`;
}

export const authBaseUrl = resolveAuthBaseUrl(
  apiBaseUrl,
  Platform.OS === 'web' && typeof window !== 'undefined' ? window.location.origin : undefined,
);
