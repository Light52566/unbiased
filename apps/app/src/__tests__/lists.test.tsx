import { onlineManager } from '@tanstack/react-query';
import type { ListDetail, ListItem } from '@unbiased/shared';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import type { TFunction } from 'i18next';

import { apiBaseUrl } from '@/api/client';
import SavedScreen from '@/app/(tabs)/saved';
import { SaveButton } from '@/components/SaveButton';
import { savedLabel } from '@/components/SaveToLists';
import { resources } from '@/i18n';
import {
  createList,
  DEFAULT_LIST_ID,
  deleteList,
  emptyLists,
  enqueue,
  mergeRemote,
  parseLists,
  renameList,
  setNote,
  toggleSaved,
  toSavedArticle,
  type ListsState,
  type SavedArticle,
} from '@/lists/model';
import { readStoredLists } from '@/lists/storage';
import { flushOutbox, pullLists } from '@/lists/sync';
import { loadLists, syncLists, updateLists, useListSyncOnSignIn } from '@/lists/useLists';
import { fakeAuth } from '@/test-utils/fakeAuth';
import { makeArticle } from '@/test-utils/mockFeed';
import { warmUpRender } from '@/test-utils/warmUp';

// A Turkish reader saving a Turkish story: the lists must come out in Turkish.
jest.mock('expo-localization', () => ({
  getLocales: () => [{ languageCode: 'tr', languageTag: 'tr-TR' }],
}));
jest.mock('expo-router', () => ({ router: { push: jest.fn(), navigate: jest.fn() } }));

const tr = resources.tr.lists;
const story = toSavedArticle(
  makeArticle(1, {
    title: 'Meclis bütçeyi kabul etti',
    language: 'tr',
    country: 'TR',
    source: {
      id: '0b6f0d6e-1c1a-4a57-9a4e-6f4f0f0d2a10',
      name: 'Haber Gazetesi',
      url: 'https://h.example',
    },
  }),
);
const NOW = '2026-12-11T10:00:00.000Z';
const SERVER_DEFAULT = '11111111-1111-4111-8111-111111111111';
const SERVER_NEW = '22222222-2222-4222-8222-222222222222';
const stored = async () => parseLists(await readStoredLists());

// The first Saved-tab render in this file is slow on a cold CI cache; pay that before the tests.
warmUpRender(<SavedScreen />);

