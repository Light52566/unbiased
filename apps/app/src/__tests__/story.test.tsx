import type { ArticleDetail } from '@unbiased/shared';
import { formatPublishedAt } from '@unbiased/ui';
import type * as ExpoRouter from 'expo-router';
import { act, fireEvent, renderRouter, screen } from 'expo-router/testing-library';
import { Linking } from 'react-native';

import { apiBaseUrl } from '@/api/client';
import TabsLayout from '@/app/(tabs)/_layout';
import FeedScreen from '@/app/(tabs)/index';
import RootLayout from '@/app/_layout';
import StoryScreen from '@/app/story/[id]';
import { resources, setLocale } from '@/i18n';
import { createList } from '@/lists/model';
import { loadLists, updateLists } from '@/lists/useLists';
import { makeArticle, mockFeedPages } from '@/test-utils/mockFeed';

jest.mock('expo-localization', () => ({
  getLocales: () => [{ languageCode: 'en', languageTag: 'en-US' }],
}));

// The router keeps the path segment for `/story/1?id=2`, so tests that need an array
// or empty `id` (as a hand-built or shared URL could give) set it here.
const mockParams: { override?: Record<string, unknown> } = {};
jest.mock('expo-router', () => {
  const actual = jest.requireActual<typeof ExpoRouter>('expo-router');
  return {
    ...actual,
    useLocalSearchParams: () => mockParams.override ?? actual.useLocalSearchParams(),
  };
});

const routes = {
  _layout: RootLayout,
  '(tabs)/_layout': TabsLayout,
  '(tabs)/index': FeedScreen,
  'story/[id]': StoryScreen,
};
const en = resources.en.story;
const tr = resources.tr.story;

function makeDetail(n: number, overrides: Partial<ArticleDetail> = {}): ArticleDetail {
  const article = makeArticle(n);
  return {
    ...article,
    summary: `Summary ${n}`,
    source: { id: article.sourceId, name: 'Example Times', url: 'https://example.com' },
    scores: [],
    ...overrides,
  };
}

type Reply = ArticleDetail | number | Error;

/**
 * Replaces global fetch: each article request gets the next reply (the last one repeats).
 * GET /sources answers with no sources (so there is no feed filter) and is not recorded.
 */
function mockArticle(...replies: Reply[]) {
  let call = 0;
  const fetchMock = jest.fn(async (_url: string) => {
    const reply = replies[Math.min(call++, replies.length - 1)]!;
    if (reply instanceof Error) throw reply;
    if (typeof reply === 'number') {
      return { ok: false, status: reply, json: async () => ({ error: 'x' }) } as Response;
    }
    return { ok: true, status: 200, json: async () => reply } as Response;
  });
  global.fetch = (async (url: string) =>
    url === `${apiBaseUrl}/sources`
      ? ({ ok: true, status: 200, json: async () => ({ sources: [] }) } as Response)
      : fetchMock(url)) as unknown as typeof fetch;
  return fetchMock;
}

const storyUrl = (n: number) => `/story/${makeArticle(n).id}`;

afterEach(async () => {
  await act(() => setLocale('en'));
});

