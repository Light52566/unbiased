import { act, fireEvent, renderRouter, screen } from 'expo-router/testing-library';
import { Linking } from 'react-native';

import { apiBaseUrl } from '@/api/client';
import TabsLayout from '@/app/(tabs)/_layout';
import FeedScreen from '@/app/(tabs)/index';
import RootLayout from '@/app/_layout';
import StoryScreen from '@/app/story/[id]';
import { resources } from '@/i18n';
import { makeArticle, mockFeedPages } from '@/test-utils/mockFeed';

jest.mock('expo-localization', () => ({
  getLocales: () => [{ languageCode: 'en', languageTag: 'en-US' }],
}));

const routes = {
  _layout: RootLayout,
  '(tabs)/_layout': TabsLayout,
  '(tabs)/index': FeedScreen,
  'story/[id]': StoryScreen,
};
const en = resources.en.feed;

describe('Feed screen', () => {
  it('shows a card per story, including non-English ones', async () => {
    mockFeedPages({
      items: [
        makeArticle(1),
        makeArticle(2, {
          title: 'Meclis bütçeyi kabul etti',
          language: 'tr',
          country: 'TR',
          source: {
            id: makeArticle(2).sourceId,
            name: 'Örnek Haber',
            url: 'https://ornek.example',
          },
        }),
      ],
      nextCursor: null,
    });
    await renderRouter(routes, { initialUrl: '/' });

    expect(await screen.findByText('Story 1')).toBeTruthy();
    expect(screen.getByText('Meclis bütçeyi kabul etti')).toBeTruthy();
    // Each card names its outlet without opening the story.
    expect(screen.getByText('Example Times')).toBeTruthy();
    expect(screen.getByText('Örnek Haber')).toBeTruthy();
    expect(screen.getByText(/^TR · tr · /)).toBeTruthy();
    // Tests run as a dev build with no EXPO_PUBLIC_DEMO, so there is no sample banner.
    expect(screen.queryByText(en.demoBanner)).toBeNull();
  });

  it('loads the next page with the cursor when the end of the list is reached', async () => {
    const fetchMock = mockFeedPages(
      { items: [makeArticle(1)], nextCursor: 'page-2' },
      { items: [makeArticle(2)], nextCursor: null },
    );
    await renderRouter(routes, { initialUrl: '/' });
    await screen.findByText('Story 1');

    await act(async () => {
      screen.getByTestId('feed-list').props.onEndReached();
    });

    expect(await screen.findByText('Story 2')).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(`${apiBaseUrl}/feed?limit=20`);
    expect(fetchMock.mock.calls[1]?.[0]).toBe(`${apiBaseUrl}/feed?limit=20&cursor=page-2`);
  });

  it('does not ask for more after the last page', async () => {
    const fetchMock = mockFeedPages({ items: [makeArticle(1)], nextCursor: null });
    await renderRouter(routes, { initialUrl: '/' });
    await screen.findByText('Story 1');

    await act(async () => {
      screen.getByTestId('feed-list').props.onEndReached();
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('refetches on pull to refresh', async () => {
    const fetchMock = mockFeedPages(
      { items: [makeArticle(1)], nextCursor: null },
      { items: [makeArticle(3)], nextCursor: null },
    );
    await renderRouter(routes, { initialUrl: '/' });
    await screen.findByText('Story 1');

    await act(async () => {
      await screen.getByTestId('feed-list').props.onRefresh();
    });

    expect(await screen.findByText('Story 3')).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('shows the empty state when there are no stories', async () => {
    mockFeedPages({ items: [], nextCursor: null });
    await renderRouter(routes, { initialUrl: '/' });

    expect(await screen.findByText(en.empty)).toBeTruthy();
  });

  it('shows the error state and recovers on retry', async () => {
    mockFeedPages(
      new TypeError('fetch failed'),
      new TypeError('fetch failed'), // the query client retries once
      { items: [makeArticle(1)], nextCursor: null },
    );
    await renderRouter(routes, { initialUrl: '/' });

    expect(await screen.findByText(en.error, {}, { timeout: 5000 })).toBeTruthy();
    await fireEvent.press(screen.getByText(en.retry));

    expect(await screen.findByText('Story 1')).toBeTruthy();
  });

  it('opens the story screen, not the browser, when a card is tapped', async () => {
    mockFeedPages({ items: [makeArticle(1)], nextCursor: null });
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined);
    openURL.mockClear();
    await renderRouter(routes, { initialUrl: '/' });

    await fireEvent.press(await screen.findByText('Story 1'));

    expect(screen).toHavePathname(`/story/${makeArticle(1).id}`);
    expect(openURL).not.toHaveBeenCalled();
  });
});
