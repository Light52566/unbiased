// Shared setup for the web (react-native-web in jsdom) jest project only.

// jest has no font assets; treat icon fonts as already loaded.
jest.mock('expo-font', () => ({
  ...jest.requireActual('expo-font'),
  isLoaded: () => true,
  loadAsync: () => Promise.resolve(),
}));

// jsdom has no ResizeObserver; the web tab bar measures itself with one.
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;
