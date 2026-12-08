// Every test gets an empty, in-memory "device" for the saved source choice, so tests
// never touch expo-file-system and never see each other's choices.
import { resetSourcePrefsMemory } from '@/sources/useSourcePrefs';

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

afterEach(() => {
  (jest.requireMock('@/sources/storage') as { clearStoredForTests(): void }).clearStoredForTests();
  resetSourcePrefsMemory();
});
