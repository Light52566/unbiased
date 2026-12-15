import { renderHook } from '@testing-library/react-native';
import { feedSearchParams, savedFeedOrder, type SavedFeed } from '@unbiased/shared';
import { act, fireEvent, renderRouter, screen, within } from 'expo-router/testing-library';

import { apiBaseUrl } from '@/api/client';
import TabsLayout from '@/app/(tabs)/_layout';
import FeedScreen from '@/app/(tabs)/index';
import SavedScreen from '@/app/(tabs)/saved';
import RootLayout from '@/app/_layout';
import { FEED_PAGE_SIZE } from '@/feed/useFeed';
import { resources } from '@/i18n';
import {
  followsSourceChoice,
  makeSavedFeed,
  parseSavedFeeds,
  removeSavedFeed,
  renameSavedFeed,
  savedFeedParams,
  serializeSavedFeeds,
  setSavedFeedAxisBalance,
} from '@/savedFeeds/feeds';
import { readStoredFeeds } from '@/savedFeeds/storage';
import {
  loadSavedFeeds,
  resetSavedFeedsMemory,
  updateSavedFeeds,
  useSavedFeeds,
} from '@/savedFeeds/useSavedFeeds';
import { makeArticle, mockFeedPages } from '@/test-utils/mockFeed';

// A Turkish reader: the Saved tab must come out in Turkish.
jest.mock('expo-localization', () => ({
  getLocales: () => [{ languageCode: 'tr', languageTag: 'tr-TR' }],
}));

const routes = {
  _layout: RootLayout,
  '(tabs)/_layout': TabsLayout,
  '(tabs)/index': FeedScreen,
  '(tabs)/saved': SavedScreen,
};
const tr = resources.tr.savedFeeds;
const named = (text: string, name: string) => text.replace('{{name}}', name);

const turkish: SavedFeed = {
  id: 'tr-1',
  name: 'Türkiye, dengeli',
  filter: {
    countries: ['TR'],
    languages: ['tr'],
    axisRanges: [{ axis: 'government_alignment', min: -0.3 }],
  },
  sort: 'balanced',
  balance: [1, 2, 1],
};
/** The Turkish feed with its own target on the government axis. */
const perAxis: SavedFeed = {
  ...turkish,
  id: 'tr-2',
  name: 'Hükümet, iki uç',
  axisBalance: { government_alignment: [2, 1, 2] },
};
const SRC = '00000000-0000-4000-8000-000000000001';
const newest: SavedFeed = { id: 'us-1', name: 'US', filter: { countries: ['US'] }, sort: 'newest' };

/** What the device holds right now, read the way a fresh app start reads it. */
const stored = async () => parseSavedFeeds(await readStoredFeeds());

