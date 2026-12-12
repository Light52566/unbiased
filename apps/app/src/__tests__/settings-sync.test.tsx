import type { SavedFeed, UserSettings, UserSettingsPatch } from '@unbiased/shared';
import { act, renderRouter, waitFor } from 'expo-router/testing-library';

import { DEMO_AXES } from '@/api/demo';
import RootLayout from '@/app/_layout';
import SettingsScreen from '@/app/settings';
import { writeStoredAxes } from '@/axes/storage';
import { getAxisPrefs, loadAxisPrefs, updateAxisPrefs } from '@/axes/useAxisPrefs';
import { writeStoredFeeds } from '@/savedFeeds/storage';
import { getSavedFeeds, loadSavedFeeds, updateSavedFeeds } from '@/savedFeeds/useSavedFeeds';
import { refreshSettings } from '@/settings/sync';
import { readStored, writeStored } from '@/sources/storage';
import { getSourcePrefs, loadSourcePrefs } from '@/sources/useSourcePrefs';
import { fakeAuth } from '@/test-utils/fakeAuth';

jest.mock('expo-localization', () => ({
  getLocales: () => [{ languageCode: 'tr', languageTag: 'tr-TR', regionCode: 'TR' }],
}));

const routes = { _layout: RootLayout, settings: SettingsScreen };

const A = '0b6f0d6e-1c1a-4a57-9a4e-6f4f0f0d2a10';
const B = '1c7e1e7f-2d2b-4b68-8b5f-7a5a1a1e3b21';
const FEED: SavedFeed = {
  id: 'f1',
  name: 'Ekonomi',
  filter: { countries: ['TR'] },
  sort: 'newest',
};
const AT = '2026-12-11T18:00:00.000Z';

const respond = (body: unknown, status = 200) =>
  ({ ok: status < 400, status, json: async () => body }) as Response;

interface Call {
  method: string;
  path: string;
  body: UserSettingsPatch | undefined;
  headers: Record<string, string>;
}

const KINDS = ['sources', 'axes', 'savedFeeds'] as const;
let clock = 0;
/** A fresh `updatedAt`, later than every one before it. */
const stamp = () => new Date(Date.parse(AT) + ++clock * 1000).toISOString();

/**
 * The API with an account holding `account`. Import writes only the kinds the account has
 * none of (as the server does), PATCH replaces the kinds given, unless a kind named in
 * `ifUpdatedAt` changed since: then it answers 409 `conflict` and writes nothing.
 * `beforePatch` runs before each PATCH is handled, to play another device.
 */
function mockApi(account: UserSettings, beforePatch?: (account: UserSettings) => void) {
  const calls: Call[] = [];
  global.fetch = jest.fn(async (url: string, init?: RequestInit) => {
    const path = new URL(url, 'http://test.invalid').pathname;
    const method = init?.method ?? 'GET';
    const body = init?.body ? (JSON.parse(String(init.body)) as UserSettingsPatch) : undefined;
    calls.push({ method, path, body, headers: (init?.headers ?? {}) as Record<string, string> });
    if (path.endsWith('/me/settings/import') || path.endsWith('/me/settings')) {
      if (method === 'PATCH') {
        beforePatch?.(account);
        const stale = KINDS.some(
          (kind) =>
            body?.ifUpdatedAt?.[kind] !== undefined &&
            body.ifUpdatedAt[kind] !== (account[kind]?.updatedAt ?? null),
        );
        if (stale) {
          return respond({ error: 'conflict', message: 'changed', settings: account }, 409);
        }
      }
      for (const kind of KINDS) {
        const data = body?.[kind];
        const replace = method === 'PATCH' || account[kind] === null;
        // The kinds have different document types; the cast keeps the mock short.
        if (data && replace) {
          (account as Record<string, unknown>)[kind] = { data, updatedAt: stamp() };
        }
      }
      return respond(account);
    }
    if (path.endsWith('/axes')) return respond({ axes: DEMO_AXES });
    if (path.endsWith('/sources')) return respond({ sources: [] });
    if (path.endsWith('/auth/providers')) return respond({ emailLink: true });
    return respond({});
  }) as unknown as typeof fetch;
  return calls;
}

const EMPTY: UserSettings = { sources: null, axes: null, savedFeeds: null };
const settingsCalls = (calls: Call[]) => calls.filter((c) => c.path.includes('/me/settings'));

/** Local choices on this device: a source switched off, an axis hidden, a saved feed. */
async function seedDevice() {
  await writeStored(
    JSON.stringify({
      version: 2,
      active: 'main',
      lists: [{ id: 'main', off: [A], on: [] }],
      custom: [],
      region: 'TR',
    }),
  );
  await writeStoredAxes(JSON.stringify({ version: 1, hidden: ['economic'] }));
  await writeStoredFeeds(JSON.stringify({ version: 1, feeds: [FEED] }));
}

