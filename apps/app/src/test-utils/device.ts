import { resetAxisPrefsMemory } from '@/axes/useAxisPrefs';
import { resetListsMemory } from '@/lists/useLists';
import { resetSavedFeedsMemory } from '@/savedFeeds/useSavedFeeds';
import { resetDirtyMemory } from '@/settings/dirty';
import { stopSettingsSync } from '@/settings/sync';
import { resetSourcePrefsMemory } from '@/sources/useSourcePrefs';
import { fakeAuth } from '@/test-utils/fakeAuth';
import { resetUsageEvents } from '@/usage/events';

const clearStored = (path: string) =>
  (jest.requireMock(path) as { clearStoredForTests(): void }).clearStoredForTests();

/** Sign out and empty the in-memory "device", as if the app was just installed. */
export function resetDevice() {
  stopSettingsSync();
  fakeAuth.reset();
  clearStored('@/lists/storage');
  resetListsMemory();
  clearStored('@/sources/storage');
  clearStored('@/axes/storage');
  clearStored('@/savedFeeds/storage');
  resetSourcePrefsMemory();
  resetAxisPrefsMemory();
  resetSavedFeedsMemory();
  clearStored('@/settings/storage');
  clearStored('@/intro/storage');
  clearStored('@/usage/storage');
  resetUsageEvents();
  resetDirtyMemory();
}
