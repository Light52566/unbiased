import { createApiClient } from '@unbiased/shared';
import { Platform } from 'react-native';

import { withClientId } from './clientId';
import { demoFetch } from './demo';

/**
 * Where the API lives. `EXPO_PUBLIC_API_URL` is inlined at build time (phones need an
 * absolute URL). Without it, the web build calls `/api` on its own origin (Caddy proxies
 * it in production) and native dev builds call a local API.
 */
export const apiBaseUrl =
  process.env.EXPO_PUBLIC_API_URL || (Platform.OS === 'web' ? '/api' : 'http://localhost:3000');

interface DemoModeInput {
  apiUrl: string | undefined;
  demoFlag: string | undefined;
  os: string;
  dev: boolean;
}

/**
 * Sample stories instead of the API: when `EXPO_PUBLIC_DEMO=1`, or in a published phone
 * build that has no API URL (e.g. a PR preview before the beta server exists), where
 * localhost can never answer. Dev builds and web keep their local defaults.
 */
export function resolveDemoMode({ apiUrl, demoFlag, os, dev }: DemoModeInput): boolean {
  if (demoFlag === '1') return true;
  return !apiUrl && os !== 'web' && !dev;
}

export const demoMode = resolveDemoMode({
  apiUrl: process.env.EXPO_PUBLIC_API_URL,
  demoFlag: process.env.EXPO_PUBLIC_DEMO,
  os: Platform.OS,
  dev: __DEV__,
});

export const api = demoMode
  ? createApiClient({ baseUrl: 'https://demo.invalid', fetch: demoFetch })
  : createApiClient({
      baseUrl: apiBaseUrl,
      // Read the global at call time, so test doubles installed later are used.
      fetch: withClientId(() => globalThis.fetch),
    });
