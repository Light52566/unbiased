// Kinds changed on this device that the account has not confirmed yet (a PATCH failed, or
// the change was made before the sync was live). Kept on the device, so the next start sends
// them instead of adopting the account's older copy. The flags belong to the account that
// was signed in when they were set: another account never sees them, so a change is never
// sent to an account it wasn't made under (#586).
import { readStoredDirty, writeStoredDirty } from './storage';

export const SETTINGS_KINDS = ['sources', 'axes', 'savedFeeds'] as const;
export type SettingsKind = (typeof SETTINGS_KINDS)[number];

/** The account the in-memory flags belong to; null when none is signed in. */
let account: string | null = null;
let dirty = new Set<SettingsKind>();
let loading: Promise<void> = Promise.resolve();
let saving: Promise<void> = Promise.resolve();

function parse(text: string | null): { userId: string | null; kinds: SettingsKind[] } {
  try {
    const value: unknown = JSON.parse(text ?? 'null');
    if (typeof value !== 'object' || value === null) return { userId: null, kinds: [] };
    const { userId, kinds } = value as { userId?: unknown; kinds?: unknown };
    return {
      userId: typeof userId === 'string' ? userId : null,
      kinds: Array.isArray(kinds) ? SETTINGS_KINDS.filter((kind) => kinds.includes(kind)) : [],
    };
  } catch {
    return { userId: null, kinds: [] };
  }
}

/**
 * Use the flags of `userId`, read from the device once per account. Flags stored for another
 * account are dropped (and overwritten on the next save). Flags set before this finishes are
 * kept too.
 */
export function loadDirtyKinds(userId: string): Promise<void> {
  if (account === userId) return loading;
  account = userId;
  dirty = new Set();
  loading = readStoredDirty().then((text) => {
    const stored = parse(text);
    if (account !== userId || stored.userId !== userId) return;
    for (const kind of stored.kinds) dirty.add(kind);
  });
  return loading;
}

/** Save after loading (so the file's flags are not lost), in order, with the latest set. */
function save() {
  saving = saving
    .then(() => loading)
    .then(() =>
      writeStoredDirty(JSON.stringify({ version: 1, userId: account, kinds: [...dirty] })),
    );
}

export function markDirty(kinds: readonly SettingsKind[]) {
  // Only while an account is signed in: a signed-out change stays on the device only.
  if (kinds.length === 0 || account === null) return;
  for (const kind of kinds) dirty.add(kind);
  save();
}

/** Clear flags of `userId` (the account that confirmed them); another account's are kept. */
export function clearDirty(userId: string, kinds: readonly SettingsKind[]) {
  if (kinds.length === 0 || userId !== account) return;
  for (const kind of kinds) dirty.delete(kind);
  save();
}

/** Drop every flag, on the device too (the local choices were reset). */
export function forgetDirty() {
  account = null;
  dirty = new Set();
  loading = Promise.resolve();
  save();
}

/** The kinds `userId` changed here that its account has not confirmed yet. */
export const dirtyKinds = (userId: string | null = account): SettingsKind[] =>
  userId !== null && userId === account ? SETTINGS_KINDS.filter((kind) => dirty.has(kind)) : [];

/** Resolves once every flag change so far is on the device. */
export const dirtySaved = (): Promise<void> => saving;

/** Forget the in-memory flags, as if the app restarted. For tests. */
export function resetDirtyMemory() {
  account = null;
  dirty = new Set();
  loading = Promise.resolve();
  saving = Promise.resolve();
}
