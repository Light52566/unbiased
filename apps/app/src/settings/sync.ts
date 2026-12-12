// Keeps the reader's sources, region, axes and saved feeds in step with their account
// (`/me/settings`) while signed in. The device files stay as an offline cache; signed out,
// nothing here runs and the choices stay on the device only.
import type { UserSettings, UserSettingsInput } from '@unbiased/shared';

import { getAxisPrefs, loadAxisPrefs, replaceAxisPrefs } from '@/axes/useAxisPrefs';
import { getSavedFeeds, loadSavedFeeds, replaceSavedFeeds } from '@/savedFeeds/useSavedFeeds';
import { getSourcePrefs, loadSourcePrefs, replaceSourcePrefs } from '@/sources/useSourcePrefs';

import { accountApi } from './api';
import {
  clearDirty,
  dirtyKinds,
  loadDirtyKinds,
  markDirty,
  SETTINGS_KINDS,
  type SettingsKind,
} from './dirty';
import {
  axisDocument,
  axisPrefsFrom,
  savedFeedsDocument,
  savedFeedsFrom,
  sourceDocument,
  sourcePrefsFrom,
} from './documents';
import { setSettingsPush } from './push';

/** Bumped on every start and stop, so an answer for an earlier session is dropped. */
let generation = 0;
/** True once the sign-in import is done and changes are written through. */
let live = false;
/** Changes sent since start; a refresh started before one of them is stale. */
let sent = 0;
/** Writes in flight, so a refresh can wait for them instead of reading an older copy. */
let writes: Promise<unknown> = Promise.resolve();
/** The last write queued for each kind, so an older write's success does not clear a newer one. */
const lastWrite: Partial<Record<SettingsKind, number>> = {};

const kindsOf = (input: UserSettingsInput) =>
  SETTINGS_KINDS.filter((kind) => input[kind] !== undefined);

/**
 * Replace each local copy the account has with the account's, except the kinds changed on
 * this device that the account has not confirmed yet: those are newer and are being sent.
 */
function adopt(settings: UserSettings) {
  const pending = new Set(dirtyKinds());
  if (settings.sources && !pending.has('sources')) {
    replaceSourcePrefs(sourcePrefsFrom(settings.sources.data));
  }
  if (settings.axes && !pending.has('axes')) replaceAxisPrefs(axisPrefsFrom(settings.axes.data));
  if (settings.savedFeeds && !pending.has('savedFeeds')) {
    replaceSavedFeeds(savedFeedsFrom(settings.savedFeeds.data));
  }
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

function write(input: UserSettingsInput) {
  sent += 1;
  const id = sent;
  const kinds = kindsOf(input);
  // Pending until the account confirms it; a failure leaves the kind dirty, so the next
  // start (or the next change of that kind) sends the device copy again.
  markDirty(kinds);
  for (const kind of kinds) lastWrite[kind] = id;
  // Sent in order, so the account ends on the last change.
  writes = writes
    .then(() => accountApi.patchSettings(input))
    .then(
      () => clearDirty(kinds.filter((kind) => lastWrite[kind] === id)),
      () => undefined,
    );
}

/** Signed in but not live yet (starting, or offline): keep the change for the next start. */
function hold(input: UserSettingsInput) {
  markDirty(kindsOf(input));
}

/**
 * On sign-in (and on each app start while signed in): upload this device's choices to the
 * account, which keeps only the kinds it has none of yet, then take what the account holds.
 * So the first device to sign in seeds the account and every later one adopts it. Kinds
 * changed here that the account never confirmed (made offline) are sent again instead of
 * adopted. After this, each change is written through. Call once the device copy has loaded
 * and a v1 source list has been converted, so it is not left out of the upload.
 */
export async function startSettingsSync(): Promise<void> {
  const mine = ++generation;
  live = false;
  setSettingsPush(hold);
  await Promise.all([loadSourcePrefs(), loadAxisPrefs(), loadSavedFeeds(), loadDirtyKinds()]);
  if (mine !== generation) return;
  let settings: UserSettings;
  try {
    settings = await accountApi.importSettings(localSettings());
  } catch {
    // Offline or no server: stay on the device copy; the next start tries again.
    return;
  }
  if (mine !== generation) return;
  const pending = dirtyKinds();
  if (pending.length > 0) {
    const local = localSettings();
    write(Object.fromEntries(pending.map((kind) => [kind, local[kind]])));
  }
  adopt(settings);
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
  adopt(settings);
}

/** Signed out: back to device only. The local copy stays as it is. */
export function stopSettingsSync() {
  generation += 1;
  live = false;
  setSettingsPush(null);
}