describe('Story screen', () => {
  it('opens from a feed card and shows title, summary, source and date', async () => {
    mockFeedPages({ items: [makeArticle(1)], nextCursor: null });
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined);
    openURL.mockClear();
    await renderRouter(routes, { initialUrl: '/' });
    await screen.findByText('Story 1');

    const fetchMock = mockArticle(makeDetail(1));
    await fireEvent.press(screen.getByText('Story 1'));

    expect(screen).toHavePathname(storyUrl(1));
    expect(await screen.findByText('Summary 1')).toBeTruthy();
    expect(screen.getByText('Story 1')).toBeTruthy();
    const date = formatPublishedAt('2026-12-07T09:00:00.000Z', 'en');
    expect(screen.getByText(`Example Times · ${date}`)).toBeTruthy();
    expect(fetchMock.mock.calls[0]?.[0]).toBe(`${apiBaseUrl}/articles/${makeArticle(1).id}`);
    // The card no longer jumps straight to the browser.
    expect(openURL).not.toHaveBeenCalled();
  });

  it('opens the original from the read button', async () => {
    mockArticle(makeDetail(1));
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined);
    openURL.mockClear();
    await renderRouter(routes, { initialUrl: storyUrl(1) });

    await fireEvent.press(await screen.findByText('Read on Example Times'));

    expect(openURL).toHaveBeenCalledWith('https://example.com/story/1');
  });

  it('does not offer or open a link that is not http or https', async () => {
    mockArticle(makeDetail(1, { url: 'javascript:alert(1)' }));
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined);
    openURL.mockClear();
    await renderRouter(routes, { initialUrl: storyUrl(1) });

    await screen.findByText('Summary 1');

    expect(screen.queryByText('Read on Example Times')).toBeNull();
    expect(openURL).not.toHaveBeenCalled();
  });

  it('leaves the summary out when there is none', async () => {
    mockArticle(makeDetail(1, { summary: null }));
    await renderRouter(routes, { initialUrl: storyUrl(1) });

    expect(await screen.findByText('Read on Example Times')).toBeTruthy();
    expect(screen.queryByText('Summary 1')).toBeNull();
  });

  it('shows not found for a missing story, without retrying', async () => {
    const fetchMock = mockArticle(404);
    await renderRouter(routes, { initialUrl: storyUrl(9) });

    expect(await screen.findByText(en.notFound)).toBeTruthy();
    expect(screen.queryByText(en.retry)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('explains a story outside the plan and offers sign-in, without retrying', async () => {
    const answer = jest.fn(
      async () =>
        ({ ok: false, status: 403, json: async () => ({ error: 'plan_required' }) }) as Response,
    );
    mockArticle(404);
    const others = global.fetch;
    global.fetch = ((url: string) =>
      url.includes('/articles/') ? answer() : others(url)) as unknown as typeof fetch;
    await renderRouter(routes, { initialUrl: storyUrl(9) });

    expect(await screen.findByText(en.locked)).toBeTruthy();
    expect(screen.getByRole('link', { name: resources.en.auth.signIn })).toBeTruthy();
    expect(screen.getByTestId('go-to-feed')).toBeTruthy();
    expect(screen.queryByText(en.retry)).toBeNull();
    expect(answer).toHaveBeenCalledTimes(1);
  });

  describe('opened by link, with no history', () => {
    it('offers a way back to the feed in the header', async () => {
      mockFeedPages({ items: [makeArticle(1)], nextCursor: null });
      mockArticle(makeDetail(1));
      await renderRouter(routes, { initialUrl: storyUrl(1) });
      await screen.findByText('Summary 1');

      const back = screen.getByLabelText('Back to Feed');
      await fireEvent.press(back);

      expect(screen).toHavePathname('/');
    });

    it('titles the not-available state and links to the feed', async () => {
      mockArticle(404);
      await renderRouter(routes, { initialUrl: storyUrl(9) });

      expect(await screen.findByText(en.notFound)).toBeTruthy();
      expect(screen.getAllByText(en.unavailableTitle).length).toBeGreaterThan(0);
      mockFeedPages({ items: [makeArticle(1)], nextCursor: null });
      await fireEvent.press(screen.getByTestId('go-to-feed'));

      expect(screen).toHavePathname('/');
    });

    it('keeps the stack back button when there is history', async () => {
      mockFeedPages({ items: [makeArticle(1)], nextCursor: null });
      await renderRouter(routes, { initialUrl: '/' });
      mockArticle(makeDetail(1));
      await fireEvent.press(await screen.findByText('Story 1'));
      await screen.findByText('Summary 1');

      expect(screen.queryByTestId('header-home-back')).toBeNull();
    });
  });

  it('shows the error state and refetches on retry', async () => {
    const fetchMock = mockArticle(
      new TypeError('fetch failed'),
      new TypeError('fetch failed'), // the query client retries once
      makeDetail(1),
    );
    await renderRouter(routes, { initialUrl: storyUrl(1) });

    expect(await screen.findByText(en.error, {}, { timeout: 5000 })).toBeTruthy();
    await fireEvent.press(screen.getByText(en.retry));

    expect(await screen.findByText('Summary 1')).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('shows a Turkish story with Turkish UI strings and date', async () => {
    await act(() => setLocale('tr'));
    mockArticle(
      makeDetail(2, {
        title: 'Meclis bütçeyi kabul etti',
        summary: 'Bütçe uzun bir oturumun ardından onaylandı.',
        language: 'tr',
        country: 'TR',
        source: {
          id: makeArticle(2).sourceId,
          name: 'Örnek Haber',
          url: 'https://example.com.tr',
        },
      }),
    );
    await renderRouter(routes, { initialUrl: storyUrl(2) });

    expect(await screen.findByText('Meclis bütçeyi kabul etti')).toBeTruthy();
    expect(screen.getByText('Bütçe uzun bir oturumun ardından onaylandı.')).toBeTruthy();
    const date = formatPublishedAt('2026-12-07T09:00:00.000Z', 'tr');
    expect(screen.getByText(`Örnek Haber · ${date}`)).toBeTruthy();
    expect(screen.getByText('Örnek Haber sitesinde oku')).toBeTruthy();
  });

  describe('save button', () => {
    const saveTo = (lists: typeof resources.en.lists, name: string) =>
      lists.saveTo.replace('{{name}}', name);

    it.each([
      ['en', resources.en.lists],
      ['tr', resources.tr.lists],
    ] as const)('says Save, then Saved ✓, with only the default list (%s)', async (locale, l) => {
      await act(() => setLocale(locale));
      mockArticle(makeDetail(1));
      await renderRouter(routes, { initialUrl: storyUrl(1) });

      const button = await screen.findByLabelText(saveTo(l, l.defaultName));
      expect(screen.getByText(l.save)).toBeTruthy();
      expect(screen.queryByText(l.saved)).toBeNull();
      expect(screen.queryByText(l.defaultName)).toBeNull();
      expect(button.props.accessibilityState).toMatchObject({ checked: false });

      await act(async () => fireEvent.press(button));
      expect(screen.getByText(l.saved)).toBeTruthy();
      expect(screen.queryByText(l.save)).toBeNull();
      expect(button.props.accessibilityState).toMatchObject({ checked: true });
    });

    it('names each list in the unsaved state when there are several', async () => {
      await act(() => setLocale('tr'));
      await loadLists();
      updateLists((s) => createList(s, 'Seçimler', 'local-1'));
      const l = resources.tr.lists;
      mockArticle(makeDetail(1));
      await renderRouter(routes, { initialUrl: storyUrl(1) });

      const toDefault = saveTo(l, l.defaultName);
      expect(await screen.findByText(toDefault)).toBeTruthy();
      expect(screen.getByText(saveTo(l, 'Seçimler'))).toBeTruthy();
      expect(screen.queryByText(l.defaultName)).toBeNull();

      await act(async () => fireEvent.press(screen.getByLabelText(toDefault)));
      expect(screen.getByText(`✓ ${l.defaultName}`)).toBeTruthy();
      expect(screen.getByText(saveTo(l, 'Seçimler'))).toBeTruthy();
    });
  });

  it('loads the first id when the URL repeats the id param', async () => {
    const fetchMock = mockArticle(makeDetail(1));
    await renderRouter(routes, { initialUrl: `${storyUrl(1)}?id=${makeArticle(2).id}` });

    expect(await screen.findByText('Summary 1')).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(`${apiBaseUrl}/articles/${makeArticle(1).id}`);
  });

  describe('when the router hands over an array or empty id', () => {
    afterEach(() => {
      mockParams.override = undefined;
    });

    it('loads the first id of an array', async () => {
      mockParams.override = { id: [makeArticle(1).id, makeArticle(2).id] };
      const fetchMock = mockArticle(makeDetail(1));
      await renderRouter(routes, { initialUrl: storyUrl(1) });

      expect(await screen.findByText('Summary 1')).toBeTruthy();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0]?.[0]).toBe(`${apiBaseUrl}/articles/${makeArticle(1).id}`);
    });

    it.each([[['', 'x']], [[]], ['  ']])('shows not-found without fetching for %j', async (id) => {
      mockParams.override = { id };
      const fetchMock = mockArticle(makeDetail(1));
      await renderRouter(routes, { initialUrl: storyUrl(1) });

      expect(await screen.findByText(en.notFound)).toBeTruthy();
      expect(screen.queryByText(en.retry)).toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('shows Turkish not-found for an empty id', async () => {
      await act(() => setLocale('tr'));
      mockParams.override = { id: '' };
      const fetchMock = mockArticle(makeDetail(1));
      await renderRouter(routes, { initialUrl: storyUrl(1) });

      expect(await screen.findByText(tr.notFound)).toBeTruthy();
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  it('shows Turkish not-found and error strings', async () => {
    await act(() => setLocale('tr'));
    mockArticle(404);
    await renderRouter(routes, { initialUrl: storyUrl(9) });
    expect(await screen.findByText(tr.notFound)).toBeTruthy();
    screen.unmount();

    mockArticle(500);
    await renderRouter(routes, { initialUrl: storyUrl(8) });
    expect(await screen.findByText(tr.error, {}, { timeout: 5000 })).toBeTruthy();
    expect(screen.getByText(tr.retry)).toBeTruthy();
  });
});
