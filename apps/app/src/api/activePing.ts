// Daily "this install is active" ping for the admin dashboard's count (#875). Signed-out feed
// reads are mostly answered by the CDN and never reach the API, so the install id on GET /feed
// alone undercounts. POST /ping is never cached: sent once per UTC day per app run, on launch
// and whenever the app comes back to the foreground. Nothing is sent when counting is off.
import { CLIENT_ID_HEADER } from '@unbiased/shared';
import { useEffect } from 'react';
import { AppState } from 'react-native';

import { apiBaseUrl, demoMode } from './client';
import { clientId } from './clientId';

let sentDay: string | null = null;

/** Send today's ping unless it already went (or is on its way). Never throws. */
export async function pingActiveToday(
  baseUrl: string = apiBaseUrl,
  fetchFn: typeof fetch = globalThis.fetch,
  now: () => Date = () => new Date(),
): Promise<void> {
  const day = now().toISOString().slice(0, 10);
  if (sentDay === day) return;
  sentDay = day;
  try {
    const id = await clientId();
    if (id === null) {
      sentDay = null; // Counting is off; if it's turned back on, today still counts.
      return;
    }
    const response = await fetchFn(`${baseUrl}/ping`, {
      method: 'POST',
      headers: { [CLIENT_ID_HEADER]: id },
    });
    if (!response.ok) sentDay = null;
  } catch {
    // Offline: try again on the next launch or return to the foreground.
    sentDay = null;
  }
}

/** For tests: forget which day was pinged. */
export function resetActivePing(): void {
  sentDay = null;
}

/** Pings on mount and on every return to the foreground; at most once a UTC day. */
export function useActivePing(): void {
  useEffect(() => {
    if (demoMode) return;
    void pingActiveToday();
    const subscription = AppState.addEventListener('change', (status) => {
      if (status === 'active') void pingActiveToday();
    });
    return () => subscription.remove();
  }, []);
}
