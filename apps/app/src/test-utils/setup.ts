// Every test gets an empty, in-memory "device" for the saved source and axis choices, so tests
// never touch expo-file-system and never see each other's choices.
import { resetDevice } from '@/test-utils/device';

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

// The first-run intro counts as seen, so it doesn't cover the screen under test. Tests of
// the intro itself call `setSeenForTests(false)` to start as a fresh install.
jest.mock('@/intro/storage', () => {
  let seen = true;
  return {
    readIntroSeen: jest.fn(async () => seen),
    writeIntroSeen: jest.fn(async () => {
      seen = true;
    }),
    setSeenForTests: (value: boolean) => {
      seen = value;
    },
    clearStoredForTests: () => {
      seen = true;
    },
  };
});

// The usage-events question (#920) counts as answered "No", so it doesn't cover the screen
// under test and nothing is sent. Tests of it call `setStoredUsageForTests(null)` to start
// as never asked.
jest.mock('@/usage/storage', () => {
  const answered = JSON.stringify({ consent: 'no' });
  let stored: string | null = answered;
  return {
    readStoredUsage: jest.fn(async () => stored),
    writeStoredUsage: jest.fn(async (text: string) => {
      stored = text;
    }),
    setStoredUsageForTests: (text: string | null) => {
      stored = text;
    },
    clearStoredForTests: () => {
      stored = answered;
    },
  };
});

// Accounts: an in-memory session instead of Better Auth, secure store and the network.
jest.mock('@/auth/client', () => jest.requireActual('@/test-utils/fakeAuth').fakeAuthModule);

// The daily active-install ping (#875) would be an extra fetch in every screen test;
// activePing.test.ts loads the real module.
jest.mock('@/api/activePing', () => ({
  ...jest.requireActual('@/api/activePing'),
  useActivePing: () => {},
}));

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

afterEach(resetDevice);
