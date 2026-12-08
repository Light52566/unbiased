import { renderHook, waitFor } from '@testing-library/react-native';
import type { Source } from '@unbiased/shared';

import {
  addCustomSource,
  DEFAULT_PREFS,
  feedFilterFor,
  groupByCountry,
  isSelected,
  parsePrefs,
  pickerSources,
  resetToPredefined,
  toggleSource,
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

  it('switching one source off keeps every other visible source on', () => {
    const prefs = toggleSource(DEFAULT_PREFS, b.id, ids);
    expect(prefs.selectedIds).toEqual([a.id, c.id]);
    expect(feedFilterFor(prefs)).toEqual({ sourceIds: [a.id, c.id] });
    expect(toggleSource(prefs, b.id, ids).selectedIds).toEqual([a.id, c.id, b.id]);
  });

  it('gives no filter at all when every source is off, instead of an empty list', () => {
    let prefs = DEFAULT_PREFS;
    for (const id of ids) prefs = toggleSource(prefs, id, ids);
    expect(prefs.selectedIds).toEqual([]);
    expect(feedFilterFor(prefs)).toBeNull();
  });

  it('switches added sources on, once, and keeps them when going back to the predefined list', () => {
    const custom = source(9, { isCurated: false, country: 'DE', language: 'de' });
    const chosen = addCustomSource(toggleSource(DEFAULT_PREFS, a.id, ids), custom);
    expect(chosen.selectedIds).toEqual([b.id, c.id, custom.id]);
    expect(addCustomSource(chosen, custom)).toEqual(chosen);
    expect(resetToPredefined(chosen)).toEqual({ selectedIds: null, custom: [custom] });
  });

  it("lists curated sources and the reader's own, not other readers' additions", () => {
    const others = source(7, { isCurated: false });
    const mine = source(8, { isCurated: false, country: 'TR', language: 'tr' });
    const listed = pickerSources([a, b, others], { selectedIds: null, custom: [mine] });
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
    expect(result.current.prefs).toEqual({
      selectedIds: [b.id, c.id, custom.id],
      custom: [custom],
    });
  });

  it('applies a change made before the saved choice has loaded on top of it', async () => {
    // The device holds a choice with a Turkish source the reader added.
    const custom = source(9, { isCurated: false, country: 'TR', language: 'tr' });
    const storage = jest.requireMock('@/sources/storage') as {
      readStored: jest.Mock;
      writeStored: jest.Mock;
    };
    await storage.writeStored(JSON.stringify({ selectedIds: [a.id, custom.id], custom: [custom] }));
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
    await waitFor(async () =>
      expect(JSON.parse((await storage.readStored()) as string)).toEqual({
        selectedIds: [a.id, custom.id, b.id],
        custom: [custom],
      }),
    );

    resetSourcePrefsMemory();
    const { result } = await renderHook(() => useSourcePrefs());
    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(result.current.prefs).toEqual({
      selectedIds: [a.id, custom.id, b.id],
      custom: [custom],
    });
  });
});