describe('lists on the device', () => {
  it('saves, annotates, unsaves, creates and renames, queueing each change', () => {
    let s = toggleSaved(emptyLists(), DEFAULT_LIST_ID, story, NOW);
    s = setNote(s, DEFAULT_LIST_ID, story.id, '  bütçe tartışması  ');
    expect(s.lists[0]?.items).toEqual([{ article: story, note: 'bütçe tartışması', addedAt: NOW }]);
    // The note replaces the queued save: one change per item reaches the API.
    expect(s.outbox).toEqual([
      { kind: 'putItem', listId: DEFAULT_LIST_ID, articleId: story.id, note: 'bütçe tartışması' },
    ]);

    s = createList(s, ' Seçimler ', 'local-1');
    s = renameList(s, 'local-1', 'Seçim 2027');
    expect(s.lists[1]).toEqual({ id: 'local-1', name: 'Seçim 2027', items: [] });
    // A list not yet sent is created under its latest name.
    expect(s.outbox[1]).toEqual({ kind: 'createList', listId: 'local-1', name: 'Seçim 2027' });
    expect(createList(s, '   ')).toBe(s);
    expect(renameList(s, 'local-1', '')).toBe(s);

    s = toggleSaved(s, DEFAULT_LIST_ID, story);
    expect(s.lists[0]?.items).toEqual([]);
    expect(s.outbox.at(-1)).toEqual({
      kind: 'removeItem',
      listId: DEFAULT_LIST_ID,
      articleId: story.id,
    });
    expect(s.outbox).toHaveLength(2);
  });

  it('keeps only the last rename of a created list', () => {
    const create = { kind: 'createList' as const, listId: 'a', name: 'A' };
    const out = enqueue(
      enqueue([create, { kind: 'renameList', listId: 'b', name: 'B1' }], {
        kind: 'renameList',
        listId: 'b',
        name: 'B2',
      }),
      { kind: 'renameList', listId: 'b', name: 'B3' },
    );
    expect(out).toEqual([create, { kind: 'renameList', listId: 'b', name: 'B3' }]);
  });

  it('deletes a list, dropping its queued changes, but never the default list', () => {
    let s: ListsState = {
      ...emptyLists(),
      lists: [
        { id: DEFAULT_LIST_ID, serverId: SERVER_DEFAULT, name: null, items: [] },
        { id: 'sent', serverId: SERVER_NEW, name: 'Seçimler', items: [] },
      ],
    };
    s = toggleSaved(s, DEFAULT_LIST_ID, story, NOW);
    s = toggleSaved(s, 'sent', story, NOW);
    s = renameList(s, 'sent', 'Seçim 2027');
    s = createList(s, 'Ekonomi', 'local-1');
    s = toggleSaved(s, 'local-1', story, NOW);

    s = deleteList(s, 'sent');
    s = deleteList(s, 'local-1');
    expect(s.lists.map((l) => l.id)).toEqual([DEFAULT_LIST_ID]);
    // The list the API has is deleted there; the one never sent just goes.
    expect(s.outbox).toEqual([
      { kind: 'putItem', listId: DEFAULT_LIST_ID, articleId: story.id, note: null },
      { kind: 'deleteList', listId: 'sent', serverId: SERVER_NEW },
    ]);
    expect(deleteList(s, DEFAULT_LIST_ID)).toBe(s);
    expect(deleteList(s, 'missing')).toBe(s);
    expect(parseLists(JSON.stringify(s))).toEqual(s);
  });

  it('falls back to an empty Saved list for damaged data', () => {
    expect(parseLists('nope')).toEqual(emptyLists());
    expect(parseLists(JSON.stringify({ version: 2 }))).toEqual(emptyLists());
    const s = toggleSaved(emptyLists(), DEFAULT_LIST_ID, story, NOW);
    expect(parseLists(JSON.stringify(s))).toEqual(s);
  });
});

/** A fake /lists API that records calls; `down` makes every request fail like no network. */
function fakeApi(status: (method: string, path: string) => number = () => 200) {
  const calls: string[] = [];
  const api = { down: false, calls };
  const fetchMock = jest.fn(async (url: string, init?: RequestInit) => {
    if (api.down) throw new TypeError('Network request failed');
    const method = init?.method ?? 'GET';
    const path = url.slice(apiBaseUrl.length);
    calls.push(`${method} ${path}${init?.body ? ` ${String(init.body)}` : ''}`);
    const code = status(method, path);
    const json = async () =>
      method === 'POST'
        ? {
            id: SERVER_NEW,
            name: 'x',
            isDefault: false,
            itemCount: 0,
            createdAt: NOW,
            updatedAt: NOW,
            version: 1,
          }
        : {
            lists: [
              {
                id: SERVER_DEFAULT,
                name: 'Saved',
                isDefault: true,
                itemCount: 0,
                createdAt: NOW,
                updatedAt: NOW,
                version: 1,
              },
            ],
          };
    return { ok: code < 300, status: code, json } as Response;
  });
  global.fetch = fetchMock as unknown as typeof fetch;
  return api;
}

const flush = async (s: ListsState) => {
  let state = s;
  await flushOutbox({
    baseUrl: apiBaseUrl,
    fetch: (input, init) => globalThis.fetch(input, init),
    getState: () => state,
    update: (change) => (state = change(state)),
  });
  return state;
};

