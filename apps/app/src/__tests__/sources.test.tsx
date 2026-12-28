import type { FeedPage, Source } from '@unbiased/shared';
import { act, fireEvent, renderRouter, screen } from 'expo-router/testing-library';
import { AccessibilityInfo } from 'react-native';

import { apiBaseUrl } from '@/api/client';
import TabsLayout from '@/app/(tabs)/_layout';
import FeedScreen from '@/app/(tabs)/index';
import RootLayout from '@/app/_layout';
import SourcesScreen from '@/app/sources';
import { resources } from '@/i18n';
import { parsePrefs, serializePrefs, sourceLists, type SourcePrefs } from '@/sources/prefs';
import { readStored, writeStored } from '@/sources/storage';
import { fakeAuth } from '@/test-utils/fakeAuth';
import { makeArticle } from '@/test-utils/mockFeed';

jest.mock('expo-localization', () => ({
  getLocales: () => [{ languageCode: 'en', languageTag: 'en-US', regionCode: 'US' }],
}));

const routes = {
  _layout: RootLayout,
  '(tabs)/_layout': TabsLayout,
  '(tabs)/index': FeedScreen,
  sources: SourcesScreen,
};
const en = resources.en;

const source = (n: number, overrides: Partial<Source> = {}): Source => ({
  id: `00000000-0000-4000-9000-${String(n).padStart(12, '0')}`,
  name: `Source ${n}`,
  url: `https://example.com/${n}`,
  country: 'US',
  language: 'en',
  ownership: null,
  isCurated: true,
  ...overrides,
});
const daily = source(1, { name: 'Sample Daily' });
const haber = source(2, { name: 'Örnek Haber', country: 'TR', language: 'tr' });
const wire = source(3, { name: 'Sample Wire', country: 'BE' });
const stranger = source(4, { name: 'Someone Else', isCurated: false });
const added = source(5, { name: 'Yeni Gazete', country: 'TR', language: 'tr', isCurated: false });

const respond = (body: unknown, status = 200) =>
  ({ ok: status < 400, status, json: async () => body }) as Response;

/**
 * A fake API: GET /sources (lists `listed`), POST /sources (answers `postAnswer`) and
 * GET /feed.
 */
function mockApi(
  postAnswer: { status: number; body: unknown } = { status: 201, body: added },
  listed: Source[] = [daily, haber, wire, stranger],
) {
  const fetchMock = jest.fn(async (url: string, init?: RequestInit) => {
    if (url.startsWith(`${apiBaseUrl}/sources`)) {
      if (init?.method === 'POST') return respond(postAnswer.body, postAnswer.status);
      return respond({ sources: listed });
    }
    const page: FeedPage = { items: [makeArticle(1)], nextCursor: null };
    return respond(page);
  });
  global.fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
}
/** What the app saved on the (in-memory) device, and ways to pre-seed it. */
const saved = async () => parsePrefs(await readStored());
const save = (prefs: SourcePrefs) => writeStored(serializePrefs(prefs));
/** A choice in the first saved format (an allow list), as older app versions wrote it. */
const saveV1 = (selectedIds: string[] | null, custom: Source[] = []) =>
  writeStored(JSON.stringify({ selectedIds, custom }));

const feedUrls = (fetchMock: jest.Mock) =>
  fetchMock.mock.calls.map(([url]) => url as string).filter((url) => url.includes('/feed'));

