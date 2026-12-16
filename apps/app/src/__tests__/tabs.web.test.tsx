import { ExpoRoot } from 'expo-router';
import { getMockContext } from 'expo-router/testing-library';
import { act } from 'react';
import { createRoot } from 'react-dom/client';

import TabsLayout from '@/app/(tabs)/_layout';
import EventsScreen from '@/app/(tabs)/events';
import FeedScreen from '@/app/(tabs)/index';
import SavedScreen from '@/app/(tabs)/saved';
import ScoreScreen from '@/app/(tabs)/score';
import RootLayout from '@/app/_layout';
import { resources } from '@/i18n';
import { mockFeedPages } from '@/test-utils/mockFeed';

jest.mock('expo-localization', () => ({
  getLocales: () => [{ languageCode: 'en', languageTag: 'en-US' }],
}));

// jest has no font assets; treat the icon font as already loaded.
jest.mock('expo-font', () => ({
  ...jest.requireActual('expo-font'),
  isLoaded: () => true,
  loadAsync: () => Promise.resolve(),
}));

// Tell React this test drives updates through act().
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// jsdom has no ResizeObserver; the web tab bar measures itself with one.
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

const routes = {
  _layout: RootLayout,
  '(tabs)/_layout': TabsLayout,
  '(tabs)/index': FeedScreen,
  '(tabs)/events': EventsScreen,
  '(tabs)/score': ScoreScreen,
  '(tabs)/saved': SavedScreen,
};

/** Text a screen reader reads for an element: aria-hidden subtrees are skipped. */
function spokenText(el: Element): string {
  if (el.getAttribute('aria-hidden') === 'true') return '';
  return Array.from(el.childNodes)
    .map((n) => (n.nodeType === Node.TEXT_NODE ? (n.textContent ?? '') : spokenText(n as Element)))
    .join('');
}

describe('tab bar on web', () => {
  beforeEach(() => mockFeedPages({ items: [], nextCursor: null }));
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('names each tab by its title only, with an aria-hidden icon', async () => {
    process.env.EXPO_ROUTER_IMPORT_MODE = 'sync';
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => root.render(<ExpoRoot context={getMockContext(routes)} location="/" />));
    await act(async () => {});

    expect(container.textContent).toContain(resources.en.feed.empty);
    const tablist = container.querySelector('[role="tablist"]');
    expect(tablist).not.toBeNull();
    expect(tablist!.textContent).not.toContain('⏷');

    const tabs = Array.from(tablist!.querySelectorAll('a'));
    expect(tabs.map((tab) => spokenText(tab).trim())).toEqual(['Feed', 'Events', 'Score', 'Saved']);

    for (const name of ['feed', 'events', 'score', 'saved']) {
      const icons = tablist!.querySelectorAll(`[data-testid="tab-icon-${name}"]`);
      expect(icons.length).toBeGreaterThan(0);
      icons.forEach((icon) => expect(icon.getAttribute('aria-hidden')).toBe('true'));
    }

    await act(async () => root.unmount());
  });
});
