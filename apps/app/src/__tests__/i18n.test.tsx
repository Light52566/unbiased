/// <reference types="node" />
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

import { act, fireEvent, renderRouter, screen } from 'expo-router/testing-library';

import TabsLayout from '@/app/(tabs)/_layout';
import EventsScreen from '@/app/(tabs)/events';
import FeedScreen from '@/app/(tabs)/index';
import SavedScreen from '@/app/(tabs)/saved';
import ScoreScreen from '@/app/(tabs)/score';
import RootLayout from '@/app/_layout';
import SettingsScreen from '@/app/settings';
import { getLocales } from 'expo-localization';

import { detectLocale, i18n, resources, setLocale, supportedLocales } from '@/i18n';
import { mockFeedPages } from '@/test-utils/mockFeed';

// The device reports Turkish; jest.mock is hoisted above the imports, so i18n
// initialises with this locale.
jest.mock('expo-localization', () => ({
  getLocales: jest.fn(() => [{ languageCode: 'tr', languageTag: 'tr-TR' }]),
}));
const mockGetLocales = jest.mocked(getLocales);

const routes = {
  _layout: RootLayout,
  '(tabs)/_layout': TabsLayout,
  '(tabs)/index': FeedScreen,
  '(tabs)/events': EventsScreen,
  '(tabs)/score': ScoreScreen,
  '(tabs)/saved': SavedScreen,
  settings: SettingsScreen,
};

// The tests only need these fields of expo-localization's Locale.
const device = (...locales: { languageCode: string | null; languageTag: string }[]) =>
  locales as unknown as ReturnType<typeof getLocales>;

const tr = resources.tr;
const en = resources.en;

// The Feed tab loads stories; an empty feed keeps these tests off the network.
beforeEach(() => mockFeedPages({ items: [], nextCursor: null }));

afterEach(async () => {
  await act(() => setLocale('tr'));
});

describe('device locale tr', () => {
  it('starts in Turkish', () => {
    expect(i18n.language).toBe('tr');
  });

  it('renders the tabs in Turkish', async () => {
    await renderRouter(routes, { initialUrl: '/' });

    expect(await screen.findByText(tr.feed.empty)).toBeTruthy();
    for (const label of Object.values(tr.tabs)) {
      expect(screen.getAllByText(label).length).toBeGreaterThan(0);
    }
    expect(screen.queryByText(en.tabs.feed)).toBeNull();
  });

  it('renders settings in Turkish', async () => {
    await renderRouter(routes, { initialUrl: '/settings' });

    expect(await screen.findByText(tr.settings.language)).toBeTruthy();
    // The native stack header receives the title as a prop, not a Text child.
    expect(JSON.stringify(screen.toJSON())).toContain(`"title":"${tr.settings.title}"`);
  });

  it('opens settings from the tab header', async () => {
    const view = await renderRouter(routes, { initialUrl: '/' });

    await fireEvent.press(await screen.findByText(tr.settings.title));

    expect(await screen.findByText(tr.settings.language)).toBeTruthy();
    expect(view).toHavePathname('/settings');
  });

  it('switches the whole UI to English from settings', async () => {
    await renderRouter(routes, { initialUrl: '/settings' });

    await fireEvent.press(await screen.findByLabelText(en.language.name));

    expect(await screen.findByText(en.settings.language)).toBeTruthy();
    expect(i18n.language).toBe('en');
    expect(screen.getByLabelText(en.language.name)).toBeChecked();
    expect(screen.getByLabelText(tr.language.name)).not.toBeChecked();
  });
});

describe('detectLocale', () => {
  it('falls back to English for an unsupported device language', () => {
    mockGetLocales.mockReturnValueOnce(device({ languageCode: 'fr', languageTag: 'fr-FR' }));
    expect(detectLocale()).toBe('en');
  });

  it('picks the first supported language in the device list', () => {
    mockGetLocales.mockReturnValueOnce(
      device(
        { languageCode: 'fr', languageTag: 'fr-FR' },
        { languageCode: 'tr', languageTag: 'tr-TR' },
      ),
    );
    expect(detectLocale()).toBe('tr');
  });

  it('falls back to English when the device reports no language code', () => {
    mockGetLocales.mockReturnValueOnce(device({ languageCode: null, languageTag: 'und' }));
    expect(detectLocale()).toBe('en');
  });
});

describe('resources', () => {
  it('registers every resource file in src/i18n', () => {
    const files = readdirSync(join(__dirname, '..', 'i18n'))
      .filter((f) => f.endsWith('.json'))
      .map((f) => f.replace(/\.json$/, ''));
    expect([...supportedLocales].sort()).toEqual(files.sort());
  });
});
