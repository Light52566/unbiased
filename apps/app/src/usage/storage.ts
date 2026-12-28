// Where the usage-events answer and its install id are kept (#920): a small file in the app's
// document directory on iOS/Android, localStorage on web (as for intro/storage.ts). Per
// device, never synced. events.ts gives it meaning; tests replace this module (setup.ts).
import { File, Paths } from 'expo-file-system';
import { Platform } from 'react-native';

const NAME = 'unbiased.usage-events.v1';

/** The stored text, or null when there is none or it can't be read. */
export async function readStoredUsage(): Promise<string | null> {
  try {
    if (Platform.OS === 'web') return globalThis.localStorage?.getItem(NAME) ?? null;
    const file = new File(Paths.document, NAME);
    return file.exists ? await file.text() : null;
  } catch {
    return null;
  }
}

/** Replace the stored text. Failures are swallowed: the question is asked again next start. */
export async function writeStoredUsage(text: string): Promise<void> {
  try {
    if (Platform.OS === 'web') {
      globalThis.localStorage?.setItem(NAME, text);
      return;
    }
    const file = new File(Paths.document, NAME);
    if (!file.exists) file.create();
    await file.write(text);
  } catch {
    // Read-only or full storage.
  }
}
