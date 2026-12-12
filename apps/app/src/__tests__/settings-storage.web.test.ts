// settings/storage.ts on web, where it keeps the settings owner and dirty flags in
// localStorage. setup.ts swaps it for an in-memory stand-in, so the real module is loaded here.
import type * as SettingsStorage from '@/settings/storage';

const storage = jest.requireActual<typeof SettingsStorage>('@/settings/storage');

const OWNER = 'unbiased.settings-owner.v1.txt';
const DIRTY = 'unbiased.settings-dirty.v1.json';

describe('settings storage on web', () => {
  beforeEach(() => localStorage.clear());

  it('reads null before anything is saved', async () => {
    expect(await storage.readStoredOwner()).toBeNull();
    expect(await storage.readStoredDirty()).toBeNull();
  });

  it('saves and reads the owner, and null removes the key', async () => {
    await storage.writeStoredOwner('user-ş1');
    expect(localStorage.getItem(OWNER)).toBe('user-ş1');
    expect(await storage.readStoredOwner()).toBe('user-ş1');

    await storage.writeStoredOwner(null);
    expect(localStorage.getItem(OWNER)).toBeNull();
    expect(Object.keys(localStorage)).not.toContain(OWNER);
    expect(await storage.readStoredOwner()).toBeNull();
  });

  it('saves and reads the dirty flags', async () => {
    const text = JSON.stringify({ version: 1, userId: 'u1', kinds: ['savedFeeds'] });
    await storage.writeStoredDirty(text);
    expect(localStorage.getItem(DIRTY)).toBe(text);
    expect(await storage.readStoredDirty()).toBe(text);
  });

  it('reads null when localStorage throws, and swallows write failures', async () => {
    const get = jest.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('SecurityError');
    });
    const set = jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError');
    });
    try {
      expect(await storage.readStoredOwner()).toBeNull();
      await expect(storage.writeStoredOwner('u1')).resolves.toBeUndefined();
    } finally {
      get.mockRestore();
      set.mockRestore();
    }
  });
});
