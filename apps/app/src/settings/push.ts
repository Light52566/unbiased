import type { UserSettingsInput } from '@unbiased/shared';

// Where a local change goes besides the device. Null while signed out (device only); the
// account sync sets it once the first sign-in import is done. Kept apart from sync.ts so the
// prefs stores can call it without importing each other.
let push: ((input: UserSettingsInput) => void) | null = null;

export function setSettingsPush(next: ((input: UserSettingsInput) => void) | null) {
  push = next;
}

/** Send a changed kind to the account, when signed in. Kinds that can't be sent are skipped. */
export function pushSettings(input: UserSettingsInput) {
  if (!push) return;
  const defined = Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined));
  if (Object.keys(defined).length > 0) push(defined);
}
