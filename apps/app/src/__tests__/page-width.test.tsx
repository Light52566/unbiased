import type { ArticleDetail, EventDetail } from '@unbiased/shared';
import { renderRouter, screen, waitFor } from 'expo-router/testing-library';
import { StyleSheet, type ViewStyle } from 'react-native';

import { DEMO_AXES } from '@/api/demo';
import TabsLayout from '@/app/(tabs)/_layout';
import EventsScreen from '@/app/(tabs)/events';
import FeedScreen from '@/app/(tabs)/index';
import SavedScreen from '@/app/(tabs)/saved';
import ScoreScreen from '@/app/(tabs)/score';
import RootLayout from '@/app/_layout';
import AdminScreen from '@/app/admin';
import EventScreen from '@/app/event/[id]';
import SettingsScreen from '@/app/(tabs)/settings';
import SignInScreen from '@/app/sign-in';
import SourcesScreen from '@/app/sources';
import StoryScreen from '@/app/story/[id]';
import { PAGE_MAX_WIDTH } from '@/theme/layout';
import { makeArticle } from '@/test-utils/mockFeed';

// A Turkish reader, so nothing here depends on English.
jest.mock('expo-localization', () => ({
  getLocales: () => [{ languageCode: 'tr', languageTag: 'tr-TR', regionCode: 'TR' }],
}));

const routes = {
  _layout: RootLayout,
  '(tabs)/_layout': TabsLayout,
  '(tabs)/index': FeedScreen,
  '(tabs)/events': EventsScreen,
  '(tabs)/score': ScoreScreen,
  '(tabs)/saved': SavedScreen,
  'story/[id]': StoryScreen,
  'event/[id]': EventScreen,
  '(tabs)/settings': SettingsScreen,
  sources: SourcesScreen,
  'sign-in': SignInScreen,
  admin: AdminScreen,
};

const article = makeArticle(1, { language: 'tr', country: 'TR', title: 'Örnek haber' });
const detail: ArticleDetail = { ...article, summary: 'Özet', scores: [] };
const EVENT_ID = '3f2a1b0c-9d8e-4f7a-8b6c-5d4e3f2a1b0c';
const event: EventDetail = {
  id: EVENT_ID,
  title: 'Merkez Bankası faiz kararı',
  articleCount: 1,
  firstSeenAt: article.publishedAt!,
  lastSeenAt: article.publishedAt!,
  articles: [article],
  nextCursor: null,
  spread: [],
  blindspot: false,
};

/** A fake API that answers every screen's first requests. */
function mockApi() {
  const respond = (body: unknown, status = 200) =>
    ({ ok: status < 400, status, headers: new Headers(), json: async () => body }) as Response;
  global.fetch = (async (url: string) => {
    const path = new URL(url, 'http://test.invalid').pathname;
    if (path.endsWith('/sources')) return respond({ sources: [] });
    if (path.endsWith('/axes')) return respond({ axes: DEMO_AXES });
    if (path.endsWith('/feed') || path.endsWith('/events')) {
      return respond({ items: [], nextCursor: null });
    }
    if (path.endsWith(`/articles/${article.id}`)) return respond(detail);
    if (path.endsWith(`/events/${EVENT_ID}`)) return respond(event);
    return respond({ error: 'not_found', message: 'Not found' }, 404);
  }) as unknown as typeof fetch;
}

type HostElement = ReturnType<typeof screen.getByTestId>;

/** The first host scroll view in the rendered tree, if any. */
function findScroll(node: HostElement | string | null): HostElement | undefined {
  if (node === null || typeof node === 'string') return undefined;
  if (node.type === 'RCTScrollView') return node;
  for (const child of node.children) {
    const found = findScroll(child);
    if (found) return found;
  }
  return undefined;
}

/** The style of the screen's page container: its scroll content, or the given test ID. */
function pageStyle(testID?: string): ViewStyle {
  if (testID) return StyleSheet.flatten(screen.getByTestId(testID).props.style);
  const scroll = findScroll(screen.root);
  if (!scroll) throw new Error('no scroll view yet');
  return StyleSheet.flatten(scroll.props.contentContainerStyle);
}

beforeEach(() => mockApi());

describe('page width', () => {
  it.each<{ name: string; url: string; testID?: string }>([
    { name: 'feed', url: '/' },
    { name: 'events', url: '/events' },
    { name: 'score', url: '/score' },
    { name: 'saved', url: '/saved' },
    { name: 'story', url: `/story/${article.id}` },
    { name: 'event', url: `/event/${EVENT_ID}` },
    { name: 'settings', url: '/settings' },
    { name: 'sources', url: '/sources' },
    { name: 'sign-in', url: '/sign-in' },
    { name: 'admin', url: '/admin', testID: 'admin-sign-in' },
  ])('caps the $name screen at the shared width and centres it', async ({ url, testID }) => {
    await renderRouter(routes, { initialUrl: url });

    await waitFor(() =>
      expect(pageStyle(testID)).toMatchObject({
        width: '100%',
        maxWidth: PAGE_MAX_WIDTH,
        alignSelf: 'center',
      }),
    );
  });
});
