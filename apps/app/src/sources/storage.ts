// Where the reader's source choice lives until accounts exist: a JSON file in the app's
// document directory on iOS/Android, localStorage on web. expo-file-system ships in every
// Expo build (the `expo` package depends on it), so this adds no native code.
import { File, Paths } from 'expo-file-system';
import { Platform } from 'react-native';

const NAME = 'unbiased.sources.v1.json';

/** The stored text, or null when nothing was saved yet or it can't be read. */
export async function readStored(): Promise<string | null> {
  try {
    if (Platform.OS === 'web') return globalThis.localStorage?.getItem(NAME) ?? null;
    const file = new File(Paths.document, NAME);
    return file.exists ? await file.text() : null;
  } catch {
    return null;
  }
}

/** Replace the stored text. Failures are swallowed: the choice still applies this session. */
export async function writeStored(text: string): Promise<void> {
  try {
    if (Platform.OS === 'web') {
      globalThis.localStorage?.setItem(NAME, text);
      return;
    }
    const file = new File(Paths.document, NAME);
    if (!file.exists) file.create();
    await file.write(text);
  } catch {
    // Read-only or full storage: keep going with the in-memory choice.
  }
}
