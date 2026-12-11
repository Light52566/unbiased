import { onlineManager } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';

import { apiBaseUrl } from '@/api/client';
import SavedScreen from '@/app/(tabs)/saved';
import { SaveButton } from '@/components/SaveButton';
import { resources } from '@/i18n';
import {
  createList,
  DEFAULT_LIST_ID,
  emptyLists,
  enqueue,
  parseLists,
  renameList,
  setNote,
  toggleSaved,
  toSavedArticle,
  type ListsState,
} from '@/lists/model';
import { readStoredLists } from '@/lists/storage';
import { flushOutbox } from '@/lists/sync';
import { loadLists, syncLists, updateLists } from '@/lists/useLists';
import { makeArticle } from '@/test-utils/mockFeed';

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
});
