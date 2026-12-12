import { renderHook, waitFor } from '@testing-library/react-native';
import type { Source } from '@unbiased/shared';

import { resources, setLocale } from '@/i18n';

import {
  addCustomSource,
  createList,
  DEFAULT_PREFS,
  deleteList,
  feedFilterFor,
  fromLegacy,
  groupByCountry,
  isPredefined,
  isSelected,
  listNameTaken,
  parsePrefs,
  pickerSources,
  pruneChoice,
  renameList,
  resetToPredefined,
  serializePrefs,
  sourceLists,
  switchList,
  toggleSource,
  type SourcePrefs,
} from '@/sources/prefs';
import {
  loadSourcePrefs,
  resetSourcePrefsMemory,
  updateSourcePrefs,
  useSourcePrefs,
} from '@/sources/useSourcePrefs';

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
const [a, b, c] = [source(1), source(2, { country: 'TR', language: 'tr' }), source(3)];
const ids = [a.id, b.id, c.id];

describe('source prefs', () => {
  it('starts on the predefined list, which filters nothing', () => {
    expect(isSelected(DEFAULT_PREFS, a.id)).toBe(true);
    expect(feedFilterFor(DEFAULT_PREFS)).toEqual({});
  });

  it('saves only what the reader switched off, so the rest of the sources stay on', () => {
    const prefs = toggleSource(DEFAULT_PREFS, b.id, ids);
    expect(prefs).toEqual({ off: [b.id], on: [], custom: [] });
    expect(feedFilterFor(prefs, null, ids)).toEqual({ sourceIds: [a.id, c.id] });
    expect(toggleSource(prefs, b.id, ids)).toEqual(DEFAULT_PREFS);
  });

  it('saves sources outside the predefined list that the reader switched on', () => {
    const defaults = [a.id, c.id]; // the US list; b is Turkish
    const prefs = toggleSource(DEFAULT_PREFS, b.id, ids, defaults);
    expect(prefs).toEqual({ off: [], on: [b.id], custom: [] });
    expect(isSelected(prefs, b.id, defaults)).toBe(true);
    expect(toggleSource(prefs, b.id, ids, defaults)).toEqual(DEFAULT_PREFS);
  });

  it('turns on a curated source added after the reader made a choice', () => {
    const chosen = toggleSource(DEFAULT_PREFS, a.id, ids, [a.id, c.id]);
    const later = source(4);
    const defaults = [a.id, c.id, later.id]; // the US list once `later` is curated
    expect(isSelected(chosen, later.id, defaults)).toBe(true);
    expect(feedFilterFor(chosen, defaults, [...ids, later.id])).toEqual({
      sourceIds: [c.id, later.id].sort(),
    });
  });

  it('gives no filter at all when every source is off, instead of an empty list', () => {
    let prefs = DEFAULT_PREFS;
    for (const id of ids) prefs = toggleSource(prefs, id, ids);
    expect(prefs.off).toEqual(ids);
    expect(feedFilterFor(prefs, null, ids)).toBeNull();
  });

  it('switches added sources on, once, and keeps them when going back to the predefined list', () => {
    const custom = source(9, { isCurated: false, country: 'DE', language: 'de' });
    // Added earlier, then switched off; adding it again switches it back on.
    const chosen = addCustomSource({ off: [a.id, custom.id], on: [], custom: [] }, custom);
    expect(chosen).toEqual({ off: [a.id], on: [], custom: [custom] });
    expect(addCustomSource(chosen, custom)).toEqual(chosen);
    expect(resetToPredefined(chosen)).toEqual({ off: [], on: [], custom: [custom] });
  });

  it("lists curated sources and the reader's own, not other readers' additions", () => {
    const others = source(7, { isCurated: false });
    const mine = source(8, { isCurated: false, country: 'TR', language: 'tr' });
    const listed = pickerSources([a, b, others], { ...DEFAULT_PREFS, custom: [mine] });
    expect(listed.map((s) => s.id)).toEqual([a.id, b.id, mine.id]);
  });

  it('groups by country, each group sorted by name', () => {
    const groups = groupByCountry([c, b, a]);
    expect(groups.map((g) => g.country)).toEqual(['TR', 'US']);
    expect(groups[1]!.data.map((s) => s.name)).toEqual(['Source 1', 'Source 3']);
  });

  it('reads damaged or missing saved data as the predefined list', () => {
    expect(parsePrefs(null)).toEqual(DEFAULT_PREFS);
    expect(parsePrefs('{not json')).toEqual(DEFAULT_PREFS);
    expect(parsePrefs('{"selectedIds":["nope"],"custom":[]}')).toEqual(DEFAULT_PREFS);
    expect(parsePrefs('{"version":2,"active":"main","lists":[{"id":"main","off":["x"],"on":[]}],"custom":[]}')).toEqual(DEFAULT_PREFS); // prettier-ignore
  });

  it('saves a versioned object with a list of lists, and reads it back', () => {
    const custom = source(9, { isCurated: false, country: 'TR', language: 'tr' });
    const prefs = { off: [a.id], on: [b.id], custom: [custom], region: 'TR' };
    const text = serializePrefs(prefs);
    expect(JSON.parse(text)).toEqual({
      version: 2,
      active: 'main',
      lists: [{ id: 'main', off: [a.id], on: [b.id] }],
      custom: [custom],
      region: 'TR',
    });
    expect(parsePrefs(text)).toEqual(prefs);
  });

  it('reads the active list when several are saved', () => {
    const text = JSON.stringify({
      version: 2,
      active: 'work',
      lists: [
        { id: 'main', off: [a.id], on: [] },
        { id: 'work', off: [], on: [b.id] },
      ],
      custom: [],
    });
    expect(parsePrefs(text)).toMatchObject({ off: [], on: [b.id], custom: [], active: 'work' });
  });

  it('writes back every saved list, changing only the active one', () => {
    const stored = {
      version: 2,
      active: 'work',
      lists: [
        { id: 'main', off: [a.id], on: [] },
        { id: 'work', off: [], on: [b.id] },
        { id: 'travel', off: [c.id], on: [b.id] },
      ],
      custom: [],
      region: 'TR',
    };
    const prefs = parsePrefs(JSON.stringify(stored));
    expect(JSON.parse(serializePrefs(prefs))).toEqual(stored);
    // Flipping a switch and going back to the predefined list edit only the active list.
    const toggled = JSON.parse(serializePrefs(toggleSource(prefs, a.id, ids)));
    expect(toggled.lists).toEqual([
      stored.lists[0],
      { id: 'work', off: [a.id], on: [b.id] },
      stored.lists[2],
    ]);
    const reset = JSON.parse(serializePrefs(resetToPredefined(prefs)));
    expect(reset.lists).toEqual([
      stored.lists[0],
      { id: 'work', off: [], on: [] },
      stored.lists[2],
    ]);
  });

  it('falls back to the first list when the active id is unknown, keeping the rest', () => {
    const lists = [
      { id: 'work', off: [a.id], on: [] },
      { id: 'travel', off: [], on: [b.id] },
    ];
    const prefs = parsePrefs(JSON.stringify({ version: 2, active: 'gone', lists, custom: [] }));
    expect(prefs).toMatchObject({ off: [a.id], on: [], active: 'work' });
    expect(isSelected(prefs, a.id)).toBe(false);
    expect(JSON.parse(serializePrefs(prefs))).toEqual({
      version: 2,
      active: 'work',
      lists,
      custom: [],
    });
    // No lists at all reads as the predefined list.
    const empty = JSON.stringify({ version: 2, active: 'main', lists: [], custom: [] });
    expect(parsePrefs(empty)).toEqual(DEFAULT_PREFS);
  });

  it('loads data saved in the first format (an allow list)', () => {
    expect(parsePrefs('{"selectedIds":null,"custom":[],"region":"TR"}')).toEqual({
      ...DEFAULT_PREFS,
      region: 'TR',
    });
    const v1 = parsePrefs(JSON.stringify({ selectedIds: [b.id, c.id], custom: [] }));
    expect(isPredefined(v1)).toBe(false);
    expect(isSelected(v1, a.id, [a.id, c.id])).toBe(false);
    expect(feedFilterFor(v1)).toEqual({ sourceIds: [b.id, c.id] });
    // Until converted it is written back unchanged.
    expect(JSON.parse(serializePrefs(v1))).toEqual({ selectedIds: [b.id, c.id], custom: [] });
  });

  it('drops entries that no longer change anything after a region change', () => {
    const us = [a.id, c.id];
    const turkey = [b.id];
    // A US reader switched a US outlet off and the Turkish one on, then moves to TR.
    let prefs = toggleSource(toggleSource(DEFAULT_PREFS, a.id, ids, us), b.id, ids, us);
    expect(prefs).toEqual({ off: [a.id], on: [b.id], custom: [] });
    expect(isPredefined(prefs, us)).toBe(false);
    expect(isPredefined(prefs, turkey)).toBe(true);
    prefs = pruneChoice(prefs, turkey);
    expect(prefs).toEqual(DEFAULT_PREFS);
    expect(feedFilterFor(prefs, turkey, ids)).toEqual({ sourceIds: [b.id] });
  });

  it('keeps entries that still matter, and the same object when nothing is dropped', () => {
    const prefs = { off: [a.id], on: [b.id], custom: [] };
    expect(pruneChoice(prefs, [a.id, c.id])).toBe(prefs);
    // Every source is predefined in a region nothing curated covers.
    expect(pruneChoice(prefs, null)).toEqual({ off: [a.id], on: [], custom: [] });
    expect(isPredefined(prefs, null)).toBe(false);
    expect(isPredefined(prefs)).toBe(false); // predefined list not known yet
    const v1 = parsePrefs(JSON.stringify({ selectedIds: [b.id], custom: [] }));
    expect(pruneChoice(v1, [b.id])).toBe(v1);
    expect(isPredefined(v1, [b.id])).toBe(false);
  });

  it('converts a first-format allow list into switched-off and switched-on sources', () => {
    const v1 = parsePrefs(JSON.stringify({ selectedIds: [b.id, c.id], custom: [] }));
    expect(fromLegacy(v1, [a.id, c.id], ids)).toEqual({ off: [a.id], on: [b.id], custom: [] });
    // Flipping a switch converts it too.
    expect(toggleSource(v1, c.id, ids, [a.id, c.id])).toEqual({
      off: [a.id, c.id],
      on: [b.id],
      custom: [],
    });
  });
});