describe('Source picker', () => {
  it('lists curated sources grouped by country, without other readers’ additions', async () => {
    mockApi();
    await renderRouter(routes, { initialUrl: '/sources' });

    expect(await screen.findByText('Örnek Haber')).toBeTruthy();
    for (const country of ['Belgium', 'Türkiye', 'United States']) {
      expect(screen.getByRole('header', { name: country })).toBeTruthy();
    }
    expect(screen.getByText('Sample Daily')).toBeTruthy();
    expect(screen.queryByText('Someone Else')).toBeNull();
    expect(screen.getByText(en.sources.predefinedOn)).toBeTruthy();
  });

  it('starts with the sources of the device region (US) on, the rest off', async () => {
    mockApi();
    await renderRouter(routes, { initialUrl: '/sources' });
    await screen.findByText('Örnek Haber');

    expect(screen.getByRole('switch', { name: 'Sample Daily' }).props.value).toBe(true);
    expect(screen.getByRole('switch', { name: 'Örnek Haber' }).props.value).toBe(false);
    expect(screen.getByRole('switch', { name: 'Sample Wire' }).props.value).toBe(false);
  });

  it('shows outlets outside the plan as locked and off, and counts only the others', async () => {
    mockApi(undefined, [
      { ...daily, locked: true },
      { ...haber, locked: false },
    ]);
    await save({ off: [], on: [haber.id], custom: [] });
    await renderRouter(routes, { initialUrl: '/sources' });

    expect(await screen.findByText(en.sources.lockedNote)).toBeTruthy();
    const locked = screen.getByRole('switch', { name: `Sample Daily, ${en.sources.locked}` });
    expect(locked.props.value).toBe(false);
    expect(locked.props.disabled).toBe(true);
    expect(screen.getByRole('switch', { name: 'Örnek Haber' }).props.disabled).toBe(false);
    expect(screen.getByText(en.sources.custom.replace('{{count}}', '1'))).toBeTruthy();
  });

  it('switching a source on keeps the region defaults on and saves the choice', async () => {
    mockApi();
    await renderRouter(routes, { initialUrl: '/sources' });
    await screen.findByText('Örnek Haber');

    await fireEvent(screen.getByRole('switch', { name: 'Örnek Haber' }), 'valueChange', true);
    expect(screen.getByRole('switch', { name: 'Örnek Haber' }).props.value).toBe(true);
    expect(screen.getByRole('switch', { name: 'Sample Daily' }).props.value).toBe(true);
    expect(screen.getByText(en.sources.custom.replace('{{count}}', '2'))).toBeTruthy();
    expect(await saved()).toEqual({ off: [], on: [haber.id], custom: [] });
  });

  it('keeps the switches off-limits until the saved choice has loaded', async () => {
    await save({ off: [daily.id], on: [haber.id], custom: [] });
    let finishRead!: () => void;
    const stored = await readStored();
    jest
      .mocked(readStored)
      .mockImplementationOnce(() => new Promise((resolve) => (finishRead = () => resolve(stored))));
    mockApi();
    await renderRouter(routes, { initialUrl: '/sources' });
    await screen.findByText('Örnek Haber');

    expect(screen.getByRole('switch', { name: 'Örnek Haber' }).props.disabled).toBe(true);

    await act(async () => finishRead());
    const haberSwitch = screen.getByRole('switch', { name: 'Örnek Haber' });
    expect(haberSwitch.props.disabled).toBe(false);
    expect(haberSwitch.props.value).toBe(true);
    expect(screen.getByRole('switch', { name: 'Sample Daily' }).props.value).toBe(false);
  });

  it('when GET /sources fails, keeps the saved choice and offers a retry', async () => {
    await save({ off: [], on: [], custom: [added] });
    const fetchMock = mockApi();
    let sourcesDown = true;
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.startsWith(`${apiBaseUrl}/sources`) && sourcesDown) {
        throw new TypeError('fetch failed');
      }
      return answer(url, init);
    });
    await renderRouter(routes, { initialUrl: '/sources' });

    expect(await screen.findByText(en.sources.error, {}, { timeout: 5000 })).toBeTruthy();
    const ownSwitch = screen.getByRole('switch', { name: 'Yeni Gazete' });
    await fireEvent(ownSwitch, 'valueChange', false);
    expect(await saved()).toEqual({ off: [], on: [], custom: [added] });
    expect(ownSwitch.props.disabled).toBe(true);

    sourcesDown = false;
    await fireEvent.press(screen.getByRole('button', { name: en.sources.retry }));
    expect(await screen.findByText('Örnek Haber')).toBeTruthy();
    expect(screen.getByRole('switch', { name: 'Yeni Gazete' }).props.disabled).toBe(false);
  });

  it('going back to the predefined list switches everything on again', async () => {
    mockApi();
    await renderRouter(routes, { initialUrl: '/sources' });
    await screen.findByText('Sample Daily');
    await fireEvent(screen.getByRole('switch', { name: 'Sample Daily' }), 'valueChange', false);

    await fireEvent.press(screen.getByRole('button', { name: en.sources.predefined }));
    expect(screen.getByRole('switch', { name: 'Sample Daily' }).props.value).toBe(true);
    expect(screen.getByText(en.sources.predefinedOn)).toBeTruthy();
    expect(await saved()).toEqual({ off: [], on: [], custom: [] });
  });

  it('after a restart the feed asks only for the saved sources', async () => {
    await save({ off: [], on: [wire.id], custom: [] });
    const fetchMock = mockApi();
    await renderRouter(routes, { initialUrl: '/' });

    expect(await screen.findByText('Story 1')).toBeTruthy();
    const sourceIds = [daily.id, wire.id].sort().join('%2C');
    expect(feedUrls(fetchMock)).toEqual([`${apiBaseUrl}/feed?sourceIds=${sourceIds}&limit=20`]);
  });

  it('a curated source added after the reader chose is on for them', async () => {
    // The reader switched the US daily off and the Turkish source on; since then a new
    // US source joined the curated list.
    await save({ off: [daily.id], on: [haber.id], custom: [] });
    const fresh = source(6, { name: 'Fresh Times' });
    const fetchMock = mockApi(undefined, [daily, haber, wire, stranger, fresh]);
    await renderRouter(routes, { initialUrl: '/' });

    expect(await screen.findByText('Story 1')).toBeTruthy();
    const sourceIds = [haber.id, fresh.id].sort().join('%2C');
    expect(feedUrls(fetchMock)).toEqual([`${apiBaseUrl}/feed?sourceIds=${sourceIds}&limit=20`]);
  });

  it('loads a choice saved in the first format and converts it to switched-off sources', async () => {
    await saveV1([wire.id, daily.id]);
    const fetchMock = mockApi();
    await renderRouter(routes, { initialUrl: '/' });

    expect(await screen.findByText('Story 1')).toBeTruthy();
    const sourceIds = [daily.id, wire.id].sort().join('%2C');
    expect(feedUrls(fetchMock)).toEqual([`${apiBaseUrl}/feed?sourceIds=${sourceIds}&limit=20`]);
    const stored = JSON.parse((await readStored())!) as Record<string, unknown>;
    expect(stored).toEqual({
      version: 2,
      active: 'main',
      lists: [{ id: 'main', off: [], on: [wire.id] }],
      custom: [],
    });
  });

  it("with no saved choice the feed asks for the device region's curated sources", async () => {
    const fetchMock = mockApi();
    await renderRouter(routes, { initialUrl: '/' });

    expect(await screen.findByText('Story 1')).toBeTruthy();
    expect(feedUrls(fetchMock)).toEqual([`${apiBaseUrl}/feed?sourceIds=${daily.id}&limit=20`]);
  });

  it('adds a source by URL with POST /sources and switches it on', async () => {
    const fetchMock = mockApi();
    await renderRouter(routes, { initialUrl: '/sources' });
    await screen.findByText('Sample Daily');
    await fireEvent(screen.getByRole('switch', { name: 'Sample Daily' }), 'valueChange', false);

    await fireEvent.changeText(
      screen.getByLabelText(en.sources.urlLabel),
      ' https://yenigazete.com.tr ',
    );
    await fireEvent.changeText(screen.getByLabelText(en.sources.countryLabel), 'tr');
    await fireEvent.changeText(screen.getByLabelText(en.sources.languageLabel), 'tr');
    await act(async () => {
      await fireEvent.press(screen.getByRole('button', { name: en.sources.add }));
    });

    expect(await screen.findByText('Yeni Gazete')).toBeTruthy();
    expect(screen.getByRole('switch', { name: 'Yeni Gazete' }).props.value).toBe(true);
    expect(screen.getByText(en.sources.addedByYou, { exact: false })).toBeTruthy();
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST')!;
    expect(JSON.parse(String(post[1]!.body))).toEqual({
      url: 'https://yenigazete.com.tr',
      country: 'TR',
      language: 'tr',
    });
  });

  it('explains why a URL was rejected', async () => {
    mockApi({ status: 422, body: { error: 'no_feed', message: 'No feed' } });
    await renderRouter(routes, { initialUrl: '/sources' });
    await screen.findByText('Sample Daily');

    await fireEvent.changeText(screen.getByLabelText(en.sources.urlLabel), 'https://example.org');
    await act(async () => {
      await fireEvent.press(screen.getByRole('button', { name: en.sources.add }));
    });
    expect(await screen.findByText(en.sources.noFeed)).toBeTruthy();
  });

  describe('with accounts on', () => {
    /** Adds sign-in and a plan with `used` of `limit` own sources to the fake API. */
    function mockPlan(used: number, limit: number) {
      const base = mockApi(undefined, [daily, haber, { ...added, locked: false }]);
      const usage = (n: number) => ({
        plan: { id: 'diamond', snippetWordsPerMonth: 5000, customSources: limit, allSources: true },
        customSources: { used: n, limit },
        snippetWords: { used: 0, limit: 5000, resetsAt: '2027-01-01T00:00:00.000Z' },
      });
      let count = used;
      const fetchMock = jest.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith('/auth/providers')) {
          return respond({ emailLink: true, apple: false, google: false });
        }
        if (url.endsWith('/me/usage')) return respond(usage(count));
        if (init?.method === 'DELETE') return respond(usage(--count));
        return base(url, init);
      });
      global.fetch = fetchMock as unknown as typeof fetch;
      return fetchMock;
    }

    it('asks a signed-out reader to sign in instead of showing the form', async () => {
      mockPlan(0, 5);
      await renderRouter(routes, { initialUrl: '/sources' });
      expect(await screen.findByText(en.sources.accountRequired)).toBeTruthy();
      expect(screen.queryByLabelText(en.sources.urlLabel)).toBeNull();
    });

    it('says when the plan has no own sources', async () => {
      fakeAuth.signIn('ayse@example.org');
      mockPlan(0, 0);
      await renderRouter(routes, { initialUrl: '/sources' });
      expect(await screen.findByText(en.sources.ownNotInPlan)).toBeTruthy();
      expect(screen.queryByLabelText(en.sources.urlLabel)).toBeNull();
    });

    it('when the API says the plan is full, says so and reloads the usage', async () => {
      fakeAuth.signIn('ayse@example.org');
      const fetchMock = mockPlan(4, 5);
      const answer = fetchMock.getMockImplementation()!;
      let full = false;
      // Another device used the last place: POST is refused, and usage now says 5 of 5.
      fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
        if (init?.method === 'POST') {
          full = true;
          return respond({ error: 'plan_limit_reached', message: 'Full' }, 403);
        }
        if (url.endsWith('/me/usage') && full) {
          return respond({
            plan: { id: 'diamond', snippetWordsPerMonth: 5000, customSources: 5, allSources: true },
            customSources: { used: 5, limit: 5 },
            snippetWords: { used: 0, limit: 5000, resetsAt: '2027-01-01T00:00:00.000Z' },
          });
        }
        return answer(url, init);
      });
      await renderRouter(routes, { initialUrl: '/sources' });
      expect(await screen.findByText('Your own sources: 4 of 5.')).toBeTruthy();

      await fireEvent.changeText(screen.getByLabelText(en.sources.urlLabel), 'https://a.example');
      await act(async () => {
        await fireEvent.press(screen.getByRole('button', { name: en.sources.add }));
      });
      expect(await screen.findByRole('alert')).toHaveTextContent(en.sources.limitReached);
      expect(await screen.findByText(/^Your own sources: 5 of 5\. Remove one/)).toBeTruthy();
      expect(screen.queryByLabelText(en.sources.urlLabel)).toBeNull();
    });

    it('explains a full plan, and removing a source brings the form back', async () => {
      fakeAuth.signIn('ayse@example.org');
      await save({ off: [], on: [], custom: [added] });
      const fetchMock = mockPlan(5, 5);
      await renderRouter(routes, { initialUrl: '/sources' });
      expect(await screen.findByText(/^Your own sources: 5 of 5\. Remove one/)).toBeTruthy();
      expect(screen.queryByLabelText(en.sources.urlLabel)).toBeNull();

      await fireEvent.press(screen.getByRole('button', { name: 'Remove Yeni Gazete' }));
      expect(await screen.findByText('Your own sources: 4 of 5.')).toBeTruthy();
      expect(screen.getByLabelText(en.sources.urlLabel)).toBeTruthy();
      expect(screen.queryByText('Yeni Gazete')).toBeNull();
      expect((await saved()).custom).toEqual([]);
      const deleted = fetchMock.mock.calls.find(([, init]) => init?.method === 'DELETE')!;
      expect(deleted[0]).toBe(`${apiBaseUrl}/me/sources/${added.id}`);
    });
  });

  it('checks the country code before calling the API', async () => {
    const fetchMock = mockApi();
    await renderRouter(routes, { initialUrl: '/sources' });
    await screen.findByText('Sample Daily');

    await fireEvent.changeText(screen.getByLabelText(en.sources.urlLabel), 'https://example.org');
    await fireEvent.changeText(screen.getByLabelText(en.sources.countryLabel), 'X');
    await fireEvent.press(screen.getByRole('button', { name: en.sources.add }));

    expect(screen.getByText(en.sources.invalidCountry)).toBeTruthy();
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
  });

  it('creates, switches, renames and deletes named source lists', async () => {
    mockApi();
    await renderRouter(routes, { initialUrl: '/sources' });
    await screen.findByText('Örnek Haber');
    const sl = en.sourceLists;
    const list = (name: string) => screen.getByRole('radio', { name });
    const turkish = () => screen.getByRole('switch', { name: 'Örnek Haber' }).props.value;

    // Create a list: it starts from the predefined list and is the one in use.
    await fireEvent(screen.getByRole('switch', { name: 'Örnek Haber' }), 'valueChange', true);
    await fireEvent.press(screen.getByRole('button', { name: sl.new }));
    await fireEvent.changeText(screen.getByLabelText(sl.nameLabel), 'Work');
    await fireEvent.press(screen.getByRole('button', { name: sl.create }));
    expect(list('Work').props.accessibilityState.checked).toBe(true);
    expect(list(sl.defaultName).props.accessibilityState.checked).toBe(false);
    expect(turkish()).toBe(false);

    // Switching brings back that list's sources.
    await fireEvent.press(list(sl.defaultName));
    expect(turkish()).toBe(true);
    expect((await saved()).active).toBe('main');

    // Rename.
    await fireEvent.press(
      screen.getByRole('button', { name: sl.renameNamed.replace('{{name}}', 'Work') }),
    );
    await fireEvent.changeText(screen.getByLabelText(sl.nameLabel), 'Office');
    await fireEvent.press(screen.getByRole('button', { name: sl.rename }));
    expect(list('Office')).toBeTruthy();
    expect(screen.queryByRole('radio', { name: 'Work' })).toBeNull();

    // Deleting the list in use falls back to the first one left.
    await fireEvent.press(list('Office'));
    expect(turkish()).toBe(false);
    await fireEvent.press(
      screen.getByRole('button', { name: sl.deleteNamed.replace('{{name}}', 'Office') }),
    );
    // Nothing is removed until the reader confirms.
    expect(screen.getByRole('alert')).toHaveTextContent(
      sl.confirmDelete.replace('{{name}}', 'Office'),
    );
    expect((await saved()).active).not.toBe('main');
    await fireEvent.press(
      screen.getByRole('button', { name: sl.confirmDeleteNamed.replace('{{name}}', 'Office') }),
    );
    expect(screen.queryByRole('radio', { name: 'Office' })).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(turkish()).toBe(true);
    // The last list can't be deleted.
    const name = sl.deleteNamed.replace('{{name}}', sl.defaultName);
    expect(screen.queryByRole('button', { name })).toBeNull();
    expect(await saved()).toEqual({ off: [], on: [haber.id], custom: [] });
  });

  it('cancelling a list delete keeps the list and the active choice', async () => {
    mockApi();
    await renderRouter(routes, { initialUrl: '/sources' });
    await screen.findByText('Örnek Haber');
    const sl = en.sourceLists;
    await fireEvent.press(screen.getByRole('button', { name: sl.new }));
    await fireEvent.changeText(screen.getByLabelText(sl.nameLabel), 'Work');
    await fireEvent.press(screen.getByRole('button', { name: sl.create }));
    const before = await saved();

    await fireEvent.press(
      screen.getByRole('button', { name: sl.deleteNamed.replace('{{name}}', 'Work') }),
    );
    await fireEvent.press(
      screen.getByRole('button', { name: sl.cancelDeleteNamed.replace('{{name}}', 'Work') }),
    );

    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('radio', { name: 'Work' }).props.accessibilityState.checked).toBe(true);
    expect(await saved()).toEqual(before);
  });

  it('moves focus into the delete prompt and back out of it', async () => {
    const focused = jest.spyOn(AccessibilityInfo, 'sendAccessibilityEvent').mockImplementation();
    mockApi();
    await renderRouter(routes, { initialUrl: '/sources' });
    await screen.findByText('Örnek Haber');
    const sl = en.sourceLists;
    const named = (label: string, name: string) =>
      screen.getByRole('button', { name: label.replace('{{name}}', name) });
    for (const name of ['Work', 'Home']) {
      await fireEvent.press(screen.getByRole('button', { name: sl.new }));
      await fireEvent.changeText(screen.getByLabelText(sl.nameLabel), name);
      await fireEvent.press(screen.getByRole('button', { name: sl.create }));
    }
    /** The label of the control screen readers were last sent to. */
    const lastFocused = () => {
      const [target, event] = focused.mock.lastCall ?? [];
      expect(event).toBe('focus');
      return (target as unknown as { props: { accessibilityLabel?: string } }).props
        .accessibilityLabel;
    };

    // Opening the prompt focuses Cancel, the safe choice; cancelling returns to Delete.
    await fireEvent.press(named(sl.deleteNamed, 'Work'));
    expect(lastFocused()).toBe(sl.cancelDeleteNamed.replace('{{name}}', 'Work'));
    await fireEvent.press(named(sl.cancelDeleteNamed, 'Work'));
    expect(lastFocused()).toBe(sl.deleteNamed.replace('{{name}}', 'Work'));

    // Selecting another list closes the prompt without deleting anything.
    await fireEvent.press(named(sl.deleteNamed, 'Work'));
    await fireEvent.press(screen.getByRole('radio', { name: 'Home' }));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('radio', { name: 'Work' })).toBeTruthy();

    // Deleting the list in use moves focus to the list that takes its place.
    await fireEvent.press(screen.getByRole('radio', { name: 'Work' }));
    await fireEvent.press(named(sl.deleteNamed, 'Work'));
    await fireEvent.press(named(sl.confirmDeleteNamed, 'Work'));
    const now = screen.getByRole('radio', { name: sl.defaultName });
    expect(now.props.accessibilityState.checked).toBe(true);
    expect(lastFocused()).toBe(sl.defaultName);
    focused.mockRestore();
  });

  it('refuses a list name already in use, on create and on rename', async () => {
    mockApi();
    await renderRouter(routes, { initialUrl: '/sources' });
    await screen.findByText('Örnek Haber');
    const sl = en.sourceLists;
    const taken = (name: string) => sl.nameTaken.replace('{{name}}', name);
    const create = async (name: string) => {
      await fireEvent.changeText(screen.getByLabelText(sl.nameLabel), name);
      await fireEvent.press(screen.getByRole('button', { name: sl.create }));
    };

    await fireEvent.press(screen.getByRole('button', { name: sl.new }));
    await create('Work');
    // A second "work" (trimmed, any case) is refused and the form stays open.
    await fireEvent.press(screen.getByRole('button', { name: sl.new }));
    await create('  WORK ');
    expect(screen.getByRole('alert')).toHaveTextContent(taken('WORK'));
    expect(screen.getAllByRole('radio', { name: 'Work' })).toHaveLength(1);
    // The default list's shown name is taken too.
    await create(sl.defaultName.toLowerCase());
    expect(screen.getByRole('alert')).toHaveTextContent(taken(sl.defaultName.toLowerCase()));
    // So is its name in Turkish, which it shows after a language switch.
    await create(resources.tr.sourceLists.defaultName);
    expect(screen.getByRole('alert')).toHaveTextContent(
      taken(resources.tr.sourceLists.defaultName),
    );
    await create('Travel');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('radio', { name: 'Travel' })).toBeTruthy();

    // Renaming to another list's name is refused; recasing its own name is fine.
    await fireEvent.press(
      screen.getByRole('button', { name: sl.renameNamed.replace('{{name}}', 'Travel') }),
    );
    await fireEvent.changeText(screen.getByLabelText(sl.nameLabel), 'work');
    await fireEvent.press(screen.getByRole('button', { name: sl.rename }));
    expect(screen.getByRole('alert')).toHaveTextContent(taken('work'));
    await fireEvent.changeText(screen.getByLabelText(sl.nameLabel), 'TRAVEL');
    await fireEvent.press(screen.getByRole('button', { name: sl.rename }));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('radio', { name: 'TRAVEL' })).toBeTruthy();
    expect(sourceLists(await saved()).map((l) => l.name)).toEqual([undefined, 'Work', 'TRAVEL']);
  });

  it("the feed uses the active list's sources, falling back to the first for an unknown id", async () => {
    await writeStored(
      JSON.stringify({
        version: 2,
        active: 'gone',
        lists: [
          { id: 'work', name: 'Work', off: [], on: [wire.id] },
          { id: 'main', off: [], on: [] },
        ],
        custom: [],
      }),
    );
    const fetchMock = mockApi();
    await renderRouter(routes, { initialUrl: '/' });

    expect(await screen.findByText('Story 1')).toBeTruthy();
    const sourceIds = [daily.id, wire.id].sort().join('%2C');
    expect(feedUrls(fetchMock)).toEqual([`${apiBaseUrl}/feed?sourceIds=${sourceIds}&limit=20`]);
  });

  it('with every source off, the feed says so instead of loading', async () => {
    await save({ off: [daily.id], on: [], custom: [] });
    const fetchMock = mockApi();
    await renderRouter(routes, { initialUrl: '/' });

    expect(await screen.findByText(en.feed.noSources)).toBeTruthy();
    await fireEvent.press(screen.getByRole('button', { name: en.feed.chooseSources }));
    expect(await screen.findByText('Sample Daily')).toBeTruthy();
    expect(feedUrls(fetchMock)).toEqual([]);
  });
});
