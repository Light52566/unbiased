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
  clearDirty,
  dirtyKinds,
  forgetDirty,
  loadDirtyKinds,
  markDirty,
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
import { definedKinds, setSettingsPush, type RedoChange } from './push';
import { readStoredOwner, writeStoredOwner } from './storage';

/** Bumped on every start and stop, so an answer for an earlier session is dropped. */
let generation = 0;
/** The account being synced; dirty flags are set and cleared for it only. */
let userOfSync: string | null = null;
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

/** Put one kind's document on the device in place of its copy. */
function replaceLocal(input: UserSettingsInput) {
  if (input.sources) replaceSourcePrefs(sourcePrefsFrom(input.sources));
  if (input.axes) replaceAxisPrefs(axisPrefsFrom(input.axes));
  if (input.savedFeeds) replaceSavedFeeds(savedFeedsFrom(input.savedFeeds));
}

/**
 * Replace each local copy the account has with the account's, except the kinds changed on
 * this device that the account has not confirmed yet: those are newer and are being sent.
 * Kinds in `redone` are replaced anyway, because their change is redone on top after.
 */
function adopt(settings: UserSettings, redone: ReadonlySet<SettingsKind> = new Set()) {
  const pending = new Set(dirtyKinds(userOfSync));
  for (const kind of SETTINGS_KINDS) {
    const doc = settings[kind];
    if (doc && (!pending.has(kind) || redone.has(kind))) replaceLocal({ [kind]: doc.data });
  }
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
  return definedKinds({
    sources: sourceDocument(getSourcePrefs()),
    axes: axisDocument(getAxisPrefs()),
    savedFeeds: savedFeedsDocument(getSavedFeeds()),
  });
}

/** The account's `updatedAt` per kind as last read (null: none saved), sent as `ifUpdatedAt`. */
let versions: SettingsPrecondition = {};

/** Take the account's copy of every kind it has, and remember which version that was. */
function adoptAll(settings: UserSettings, redone?: ReadonlySet<SettingsKind>) {
  adopt(settings, redone);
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

/** Resolves true once the account has confirmed the change. */
async function send(entry: Pending, mine: number): Promise<boolean> {
  queue = queue.filter((other) => other !== entry);
  if (mine !== generation) return false;
  try {
    await patch(entry.input, mine);
  } catch (error) {
    if (!isConflict(error)) throw error;
    // Another device changed this kind first. Take its copy and redo this change (and the
    // ones still queued, which the adopt also replaced) on top, then try once more. If that
    // conflicts too, the kind stays dirty: the device keeps the redone change (a refresh does
    // not adopt dirty kinds) and the account gets it with the next change of that kind, or on
    // the next start.
    const settings = await accountApi.getSettings();
    if (mine !== generation) return false;
    const redoing = [entry, ...queue];
    adoptAll(settings, new Set(redoing.flatMap((pending) => kindsOf(pending.input))));
    for (const pending of redoing) pending.input = pending.redo();
    await patch(entry.input, mine);
  }
  return mine === generation;
}

function write(input: UserSettingsInput, redo: RedoChange) {
  sent += 1;
  const id = sent;
  const mine = generation;
  const userId = userOfSync;
  const kinds = kindsOf(input);
  // Pending until the account confirms it; a failure leaves the kind dirty, so the next
  // start (or the next change of that kind) sends the device copy again.
  markDirty(kinds);
  for (const kind of kinds) lastWrite[kind] = id;
  const entry: Pending = { input, redo };
  queue.push(entry);
  // Sent in order, so the account ends on the last change.
  writes = writes
    .then(() => send(entry, mine))
    .then(
      (confirmed) => {
        if (confirmed && userId !== null)
          clearDirty(
            userId,
            kinds.filter((kind) => lastWrite[kind] === id),
          );
      },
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
export async function startSettingsSync(userId: string): Promise<void> {
  const mine = ++generation;
  live = false;
  userOfSync = userId;
  setSettingsPush(hold);
  versions = {};
  queue = [];
  // Only this account's flags load: another account's never get sent to this one.
  const [owner] = await Promise.all([readStoredOwner(), loadLocal(), loadDirtyKinds(userId)]);
  if (mine !== generation) return;
  // Choices synced with another account (its sign-out was missed) are not this reader's,
  // and neither are flags held for them meanwhile.
  if (owner !== null && owner !== userId) {
    resetLocal();
    clearDirty(userId, SETTINGS_KINDS);
  }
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
  // The account's versions first, so the offline changes are sent against them.
  adoptAll(settings);
  const pending = dirtyKinds(userId);
  if (pending.length > 0) {
    const local = localSettings();
    const offline: UserSettingsInput = Object.fromEntries(
      pending.map((kind) => [kind, local[kind]]),
    );
    // On a conflict the offline change is put back over the other device's copy.
    write(offline, () => {
      replaceLocal(offline);
      return offline;
    });
  }
  live = true;
  setSettingsPush(write);
}

/**
 * Signed in (app start or sign-in): record this reader as the owner of the device's choices
 * if no owner is stored yet. A reader who signed in before the owner record existed (#626)
 * gets one here even when the sync cannot start yet (a v1 source list waiting for the
 * sources), so their sign-out resets the device too. A stored owner is left as is for
 * `startSettingsSync` to check.
 */
export async function claimAccountSettings(userId: string): Promise<void> {
  const mine = generation;
  const owner = await readStoredOwner();
  // A start or a sign-out meanwhile handles the owner itself.
  if (owner !== null || mine !== generation) return;
  await writeStoredOwner(userId);
}

/** Load the account's copy again (app back in front, pull to refresh). */
export async function refreshSettings(): Promise<void> {
  if (!live) return;
  const mine = generation;
  // Counted before waiting: a change queued while the earlier writes finish may still be
  // queued or in flight when the answer comes, and adopting would reset its `versions`.
  const before = sent;
  await writes;
  let settings: UserSettings;
  try {
    settings = await accountApi.getSettings();
  } catch {
    return;
  }
  // A change made since the refresh began is newer than this answer, and may not be
  // confirmed yet; the next refresh catches up.
  if (mine !== generation || !live || sent !== before || queue.length > 0) return;
  adoptAll(settings);
}

/** Sync ends (signed out, or another reader signed in): back to device only. */
export function stopSettingsSync() {
  generation += 1;
  live = false;
  setSettingsPush(null);
}

/**
 * Bumped on every sign-in. Separate from `generation`: the start can come later (it waits for
 * the device copy to load), and bumping `generation` here could drop a start already running.
 */
let signIns = 0;

/** A reader signed in: a sign-out reset still in flight must leave the choices alone. */
export function noteSignIn() {
  signIns += 1;
}

/**
 * Signed out: if the device's choices were synced with an account, reset them to defaults
 * so the next reader neither sees them nor uploads them to their own account. Choices made
 * by a reader who never signed in are kept.
 */
export async function forgetAccountSettings(): Promise<void> {
  const mine = generation;
  const signedIn = signIns;
  const [owner] = await Promise.all([readStoredOwner(), loadLocal()]);
  // A sign-in meanwhile does its own check, even if its start has not run yet (#625).
  if (owner === null || mine !== generation || signedIn !== signIns) return;
  resetLocal();
  forgetDirty();
  await writeStoredOwner(null);
}