describe('named source lists', () => {
  const work = (prefs: SourcePrefs) => createList(prefs, '  Work  ', 'work');

  it('creates a named list from the predefined list and switches to it', () => {
    const mine = toggleSource(DEFAULT_PREFS, a.id, ids);
    const prefs = work(mine);
    expect(prefs).toMatchObject({ off: [], on: [], active: 'work' });
    expect(sourceLists(prefs)).toEqual([
      { id: 'main', off: [a.id], on: [] },
      { id: 'work', name: 'Work', off: [], on: [] },
    ]);
    // A blank name or a taken id changes nothing.
    expect(createList(mine, '   ', 'other')).toBe(mine);
    expect(createList(prefs, 'Again', 'work')).toBe(prefs);
  });

  it('switches between lists, keeping what changed in each', () => {
    let prefs = toggleSource(work(DEFAULT_PREFS), b.id, ids);
    prefs = switchList(prefs, 'main');
    expect(prefs).toMatchObject({ off: [], on: [], active: 'main' });
    expect(feedFilterFor(prefs, null, ids)).toEqual({});
    prefs = switchList(prefs, 'work');
    expect(feedFilterFor(prefs, null, ids)).toEqual({ sourceIds: [a.id, c.id] });
    expect(switchList(prefs, 'gone')).toBe(prefs);
  });

  it('renames a list, including the first one, and keeps names through a save', () => {
    let prefs = renameList(work(DEFAULT_PREFS), 'work', 'Office');
    prefs = renameList(prefs, 'main', 'Home');
    expect(renameList(prefs, 'main', ' ')).toBe(prefs);
    expect(renameList(prefs, 'gone', 'X')).toBe(prefs);
    const back = parsePrefs(serializePrefs(prefs));
    expect(sourceLists(back).map((l) => l.name)).toEqual(['Home', 'Office']);
    expect(back.active).toBe('work');
    // A renamed only list is kept on save too.
    const home = renameList(DEFAULT_PREFS, 'main', 'Home');
    expect(sourceLists(parsePrefs(serializePrefs(home)))).toEqual([
      { id: 'main', name: 'Home', off: [], on: [] },
    ]);
  });

  it('deletes a list; deleting the one in use falls back to the first', () => {
    const start = toggleSource(DEFAULT_PREFS, a.id, ids);
    let prefs = createList(work(start), 'Travel', 'travel');
    prefs = deleteList(prefs, 'work');
    expect(sourceLists(prefs).map((l) => l.id)).toEqual(['main', 'travel']);
    expect(prefs.active).toBe('travel');
    prefs = deleteList(prefs, 'travel');
    expect(prefs).toEqual(start); // back to the one unnamed list
    // The last list can't go.
    expect(deleteList(prefs, 'main')).toBe(prefs);
    expect(deleteList(prefs, 'gone')).toBe(prefs);
  });

  it('refuses a name another list has, trimmed and ignoring case', () => {
    const prefs = createList(work(DEFAULT_PREFS), 'Şehir', 'city');
    expect(listNameTaken(prefs, '  work ')).toBe(true);
    expect(listNameTaken(prefs, 'şehir')).toBe(true);
    expect(listNameTaken(prefs, 'ŞEHİR')).toBe(true); // Turkish dotted capital İ
    expect(listNameTaken(prefs, 'Şehir')).toBe(true); // decomposed Ş
    expect(listNameTaken(prefs, 'Travel')).toBe(false);
    // The list being renamed may keep or recase its own name.
    expect(listNameTaken(prefs, 'WORK', { except: 'work' })).toBe(false);
    // The unnamed first list counts under the name it is shown with.
    expect(listNameTaken(prefs, 'my sources')).toBe(true);

    expect(createList(prefs, ' WORK ', 'other')).toBe(prefs);
    expect(createList(prefs, 'ŞEHİR', 'other')).toBe(prefs);
    expect(renameList(prefs, 'city', 'work')).toBe(prefs);
    const recased = renameList(prefs, 'work', 'WORK');
    expect(sourceLists(recased).map((l) => l.name)).toEqual([undefined, 'WORK', 'Şehir']);
  });

  it('matches Turkish dotless and dotted I casing', () => {
    let prefs = createList(DEFAULT_PREFS, 'Kaynaklarım', 'mine');
    prefs = createList(prefs, 'Kır', 'country');
    // Turkish capital I lowercases to dotless ı.
    expect(listNameTaken(prefs, 'KAYNAKLARIM')).toBe(true);
    expect(listNameTaken(prefs, 'KIR')).toBe(true);
    expect(createList(prefs, ' KAYNAKLARIM ', 'other')).toBe(prefs);
    // Turkish dotted İ, precomposed or decomposed, still matches i.
    expect(listNameTaken(prefs, 'kır')).toBe(true);
    const city = createList(prefs, 'şehir', 'city');
    expect(listNameTaken(city, 'ŞEHİR')).toBe(true);
    expect(listNameTaken(city, 'ŞEHİR')).toBe(true); // decomposed Ş and İ
    expect(listNameTaken(city, 'SEHIR')).toBe(false);
    // Different Turkish words that differ only in ı/i stay distinct.
    expect(listNameTaken(prefs, 'kir')).toBe(false);
    expect(listNameTaken(prefs, 'Kaynaklarim')).toBe(false);
    // Other languages keep plain casing: I matches i.
    const india = createList(DEFAULT_PREFS, 'india', 'in');
    expect(listNameTaken(india, 'INDIA')).toBe(true);
    expect(listNameTaken(india, 'ındıa')).toBe(false);
  });

  it('refuses the default name of every language, whichever is in use', async () => {
    const { en, tr } = resources;
    // A Turkish reader names a list; the unnamed first list shows "Kaynaklarım".
    await setLocale('tr');
    let prefs = createList(DEFAULT_PREFS, 'Haberler', 'news');
    expect(createList(prefs, tr.sourceLists.defaultName, 'other')).toBe(prefs);
    expect(createList(prefs, ' kaynaklarım ', 'other')).toBe(prefs);
    // The English default name would look the same once the language is switched.
    expect(createList(prefs, en.sourceLists.defaultName, 'other')).toBe(prefs);
    expect(renameList(prefs, 'news', 'my sources')).toBe(prefs);

    // After switching to English, the Turkish default name is still refused.
    await setLocale('en');
    expect(createList(prefs, 'Kaynaklarım', 'other')).toBe(prefs);
    expect(renameList(prefs, 'news', ' kaynaklarım ')).toBe(prefs);
    expect(listNameTaken(prefs, 'Kaynaklarım', { except: 'news' })).toBe(true);
    // The unnamed list itself may take a default name.
    prefs = renameList(prefs, 'main', 'Kaynaklarım');
    expect(sourceLists(prefs).map((l) => l.name)).toEqual(['Kaynaklarım', 'Haberler']);
    // With no unnamed list left, the default names are free.
    expect(listNameTaken(prefs, 'My sources')).toBe(false);
  });

  it('leaves stored names that match a default name as they are', () => {
    // Saved before this check: a list stored as "My sources" next to the unnamed one.
    const stored = JSON.stringify({
      version: 2,
      active: 'main',
      lists: [
        { id: 'main', off: [], on: [] },
        { id: 'old', name: 'My sources', off: [], on: [] },
      ],
      custom: [],
    });
    const prefs = parsePrefs(stored);
    expect(sourceLists(prefs).map((l) => l.name)).toEqual([undefined, 'My sources']);
    expect(JSON.parse(serializePrefs(prefs))).toEqual(JSON.parse(stored));
  });

  it('leaves a first-format choice alone until it is converted', () => {
    const v1 = parsePrefs(JSON.stringify({ selectedIds: [b.id], custom: [] }));
    expect(createList(v1, 'Work', 'work')).toBe(v1);
    expect(switchList(v1, 'main')).toBe(v1);
    expect(deleteList(v1, 'main')).toBe(v1);
  });
});

