// Kinds changed on this device that the account has not confirmed yet (a PATCH failed, or
// the change was made before the sync was live). Kept on the device, so the next start sends
// them instead of adopting the account's older copy.
import { readStoredDirty, writeStoredDirty } from './storage';

export const SETTINGS_KINDS = ['sources', 'axes', 'savedFeeds'] as const;
export type SettingsKind = (typeof SETTINGS_KINDS)[number];

let dirty = new Set<SettingsKind>();
let loading: Promise<void> | undefined;
let saving: Promise<void> = Promise.resolve();

function parse(text: string | null): SettingsKind[] {
  try {
    const value: unknown = JSON.parse(text ?? 'null');
    if (typeof value !== 'object' || value === null) return [];
    const kinds = (value as { kinds?: unknown }).kinds;
    if (!Array.isArray(kinds)) return [];
    return SETTINGS_KINDS.filter((kind) => kinds.includes(kind));
  } catch {
    return [];
  }
}

/** Read the flags once per app start. Flags set before this finishes are kept too. */
export function loadDirtyKinds(): Promise<void> {
  loading ??= readStoredDirty().then((text) => {
    for (const kind of parse(text)) dirty.add(kind);
  });
  return loading;
}

/** Save after loading (so the file's flags are not lost), in order, with the latest set. */
function save() {
  saving = saving
    .then(() => loadDirtyKinds())
    .then(() => writeStoredDirty(JSON.stringify({ version: 1, kinds: [...dirty] })));
}

export function markDirty(kinds: readonly SettingsKind[]) {
  if (kinds.length === 0) return;
  for (const kind of kinds) dirty.add(kind);
  save();
}

export function clearDirty(kinds: readonly SettingsKind[]) {
  if (kinds.length === 0) return;
  for (const kind of kinds) dirty.delete(kind);
  save();
}

/** The kinds not yet confirmed by the account. Call after `loadDirtyKinds`. */
export const dirtyKinds = (): SettingsKind[] => SETTINGS_KINDS.filter((kind) => dirty.has(kind));

/** Resolves once every flag change so far is on the device. */
export const dirtySaved = (): Promise<void> => saving;

/** Forget the in-memory flags, as if the app restarted. For tests. */
export function resetDirtyMemory() {
  dirty = new Set();
  loading = undefined;
  saving = Promise.resolve();
}