describe('saved feeds on the device', () => {
  it('round-trips through storage and drops damaged entries', () => {
    expect(parseSavedFeeds(serializeSavedFeeds([turkish, newest]))).toEqual([turkish, newest]);
    const damaged = JSON.stringify({
      version: 1,
      feeds: [turkish, { ...newest, name: ' ' }, { ...newest, filter: { countries: [] } }],
    });
    expect(parseSavedFeeds(damaged)).toEqual([turkish]);
    expect(parseSavedFeeds('not json')).toEqual([]);
    expect(parseSavedFeeds(null)).toEqual([]);
  });

  it('saves the current filter, sort and balance under a trimmed name', () => {
    const feed = makeSavedFeed(
      '  Türkiye, dengeli ',
      turkish.filter,
      { sort: 'balanced', balance: [1, 2, 1] },
      'tr-1',
    );
    expect(feed).toEqual(turkish);
    expect(makeSavedFeed('US', newest.filter, {}, 'us-1')).toEqual(newest);
    expect(makeSavedFeed('   ', {}, {})).toBeUndefined();
  });

  it('keeps per-axis balance targets across save and load', () => {
    const feed = makeSavedFeed(
      perAxis.name,
      perAxis.filter,
      { sort: 'balanced', balance: [1, 2, 1], axisBalance: perAxis.axisBalance },
      perAxis.id,
    );
    expect(feed).toEqual(perAxis);
    expect(parseSavedFeeds(serializeSavedFeeds([feed!]))).toEqual([perAxis]);
    expect(savedFeedOrder(parseSavedFeeds(serializeSavedFeeds([feed!]))[0]!)).toEqual({
      sort: 'balanced',
      balance: [1, 2, 1],
      axisBalance: { government_alignment: [2, 1, 2] },
    });
  });

  it('still loads feeds saved before per-axis targets existed', () => {
    // Exactly what an older app version wrote: no axisBalance key at all.
    const before = JSON.stringify({
      version: 1,
      feeds: [
        {
          id: 'tr-1',
          name: 'Türkiye, dengeli',
          filter: turkish.filter,
          sort: 'balanced',
          balance: [1, 2, 1],
        },
        { id: 'us-1', name: 'US', filter: { countries: ['US'] }, sort: 'newest' },
      ],
    });
    const loaded = parseSavedFeeds(before);
    expect(loaded).toEqual([turkish, newest]);
    expect(loaded[0]).not.toHaveProperty('axisBalance');
    expect(savedFeedOrder(loaded[0]!)).toEqual({ sort: 'balanced', balance: [1, 2, 1] });
  });

  it('renames and deletes one feed, ignoring a blank name', () => {
    const list = [turkish, newest];
    expect(renameSavedFeed(list, 'us-1', ' ABD ')).toEqual([turkish, { ...newest, name: 'ABD' }]);
    expect(renameSavedFeed(list, 'us-1', '  ')).toEqual(list);
    expect(removeSavedFeed(list, 'tr-1')).toEqual([newest]);
  });

  it('sets, changes and clears one axis target of a balanced feed', () => {
    const list = [turkish, perAxis, newest];
    const set = setSavedFeedAxisBalance(list, 'tr-1', 'economic', [2, 1, 2]);
    expect(set).toEqual([{ ...turkish, axisBalance: { economic: [2, 1, 2] } }, perAxis, newest]);

    const changed = setSavedFeedAxisBalance(set, 'tr-1', 'economic', [1, 2, 1]);
    expect(changed[0]!.axisBalance).toEqual({ economic: [1, 2, 1] });

    // Clearing the last target drops the field, as if it had never been set.
    const cleared = setSavedFeedAxisBalance(changed, 'tr-1', 'economic', undefined);
    expect(cleared[0]).toEqual(turkish);
    expect(cleared[0]).not.toHaveProperty('axisBalance');
    expect(setSavedFeedAxisBalance(list, 'tr-2', 'government_alignment', undefined)[1]).toEqual({
      ...turkish,
      id: 'tr-2',
      name: perAxis.name,
    });
  });

  it('leaves newest-first feeds and invalid weights alone', () => {
    const list = [turkish, newest];
    expect(setSavedFeedAxisBalance(list, 'us-1', 'economic', [2, 1, 2])).toEqual(list);
    expect(setSavedFeedAxisBalance(list, 'tr-1', 'economic', [0, 0, 0])).toEqual(list);
    expect(setSavedFeedAxisBalance(list, 'tr-1', 'economic', [-1, 1, 1])).toEqual(list);
  });

  it('survives an app restart', async () => {
    await loadSavedFeeds();
    updateSavedFeeds((feeds) => [...feeds, turkish, newest]);
    updateSavedFeeds((feeds) => renameSavedFeed(feeds, 'tr-1', 'Türkiye'));
    updateSavedFeeds((feeds) => removeSavedFeed(feeds, 'us-1'));
    await act(async () => {});

    resetSavedFeedsMemory();
    await loadSavedFeeds();
    const { result } = await renderHook(() => useSavedFeeds());
    expect(result.current).toEqual({ loaded: true, feeds: [{ ...turkish, name: 'Türkiye' }] });
  });
});

