import { act, fireEvent, render, screen, within } from '@testing-library/react-native';
import { Share } from 'react-native';

import { apiBaseUrl } from '@/api/client';
import SavedScreen from '@/app/(tabs)/saved';
import { resources } from '@/i18n';
import { createList, DEFAULT_LIST_ID } from '@/lists/model';
import { resolveWebOrigin, sharedListUrl } from '@/lists/share';
import { loadLists, updateLists } from '@/lists/useLists';
import { fakeAuth } from '@/test-utils/fakeAuth';

// A Turkish reader: the share actions and messages must come out in Turkish.
jest.mock('expo-localization', () => ({
  getLocales: () => [{ languageCode: 'tr', languageTag: 'tr-TR' }],
}));
jest.mock('expo-router', () => ({ router: { push: jest.fn(), navigate: jest.fn() } }));

const tr = resources.tr.lists.sharing;
const named = (key: string, name: string) => key.replace('{{name}}', name);
const withUrl = (key: string, url: string) => key.replace('{{url}}', url);
const SERVER_ID = '22222222-2222-4222-8222-222222222222';
const TOKEN = 'AbCdEfGhIjKlMnOpQrStUvWxYz012-_9';
const press = (el: Parameters<typeof fireEvent.press>[0]) => act(async () => fireEvent.press(el));

interface Call {
  method: string;
  path: string;
  cookie: string | undefined;
}

/** An API that shares under TOKEN; `fail` makes the share routes answer 500. */
function fakeApi({ fail = false } = {}) {
  const calls: Call[] = [];
  global.fetch = jest.fn(async (url: string, init?: RequestInit) => {
    const path = url.slice(apiBaseUrl.length);
    const method = init?.method ?? 'GET';
    if (!path.endsWith('/share')) {
      return { ok: false, status: 401, json: async () => ({}) } as Response;
    }
    calls.push({ method, path, cookie: (init?.headers as Record<string, string>)?.cookie });
    if (fail) return { ok: false, status: 500, json: async () => ({}) } as Response;
    return method === 'PUT'
      ? ({ ok: true, status: 200, json: async () => ({ token: TOKEN }) } as Response)
      : ({ ok: true, status: 204, json: async () => null } as Response);
  }) as unknown as typeof fetch;
  return calls;
}

/** A list called Seçimler that has synced (has a server id). */
async function syncedList() {
  await loadLists();
  updateLists((s) => {
    const next = createList(s, 'Seçimler', 'local-1');
    return {
      ...next,
      outbox: [],
      lists: next.lists.map((l) => (l.id === 'local-1' ? { ...l, serverId: SERVER_ID } : l)),
    };
  });
}

describe('the web origin of a shared link', () => {
  it('prefers EXPO_PUBLIC_WEB_URL, then the page, then the API URL without /api', () => {
    const base = { apiUrl: 'https://example.org/api', os: 'ios', pageOrigin: undefined };
    expect(resolveWebOrigin({ ...base, webUrl: 'https://web.example/' })).toBe(
      'https://web.example',
    );
    expect(
      resolveWebOrigin({ ...base, webUrl: undefined, os: 'web', pageOrigin: 'https://a.b' }),
    ).toBe('https://a.b');
    expect(resolveWebOrigin({ ...base, webUrl: undefined })).toBe('https://example.org');
    expect(sharedListUrl(TOKEN, 'https://example.org')).toBe(`https://example.org/shared/${TOKEN}`);
  });
});

describe('sharing a list from the Saved tab', () => {
  afterEach(() => jest.restoreAllMocks());

  it('shares a synced list by link and then stops sharing it', async () => {
    const calls = fakeApi();
    const shareSheet = jest
      .spyOn(Share, 'share')
      .mockResolvedValue({ action: 'sharedAction', activityType: undefined });
    fakeAuth.signIn('okur@example.org');
    await syncedList();
    await act(async () => render(<SavedScreen />));
    const card = await screen.findByTestId('list-local-1');

    await press(within(card).getByLabelText(named(tr.shareNamed, 'Seçimler')));
    const url = sharedListUrl(TOKEN);
    expect(url.endsWith(`/shared/${TOKEN}`)).toBe(true);
    // The session goes along: phones keep it in the secure store, not a browser cookie jar.
    expect(calls).toEqual([
      {
        method: 'PUT',
        path: `/lists/${SERVER_ID}/share`,
        cookie: 'better-auth.session_token=test',
      },
    ]);
    expect(shareSheet).toHaveBeenCalledWith({ url, title: 'Seçimler' });
    expect(within(card).getByText(withUrl(tr.shared, url))).toBeTruthy();

    await press(within(card).getByLabelText(named(tr.stopNamed, 'Seçimler')));
    expect(calls[1]).toMatchObject({ method: 'DELETE', path: `/lists/${SERVER_ID}/share` });
    expect(within(card).getByText(tr.stopped)).toBeTruthy();
  });

  it('says so when the API cannot share the list', async () => {
    fakeApi({ fail: true });
    const shareSheet = jest.spyOn(Share, 'share');
    fakeAuth.signIn('okur@example.org');
    await syncedList();
    await act(async () => render(<SavedScreen />));
    const card = await screen.findByTestId('list-local-1');

    await press(within(card).getByLabelText(named(tr.shareNamed, 'Seçimler')));
    expect(shareSheet).not.toHaveBeenCalled();
    expect(within(card).getByText(tr.error)).toBeTruthy();
  });

  it('explains why a list not yet synced cannot be shared', async () => {
    fakeApi();
    fakeAuth.signIn('okur@example.org');
    await loadLists();
    await act(async () => render(<SavedScreen />));
    const card = await screen.findByTestId(`list-${DEFAULT_LIST_ID}`);
    expect(within(card).getByText(tr.unsynced)).toBeTruthy();
    expect(within(card).queryByText(tr.share)).toBeNull();
  });

  it('explains that a signed-out reader must sign in to share', async () => {
    fakeApi();
    await syncedList();
    await act(async () => render(<SavedScreen />));
    const card = await screen.findByTestId('list-local-1');
    expect(within(card).getByText(tr.signedOut)).toBeTruthy();
    expect(within(card).queryByText(tr.share)).toBeNull();
  });
});
