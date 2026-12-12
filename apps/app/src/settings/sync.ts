// Keeps the reader's sources, region, axes and saved feeds in step with their account
// (`/me/settings`) while signed in. The device files stay as an offline cache. Signing out
// resets them to defaults, so the next reader on the device never inherits them; a reader who
// never signs in keeps them on the device only.
import {
  ApiError,
  SETTINGS_KINDS,
  type SettingsPrecondition,
  type UserSettings,
  type UserSettingsInput,
} from '@unbiased/shared';

import { DEFAULT_AXIS_PREFS } from '@/axes/prefs';
import { getAxisPrefs, loadAxisPrefs, replaceAxisPrefs } from '@/axes/useAxisPrefs';
import { getSavedFeeds, loadSavedFeeds, replaceSavedFeeds } from '@/savedFeeds/useSavedFeeds';
import { DEFAULT_PREFS } from '@/sources/prefs';
import { getSourcePrefs, loadSourcePrefs, replaceSourcePrefs } from '@/sources/useSourcePrefs';

import { accountApi } from './api';
import {
  axisDocument,
  axisPrefsFrom,
  savedFeedsDocument,
  savedFeedsFrom,
  sourceDocument,
  sourcePrefsFrom,
} from './documents';
import { setSettingsPush, type RedoChange } from './push';
import { readStoredOwner, writeStoredOwner } from './storage';

/** Bumped on every start and stop, so an answer for an earlier session is dropped. */
let generation = 0;
/** True once the sign-in import is done and changes are written through. */
let live = false;
/** Changes sent since start; a refresh started before one of them is stale. */
let sent = 0;
/** Writes in flight, so a refresh can wait for them instead of reading an older copy. */
let writes: Promise<unknown> = Promise.resolve();

/** Replace each local copy the account has with the account's. */
function adopt(settings: UserSettings) {
  if (settings.sources) replaceSourcePrefs(sourcePrefsFrom(settings.sources.data));
  if (settings.axes) replaceAxisPrefs(axisPrefsFrom(settings.axes.data));
  if (settings.savedFeeds) replaceSavedFeeds(savedFeedsFrom(settings.savedFeeds.data));
}

const loadLocal = () => Promise.all([loadSourcePrefs(), loadAxisPrefs(), loadSavedFeeds()]);

/** Back to the defaults a new install has, on the device too. Nothing is sent. */
function resetLocal() {
  replaceSourcePrefs(DEFAULT_PREFS);
  replaceAxisPrefs(DEFAULT_AXIS_PREFS);
  replaceSavedFeeds([]);
}

/** This device's choices as an upload. A v1 source list not yet converted is left out. */
export function localSettings(): UserSettingsInput {
  const input: UserSettingsInput = {
    sources: sourceDocument(getSourcePrefs()),
    axes: axisDocument(getAxisPrefs()),
    savedFeeds: savedFeedsDocument(getSavedFeeds()),
  };
  return Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined));
}

/** The account's `updatedAt` per kind as last read (null: none saved), sent as `ifUpdatedAt`. */
let versions: SettingsPrecondition = {};

/** Take the account's copy of every kind it has, and remember which version that was. */
function adoptAll(settings: UserSettings) {
  adopt(settings);
  for (const kind of SETTINGS_KINDS) versions[kind] = settings[kind]?.updatedAt ?? null;
}

interface Pending {
  input: UserSettingsInput;
  redo: RedoChange;
}
/** Changes queued behind the one being sent. */
let queue: Pending[] = [];

const isConflict = (error: unknown) =>
  error instanceof ApiError && error.status === 409 && error.code === 'conflict';

/** PATCH the kinds given, on the condition that nobody changed them since we last read them. */
async function patch(input: UserSettingsInput, mine: number) {
  const kinds = SETTINGS_KINDS.filter((kind) => input[kind] !== undefined);
  if (kinds.length === 0) return;
  const ifUpdatedAt = Object.fromEntries(kinds.map((kind) => [kind, versions[kind] ?? null]));
  const settings = await accountApi.patchSettings({ ...input, ifUpdatedAt });
  if (mine !== generation) return;
  // Only the kinds written: the device has not adopted the others at these versions.
  for (const kind of kinds) versions[kind] = settings[kind]?.updatedAt ?? null;
}

async function send(entry: Pending, mine: number) {
  queue = queue.filter((other) => other !== entry);
  if (mine !== generation) return;
  try {
    await patch(entry.input, mine);
  } catch (error) {
    if (!isConflict(error)) throw error;
    // Another device changed this kind first. Take its copy and redo this change (and the
    // ones still queued, which the adopt also replaced) on top, then try once more.
    const settings = await accountApi.getSettings();
    if (mine !== generation) return;
    adoptAll(settings);
    for (const pending of [entry, ...queue]) pending.input = pending.redo();
    await patch(entry.input, mine);
  }
}

function write(input: UserSettingsInput, redo: RedoChange) {
  sent += 1;
  const mine = generation;
  const entry: Pending = { input, redo };
  queue.push(entry);
  // Sent in order, so the account ends on the last change. A failure leaves the device copy
  // newer; the next change of that kind sends it again.
  writes = writes.then(() => send(entry, mine)).catch(() => undefined);
}

/**
 * On sign-in (and on each app start while signed in): upload this device's choices to the
 * account, which keeps only the kinds it has none of yet, then take what the account holds.
 * So the first device to sign in seeds the account and every later one adopts it. After
 * this, each change is written through. Call once the device copy has loaded and a v1
 * source list has been converted, so it is not left out of the upload.
 */
export async function startSettingsSync(userId: string): Promise<void> {
  const mine = ++generation;
  live = false;
  setSettingsPush(null);
  versions = {};
  queue = [];
  const [owner] = await Promise.all([readStoredOwner(), loadLocal()]);
  if (mine !== generation) return;
  // Choices synced with another account (its sign-out was missed) are not this reader's.
  if (owner !== null && owner !== userId) resetLocal();
  await writeStoredOwner(userId);
  if (mine !== generation) return;
  let settings: UserSettings;
  try {
    settings = await accountApi.importSettings(localSettings());
  } catch {
    // Offline or no server: stay on the device copy; the next start tries again.
    return;
  }
  if (mine !== generation) return;
  adoptAll(settings);
  live = true;
  setSettingsPush(write);
}

/** Load the account's copy again (app back in front, pull to refresh). */
export async function refreshSettings(): Promise<void> {
  if (!live) return;
  const mine = generation;
  await writes;
  const before = sent;
  let settings: UserSettings;
  try {
    settings = await accountApi.getSettings();
  } catch {
    return;
  }
  // A change made meanwhile is newer than this answer; the next refresh catches up.
  if (mine !== generation || !live || sent !== before) return;
  adoptAll(settings);
}

/** Sync ends (signed out, or another reader signed in): back to device only. */
export function stopSettingsSync() {
  generation += 1;
  live = false;
  setSettingsPush(null);
}

/**
 * Signed out: if the device's choices were synced with an account, reset them to defaults
 * so the next reader neither sees them nor uploads them to their own account. Choices made
 * by a reader who never signed in are kept.
 */
export async function forgetAccountSettings(): Promise<void> {
  const mine = generation;
  const [owner] = await Promise.all([readStoredOwner(), loadLocal()]);
  // A sign-in started meanwhile does its own check.
  if (owner === null || mine !== generation) return;
  resetLocal();
  await writeStoredOwner(null);
}
