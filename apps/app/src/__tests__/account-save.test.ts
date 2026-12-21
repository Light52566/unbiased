import { Directory } from 'expo-file-system';

import { exportFileName } from '@/account/api';
import { saveJsonFile } from '@/account/save';

jest.mock('expo-file-system', () => ({
  ...jest.requireActual('expo-file-system'),
  Directory: { pickDirectoryAsync: jest.fn() },
}));
const pickDirectory = jest.mocked(Directory.pickDirectoryAsync);

/** A folder that, like the real one, refuses to create a file whose name is taken. */
function fakeFolder() {
  const files = new Map<string, string>();
  const folder = {
    list: () => [...files.keys()].map((name) => ({ name })),
    createFile: (name: string, _type: string | null) => {
      if (files.has(name)) throw new Error(`${name} already exists`);
      files.set(name, '');
      return { write: async (text: string) => void files.set(name, text) };
    },
  };
  pickDirectory.mockResolvedValue(folder as unknown as Directory);
  return files;
}

describe('saving the data export on iOS/Android', () => {
  it('saves twice into the same folder without error, keeping both files', async () => {
    const files = fakeFolder();
    const name = 'unbiased-account-2026-12-21-221530.json';

    await expect(saveJsonFile(name, '{"n":1}')).resolves.toBe(true);
    await expect(saveJsonFile(name, '{"n":2}')).resolves.toBe(true);
    await expect(saveJsonFile(name, '{"n":3}')).resolves.toBe(true);

    expect([...files]).toEqual([
      [name, '{"n":1}'],
      ['unbiased-account-2026-12-21-221530-2.json', '{"n":2}'],
      ['unbiased-account-2026-12-21-221530-3.json', '{"n":3}'],
    ]);
  });

  it('resolves false when the reader closes the picker', async () => {
    pickDirectory.mockRejectedValue(new Error('cancelled'));

    await expect(saveJsonFile('x.json', '{}')).resolves.toBe(false);
  });
});

describe('export file name', () => {
  it('carries the date and time, so downloads on the same day differ', () => {
    const morning = exportFileName(new Date('2026-12-21T08:05:09.123Z'));
    const evening = exportFileName(new Date('2026-12-21T22:15:30.000Z'));

    expect(morning).toBe('unbiased-account-2026-12-21-080509.json');
    expect(evening).toBe('unbiased-account-2026-12-21-221530.json');
  });
});
