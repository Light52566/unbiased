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
  const file = folder.createFile(freeName(folder, name), 'application/json');
  await file.write(text);
  return true;
}

/**
 * `name`, or `name-2`, `name-3`… (before the extension) when the folder already has a
 * file by that name: `createFile` refuses to reuse one.
 */
function freeName(folder: Directory, name: string): string {
  const taken = new Set(folder.list().map((entry) => entry.name));
  const dot = name.lastIndexOf('.');
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
  let candidate = name;
  for (let n = 2; taken.has(candidate); n++) candidate = `${stem}-${n}${ext}`;
  return candidate;
}
