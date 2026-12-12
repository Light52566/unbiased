// Small settings files in the app's document directory on iOS/Android, localStorage on web
// (as for axes/storage.ts and sources/storage.ts):
// - which account the device's sources, axes and saved feeds were last synced with, so
//   another reader signing in on this device never gets them uploaded (#586);
// - which settings kinds have changes the account has not confirmed yet (see dirty.ts).
import { File, Paths } from 'expo-file-system';
import { Platform } from 'react-native';

const OWNER = 'unbiased.settings-owner.v1.txt';
const DIRTY = 'unbiased.settings-dirty.v1.json';

/** The stored text, or null when nothing was saved yet or it can't be read. */
async function readText(name: string): Promise<string | null> {
  try {
    if (Platform.OS === 'web') return globalThis.localStorage?.getItem(name) || null;
    const file = new File(Paths.document, name);
    return file.exists ? (await file.text()) || null : null;
  } catch {
    return null;
  }
}

/** Replace the stored text, or delete it with null. Failures are swallowed. */
async function writeText(name: string, text: string | null): Promise<void> {
  try {
    if (Platform.OS === 'web') {
      if (text === null) globalThis.localStorage?.removeItem(name);
      else globalThis.localStorage?.setItem(name, text);
      return;
    }
    const file = new File(Paths.document, name);
    if (text === null) {
      if (file.exists) file.delete();
      return;
    }
    if (!file.exists) file.create();
    await file.write(text);
  } catch {
    // Read-only or full storage: the in-memory state still applies; the next start checks again.
  }
}

/** The stored user id, or null when no account has synced on this device or it can't be read. */
export const readStoredOwner = (): Promise<string | null> => readText(OWNER);

/** Record the user id, or forget it with null. */
export const writeStoredOwner = (userId: string | null): Promise<void> => writeText(OWNER, userId);

/** The stored dirty flags as text, or null. */
export const readStoredDirty = (): Promise<string | null> => readText(DIRTY);

/** Replace the stored dirty flags. */
export const writeStoredDirty = (text: string): Promise<void> => writeText(DIRTY, text);
