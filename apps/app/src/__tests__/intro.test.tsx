import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { renderRouter } from 'expo-router/testing-library';
import { StyleSheet } from 'react-native';

import TabsLayout from '@/app/(tabs)/_layout';
import FeedScreen from '@/app/(tabs)/index';
import SettingsScreen from '@/app/(tabs)/settings';
import RootLayout from '@/app/_layout';
import IntroScreen from '@/app/intro';
import { Intro, INTRO_PAGES } from '@/components/Intro';
import { resources, setLocale } from '@/i18n';
import * as introStorage from '@/intro/storage';
import { mockFeedPages } from '@/test-utils/mockFeed';

jest.mock('expo-localization', () => ({
  getLocales: () => [{ languageCode: 'en', languageTag: 'en-US' }],
}));

const { setSeenForTests } = jest.requireMock<{ setSeenForTests(seen: boolean): void }>(
  '@/intro/storage',
);

const routes = {
  _layout: RootLayout,
  '(tabs)/_layout': TabsLayout,
  '(tabs)/index': FeedScreen,
  '(tabs)/settings': SettingsScreen,
  intro: IntroScreen,
};

const en = resources.en.intro;
const tr = resources.tr.intro;

const press = (el: Parameters<typeof fireEvent.press>[0]) => act(async () => fireEvent.press(el));
const pressButton = async (name: string) => press(await screen.findByRole('button', { name }));

describe('first-run intro', () => {
  beforeEach(() => {
    mockFeedPages({ items: [], nextCursor: null });
    jest.mocked(introStorage.writeIntroSeen).mockClear();
  });
  afterEach(() => setLocale('en'));

  it('opens on a fresh install and records it when finished', async () => {
    setSeenForTests(false);
    await renderRouter(routes, { initialUrl: '/' });

    expect(await screen.findByText(en.pages.axes.title)).toBeTruthy();
    expect(screen.getByText('Step 1 of 3')).toBeTruthy();
    await pressButton(en.next);
    expect(screen.getByText(en.pages.scales.title)).toBeTruthy();
    await pressButton(en.next);
    expect(screen.getByText(en.pages.beta.title)).toBeTruthy();
    // No Skip on the last page: Start reading does the same.
    expect(screen.queryByRole('button', { name: en.skip })).toBeNull();
    await pressButton(en.done);

    expect(screen.queryByText(en.pages.beta.title)).toBeNull();
    expect(introStorage.writeIntroSeen).toHaveBeenCalled();
    expect(await introStorage.readIntroSeen()).toBe(true);
  });

  it('does not open again once seen', async () => {
    await renderRouter(routes, { initialUrl: '/' });
    expect(await screen.findByText(resources.en.feed.empty)).toBeTruthy();
    await act(async () => {});
    expect(screen.queryByText(en.pages.axes.title)).toBeNull();
  });

  it('can be skipped from the first page', async () => {
    setSeenForTests(false);
    await renderRouter(routes, { initialUrl: '/' });

    await pressButton(en.skip);

    expect(screen.queryByText(en.pages.axes.title)).toBeNull();
    expect(introStorage.writeIntroSeen).toHaveBeenCalled();
  });

  it('goes back a page', async () => {
    await render(<Intro onClose={jest.fn()} />);
    await pressButton(en.next);
    await pressButton(en.back);
    expect(screen.getByText(en.pages.axes.title)).toBeTruthy();
    expect(screen.queryByRole('button', { name: en.back })).toBeNull();
  });

  it('is a modal dialog for screen readers', async () => {
    setSeenForTests(false);
    await renderRouter(routes, { initialUrl: '/' });

    const heading = await screen.findByRole('header', { name: en.pages.axes.title });
    let node = heading.parent;
    while (node && !node.props.accessibilityViewIsModal) node = node.parent;
    expect(node?.props['aria-label']).toBe(en.dialogLabel);
    // Step and title are announced again when the page changes.
    let live = heading.parent;
    while (live && !live.props.accessibilityLiveRegion) live = live.parent;
    expect(live?.props.accessibilityLiveRegion).toBe('polite');
  });

  it('reopens from Settings and returns there', async () => {
    const view = await renderRouter(routes, { initialUrl: '/settings' });

    await press(await screen.findByText(resources.en.settings.intro));
    expect(view).toHavePathname('/intro');
    expect(await screen.findByText(en.pages.axes.title)).toBeTruthy();
    await pressButton(en.skip);
    expect(view).toHavePathname('/settings');
  });

  it('shows every page in Turkish with labelled, wrapping buttons', async () => {
    await act(() => setLocale('tr'));
    await render(<Intro onClose={jest.fn()} />);

    for (const [i, page] of INTRO_PAGES.entries()) {
      expect(screen.getByRole('header', { name: tr.pages[page].title })).toBeTruthy();
      expect(screen.getByText(tr.pages[page].body)).toBeTruthy();
      expect(screen.getByText(`Adım ${i + 1} / ${INTRO_PAGES.length}`)).toBeTruthy();
      if (i < INTRO_PAGES.length - 1) await pressButton(tr.next);
    }
    expect(screen.getByRole('button', { name: tr.done })).toBeTruthy();
    // At 320px "Geri" and "Okumaya başla" don't fit beside each other with padding, so the
    // row must wrap rather than clip.
    const actions = StyleSheet.flatten(screen.getByTestId('intro-actions').props.style);
    expect(actions.flexWrap).toBe('wrap');
  });
});
