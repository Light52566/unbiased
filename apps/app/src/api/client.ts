import { createApiClient } from '@unbiased/shared';
import { Platform } from 'react-native';

/**
 * Where the API lives. `EXPO_PUBLIC_API_URL` is inlined at build time (phones need an
 * absolute URL). Without it, the web build calls `/api` on its own origin (Caddy proxies
 * it in production) and native dev builds call a local API.
 */
export const apiBaseUrl =
  process.env.EXPO_PUBLIC_API_URL || (Platform.OS === 'web' ? '/api' : 'http://localhost:3000');

export const api = createApiClient({ baseUrl: apiBaseUrl });
