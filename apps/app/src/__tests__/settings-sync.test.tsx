import type { SavedFeed, UserSettings, UserSettingsPatch } from '@unbiased/shared';
import { act, renderRouter, waitFor } from 'expo-router/testing-library';

import { DEMO_AXES } from '@/api/demo';
import RootLayout from '@/app/_layout';
import SettingsScreen from '@/app/(tabs)/settings';
import { writeStoredAxes } from '@/axes/storage';
import {
  getAxisPrefs,
  loadAxisPrefs,
  resetAxisPrefsMemory,
  updateAxisPrefs,
} from '@/axes/useAxisPrefs';
import { writeStoredFeeds } from '@/savedFeeds/storage';
import {
  getSavedFeeds,
  loadSavedFeeds,
  resetSavedFeedsMemory,
  updateSavedFeeds,
} from '@/savedFeeds/useSavedFeeds';
import { dirtySaved, resetDirtyMemory } from '@/settings/dirty';
import { readStoredOwner, writeStoredDirty, writeStoredOwner } from '@/settings/storage';
import { refreshSettings, startSettingsSync, stopSettingsSync } from '@/settings/sync';
import { readStored, writeStored } from '@/sources/storage';
import { getSourcePrefs, loadSourcePrefs, resetSourcePrefsMemory } from '@/sources/useSourcePrefs';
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

  it('does not adopt a refresh that started while a change was still queued', async () => {
    const YEREL: SavedFeed = {
      id: 'f4',
      name: 'Yerel seçim',
      filter: { countries: ['TR'], languages: ['tr'] },
      sort: 'newest',
    };
    const { account } = await signInWithFeed();
    // The axes PATCH waits until released; the refresh's GET finds another device's feed.
    const api = global.fetch;
    let releaseAxes!: () => void;
    const axesHeld = new Promise<void>((release) => (releaseAxes = release));
    let otherDevice = true;
    global.fetch = jest.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (method === 'PATCH' && String(init?.body).includes('"axes"')) await axesHeld;
      if (method === 'GET' && url.endsWith('/me/settings') && otherDevice) {
        otherDevice = false;
        account.savedFeeds = {
          data: { version: 1, feeds: [...account.savedFeeds!.data.feeds, SECIM] },
          updatedAt: stamp(),
        };
      }
      return api(url, init);
    }) as unknown as typeof fetch;

    // The refresh waits for the first write; two more are queued behind it meanwhile.
    let refreshing!: Promise<void>;
    await act(async () => {
      updateSavedFeeds((feeds) => [...feeds, GUNDEM]);
      refreshing = refreshSettings();
      updateAxisPrefs(() => ({ hidden: ['social'] }));
      updateSavedFeeds((feeds) => [...feeds, YEREL]);
    });
    await act(() => refreshing);

    // The queued feed is still on the device, and was not given the refresh's version...
    expect(getSavedFeeds()).toEqual([FEED, GUNDEM, YEREL]);
    releaseAxes();
    // ...so it conflicts and is redone on top of the other device's feed instead of erasing it.
    await waitFor(() =>
      expect(account.savedFeeds!.data.feeds).toEqual([FEED, GUNDEM, SECIM, YEREL]),
    );
    await waitFor(() => expect(getSavedFeeds()).toEqual([FEED, GUNDEM, SECIM, YEREL]));
    expect(account.axes!.data.hidden).toEqual(['social']);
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

  it('resets the device on sign-out for a reader signed in before the owner record', async () => {
    // Reader A signed in on an older version: no owner is stored, and the sync cannot start
    // because a v1 source list waits for the sources, which fail to load.
    await writeStored(JSON.stringify({ selectedIds: [A], custom: [], region: 'TR' }));
    await writeStoredAxes(JSON.stringify({ version: 1, hidden: ['economic'] }));
    await writeStoredFeeds(JSON.stringify({ version: 1, feeds: [FEED] }));
    mockApi({ ...EMPTY });
    const api = global.fetch;
    global.fetch = jest.fn(async (url: string, init?: RequestInit) =>
      new URL(url, 'http://test.invalid').pathname.endsWith('/sources')
        ? respond({ error: 'unavailable' }, 503)
        : api(url, init),
    ) as unknown as typeof fetch;
    fakeAuth.signIn('a@example.org', 'user-a');
    await renderRouter(routes, { initialUrl: '/settings' });
    await act(async () => {
      await Promise.all([loadSourcePrefs(), loadAxisPrefs(), loadSavedFeeds()]);
    });
    expect(getSavedFeeds()).toEqual([FEED]);
    expect(getSourcePrefs().legacySelectedIds).toEqual([A]);

    await act(async () => {
      await fakeAuth.signOut();
    });
    await waitFor(() => expect(getSavedFeeds()).toEqual([]));
    expect(getAxisPrefs().hidden).toEqual([]);
    expect(getSourcePrefs().legacySelectedIds).toBeUndefined();

    const account: UserSettings = { ...EMPTY };
    const calls = mockApi(account);
    await act(async () => fakeAuth.signIn('b@example.org', 'user-b'));
    await waitFor(() => expect(account.savedFeeds).not.toBeNull());
    expectNothingOfA(settingsCalls(calls)[0], account);
  });

  it('keeps unsynced edits when the reader signs in while a sign-out reset is in flight', async () => {
    // Last session: this device synced with u1 and saved a feed u1's account never confirmed.
    // Its source list is still v1, so the start waits for the sources to convert it.
    await writeStored(JSON.stringify({ selectedIds: [A], custom: [], region: 'TR' }));
    await writeStoredFeeds(JSON.stringify({ version: 1, feeds: [FEED] }));
    await writeStoredOwner('u1');
    await writeStoredDirty(JSON.stringify({ version: 1, userId: 'u1', kinds: ['savedFeeds'] }));
    // The owner read (which the sign-out reset waits on) and the sources are held back.
    let releaseOwner: () => void = () => undefined;
    jest
      .mocked(readStoredOwner)
      .mockImplementationOnce(() => new Promise((resolve) => (releaseOwner = () => resolve('u1'))));
    const account: UserSettings = { ...EMPTY };
    const calls = mockApi(account);
    const api = global.fetch;
    let releaseSources: () => void = () => undefined;
    const sources = new Promise<void>((resolve) => (releaseSources = resolve));
    global.fetch = (async (url: string, init?: RequestInit) => {
      if (new URL(url, 'http://test.invalid').pathname.endsWith('/sources')) await sources;
      return api(url, init);
    }) as typeof fetch;

    // The app opens signed out (the reset starts), then the same reader signs back in.
    await renderRouter(routes, { initialUrl: '/settings' });
    await act(async () => fakeAuth.signIn('okur@example.org', 'u1'));
    await act(async () => releaseOwner());
    await act(async () => releaseSources());

    await waitFor(() => expect(account.savedFeeds).not.toBeNull());
    expect(account.savedFeeds!.data.feeds).toEqual([FEED]);
    expect(getSavedFeeds()).toEqual([FEED]);
    expect(getSourcePrefs().region).toBe('TR');
    expect(settingsCalls(calls).find((c) => c.method === 'PATCH')?.body?.savedFeeds).toEqual({
      version: 1,
      feeds: [FEED],
    });
  });

  describe('a change made offline', () => {
    // Saved while offline on this device: a feed with a Turkish name.
    const OFFLINE_FEED: SavedFeed = {
      id: 'f2',
      name: 'Seçim haberleri',
      filter: { countries: ['TR'], languages: ['tr'] },
      sort: 'newest',
    };
    const offline = jest.fn(async () => {
      throw new TypeError('Network request failed');
    }) as unknown as typeof fetch;

    const accountWith = (off: string[]): UserSettings => ({
      sources: {
        data: { version: 2, active: 'main', lists: [{ id: 'main', off, on: [] }], custom: [] },
        updatedAt: AT,
      },
      axes: { data: { version: 1, hidden: [] }, updatedAt: AT },
      savedFeeds: { data: { version: 1, feeds: [FEED] }, updatedAt: AT },
    });

    // fakeAuth.signIn's default user id.
    const USER = 'u1';

    /** Quit and open the app again: memory is gone, the device files stay. */
    async function restart(userId = USER) {
      // Let the device files finish writing before the "quit".
      await dirtySaved();
      stopSettingsSync();
      resetSourcePrefsMemory();
      resetAxisPrefsMemory();
      resetSavedFeedsMemory();
      resetDirtyMemory();
      await startSettingsSync(userId);
      // Let the writes queued by the start finish.
      await refreshSettings();
    }

    it('is sent on the next start when its PATCH failed, and not replaced', async () => {
      const account = accountWith([B]);
      const calls = mockApi(account);
      const online = global.fetch;
      fakeAuth.signIn('okur@example.org');
      await startSettingsSync(USER);
      expect(getSavedFeeds()).toEqual([FEED]);

      global.fetch = offline;
      updateSavedFeeds((feeds) => [...feeds, OFFLINE_FEED]);
      await refreshSettings();
      expect(getSavedFeeds()).toEqual([FEED, OFFLINE_FEED]);

      // Meanwhile another device changed the sources, a kind this device did not touch.
      account.sources!.data.lists[0]!.off = [A];
      global.fetch = online;
      calls.length = 0;
      await restart();

      expect(getSavedFeeds()).toEqual([FEED, OFFLINE_FEED]);
      expect(account.savedFeeds!.data.feeds).toEqual([FEED, OFFLINE_FEED]);
      const patches = settingsCalls(calls).filter((c) => c.method === 'PATCH');
      expect(patches.map((c) => c.body)).toEqual([
        {
          savedFeeds: { version: 1, feeds: [FEED, OFFLINE_FEED] },
          ifUpdatedAt: { savedFeeds: AT },
        },
      ]);
      // Clean kinds still take the account's copy.
      expect(getSourcePrefs().off).toEqual([A]);

      // Once sent, the change is no longer pending: the next start only imports.
      calls.length = 0;
      await restart();
      expect(settingsCalls(calls).map((c) => c.method)).toEqual(['POST', 'GET']);
    });

    it('is sent on the next start when the app could not reach the account at all', async () => {
      const account = accountWith([B]);
      const calls = mockApi(account);
      const online = global.fetch;
      fakeAuth.signIn('okur@example.org');
      await writeStoredFeeds(JSON.stringify({ version: 1, feeds: [FEED] }));

      global.fetch = offline;
      await startSettingsSync(USER);
      updateSavedFeeds((feeds) => [...feeds, OFFLINE_FEED]);
      updateAxisPrefs(() => ({ hidden: ['social'] }));

      global.fetch = online;
      await restart();

      expect(getSavedFeeds()).toEqual([FEED, OFFLINE_FEED]);
      expect(getAxisPrefs().hidden).toEqual(['social']);
      expect(account.savedFeeds!.data.feeds).toEqual([FEED, OFFLINE_FEED]);
      expect(account.axes!.data.hidden).toEqual(['social']);
      // The sources were not changed here, so the account's copy is adopted.
      expect(getSourcePrefs().off).toEqual([B]);
      const patch = settingsCalls(calls).find((c) => c.method === 'PATCH');
      expect(Object.keys(patch!.body!).sort()).toEqual(['axes', 'ifUpdatedAt', 'savedFeeds']);
    });

    it('is kept when a refresh brings the older account copy', async () => {
      const account = accountWith([B]);
      mockApi(account);
      const online = global.fetch;
      fakeAuth.signIn('okur@example.org');
      await startSettingsSync(USER);

      global.fetch = offline;
      updateSavedFeeds((feeds) => [...feeds, OFFLINE_FEED]);
      await refreshSettings();
      // Back online, but the change has not been sent yet.
      global.fetch = online;
      await refreshSettings();
      expect(getSavedFeeds()).toEqual([FEED, OFFLINE_FEED]);
    });

    it('is never sent to another account that signs in on the device', async () => {
      mockApi(accountWith([B]));
      fakeAuth.signIn('okur@example.org');
      await startSettingsSync(USER);

      global.fetch = offline;
      updateSavedFeeds((feeds) => [...feeds, OFFLINE_FEED]);
      updateAxisPrefs(() => ({ hidden: ['social'] }));
      await refreshSettings();

      // The sign-out was missed: the next start is for another account.
      const other: UserSettings = { ...EMPTY };
      const calls = mockApi(other);
      fakeAuth.signIn('b@example.org', 'user-b');
      await restart('user-b');

      expect(settingsCalls(calls).filter((c) => c.method === 'PATCH')).toEqual([]);
      const stored = JSON.stringify(other);
      expect(stored).not.toContain(OFFLINE_FEED.name);
      expect(stored).not.toContain('social');
      expect(getSavedFeeds()).toEqual([]);

      // Nor do the first account's flags come back for the second one later.
      calls.length = 0;
      await restart('user-b');
      expect(settingsCalls(calls).map((c) => c.method)).toEqual(['POST', 'GET']);
    });
  });
});
