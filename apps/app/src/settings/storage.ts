// Which account the device's sources, axes and saved feeds were last synced with, so another
// reader signing in on this device never gets them uploaded (#586). A small file in the app's
// document directory on iOS/Android, localStorage on web (as for axes/storage.ts).
import { File, Paths } from 'expo-file-system';
import { Platform } from 'react-native';

const NAME = 'unbiased.settings-owner.v1.txt';

/** The stored user id, or null when no account has synced on this device or it can't be read. */
export async function readStoredOwner(): Promise<string | null> {
  try {
    if (Platform.OS === 'web') return globalThis.localStorage?.getItem(NAME) || null;
    const file = new File(Paths.document, NAME);
    return file.exists ? (await file.text()) || null : null;
  } catch {
    return null;
  }
}

/** Record the user id, or forget it with null. Failures are swallowed. */
export async function writeStoredOwner(userId: string | null): Promise<void> {
  try {
    if (Platform.OS === 'web') {
      if (userId === null) globalThis.localStorage?.removeItem(NAME);
      else globalThis.localStorage?.setItem(NAME, userId);
      return;
    }
    const file = new File(Paths.document, NAME);
    if (userId === null) {
      if (file.exists) file.delete();
      return;
    }
    if (!file.exists) file.create();
    await file.write(userId);
  } catch {
    // Read-only or full storage: the next sign-in checks again.
  }
}
