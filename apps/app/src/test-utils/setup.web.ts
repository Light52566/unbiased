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

// jsdom does not scroll. Moves the page's position and tells the listeners, as a browser would.
window.scrollTo = ((...args: [ScrollToOptions] | [number, number]) => {
  const top = typeof args[0] === 'number' ? args[1] : args[0].top;
  Object.defineProperty(window, 'scrollY', { value: top ?? 0, configurable: true });
  window.dispatchEvent(new Event('scroll'));
}) as typeof window.scrollTo;
beforeEach(() => window.scrollTo(0, 0));
