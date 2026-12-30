import { ExpoRoot } from 'expo-router';
import { getMockContext } from 'expo-router/testing-library';
import { act } from 'react';
import { createRoot } from 'react-dom/client';

import TabsLayout from '@/app/(tabs)/_layout';
import EventsScreen from '@/app/(tabs)/events';
import FeedScreen from '@/app/(tabs)/index';
import SavedScreen from '@/app/(tabs)/saved';
import ScoreScreen from '@/app/(tabs)/score';
import SettingsScreen from '@/app/(tabs)/settings';
import RootLayout from '@/app/_layout';
import { resources } from '@/i18n';
import { mockFeedPages } from '@/test-utils/mockFeed';

jest.mock('expo-localization', () => ({
  getLocales: () => [{ languageCode: 'en', languageTag: 'en-US' }],
}));

// Tell React this test drives updates through act().
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const routes = {
  _layout: RootLayout,
  '(tabs)/_layout': TabsLayout,
  '(tabs)/index': FeedScreen,
  '(tabs)/events': EventsScreen,
  '(tabs)/score': ScoreScreen,
  '(tabs)/saved': SavedScreen,
  '(tabs)/settings': SettingsScreen,
};

/** Text a screen reader reads for an element: aria-hidden subtrees are skipped. */
function spokenText(el: Element): string {
  if (el.getAttribute('aria-hidden') === 'true') return '';
  return Array.from(el.childNodes)
    .map((n) => (n.nodeType === Node.TEXT_NODE ? (n.textContent ?? '') : spokenText(n as Element)))
    .join('');
}

describe('tab bar on web', () => {
  // Load route modules synchronously, then leave process.env as we found it.
  const importMode = process.env.EXPO_ROUTER_IMPORT_MODE;
  beforeEach(() => {
    mockFeedPages({ items: [], nextCursor: null });
    process.env.EXPO_ROUTER_IMPORT_MODE = 'sync';
  });
  afterEach(() => {
    document.body.innerHTML = '';
    if (importMode === undefined) delete process.env.EXPO_ROUTER_IMPORT_MODE;
    else process.env.EXPO_ROUTER_IMPORT_MODE = importMode;
  });

  it('names each tab by its title only, with an aria-hidden icon', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => root.render(<ExpoRoot context={getMockContext(routes)} location="/" />));
    // The feed loads on its own schedule; wait for it rather than counting ticks.
    for (let i = 0; i < 100 && !container.textContent?.includes(resources.en.feed.empty); i++) {
      await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 20))));
    }

    expect(container.textContent).toContain(resources.en.feed.empty);
    const tablist = container.querySelector('[role="tablist"]');
    expect(tablist).not.toBeNull();
    expect(tablist!.textContent).not.toContain('⏷');

    // Room for the whole label line; browsers cut off what does not fit.
    expect(getComputedStyle(tablist!.parentElement!).height).toBe('53px');

    const tabs = Array.from(tablist!.querySelectorAll('a'));
    expect(tabs.map((tab) => spokenText(tab).trim())).toEqual([
      'Feed',
      'Events',
      'Score',
      'Saved',
      'Settings',
    ]);

    for (const name of ['feed', 'events', 'score', 'saved', 'settings']) {
      const icons = tablist!.querySelectorAll(`[data-testid="tab-icon-${name}"]`);
      expect(icons.length).toBeGreaterThan(0);
      icons.forEach((icon) => expect(icon.getAttribute('aria-hidden')).toBe('true'));
    }

    await act(async () => root.unmount());
  });
});
