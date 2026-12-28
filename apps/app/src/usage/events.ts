// Usage events the reader agreed to share (#920): sign-up, feed open, snippet scored and
// limit reached (USAGE_EVENTS in @unbiased/shared), sent to POST /usage-events for the
// weekly funnel (#320). Off until the reader says yes: nothing is sent while the question
// is unanswered, after "No", or once the Settings switch is off.
// The events carry their own random install id, made on "Yes" and erased on "No" or off.
// It is not the id of the "Count this device in usage figures" switch (api/clientId.ts), so
// each switch works on its own. Like that id, it is renewed at least every 13 months.
import type { UsageEventName } from '@unbiased/shared';

import { apiBaseUrl, demoMode } from '@/api/client';
import { MAX_AGE_MS, randomId } from '@/api/clientId';

import { readStoredUsage, writeStoredUsage } from './storage';

/** `unasked` until the reader answers the question; then `yes` or `no`. */
export type UsageConsent = 'unasked' | 'yes' | 'no';

type Stored = { consent: 'no' } | { consent: 'yes'; id: string; createdAt: number };

function parse(text: string | null): Stored | null {
  if (!text) return null;
  try {
    const value = JSON.parse(text) as Partial<{ consent: string; id: string; createdAt: number }>;
    if (value?.consent === 'no') return { consent: 'no' };
    if (
      value?.consent === 'yes' &&
      typeof value.id === 'string' &&
      typeof value.createdAt === 'number'
    ) {
      return { consent: 'yes', id: value.id, createdAt: value.createdAt };
    }
  } catch {
    // Corrupt: treated as never asked.
  }
  return null;
}

async function freshYes(): Promise<Stored> {
  const stored: Stored = { consent: 'yes', id: randomId(), createdAt: Date.now() };
  await writeStoredUsage(JSON.stringify(stored));
  return stored;
}

/** The stored answer, with the id renewed once older than MAX_AGE_MS. */
async function load(): Promise<Stored | null> {
  const stored = parse(await readStoredUsage());
  if (stored?.consent !== 'yes') return stored;
  const age = Date.now() - stored.createdAt;
  return age >= 0 && age < MAX_AGE_MS ? stored : freshYes();
}

/** The reader's answer on this device. */
export async function usageConsent(): Promise<UsageConsent> {
  return (await load())?.consent ?? 'unasked';
}

const listeners = new Set<(consent: UsageConsent) => void>();

/** Be told whenever the answer changes (the question and the Settings switch). */
export function onUsageConsentChange(listener: (consent: UsageConsent) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Record the answer. Yes makes a fresh id; no erases the stored one. */
export async function setUsageConsent(yes: boolean): Promise<void> {
  if (yes) await freshYes();
  else await writeStoredUsage(JSON.stringify({ consent: 'no' } satisfies Stored));
  listeners.forEach((listener) => listener(yes ? 'yes' : 'no'));
}

/** Whether the question should be asked: never answered, and not in demo mode. */
export async function shouldAskUsageConsent(): Promise<boolean> {
  return !demoMode && (await usageConsent()) === 'unasked';
}

const sent = new Map<UsageEventName, string>();

/**
 * Send one usage event, at most once per event and UTC day in this app run (the API keeps
 * one per install, event and day anyway). Nothing is sent without a yes or in demo mode.
 * Never throws.
 */
export async function sendUsageEvent(
  event: UsageEventName,
  baseUrl: string = apiBaseUrl,
  fetchFn: typeof fetch = globalThis.fetch,
  now: () => Date = () => new Date(),
): Promise<void> {
  if (demoMode) return;
  const day = now().toISOString().slice(0, 10);
  if (sent.get(event) === day) return;
  sent.set(event, day);
  try {
    const stored = await load();
    if (stored?.consent !== 'yes') {
      sent.delete(event); // If the reader says yes later today, today still counts.
      return;
    }
    const response = await fetchFn(`${baseUrl}/usage-events`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ event, installId: stored.id }),
    });
    if (!response.ok) sent.delete(event);
  } catch {
    sent.delete(event); // Offline: the next occasion tries again.
  }
}

/** For tests: forget which events were sent today. */
export function resetUsageEvents(): void {
  sent.clear();
}

/** An account counts as just made for this long after its creation (for `sign_up`). */
export const SIGN_UP_WINDOW_MS = 10 * 60 * 1000;

/** Whether a signed-in account was created moments ago, so this sign-in was a sign-up. */
export function isNewAccount(createdAt: Date | string | undefined, now = Date.now()): boolean {
  if (createdAt === undefined) return false;
  const age = now - new Date(createdAt).getTime();
  return age >= 0 && age < SIGN_UP_WINDOW_MS;
}
