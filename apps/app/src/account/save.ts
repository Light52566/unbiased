// iOS and Android: the reader picks a folder (Files on iOS, the storage picker on Android)
// and the export is written there. The web build uses save.web.ts instead.
import { Directory } from 'expo-file-system';

/** Save `text` as `name`. Resolves false when the reader closed the picker without choosing. */
export async function saveJsonFile(name: string, text: string): Promise<boolean> {
  let folder: Directory;
  try {
    folder = await Directory.pickDirectoryAsync();
  } catch {
    return false;
  }
  const file = folder.createFile(name, 'application/json');
  await file.write(text);
  return true;
}
