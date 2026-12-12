import type { UserSettingsInput } from '@unbiased/shared';

/**
 * Apply the same change again, on top of whatever the device holds now, and return the
 * changed kind. Sync calls it after adopting another device's newer copy (a 409 on PATCH),
 * so the change is redone on that copy instead of replacing it.
 */
export type RedoChange = () => UserSettingsInput;

type Push = (input: UserSettingsInput, redo: RedoChange) => void;

// Where a local change goes besides the device. Null while signed out (device only); the
// account sync sets it once the first sign-in import is done. Kept apart from sync.ts so the
// prefs stores can call it without importing each other.
let push: Push | null = null;

export function setSettingsPush(next: Push | null) {
  push = next;
}

/** Drop the kinds that can't be sent. */
export const definedKinds = (input: UserSettingsInput): UserSettingsInput =>
  Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined));

/** Send a changed kind to the account, when signed in. Kinds that can't be sent are skipped. */
export function pushSettings(input: UserSettingsInput, redo: RedoChange) {
  if (!push) return;
  const defined = definedKinds(input);
  if (Object.keys(defined).length > 0) push(defined, () => definedKinds(redo()));
}
