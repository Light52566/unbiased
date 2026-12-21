// Anonymous install id for the admin dashboard's active-user count. A random v4 UUID made on
// first launch and kept like the other preferences (a file on iOS/Android, localStorage on
// web). It carries no account, device or IP data; the API stores only its SHA-256.
// Readers can turn the count off in Settings (#672): the stored id is then replaced by `off`
// and no id is sent until they turn it back on.
// The id is stored with its creation time and replaced by a fresh, unlinkable one once it is
// older than MAX_AGE_MS, so it is renewed at least every 13 months (CNIL audience measurement
// exemption, #732). Ids stored before that (a bare UUID, age unknown) are replaced too.
import { CLIENT_ID_HEADER } from '@unbiased/shared';
import { File, Paths } from 'expo-file-system';
import { Platform } from 'react-native';

const NAME = 'unbiased.client-id.v1';
const OFF = 'off';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const DAY_MS = 24 * 60 * 60 * 1000;
/** 390 days: shorter than any run of 13 calendar months (at least 393 days). */
export const MAX_AGE_MS = 390 * DAY_MS;

type Stored = { id: string; createdAt: number };

/** The stored id and its creation time, or null for anything else (missing, legacy, corrupt). */
function parse(text: string): Stored | null {
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== 'object' || value === null) return null;
    const { id, createdAt } = value as Partial<Stored>;
    if (typeof id !== 'string' || !UUID.test(id)) return null;
    if (typeof createdAt !== 'number' || !Number.isFinite(createdAt)) return null;
    return { id, createdAt };
  } catch {
    return null;
  }
}

/** A fresh id, stored with the current time. */
async function fresh(): Promise<string> {
  const id = randomId();
  await write(JSON.stringify({ id, createdAt: Date.now() } satisfies Stored));
  return id;
}

/** A random v4 UUID. Not a secret, so Math.random is an acceptable fallback. */
export function randomId(): string {
  const bytes = new Uint8Array(16);
  if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(bytes);
  else for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

async function read(): Promise<string | null> {
  try {
    if (Platform.OS === 'web') return globalThis.localStorage?.getItem(NAME) ?? null;
    const file = new File(Paths.document, NAME);
    return file.exists ? await file.text() : null;
  } catch {
    return null;
  }
}

async function write(text: string): Promise<void> {
  try {
    if (Platform.OS === 'web') {
      globalThis.localStorage?.setItem(NAME, text);
      return;
    }
    const file = new File(Paths.document, NAME);
    if (!file.exists) file.create();
    await file.write(text);
  } catch {
    // Not stored: this launch counts under a fresh id.
  }
}

let pending: Promise<string | null> | undefined;

/**
 * This install's id, made and stored on first use and renewed once older than MAX_AGE_MS;
 * null when the reader turned counting off (renewal never turns counting back on).
 */
export function clientId(): Promise<string | null> {
  pending ??= (async () => {
    const text = (await read())?.trim();
    if (text === OFF) return null;
    const stored = text ? parse(text) : null;
    const age = stored ? Date.now() - stored.createdAt : NaN;
    // A creation time in the future (clock moved back) counts as expired too.
    if (stored && age >= 0 && age < MAX_AGE_MS) return stored.id;
    return fresh();
  })();
  return pending;
}

/** Whether this device is counted in the active-user figures (on unless turned off). */
export async function deviceCounted(): Promise<boolean> {
  return (await clientId()) !== null;
}

/**
 * Turn the active-user count on or off for this device. Off erases the stored id, so turning
 * it back on starts a fresh one that can't be linked to the old.
 */
export async function setDeviceCounted(counted: boolean): Promise<void> {
  if (counted) {
    const next = fresh();
    pending = next;
    await next;
    return;
  }
  pending = Promise.resolve(null);
  await write(OFF);
}

/** For tests: forget the id read in this process. */
export function resetClientId(): void {
  pending = undefined;
}

/** `fetch` that adds the install id header to GET /feed requests, unless counting is off. */
export function withClientId(fetchFn: () => typeof fetch): typeof fetch {
  return async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!/\/feed(\?|$)/.test(url)) return fetchFn()(input, init);
    const id = await clientId();
    if (id === null) return fetchFn()(input, init);
    const headers = new Headers(init?.headers);
    headers.set(CLIENT_ID_HEADER, id);
    return fetchFn()(input, { ...init, headers });
  };
}
