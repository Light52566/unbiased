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

/**
 * `signUpSession`: the session whose sign-up was counted, so it is counted once (#932). It is
 * kept through "No", off and on, and id renewal (#948): it is this device's own sign-in
 * session id, never sent, and holds no install id, so "No" still erases the id.
 */
type Stored =
  | { consent: 'no'; signUpSession?: string }
  | { consent: 'yes'; id: string; createdAt: number; signUpSession?: string };

function withSignUp<T extends Stored>(stored: T, signUpSession: string | undefined): T {
  if (signUpSession !== undefined) stored.signUpSession = signUpSession;
  return stored;
}

function parse(text: string | null): Stored | null {
  if (!text) return null;
  try {
    const value = JSON.parse(text) as Partial<{
      consent: string;
      id: string;
      createdAt: number;
      signUpSession: string;
    }>;
    const counted = typeof value?.signUpSession === 'string' ? value.signUpSession : undefined;
    if (value?.consent === 'no') return withSignUp({ consent: 'no' }, counted);
    if (
      value?.consent === 'yes' &&
      typeof value.id === 'string' &&
      typeof value.createdAt === 'number'
    ) {
      return withSignUp({ consent: 'yes', id: value.id, createdAt: value.createdAt }, counted);
    }
  } catch {
    // Corrupt: treated as never asked.
  }
  return null;
}

/** A new id, keeping which session's sign-up was already counted (#948). */
async function freshYes(signUpSession: string | undefined): Promise<Stored> {
  const stored: Stored = withSignUp(
    { consent: 'yes', id: randomId(), createdAt: Date.now() },
    signUpSession,
  );
  await writeStoredUsage(JSON.stringify(stored));
  return stored;
}

/** The stored answer, with the id renewed once older than MAX_AGE_MS. */
async function load(): Promise<Stored | null> {
  const stored = parse(await readStoredUsage());
  if (stored?.consent !== 'yes') return stored;
  const age = Date.now() - stored.createdAt;
  return age >= 0 && age < MAX_AGE_MS ? stored : freshYes(stored.signUpSession);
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

/**
 * Record the answer. Yes makes a fresh id; no erases the stored one. Both keep the counted
 * sign-up session, so off and on again does not count it a second time (#948).
 */
export async function setUsageConsent(yes: boolean): Promise<void> {
  const counted = parse(await readStoredUsage())?.signUpSession;
  if (yes) await freshYes(counted);
  else await writeStoredUsage(JSON.stringify(withSignUp({ consent: 'no' }, counted)));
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
 * Never throws. Resolves true once the event is in for today.
 */
export async function sendUsageEvent(
  event: UsageEventName,
  baseUrl: string = apiBaseUrl,
  fetchFn: typeof fetch = globalThis.fetch,
  now: () => Date = () => new Date(),
): Promise<boolean> {
  if (demoMode) return false;
  const day = now().toISOString().slice(0, 10);
  if (sent.get(event) === day) return true;
  sent.set(event, day);
  try {
    const stored = await load();
    if (stored?.consent !== 'yes') {
      sent.delete(event); // If the reader says yes later today, today still counts.
      return false;
    }
    const response = await fetchFn(`${baseUrl}/usage-events`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ event, installId: stored.id }),
    });
    if (!response.ok) sent.delete(event);
    return response.ok;
  } catch {
    sent.delete(event); // Offline: the next occasion tries again.
    return false;
  }
}

/** For tests: forget which events were sent today. */
export function resetUsageEvents(): void {
  sent.clear();
}

/**
 * Send `sign_up` for a session the API flagged as the one that created the account
 * (`session.newAccount`, #932), once per session: the flag stays on that session, so a
 * restart on another day must not count it again. Other sessions send nothing.
 */
export async function sendSignUp(
  session: { id: string; newAccount?: unknown } | undefined,
  baseUrl: string = apiBaseUrl,
  fetchFn: typeof fetch = globalThis.fetch,
  now: () => Date = () => new Date(),
): Promise<void> {
  if (demoMode || !session || session.newAccount !== true) return;
  const stored = await load();
  if (stored?.consent !== 'yes' || stored.signUpSession === session.id) return;
  if (!(await sendUsageEvent('sign_up', baseUrl, fetchFn, now))) return;
  // Read again: the answer may have changed while the event was on its way (off, or off and
  // on with a new id). The sign-up is counted either way, so record the session on whatever
  // is stored now (#953). A "No" stays without an install id; the session id is never sent.
  const latest = await load();
  if (latest) await writeStoredUsage(JSON.stringify(withSignUp(latest, session.id)));
}
