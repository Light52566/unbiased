// Where the reader's saved feeds live until accounts exist (#502): a JSON file in the app's
// document directory on iOS/Android, localStorage on web (as for axes/storage.ts).
import { File, Paths } from 'expo-file-system';
import { Platform } from 'react-native';

const NAME = 'unbiased.saved-feeds.v1.json';

/** The stored text, or null when nothing was saved yet or it can't be read. */
export async function readStoredFeeds(): Promise<string | null> {
  try {
    if (Platform.OS === 'web') return globalThis.localStorage?.getItem(NAME) ?? null;
    const file = new File(Paths.document, NAME);
    return file.exists ? await file.text() : null;
  } catch {
    return null;
  }
}

/** Replace the stored text. Failures are swallowed: the feeds still apply this session. */
export async function writeStoredFeeds(text: string): Promise<void> {
  try {
    if (Platform.OS === 'web') {
      globalThis.localStorage?.setItem(NAME, text);
      return;
    }
    const file = new File(Paths.document, NAME);
    if (!file.exists) file.create();
    await file.write(text);
  } catch {
    // Read-only or full storage: keep going with the in-memory list.
  }
}
