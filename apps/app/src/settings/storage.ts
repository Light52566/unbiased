// Which settings kinds have changes the account has not confirmed yet (see dirty.ts): a JSON
// file in the app's document directory on iOS/Android, localStorage on web (as for
// sources/storage.ts).
import { File, Paths } from 'expo-file-system';
import { Platform } from 'react-native';

const NAME = 'unbiased.settings-dirty.v1.json';

/** The stored text, or null when nothing was saved yet or it can't be read. */
export async function readStoredDirty(): Promise<string | null> {
  try {
    if (Platform.OS === 'web') return globalThis.localStorage?.getItem(NAME) ?? null;
    const file = new File(Paths.document, NAME);
    return file.exists ? await file.text() : null;
  } catch {
    return null;
  }
}

/** Replace the stored text. Failures are swallowed: the flags still apply this session. */
export async function writeStoredDirty(text: string): Promise<void> {
  try {
    if (Platform.OS === 'web') {
      globalThis.localStorage?.setItem(NAME, text);
      return;
    }
    const file = new File(Paths.document, NAME);
    if (!file.exists) file.create();
    await file.write(text);
  } catch {
    // Read-only or full storage: keep going with the in-memory flags.
  }
}
