import { renderRouter, screen } from 'expo-router/testing-library';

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

const routes = {
  _layout: RootLayout,
  '(tabs)/_layout': TabsLayout,
  '(tabs)/index': FeedScreen,
  '(tabs)/events': EventsScreen,
  '(tabs)/score': ScoreScreen,
  '(tabs)/saved': SavedScreen,
  '(tabs)/settings': SettingsScreen,
};

describe('app shell', () => {
  beforeEach(() => mockFeedPages({ items: [], nextCursor: null }));

  it('opens on the Feed tab and shows all five tabs', async () => {
    const view = await renderRouter(routes, { initialUrl: '/' });

    expect(view).toHavePathname('/');
    expect(await screen.findByText(resources.en.feed.empty)).toBeTruthy();
    for (const label of ['Feed', 'Events', 'Score', 'Saved', 'Settings']) {
      expect(screen.getAllByText(label).length).toBeGreaterThan(0);
    }
  });

  it('gives every tab its own icon, hidden from screen readers', async () => {
    await renderRouter(routes, { initialUrl: '/' });
    await screen.findByText(resources.en.feed.empty);

    // The tab bar renders each icon twice (focused and unfocused) and cross-fades them.
    const iconsByTab = ['feed', 'events', 'score', 'saved', 'settings'].map((tab) =>
      screen.getAllByTestId(`tab-icon-${tab}`, { includeHiddenElements: true }),
    );
    // Each icon is a Text holding one font glyph; distinct glyphs mean distinct icons.
    const glyphs = iconsByTab.flat().map((icon) => String(icon.props.children));
    expect(glyphs.every((g) => g.length > 0)).toBe(true);
    expect(new Set(glyphs).size).toBe(glyphs.length);
    for (const icon of iconsByTab.flat()) {
      expect(icon.props.accessible).toBe(false);
      expect(icon.props.importantForAccessibility).toBe('no-hide-descendants');
    }

    expect(screen.queryByText(/⏷/, { includeHiddenElements: true })).toBeNull();
    for (const label of ['Feed', 'Events', 'Score', 'Saved', 'Settings']) {
      const tab = screen.getByLabelText(new RegExp(`^${label}, tab`));
      expect(tab.props.accessibilityLabel).not.toContain('⏷');
    }
  });

  it('routes /events to the Events tab', async () => {
    const view = await renderRouter(routes, { initialUrl: '/events' });

    expect(view).toHavePathname('/events');
    expect(await screen.findByText(resources.en.events.empty)).toBeTruthy();
  });

  it('has a Turkish string for every English key', () => {
    const keys = (o: object): string[] =>
      Object.entries(o).flatMap(([k, v]) =>
        typeof v === 'object' ? keys(v).map((s) => `${k}.${s}`) : [k],
      );
    expect(keys(resources.tr).sort()).toEqual(keys(resources.en).sort());
  });
});
