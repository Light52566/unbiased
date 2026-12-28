// Whether this install has seen the first-run introduction to bias scores (#889): a small
// file in the app's document directory on iOS/Android, localStorage on web (as for
// settings/storage.ts). Per device, never synced, so a new install shows it again.
import { File, Paths } from 'expo-file-system';
import { Platform } from 'react-native';

const NAME = 'unbiased.intro-seen.v1.txt';

/** True once the intro was finished or skipped on this device. False when unknown. */
export async function readIntroSeen(): Promise<boolean> {
  try {
    if (Platform.OS === 'web') return globalThis.localStorage?.getItem(NAME) === '1';
    const file = new File(Paths.document, NAME);
    return file.exists && (await file.text()) === '1';
  } catch {
    return false;
  }
}

/** Remember that the intro was seen. Failures are swallowed: it shows again next start. */
export async function writeIntroSeen(): Promise<void> {
  try {
    if (Platform.OS === 'web') {
      globalThis.localStorage?.setItem(NAME, '1');
      return;
    }
    const file = new File(Paths.document, NAME);
    if (!file.exists) file.create();
    await file.write('1');
  } catch {
    // Read-only or full storage: nothing else depends on this flag.
  }
}