describe('syncing lists', () => {
  it('sends queued changes in order, mapping local lists to server ids', async () => {
    const api = fakeApi();
    let s = toggleSaved(emptyLists(), DEFAULT_LIST_ID, story, NOW);
    s = createList(s, 'Seçimler', 'local-1');
    s = toggleSaved(s, 'local-1', story, NOW);
    s = await flush(s);
    expect(api.calls).toEqual([
      'GET /lists',
      `PUT /lists/${SERVER_DEFAULT}/items/${story.id} {"note":null}`,
      'POST /lists {"name":"Seçimler"}',
      `PUT /lists/${SERVER_NEW}/items/${story.id} {"note":null}`,
    ]);
    expect(s.outbox).toEqual([]);
    expect(s.lists.map((l) => l.serverId)).toEqual([SERVER_DEFAULT, SERVER_NEW]);
  });

  it('keeps changes while signed out or offline and drops ones the API refuses', async () => {
    fakeApi(() => 401);
    let s = toggleSaved(emptyLists(), DEFAULT_LIST_ID, story, NOW);
    s = await flush(s);
    expect(s.outbox).toHaveLength(1);

    fakeApi().down = true;
    s = await flush(s);
    expect(s.outbox).toHaveLength(1);

    // An article the server doesn't know (404) will never be accepted.
    fakeApi((method) => (method === 'PUT' ? 404 : 200));
    s = await flush(s);
    expect(s.outbox).toEqual([]);
  });

  it('deletes lists on the server, treating one already gone as done', async () => {
    const api = fakeApi((method) => (method === 'DELETE' ? 404 : 200));
    let s = deleteList(
      {
        ...emptyLists(),
        lists: [...emptyLists().lists, { id: 'sent', serverId: SERVER_NEW, name: 'A', items: [] }],
      },
      'sent',
    );
    s = await flush(s);
    expect(api.calls).toEqual([`DELETE /lists/${SERVER_NEW}`]);
    expect(s.outbox).toEqual([]);
  });

  it('deletes a list on the server that was deleted here while being created', async () => {
    const api = fakeApi();
    let state = createList(emptyLists(), 'Seçimler', 'local-1');
    const realFetch = global.fetch;
    // The reader deletes the list while its POST is in flight.
    global.fetch = (async (input: string, init?: RequestInit) => {
      state = deleteList(state, 'local-1');
      return realFetch(input, init);
    }) as unknown as typeof fetch;
    await flushOutbox({
      baseUrl: apiBaseUrl,
      fetch: (input, init) => globalThis.fetch(input, init),
      getState: () => state,
      update: (change) => (state = change(state)),
    });
    expect(api.calls).toEqual(['POST /lists {"name":"Seçimler"}', `DELETE /lists/${SERVER_NEW}`]);
    expect(state.lists.map((l) => l.id)).toEqual([DEFAULT_LIST_ID]);
    expect(state.outbox).toEqual([]);
  });

  it('syncs an offline delete once the device reconnects', async () => {
    const api = fakeApi();
    api.down = true;
    await loadLists();
    await act(async () => {
      updateLists((s) => ({
        ...s,
        lists: [...s.lists, { id: 'sent', serverId: SERVER_NEW, name: 'A', items: [] }],
      }));
      updateLists((s) => deleteList(s, 'sent'));
      await syncLists();
    });
    expect((await stored()).outbox).toEqual([
      { kind: 'deleteList', listId: 'sent', serverId: SERVER_NEW },
    ]);

    api.down = false;
    onlineManager.setOnline(false);
    onlineManager.setOnline(true);
    await waitFor(async () => expect((await stored()).outbox).toEqual([]));
    expect(api.calls).toContain(`DELETE /lists/${SERVER_NEW}`);
    expect((await stored()).lists.map((l) => l.id)).toEqual([DEFAULT_LIST_ID]);
  });

  it('syncs offline saves once the device reconnects', async () => {
    const api = fakeApi();
    api.down = true;
    await loadLists();
    await act(async () => {
      updateLists((s) => toggleSaved(s, DEFAULT_LIST_ID, story, NOW));
      await syncLists();
    });
    expect((await stored()).outbox).toHaveLength(1);

    // Back online: the reconnect listener sends the save without any other prompt.
    api.down = false;
    onlineManager.setOnline(false);
    onlineManager.setOnline(true);
    await waitFor(async () => expect((await stored()).outbox).toEqual([]));
    expect(api.calls).toContain(`PUT /lists/${SERVER_DEFAULT}/items/${story.id} {"note":null}`);
  });
});