describe('saved feeds on screen', () => {
  let view: Awaited<ReturnType<typeof renderRouter>>;
  const feedUrls = (fetchMock: jest.Mock) => fetchMock.mock.calls.map(([url]) => url as string);

  /** The first-page request for a saved feed, as the feed screen sends it. */
  const firstPage = (feed: SavedFeed) =>
    `${apiBaseUrl}/feed?${feedSearchParams({
      filter: feed.filter,
      order: savedFeedOrder(feed),
      limit: FEED_PAGE_SIZE,
    })}`;

  it('puts "Save this feed" on the Filters row and each Save button inside its card', async () => {
    mockFeedPages({
      items: [
        makeArticle(1, { title: 'Meclis bütçeyi kabul etti', language: 'tr' }),
        makeArticle(2, { title: 'Merkez Bankası faizi sabit tuttu', language: 'tr' }),
      ],
      nextCursor: null,
    });
    view = await renderRouter(routes, { initialUrl: '/' });
    await screen.findByText('Meclis bütçeyi kabul etti');

    const filterRow = screen.getByTestId('feed-filters');
    expect(within(filterRow).getByLabelText(resources.tr.filters.open)).toBeTruthy();
    expect(within(filterRow).getByLabelText(tr.saveCurrent)).toBeTruthy();

    const lists = resources.tr.lists;
    const saveLabel = named(lists.saveTo, lists.defaultName);
    const cards = screen.getAllByTestId('story-card');
    expect(cards).toHaveLength(2);
    expect(within(cards[0]!).getByText('Meclis bütçeyi kabul etti')).toBeTruthy();
    expect(within(cards[0]!).getByLabelText(saveLabel)).toBeTruthy();
    expect(within(cards[1]!).getByText('Merkez Bankası faizi sabit tuttu')).toBeTruthy();
    expect(within(cards[1]!).getByLabelText(saveLabel)).toBeTruthy();
    expect(screen.getAllByLabelText(saveLabel)).toHaveLength(2);
  });

  it('saves the filter, sort and balance of the query the feed is requesting', async () => {
    const fetchMock = mockFeedPages({
      items: [makeArticle(1, { title: 'Meclis bütçeyi kabul etti', language: 'tr' })],
      nextCursor: null,
    });
    view = await renderRouter(routes, {
      initialUrl: '/?languages=tr&axis.economic=-0.3%2C&sort=balanced&balance=1%2C2%2C1',
    });
    await screen.findByText('Meclis bütçeyi kabul etti');

    await act(async () => fireEvent.press(screen.getByLabelText(tr.saveCurrent)));
    await act(async () => fireEvent.changeText(screen.getByLabelText(tr.nameLabel), 'Meclis'));
    await act(async () => fireEvent.press(screen.getByLabelText(tr.save)));

    expect(screen.getByText(named(tr.savedAs, 'Meclis'))).toBeTruthy();
    const [feed] = await stored();
    expect(feed).toMatchObject({ name: 'Meclis', sort: 'balanced', balance: [1, 2, 1] });
    expect(feedUrls(fetchMock)).toEqual([firstPage(feed!)]);
  });

  it('switching to a saved feed requests exactly the /feed query it was saved with', async () => {
    await loadSavedFeeds();
    updateSavedFeeds(() => [turkish, newest]);
    const fetchMock = mockFeedPages({ items: [], nextCursor: null });
    view = await renderRouter(routes, { initialUrl: '/saved' });

    const open = await screen.findByLabelText(named(tr.open, turkish.name));
    await act(async () => fireEvent.press(open));
    await screen.findByText(resources.tr.feed.empty);

    expect(view).toHavePathnameWithParams(`/?${new URLSearchParams(savedFeedParams(turkish))}`);
    expect(feedUrls(fetchMock)).toEqual([firstPage(turkish)]);
  });

  it('opening a saved feed applies its per-axis balance targets', async () => {
    await loadSavedFeeds();
    updateSavedFeeds(() => [perAxis]);
    const fetchMock = mockFeedPages({ items: [], nextCursor: null });
    view = await renderRouter(routes, { initialUrl: '/saved' });

    const open = await screen.findByLabelText(named(tr.open, perAxis.name));
    await act(async () => fireEvent.press(open));
    await screen.findByText(resources.tr.feed.empty);

    expect(view).toHavePathnameWithParams(`/?${new URLSearchParams(savedFeedParams(perAxis))}`);
    const [url] = feedUrls(fetchMock);
    expect(url).toBe(firstPage(perAxis));
    expect(new URL(url!).searchParams.get('balance.government_alignment')).toBe('2,1,2');
  });

  it('edits per-axis balance targets in the Saved tab and opens the feed with them', async () => {
    await loadSavedFeeds();
    updateSavedFeeds(() => [perAxis, newest]);
    const fetchMock = mockFeedPages({ items: [], nextCursor: null });
    view = await renderRouter(routes, { initialUrl: '/saved' });

    // Only balanced feeds take per-axis targets.
    await screen.findByLabelText(named(tr.open, perAxis.name));
    expect(screen.queryByLabelText(named(tr.editBalanceNamed, newest.name))).toBeNull();

    await act(async () =>
      fireEvent.press(screen.getByLabelText(named(tr.editBalanceNamed, perAxis.name))),
    );
    const target = (axis: string, label: string) =>
      tr.axisTarget.replace('{{axis}}', axis).replace('{{target}}', label);
    const filters = resources.tr.filters;
    const govEdges = await screen.findByLabelText(
      target('Hükümete yakınlık', filters.balanceEdges),
    );
    expect(govEdges).toBeChecked();
    expect(screen.getByLabelText(target('Ekonomik', tr.followFeedTarget))).toBeChecked();

    // Set one axis, change the saved one, then clear it again.
    await act(async () =>
      fireEvent.press(screen.getByLabelText(target('Ekonomik', filters.balanceCentre))),
    );
    await act(async () =>
      fireEvent.press(screen.getByLabelText(target('Toplumsal', filters.balanceEdges))),
    );
    await act(async () =>
      fireEvent.press(screen.getByLabelText(target('Toplumsal', tr.followFeedTarget))),
    );
    await act(async () =>
      fireEvent.press(screen.getByLabelText(target('Hükümete yakınlık', filters.balanceEven))),
    );
    expect(screen.getByLabelText(target('Ekonomik', filters.balanceCentre))).toBeChecked();
    expect(screen.getByLabelText(target('Toplumsal', tr.followFeedTarget))).toBeChecked();

    const edited: SavedFeed = {
      ...perAxis,
      axisBalance: { government_alignment: [1, 1, 1], economic: [1, 2, 1] },
    };
    expect(await stored()).toEqual([edited, newest]);

    await act(async () =>
      fireEvent.press(screen.getByLabelText(named(tr.balanceDoneNamed, perAxis.name))),
    );
    expect(screen.queryByTestId('axis-balance-editor')).toBeNull();

    // Reopening the edited feed asks for the edited balance.<axis> values.
    await act(async () => fireEvent.press(screen.getByLabelText(named(tr.open, perAxis.name))));
    await screen.findByText(resources.tr.feed.empty);
    const [url] = feedUrls(fetchMock);
    expect(url).toBe(firstPage(edited));
    const query = new URL(url!).searchParams;
    expect(query.get('balance.economic')).toBe('1,2,1');
    expect(query.get('balance.government_alignment')).toBe('1,1,1');
    expect(query.has('balance.social')).toBe(false);
    expect(resources.en.savedFeeds.editBalanceNamed).toBeTruthy();
    expect(resources.en.savedFeeds.followFeedTarget).toBeTruthy();
  });

  it('labels a feed saved under "all sources" as following the source choice', async () => {
    const pinned: SavedFeed = {
      ...newest,
      id: 'src-1',
      name: 'Wire',
      filter: { sourceIds: [SRC] },
    };
    expect(followsSourceChoice(turkish)).toBe(true);
    expect(followsSourceChoice(pinned)).toBe(false);

    await loadSavedFeeds();
    updateSavedFeeds(() => [turkish, pinned]);
    mockFeedPages({ items: [], nextCursor: null });
    await renderRouter(routes, { initialUrl: '/saved' });

    const allSources = await screen.findByLabelText(named(tr.open, turkish.name));
    expect(within(allSources).getByText(tr.followsSourceChoice)).toBeTruthy();
    const fixed = screen.getByLabelText(named(tr.open, pinned.name));
    expect(within(fixed).queryByText(tr.followsSourceChoice)).toBeNull();
    expect(resources.en.savedFeeds.followsSourceChoice).toBeTruthy();
  });

  it('renames and deletes feeds in the Saved tab', async () => {
    await loadSavedFeeds();
    updateSavedFeeds(() => [turkish, newest]);
    mockFeedPages({ items: [], nextCursor: null });
    await renderRouter(routes, { initialUrl: '/saved' });

    const rename = await screen.findByLabelText(named(tr.renameNamed, 'US'));
    await act(async () => fireEvent.press(rename));
    const input = screen.getByLabelText(tr.nameLabel);
    expect(input.props.value).toBe('US');
    await act(async () => fireEvent.changeText(input, 'ABD haberleri'));
    await act(async () => fireEvent.press(screen.getByLabelText(tr.rename)));

    expect(screen.getByText('ABD haberleri')).toBeTruthy();
    expect(await stored()).toEqual([turkish, { ...newest, name: 'ABD haberleri' }]);

    await act(async () =>
      fireEvent.press(screen.getByLabelText(named(tr.deleteNamed, turkish.name))),
    );
    expect(screen.queryByText(turkish.name)).toBeNull();
    expect(await stored()).toEqual([{ ...newest, name: 'ABD haberleri' }]);

    await act(async () =>
      fireEvent.press(screen.getByLabelText(named(tr.deleteNamed, 'ABD haberleri'))),
    );
    expect(screen.getByText(tr.empty)).toBeTruthy();
    expect(await stored()).toEqual([]);
  });
});
