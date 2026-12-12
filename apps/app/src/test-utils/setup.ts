// Every test gets an empty, in-memory "device" for the saved source and axis choices, so tests
// never touch expo-file-system and never see each other's choices.
import { resetAxisPrefsMemory } from '@/axes/useAxisPrefs';
import { resetListsMemory } from '@/lists/useLists';
import { resetSavedFeedsMemory } from '@/savedFeeds/useSavedFeeds';
import { resetDirtyMemory } from '@/settings/dirty';
import { stopSettingsSync } from '@/settings/sync';
import { resetSourcePrefsMemory } from '@/sources/useSourcePrefs';
import { fakeAuth } from '@/test-utils/fakeAuth';

jest.mock('@/sources/storage', () => {
  let stored: string | null = null;
  return {
    readStored: jest.fn(async () => stored),
    writeStored: jest.fn(async (text: string) => {
      stored = text;
    }),
    clearStoredForTests: () => {
      stored = null;
    },
  };
});

jest.mock('@/axes/storage', () => {
  let stored: string | null = null;
  return {
    readStoredAxes: jest.fn(async () => stored),
    writeStoredAxes: jest.fn(async (text: string) => {
      stored = text;
    }),
    clearStoredForTests: () => {
      stored = null;
    },
  };
});

jest.mock('@/savedFeeds/storage', () => {
  let stored: string | null = null;
  return {
    readStoredFeeds: jest.fn(async () => stored),
    writeStoredFeeds: jest.fn(async (text: string) => {
      stored = text;
    }),
    clearStoredForTests: () => {
      stored = null;
    },
  };
});

jest.mock('@/settings/storage', () => {
  let dirty: string | null = null;
  let owner: string | null = null;
  return {
    readStoredDirty: jest.fn(async () => dirty),
    writeStoredDirty: jest.fn(async (text: string) => {
      dirty = text;
    }),
    readStoredOwner: jest.fn(async () => owner),
    writeStoredOwner: jest.fn(async (userId: string | null) => {
      owner = userId;
    }),
    clearStoredForTests: () => {
      dirty = null;
      owner = null;
    },
  };
});

// Accounts: an in-memory session instead of Better Auth, secure store and the network.
jest.mock('@/auth/client', () => jest.requireActual('@/test-utils/fakeAuth').fakeAuthModule);

jest.mock('@/lists/storage', () => {
  let stored: string | null = null;
  return {
    readStoredLists: jest.fn(async () => stored),
    writeStoredLists: jest.fn(async (text: string) => {
      stored = text;
    }),
    clearStoredForTests: () => {
      stored = null;
    },
  };
});

afterEach(() => {
  stopSettingsSync();
  fakeAuth.reset();
  (jest.requireMock('@/lists/storage') as { clearStoredForTests(): void }).clearStoredForTests();
  resetListsMemory();
  (jest.requireMock('@/sources/storage') as { clearStoredForTests(): void }).clearStoredForTests();
  (jest.requireMock('@/axes/storage') as { clearStoredForTests(): void }).clearStoredForTests();
  (
    jest.requireMock('@/savedFeeds/storage') as { clearStoredForTests(): void }
  ).clearStoredForTests();
  resetSourcePrefsMemory();
  resetAxisPrefsMemory();
  resetSavedFeedsMemory();
  (jest.requireMock('@/settings/storage') as { clearStoredForTests(): void }).clearStoredForTests();
  resetDirtyMemory();
});