describe('pulling lists made on other devices', () => {
  const SERVER_WEB = '33333333-3333-4333-8333-333333333333';
  const SERVER_GONE = '44444444-4444-4444-8444-444444444444';
  const other = toSavedArticle(
    makeArticle(2, {
      title: 'Seçim takvimi açıklandı',
      language: 'tr',
      country: 'TR',
      source: { id: '0b6f0d6e-1c1a-4a57-9a4e-6f4f0f0d2a10', name: 'Haber Gazetesi', url: 'x' },
    }),
  );
  const third = toSavedArticle(makeArticle(3, { title: 'Asgari ücret belli oldu' }));
  const remoteItem = (a: SavedArticle, note: string | null, addedAt: string): ListItem => ({
    article: {
      id: a.id,
      url: a.url,
      title: a.title,
      language: a.language,
      country: a.country,
      publishedAt: a.publishedAt,
      source: { id: '0b6f0d6e-1c1a-4a57-9a4e-6f4f0f0d2a10', name: a.sourceName },
    },
    note,
    addedAt,
  });
  const remoteList = (
    id: string,
    name: string,
    items: ListItem[],
    isDefault = false,
  ): ListDetail => ({
    id,
    name,
    isDefault,
    itemCount: items.length,
    createdAt: NOW,
    updatedAt: NOW,
    version: 1,
    items,
  });
  // What the web app saved: a note on the Saved list and a new Turkish list.
  const remote = [
    remoteList(SERVER_DEFAULT, 'Saved', [remoteItem(story, 'webden not', NOW)], true),
    remoteList(SERVER_WEB, 'Seçimler', [remoteItem(other, null, '2026-12-11T09:00:00Z')]),
  ];

  it('adds lists and items from the server, mapping server ids to local ones', () => {
    const s = mergeRemote(emptyLists(), remote);
    expect(s.lists).toEqual([
      {
        id: DEFAULT_LIST_ID,
        serverId: SERVER_DEFAULT,
        name: null, // still shown under its localized name
        items: [{ article: story, note: 'webden not', addedAt: NOW }],
        pulledVersion: 1,
      },
      {
        id: SERVER_WEB,
        serverId: SERVER_WEB,
        name: 'Seçimler',
        items: [{ article: other, note: null, addedAt: '2026-12-11T09:00:00Z' }],
        pulledVersion: 1,
      },
    ]);
    expect(s.outbox).toEqual([]);
    // Pulling again changes nothing.
    expect(mergeRemote(s, remote)).toEqual(s);
  });

  it('keeps queued local edits over the server copy', () => {
    let s: ListsState = {
      ...emptyLists(),
      lists: [
        { id: DEFAULT_LIST_ID, serverId: SERVER_DEFAULT, name: null, items: [] },
        { id: 'gone', serverId: SERVER_GONE, name: 'Silinen', items: [] },
      ],
    };
    s = toggleSaved(s, DEFAULT_LIST_ID, third, NOW); // not on the server yet
    s = renameList(s, DEFAULT_LIST_ID, 'Okunacaklar');
    s = toggleSaved(s, DEFAULT_LIST_ID, story, NOW);
    s = setNote(s, DEFAULT_LIST_ID, story.id, 'telefondan not');
    s = createList(s, 'Ekonomi', 'local-1');
    s = toggleSaved(s, 'gone', other, NOW);
    // Unsaved here, still on the server's copy of the web list.
    s = mergeRemote(s, remote);
    s = toggleSaved(s, SERVER_WEB, other);
    const outbox = s.outbox;

    s = mergeRemote(s, remote);
    const [saved, web, local] = s.lists;
    expect(saved?.name).toBe('Okunacaklar');
    expect(saved?.items.map((i) => [i.article.title, i.note])).toEqual([
      [story.title, 'telefondan not'],
      [third.title, null],
    ]);
    expect(web?.items).toEqual([]);
    expect(local).toEqual({ id: 'local-1', name: 'Ekonomi', items: [] });
    // The list deleted on the web is gone, and nothing is lost from the queue.
    expect(s.lists).toHaveLength(3);
    expect(s.outbox).toEqual(outbox);
    expect(s.outbox.some((o) => o.listId === 'gone')).toBe(false);
  });

  it('does not bring back a list whose delete is still queued', () => {
    let s = mergeRemote(emptyLists(), remote);
    s = deleteList(s, SERVER_WEB);
    const merged = mergeRemote(s, remote);
    expect(merged.lists.map((l) => l.id)).toEqual([DEFAULT_LIST_ID]);
    expect(merged.outbox).toEqual([
      { kind: 'deleteList', listId: SERVER_WEB, serverId: SERVER_WEB },
    ]);
  });

  it('shows lists made on the web in the Saved tab after a refresh', async () => {
    const calls: string[] = [];
    global.fetch = jest.fn(async (url: string, init?: RequestInit) => {
      const path = url.slice(apiBaseUrl.length);
      calls.push(`${init?.method ?? 'GET'} ${path}`);
      const detail = remote.find((l) => path === `/lists/${l.id}`);
      const body = path === '/lists' ? { lists: remote.map(({ items: _, ...l }) => l) } : detail;
      return { ok: !!body, status: body ? 200 : 404, json: async () => body } as Response;
    }) as unknown as typeof fetch;
    function App() {
      useListSyncOnSignIn(); // as the root layout does
      return <SavedScreen />;
    }

    await act(async () => render(<App />));
    // Signed out: nothing to pull.
    expect(calls).toEqual([]);
    await act(async () => fakeAuth.signIn('okur@example.com'));
    const web = await screen.findByTestId(`list-${SERVER_WEB}`);
    expect(within(web).getByText('Seçimler')).toBeTruthy();
    expect(within(web).getByText(other.title)).toBeTruthy();
    const saved = screen.getByTestId(`list-${DEFAULT_LIST_ID}`);
    expect(within(saved).getByText(tr.defaultName)).toBeTruthy();
    expect(within(saved).getByText('webden not')).toBeTruthy();
    expect(calls).toEqual([
      'GET /lists',
      `GET /lists/${SERVER_DEFAULT}`,
      `GET /lists/${SERVER_WEB}`,
    ]);
  });

  it('keeps the device copy when the pull fails', async () => {
    const s = toggleSaved(emptyLists(), DEFAULT_LIST_ID, story, NOW);
    let state = s;
    global.fetch = jest.fn(async () => {
      throw new TypeError('Network request failed');
    }) as unknown as typeof fetch;
    await pullLists({
      baseUrl: apiBaseUrl,
      fetch: (input, init) => globalThis.fetch(input, init),
      getState: () => state,
      update: (change) => (state = change(state)),
    });
    expect(state).toBe(s);
  });

  it('merges the other lists when one list fails to load, keeping its device copy', async () => {
    // The web list is on this device already, with an item the server's copy may not have.
    const webHere = {
      id: SERVER_WEB,
      serverId: SERVER_WEB,
      name: 'Seçimler',
      items: [{ article: third, note: 'cihazdaki not', addedAt: NOW }],
    };
    let state: ListsState = {
      ...emptyLists(),
      lists: [{ id: DEFAULT_LIST_ID, serverId: SERVER_DEFAULT, name: null, items: [] }, webHere],
    };
    global.fetch = jest.fn(async (url: string) => {
      const path = url.slice(apiBaseUrl.length);
      if (path === `/lists/${SERVER_WEB}`) {
        return { ok: false, status: 500, json: async () => ({}) } as Response;
      }
      const detail = remote.find((l) => path === `/lists/${l.id}`);
      const body = path === '/lists' ? { lists: remote.map(({ items: _, ...l }) => l) } : detail;
      return { ok: !!body, status: body ? 200 : 404, json: async () => body } as Response;
    }) as unknown as typeof fetch;

    await pullLists({
      baseUrl: apiBaseUrl,
      fetch: (input, init) => globalThis.fetch(input, init),
      getState: () => state,
      update: (change) => (state = change(state)),
    });

    expect(state.lists).toEqual([
      {
        id: DEFAULT_LIST_ID,
        serverId: SERVER_DEFAULT,
        name: null,
        items: [{ article: story, note: 'webden not', addedAt: NOW }],
        pulledVersion: 1,
      },
      webHere, // not deleted or emptied: the next pull tries it again
    ]);
  });

  describe('only changed lists', () => {
    const LATER = '2026-12-12T08:00:00.000Z';
    /** A fake API serving `server` (mutable), recording each GET. */
    function serve(server: ListDetail[]) {
      const calls: string[] = [];
      global.fetch = jest.fn(async (url: string) => {
        const path = url.slice(apiBaseUrl.length);
        calls.push(path);
        const detail = server.find((l) => path === `/lists/${l.id}`);
        const body = path === '/lists' ? { lists: server.map(({ items: _, ...l }) => l) } : detail;
        return { ok: !!body, status: body ? 200 : 404, json: async () => body } as Response;
      }) as unknown as typeof fetch;
      return calls;
    }
    const pull = async (state: ListsState) => {
      let s = state;
      await pullLists({
        baseUrl: apiBaseUrl,
        fetch: (input, init) => globalThis.fetch(input, init),
        getState: () => s,
        update: (change) => (s = change(s)),
      });
      return s;
    };

    it('does not refetch an unchanged list and refetches one changed elsewhere', async () => {
      const server = [...remote];
      const calls = serve(server);
      let s = await pull(emptyLists());
      expect(calls).toEqual(['/lists', `/lists/${SERVER_DEFAULT}`, `/lists/${SERVER_WEB}`]);

      // Nothing changed: only the summary is read.
      calls.length = 0;
      expect(await pull(s)).toEqual(s);
      expect(calls).toEqual(['/lists']);

      // The web app adds a Turkish story to Seçimler and renames it, in the same millisecond
      // as the last pull: only `version` tells the change apart.
      server[1] = {
        ...remoteList(SERVER_WEB, 'Seçim 2027', [
          remoteItem(third, 'Ankara notu', LATER),
          remoteItem(other, null, '2026-12-11T09:00:00Z'),
        ]),
        version: 2,
      };
      calls.length = 0;
      s = await pull(s);
      expect(calls).toEqual(['/lists', `/lists/${SERVER_WEB}`]);
      const web = s.lists.find((l) => l.id === SERVER_WEB);
      expect(web?.name).toBe('Seçim 2027');
      expect(web?.pulledVersion).toBe(2);
      expect(web?.items.map((i) => [i.article.title, i.note])).toEqual([
        [third.title, 'Ankara notu'],
        [other.title, null],
      ]);
      expect(s.lists.map((l) => l.id)).toEqual([DEFAULT_LIST_ID, SERVER_WEB]);

      // Deleted elsewhere: dropped without a fetch.
      server.splice(1, 1);
      calls.length = 0;
      s = await pull(s);
      expect(calls).toEqual(['/lists']);
      expect(s.lists.map((l) => l.id)).toEqual([DEFAULT_LIST_ID]);
    });

    it('keeps queued local edits on a list changed elsewhere', async () => {
      const server = [...remote];
      serve(server);
      let s = await pull(emptyLists());
      s = renameList(s, SERVER_WEB, 'Seçimler (telefon)');
      s = setNote(s, SERVER_WEB, other.id, 'telefondan not');

      server[1] = {
        ...remoteList(SERVER_WEB, 'Seçim 2027', [
          remoteItem(other, 'webden not', '2026-12-11T09:00:00Z'),
        ]),
        version: 2,
      };
      const calls = serve(server);
      s = await pull(s);
      expect(calls).toContain(`/lists/${SERVER_WEB}`);
      const web = s.lists.find((l) => l.id === SERVER_WEB);
      expect(web?.name).toBe('Seçimler (telefon)');
      expect(web?.items.map((i) => i.note)).toEqual(['telefondan not']);
      expect(s.outbox).toHaveLength(2);

      // Unchanged on the server since: the device copy, edits and all, stays as it is.
      calls.length = 0;
      expect(await pull(s)).toEqual(s);
      expect(calls).toEqual(['/lists']);
    });

    it('refetches a list after the API refuses a change to it', async () => {
      serve([...remote]);
      let s = await pull(emptyLists());
      s = toggleSaved(s, SERVER_WEB, third, NOW);
      fakeApi((method) => (method === 'PUT' ? 404 : 200));
      s = await flush(s);
      expect(s.outbox).toEqual([]);
      expect(s.lists.find((l) => l.id === SERVER_WEB)?.pulledVersion).toBeUndefined();

      const calls = serve([...remote]);
      s = await pull(s);
      expect(calls).toEqual(['/lists', `/lists/${SERVER_WEB}`]);
      expect(s.lists.find((l) => l.id === SERVER_WEB)?.items.map((i) => i.article.id)).toEqual([
        other.id,
      ]);
    });
  });
});