describe('saved source choice', () => {
  it('survives an app restart', async () => {
    await loadSourcePrefs();
    const custom = source(9, { isCurated: false, country: 'TR', language: 'tr' });
    updateSourcePrefs((p) => addCustomSource(toggleSource(p, a.id, ids), custom));

    resetSourcePrefsMemory(); // the app restarts; only storage is left
    const { result } = await renderHook(() => useSourcePrefs());
    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(result.current.prefs).toEqual({ off: [a.id], on: [], custom: [custom] });
  });

  it('applies a change made before the saved choice has loaded on top of it', async () => {
    // The device holds a choice with a Turkish source the reader added.
    const custom = source(9, { isCurated: false, country: 'TR', language: 'tr' });
    const storage = jest.requireMock('@/sources/storage') as {
      readStored: jest.Mock;
      writeStored: jest.Mock;
    };
    await storage.writeStored(serializePrefs({ off: [c.id], on: [], custom: [custom] }));
    resetSourcePrefsMemory(); // cold start

    // The disk read is slow; the reader flips a switch before it finishes.
    let finishRead!: () => void;
    const stored = await storage.readStored();
    storage.readStored.mockImplementationOnce(
      () => new Promise((resolve) => (finishRead = () => resolve(stored))),
    );
    const loading = loadSourcePrefs();
    updateSourcePrefs((p) => toggleSource(p, b.id, ids));
    finishRead();
    await loading;
    const expected = { off: [c.id, b.id], on: [], custom: [custom] };
    await waitFor(async () =>
      expect(parsePrefs((await storage.readStored()) as string)).toEqual(expected),
    );

    resetSourcePrefsMemory();
    const { result } = await renderHook(() => useSourcePrefs());
    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(result.current.prefs).toEqual(expected);
  });
});