describe('settings sync', () => {
  it('uploads local prefs on first sign-in to an empty account', async () => {
    await seedDevice();
    const calls = mockApi({ ...EMPTY });
    fakeAuth.signIn('okur@example.org');
    await renderRouter(routes, { initialUrl: '/settings' });

    await waitFor(() => expect(settingsCalls(calls)).toHaveLength(1));
    const [call] = settingsCalls(calls);
    expect(call).toMatchObject({ method: 'POST', path: '/me/settings/import' });
    expect(call!.body).toEqual({
      sources: {
        version: 2,
        active: 'main',
        lists: [{ id: 'main', off: [A], on: [] }],
        custom: [],
        region: 'TR',
      },
      axes: { version: 1, hidden: ['economic'] },
      savedFeeds: { version: 1, feeds: [FEED] },
    });
    // The native client sends the session cookie itself.
    expect(call!.headers.cookie).toBe('better-auth.session_token=test');
    expect(getSourcePrefs().off).toEqual([A]);
  });

  it('never overwrites an account that already has settings: the device adopts it', async () => {
    await seedDevice();
    const account: UserSettings = {
      sources: {
        data: { version: 2, active: 'main', lists: [{ id: 'main', off: [B], on: [] }], custom: [] },
        updatedAt: AT,
      },
      axes: { data: { version: 1, hidden: [] }, updatedAt: AT },
      savedFeeds: { data: { version: 1, feeds: [] }, updatedAt: AT },
    };
    const calls = mockApi(account);
    fakeAuth.signIn('okur@example.org');
    await renderRouter(routes, { initialUrl: '/settings' });

    await waitFor(() => expect(getSourcePrefs().off).toEqual([B]));
    expect(getAxisPrefs().hidden).toEqual([]);
    expect(getSavedFeeds()).toEqual([]);
    // Only the import was sent: nothing replaced the account's copy.
    expect(settingsCalls(calls).map((c) => c.method)).toEqual(['POST']);
    expect(account.sources!.data.lists[0]!.off).toEqual([B]);
    // The account's copy is now the device's offline cache too.
    expect(JSON.parse((await readStored())!).lists[0].off).toEqual([B]);
  });

  it('writes each change through and picks up other devices on refresh', async () => {
    const account: UserSettings = { ...EMPTY };
    const calls = mockApi(account);
    fakeAuth.signIn('okur@example.org');
    await renderRouter(routes, { initialUrl: '/settings' });
    await waitFor(() => expect(account.axes).not.toBeNull());

    // Async act: a sync one inside this async test leaves later renders in the file blank.
    await act(async () => updateAxisPrefs(() => ({ hidden: ['social'] })));
    await waitFor(() =>
      expect(settingsCalls(calls).at(-1)).toMatchObject({
        method: 'PATCH',
        body: { axes: { version: 1, hidden: ['social'] } },
      }),
    );

    // Another device (say, web) saves a feed; a refresh on this one loads it.
    account.savedFeeds = { data: { version: 1, feeds: [FEED] }, updatedAt: AT };
    await act(() => refreshSettings());
    await waitFor(() => expect(getSavedFeeds()).toEqual([FEED]));
    expect(getAxisPrefs().hidden).toEqual(['social']);
  });

  /** Signed in to an account holding one saved feed (FEED), read by this device. */
  async function signInWithFeed(beforePatch?: (account: UserSettings) => void) {
    const account: UserSettings = {
      ...EMPTY,
      savedFeeds: { data: { version: 1, feeds: [FEED] }, updatedAt: AT },
    };
    const calls = mockApi(account, beforePatch);
    fakeAuth.signIn('okur@example.org');
    await renderRouter(routes, { initialUrl: '/settings' });
    await waitFor(() => expect(getSavedFeeds()).toEqual([FEED]));
    return { account, calls };
  }

  const GUNDEM: SavedFeed = { id: 'f2', name: 'Gündem', filter: {}, sort: 'newest' };
  const SECIM: SavedFeed = { id: 'f3', name: 'Seçim 2028', filter: {}, sort: 'newest' };

  it('sends ifUpdatedAt for the kinds it writes', async () => {
    const { account, calls } = await signInWithFeed();
    const axesAt = account.axes!.updatedAt;

    await act(async () => updateSavedFeeds((feeds) => [...feeds, GUNDEM]));
    await waitFor(() => expect(account.savedFeeds!.data.feeds).toEqual([FEED, GUNDEM]));
    await act(async () => updateAxisPrefs(() => ({ hidden: ['social'] })));
    await waitFor(() => expect(account.axes!.data.hidden).toEqual(['social']));

    const patches = settingsCalls(calls).filter((c) => c.method === 'PATCH');
    expect(patches.map((c) => c.body!.ifUpdatedAt)).toEqual([{ savedFeeds: AT }, { axes: axesAt }]);
  });

  it("on 409 refetches and redoes the change on top of the other device's", async () => {
    // Another device saved "Seçim 2028" after this one last read the account.
    const { account, calls } = await signInWithFeed();
    account.savedFeeds = { data: { version: 1, feeds: [FEED, SECIM] }, updatedAt: stamp() };
    const fresh = account.savedFeeds.updatedAt;

    await act(async () => updateSavedFeeds((feeds) => [...feeds, GUNDEM]));
    await waitFor(() => expect(account.savedFeeds!.data.feeds).toHaveLength(3));

    // Neither change is lost: theirs is kept and ours is added to it, here and on the account.
    expect(account.savedFeeds.data.feeds).toEqual([FEED, SECIM, GUNDEM]);
    await waitFor(() => expect(getSavedFeeds()).toEqual([FEED, SECIM, GUNDEM]));
    const sync = settingsCalls(calls).slice(1);
    expect(sync.map((c) => c.method)).toEqual(['PATCH', 'GET', 'PATCH']);
    expect(sync[0]!.body!.ifUpdatedAt).toEqual({ savedFeeds: AT });
    expect(sync[2]!.body!.ifUpdatedAt).toEqual({ savedFeeds: fresh });
  });

  it('retries only once and never overwrites a change made on another device', async () => {
    // The other device changes the list before every PATCH this one sends.
    const { account, calls } = await signInWithFeed((other) => {
      other.savedFeeds = { data: { version: 1, feeds: [SECIM] }, updatedAt: stamp() };
    });

    await act(async () => updateSavedFeeds((feeds) => [...feeds, GUNDEM]));
    await waitFor(() =>
      expect(settingsCalls(calls).filter((c) => c.method === 'PATCH')).toHaveLength(2),
    );
    await act(() => refreshSettings());

    expect(
      settingsCalls(calls)
        .slice(1)
        .map((c) => c.method),
    ).toEqual(['PATCH', 'GET', 'PATCH', 'GET']);
    expect(account.savedFeeds!.data.feeds).toEqual([SECIM]);
  });

  it('keeps signed-out readers on the device only', async () => {
    await seedDevice();
    const calls = mockApi({ ...EMPTY });
    await renderRouter(routes, { initialUrl: '/settings' });
    await Promise.all([loadSourcePrefs(), loadAxisPrefs(), loadSavedFeeds()]);

    await act(async () => updateAxisPrefs(() => ({ hidden: ['social'] })));
    await waitFor(() => expect(getAxisPrefs().hidden).toEqual(['social']));
    await act(() => refreshSettings());
    expect(settingsCalls(calls)).toEqual([]);
    // Never signed in, so nothing is reset: the device keeps every choice.
    expect(getSavedFeeds()).toEqual([FEED]);
    expect(getSourcePrefs().off).toEqual([A]);
    expect(getSourcePrefs().region).toBe('TR');
    expect(JSON.parse((await readStored())!).lists[0].off).toEqual([A]);
  });

  /** Reader A, with the seeded device choices, signs in to an empty account. */
  async function signInReaderA() {
    await seedDevice();
    mockApi({ ...EMPTY });
    fakeAuth.signIn('a@example.org', 'user-a');
    await renderRouter(routes, { initialUrl: '/settings' });
    await waitFor(() => expect(getSourcePrefs().off).toEqual([A]));
  }

  /** B's account must hold nothing of A's: no source, axis, region or saved feed. */
  function expectNothingOfA(call: Call | undefined, account: UserSettings) {
    expect(call).toMatchObject({ method: 'POST', path: '/me/settings/import' });
    expect(call!.body!.sources).toMatchObject({ lists: [{ id: 'main', off: [], on: [] }] });
    expect(call!.body!.sources).not.toHaveProperty('region');
    expect(call!.body!.axes).toEqual({ version: 1, hidden: [] });
    expect(call!.body!.savedFeeds).toEqual({ version: 1, feeds: [] });
    const stored = JSON.stringify(account);
    expect(stored).not.toContain(A);
    expect(stored).not.toContain('economic');
    expect(stored).not.toContain(FEED.name);
  }

  it("resets the device on sign-out, so the next reader's account gets nothing", async () => {
    await signInReaderA();

    await act(async () => {
      await fakeAuth.signOut();
    });
    await waitFor(() => expect(getSavedFeeds()).toEqual([]));
    expect(getSourcePrefs().off).toEqual([]);
    expect(getAxisPrefs().hidden).toEqual([]);
    expect(JSON.parse((await readStored())!).lists[0].off).toEqual([]);

    const account: UserSettings = { ...EMPTY };
    const calls = mockApi(account);
    await act(async () => fakeAuth.signIn('b@example.org', 'user-b'));
    await waitFor(() => expect(account.savedFeeds).not.toBeNull());
    expectNothingOfA(settingsCalls(calls)[0], account);
  });

  it('resets the device when another account signs in without a sign-out first', async () => {
    await signInReaderA();

    const account: UserSettings = { ...EMPTY };
    const calls = mockApi(account);
    await act(async () => fakeAuth.signIn('b@example.org', 'user-b'));
    await waitFor(() => expect(account.savedFeeds).not.toBeNull());
    expect(settingsCalls(calls)).toHaveLength(1);
    expectNothingOfA(settingsCalls(calls)[0], account);
    expect(getSourcePrefs().off).toEqual([]);
  });
});