describe('save button and Saved tab', () => {
  beforeEach(() => {
    fakeApi(() => 401); // Not signed in: everything stays on the device.
  });

  it('saves a story from its card and unsaves it', async () => {
    await act(async () => render(<SaveButton article={story} />));
    const button = await screen.findByLabelText(tr.saveTo.replace('{{name}}', tr.defaultName));
    await act(async () => fireEvent.press(button));
    expect(screen.getByText(tr.saved)).toBeTruthy();
    expect((await stored()).lists[0]?.items[0]?.article).toEqual(story);
    await act(async () => fireEvent.press(button));
    expect(screen.getByText(tr.save)).toBeTruthy();
  });

  describe('on a feed card with several lists', () => {
    const press = (el: Parameters<typeof fireEvent.press>[0]) =>
      act(async () => fireEvent.press(el));
    const saveTo = (name: string) => tr.saveTo.replace('{{name}}', name);
    const opener = (status: string) =>
      screen.getByLabelText(tr.chooseLists.replace('{{status}}', status));

    beforeEach(async () => {
      await loadLists();
      updateLists((s) => createList(s, 'Seçimler', 'local-1'));
      updateLists((s) => createList(s, 'Ekonomi', 'local-2'));
    });

    it('saves to and removes from any list through the pop-up', async () => {
      await act(async () => render(<SaveButton article={story} />));
      expect(screen.queryByTestId('save-to-lists')).toBeNull();
      await press(opener(tr.save));

      const dialog = screen.getByTestId('save-to-lists');
      const box = (name: string) => within(dialog).getByLabelText(saveTo(name));
      expect(box(tr.defaultName).props.accessibilityState).toMatchObject({ checked: false });
      expect(box('Seçimler').props.accessibilityState).toMatchObject({ checked: false });

      await press(box('Seçimler'));
      expect(box('Seçimler').props.accessibilityState).toMatchObject({ checked: true });
      expect(screen.getByText(tr.inList.replace('{{name}}', 'Seçimler'))).toBeTruthy();

      await press(box(tr.defaultName));
      expect(screen.getByText(tr.inLists_other.replace('{{count}}', '2'))).toBeTruthy();

      await press(box('Seçimler'));
      expect(screen.getByText(tr.saved)).toBeTruthy();
      await press(within(dialog).getByLabelText(tr.done));
      expect(screen.queryByTestId('save-to-lists')).toBeNull();

      // Same edits, same outbox as the story screen's toggles: offline first, synced later.
      const device = await stored();
      expect(device.lists.map((l) => l.items.map((i) => i.article.id))).toEqual([
        [story.id],
        [],
        [],
      ]);
      expect(
        device.outbox.flatMap((o) =>
          o.kind === 'putItem' || o.kind === 'removeItem' ? [`${o.kind}:${o.listId}`] : [],
        ),
      ).toEqual([`putItem:${DEFAULT_LIST_ID}`, 'removeItem:local-1']);
    });

    it('makes a new list from the pop-up with the story in it', async () => {
      await act(async () => render(<SaveButton article={story} />));
      await press(opener(tr.save));
      await press(screen.getByLabelText(tr.new));
      await act(async () =>
        fireEvent.changeText(screen.getByLabelText(tr.nameLabel), 'Okunacaklar'),
      );
      await press(screen.getByLabelText(tr.create));

      const dialog = screen.getByTestId('save-to-lists');
      expect(
        within(dialog).getByLabelText(saveTo('Okunacaklar')).props.accessibilityState,
      ).toMatchObject({ checked: true });
      const device = await stored();
      const made = device.lists.find((l) => l.name === 'Okunacaklar');
      expect(made?.items.map((i) => i.article)).toEqual([story]);
      expect(device.outbox.slice(-2).map((o) => o.kind)).toEqual(['createList', 'putItem']);
    });
  });

  it('labels a card by where its story is saved', () => {
    const t = ((key: string, opts?: { name?: string; count?: number }) =>
      `${key}:${opts?.name ?? opts?.count ?? ''}`) as unknown as TFunction;
    let s = createList(emptyLists(), 'Seçimler', 'local-1');
    expect(savedLabel(s.lists, story.id, t)).toBe('lists.save:');
    s = toggleSaved(s, DEFAULT_LIST_ID, story, NOW);
    expect(savedLabel(s.lists, story.id, t)).toBe('lists.saved:');
    s = toggleSaved(s, 'local-1', story, NOW);
    expect(savedLabel(s.lists, story.id, t)).toBe('lists.inLists:2');
    s = toggleSaved(s, DEFAULT_LIST_ID, story, NOW);
    expect(savedLabel(s.lists, story.id, t)).toBe('lists.inList:Seçimler');
    // A renamed default list is named, not just "Saved".
    s = renameList(toggleSaved(s, 'local-1', story, NOW), DEFAULT_LIST_ID, 'Okunacaklar');
    s = toggleSaved(s, DEFAULT_LIST_ID, story, NOW);
    expect(savedLabel(s.lists, story.id, t)).toBe('lists.inList:Okunacaklar');
  });

  it('creates and renames lists, and adds a note to a saved story', async () => {
    await loadLists();
    updateLists((s) => toggleSaved(s, DEFAULT_LIST_ID, story, NOW));
    await act(async () => render(<SavedScreen />));
    const saved = await screen.findByTestId(`list-${DEFAULT_LIST_ID}`);
    expect(within(saved).getByText(tr.defaultName)).toBeTruthy();
    expect(within(saved).getByText(story.title)).toBeTruthy();

    const press = (el: Parameters<typeof fireEvent.press>[0]) =>
      act(async () => fireEvent.press(el));
    const type = (el: Parameters<typeof fireEvent.changeText>[0], text: string) =>
      act(async () => fireEvent.changeText(el, text));

    // Note
    await press(within(saved).getByLabelText(tr.addNoteFor.replace('{{title}}', story.title)));
    await type(
      screen.getByLabelText(tr.noteLabel.replace('{{title}}', story.title)),
      'Muhalefetin itirazı',
    );
    await press(screen.getByText(tr.saveNote));
    expect(screen.getByText('Muhalefetin itirazı')).toBeTruthy();

    // Create
    await press(screen.getByText(tr.new));
    await type(screen.getByLabelText(tr.nameLabel), 'Seçimler');
    await press(screen.getByText(tr.create));
    expect(screen.getByText('Seçimler')).toBeTruthy();

    // Rename the default list
    await press(screen.getByLabelText(tr.renameNamed.replace('{{name}}', tr.defaultName)));
    await type(screen.getByLabelText(tr.nameLabel), 'Okunacaklar');
    await press(within(screen.getByTestId(`list-${DEFAULT_LIST_ID}`)).getByText(tr.rename));
    expect(screen.getByText('Okunacaklar')).toBeTruthy();

    const device = await stored();
    expect(device.lists.map((l) => l.name)).toEqual(['Okunacaklar', 'Seçimler']);
    expect(device.lists[0]?.items[0]?.note).toBe('Muhalefetin itirazı');
    expect(device.outbox.map((op) => op.kind)).toEqual(['putItem', 'createList', 'renameList']);
  });

  it('deletes a list after confirmation, and offers no Delete on the default list', async () => {
    await loadLists();
    updateLists((s) => createList(s, 'Seçimler', 'local-1'));
    await act(async () => render(<SavedScreen />));
    const press = (el: Parameters<typeof fireEvent.press>[0]) =>
      act(async () => fireEvent.press(el));
    const named = (key: string, name: string) => key.replace('{{name}}', name);

    const saved = await screen.findByTestId(`list-${DEFAULT_LIST_ID}`);
    expect(within(saved).queryByText(tr.delete)).toBeNull();

    // Cancel keeps the list.
    await press(screen.getByLabelText(named(tr.deleteNamed, 'Seçimler')));
    expect(screen.getByText(named(tr.confirmDelete, 'Seçimler'))).toBeTruthy();
    await press(screen.getByLabelText(named(tr.cancelDeleteNamed, 'Seçimler')));
    expect(screen.getByText('Seçimler')).toBeTruthy();

    await press(screen.getByLabelText(named(tr.deleteNamed, 'Seçimler')));
    await press(screen.getByLabelText(named(tr.confirmDeleteNamed, 'Seçimler')));
    expect(screen.queryByTestId('list-local-1')).toBeNull();
    const device = await stored();
    expect(device.lists.map((l) => l.id)).toEqual([DEFAULT_LIST_ID]);
    // Never sent, so nothing is left to send.
    expect(device.outbox).toEqual([]);
  });
});
