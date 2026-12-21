import { SAVED_FEED_NAME_MAX, SourceSchema, type FeedFilter, type Source } from '@unbiased/shared';
import { z } from 'zod';

import { resources } from '@/i18n/resources';

import { RegionSchema, type Region } from './region';

/**
 * The reader's source choice, kept as changes to the predefined list (the region's
 * default sources, see `defaultSourceIds`), so curated sources added later follow it:
 * - `off`: sources the reader switched off.
 * - `on`: sources outside the predefined list the reader switched on (another country's).
 * - Both empty is the predefined list itself.
 * - `custom` holds sources the reader added by URL. They stay on the device until
 *   accounts exist, because GET /sources lists everyone's additions.
 */
export interface SourcePrefs {
  off: string[];
  on: string[];
  custom: Source[];
  /** The region the reader confirmed; absent until then (the device locale suggests one). */
  region?: Region;
  /**
   * An allow list saved in the first format (v1). It applies as is until GET /sources
   * gives the predefined list, then `fromLegacy` turns it into `off`/`on`.
   */
  legacySelectedIds?: string[];
  /**
   * Every saved list (format v2). `off`/`on` above are the active list's and replace its
   * entry on write; the entry itself may be stale until then (use `sourceLists`). Absent
   * when the only list is an unnamed `main`.
   */
  lists?: SavedList[];
  /** The id of the list `off`/`on` belong to; absent means `main`. */
  active?: string;
}

/** One saved list of changes to the predefined list (see `SourcePrefs`). */
export interface SavedList {
  id: string;
  /** The reader's name for it; absent for the first list, which shows a default name. */
  name?: string;
  off: string[];
  on: string[];
}

export const DEFAULT_PREFS: SourcePrefs = { off: [], on: [], custom: [] };

/** A list name: trimmed, not blank, at most as long as a saved feed's. */
export const ListNameSchema = z.string().trim().min(1).max(SAVED_FEED_NAME_MAX);

/**
 * Version 2 keeps a `lists` array of named lists; `active` names the list in use. A
 * reader who never made a second list has one, `main`.
 */
const StoredListSchema = z.object({
  id: z.string().min(1),
  name: ListNameSchema.optional(),
  off: z.array(z.uuid()),
  on: z.array(z.uuid()),
});

const StoredV2Schema = z.object({
  version: z.literal(2),
  active: z.string(),
  lists: z.array(StoredListSchema),
  custom: z.array(SourceSchema),
  region: RegionSchema.optional(),
});

/** The first format: an allow list, or null for the predefined list. */
const StoredV1Schema = z.object({
  selectedIds: z.array(z.uuid()).nullable(),
  custom: z.array(SourceSchema),
  region: RegionSchema.optional(),
});

const MAIN_LIST = 'main';

const withRegion = (prefs: SourcePrefs, region: Region | undefined): SourcePrefs =>
  region === undefined ? prefs : { ...prefs, region };

/** Stored text (either format) back into prefs. Missing or damaged data gives the predefined list. */
export function parsePrefs(text: string | null): SourcePrefs {
  if (!text) return DEFAULT_PREFS;
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return DEFAULT_PREFS;
  }
  const v2 = StoredV2Schema.safeParse(json);
  if (v2.success) {
    const { active, lists, custom, region } = v2.data;
    // An unknown `active` id falls back to the first list, so it is not lost on write.
    const list = lists.find((l) => l.id === active) ?? lists[0];
    if (!list) return withRegion({ off: [], on: [], custom }, region);
    const prefs: SourcePrefs = { off: list.off, on: list.on, custom };
    if (lists.length > 1 || list.id !== MAIN_LIST || list.name !== undefined) {
      prefs.lists = lists;
      prefs.active = list.id;
    }
    return withRegion(prefs, region);
  }
  const v1 = StoredV1Schema.safeParse(json);
  if (!v1.success) return DEFAULT_PREFS;
  const { selectedIds, custom, region } = v1.data;
  const prefs = withRegion({ off: [], on: [], custom }, region);
  return selectedIds === null ? prefs : { ...prefs, legacySelectedIds: selectedIds };
}

/**
 * Prefs as stored text (version 2). Every saved list is written back; only the active
 * one takes `off`/`on`. A v1 allow list not yet converted is written back in the v1
 * format, so nothing is lost before `fromLegacy` can run.
 */
export function serializePrefs(prefs: SourcePrefs): string {
  const { custom, region, legacySelectedIds } = prefs;
  const regionField = region === undefined ? {} : { region };
  if (legacySelectedIds) {
    return JSON.stringify({ selectedIds: legacySelectedIds, custom, ...regionField });
  }
  return JSON.stringify({
    version: 2,
    active: activeListId(prefs),
    lists: sourceLists(prefs),
    custom,
    ...regionField,
  });
}

/**
 * Every saved list, the active one carrying the current `off`/`on`. A reader who never
 * made a second list has one, `main`.
 */
export function sourceLists(prefs: SourcePrefs): SavedList[] {
  const active = activeListId(prefs);
  const lists = prefs.lists ?? [];
  const { off, on } = prefs;
  const saved = lists.find((l) => l.id === active);
  if (!saved) return [...lists, { id: active, off, on }];
  return lists.map((l) => (l.id === active ? { ...l, off, on } : l));
}

/** The id of the list in use. */
export function activeListId(prefs: SourcePrefs): string {
  return prefs.active ?? MAIN_LIST;
}

/** `prefs` using `list`, keeping `lists` (which holds it) as every saved list. */
function withList(prefs: SourcePrefs, lists: SavedList[], list: SavedList): SourcePrefs {
  const next: SourcePrefs = { ...prefs, off: list.off, on: list.on };
  if (lists.length === 1 && list.id === MAIN_LIST && list.name === undefined) {
    delete next.lists;
    delete next.active;
  } else {
    next.lists = lists;
    next.active = list.id;
  }
  return next;
}

/** An id unique on this device; lists never leave it until accounts exist. */
export const newListId = () =>
  `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

/**
 * A name as compared for duplicates: trimmed, Unicode-normalised, case-insensitive. The
 * Turkish capital İ lowercases to i plus a combining dot, which is dropped so it matches i.
 */
const nameKey = (name: string) => name.trim().toLowerCase().normalize('NFC').replace(/i̇/g, 'i');

/**
 * `nameKey` with Turkish casing: I lowercases to dotless ı and İ to i. Written out rather
 * than `toLocaleLowerCase('tr')`, which depends on the engine's Intl support.
 */
const turkishNameKey = (name: string) =>
  name.trim().normalize('NFC').replace(/İ/g, 'i').replace(/I/g, 'ı').toLowerCase();

/**
 * True when two names are the same list name, under either plain or Turkish casing. Turkish
 * casing only changes I and İ, so it adds matches like KAYNAKLARIM = Kaynaklarım without
 * dropping plain ones like INDIA = india.
 */
const sameName = (a: string, b: string) =>
  nameKey(a) === nameKey(b) || turkishNameKey(a) === turkishNameKey(b);

/**
 * The name an unnamed list is shown with, in every supported language. Stored names are
 * not translated, so after a language switch any of these could sit next to it.
 */
const DEFAULT_NAMES = Object.values(resources).map((r) => r.sourceLists.defaultName);

/**
 * True when another list already has `name` (trimmed, ignoring case). `except` is the
 * list being renamed, which may keep or recase its own name. An unnamed list counts as
 * having its default name in every supported language, whichever one is in use.
 */
export function listNameTaken(
  prefs: SourcePrefs,
  name: string,
  { except }: { except?: string } = {},
): boolean {
  return sourceLists(prefs).some((l) => {
    if (l.id === except) return false;
    return l.name === undefined
      ? DEFAULT_NAMES.some((d) => sameName(d, name))
      : sameName(l.name, name);
  });
}

/**
 * Save a new list called `name`, starting from the predefined list, and switch to it.
 * A blank or taken name, a taken id or a choice still in the first format changes nothing.
 */
export function createList(prefs: SourcePrefs, name: string, id = newListId()): SourcePrefs {
  const parsed = ListNameSchema.safeParse(name);
  const lists = sourceLists(prefs);
  if (!parsed.success || prefs.legacySelectedIds || lists.some((l) => l.id === id)) return prefs;
  if (listNameTaken(prefs, parsed.data)) return prefs;
  const list: SavedList = { id, name: parsed.data, off: [], on: [] };
  return withList(prefs, [...lists, list], list);
}

/** Rename list `id`; a blank name, another list's name or an unknown id changes nothing. */
export function renameList(prefs: SourcePrefs, id: string, name: string): SourcePrefs {
  const parsed = ListNameSchema.safeParse(name);
  const lists = sourceLists(prefs);
  if (!parsed.success || prefs.legacySelectedIds || !lists.some((l) => l.id === id)) return prefs;
  if (listNameTaken(prefs, parsed.data, { except: id })) return prefs;
  const renamed = lists.map((l) => (l.id === id ? { ...l, name: parsed.data } : l));
  const active = renamed.find((l) => l.id === activeListId(prefs))!;
  return withList(prefs, renamed, active);
}

/**
 * Delete list `id`. Deleting the list in use switches to the first one left. The last
 * list, an unknown id or a choice still in the first format changes nothing.
 */
export function deleteList(prefs: SourcePrefs, id: string): SourcePrefs {
  const lists = sourceLists(prefs);
  const left = lists.filter((l) => l.id !== id);
  if (prefs.legacySelectedIds || left.length === 0 || left.length === lists.length) return prefs;
  const active = left.find((l) => l.id === activeListId(prefs)) ?? left[0]!;
  return withList(prefs, left, active);
}

/**
 * Use list `id`: the feed and the picker follow its sources. An unknown id or a choice
 * still in the first format changes nothing.
 */
export function switchList(prefs: SourcePrefs, id: string): SourcePrefs {
  const lists = sourceLists(prefs);
  const list = lists.find((l) => l.id === id);
  if (!list || prefs.legacySelectedIds) return prefs;
  return withList(prefs, lists, list);
}

/**
 * Drop entries that no longer change anything: `on` sources that are now predefined and
 * `off` sources that no longer are, as after a region change. `defaults` is as in
 * `isSelected`. Gives `prefs` itself when nothing is dropped.
 */
export function pruneChoice(prefs: SourcePrefs, defaults: string[] | null): SourcePrefs {
  if (prefs.legacySelectedIds) return prefs;
  const predefined = (id: string) => defaults?.includes(id) ?? true;
  const on = prefs.on.filter((id) => !predefined(id));
  const off = prefs.off.filter(predefined);
  if (on.length === prefs.on.length && off.length === prefs.off.length) return prefs;
  return { ...prefs, off, on };
}

/**
 * True while the reader's choice equals the predefined list. Pass `defaults` (as in
 * `isSelected`) once known, so entries that no longer change anything are ignored.
 */
export function isPredefined(prefs: SourcePrefs, defaults?: string[] | null) {
  if (prefs.legacySelectedIds) return false;
  const { off, on } = defaults === undefined ? prefs : pruneChoice(prefs, defaults);
  return off.length === 0 && on.length === 0;
}

/**
 * `defaults` is the region's predefined list (see `defaultSourceIds`); null means every
 * source, as when no curated source covers the region.
 */
export function isSelected(prefs: SourcePrefs, id: string, defaults: string[] | null = null) {
  if (prefs.legacySelectedIds) return prefs.legacySelectedIds.includes(id);
  if (prefs.off.includes(id)) return false;
  if (prefs.on.includes(id)) return true;
  return defaults?.includes(id) ?? true;
}

/**
 * The sources switched on, or null for every source (no filter). `known` is every source
 * the picker lists (curated plus the reader's own), or null before GET /sources answers;
 * it stands in for "every source" once the reader has switched some off.
 */
export function selectedIds(
  prefs: SourcePrefs,
  defaults: string[] | null,
  known: string[] | null,
): string[] | null {
  if (prefs.legacySelectedIds) return prefs.legacySelectedIds;
  if (isPredefined(prefs)) return defaults;
  const base = defaults ?? known;
  if (base === null) return null;
  const off = new Set(prefs.off);
  return [...new Set([...base, ...prefs.on])].filter((id) => !off.has(id));
}

/**
 * Turn a v1 allow list into `off`/`on` against today's predefined list. Predefined
 * sources missing from the allow list become `off`; that includes curated sources added
 * before this runs, which v1 cannot tell apart from ones the reader switched off.
 */
export function fromLegacy(
  prefs: SourcePrefs,
  defaults: string[] | null,
  known: string[],
): SourcePrefs {
  const { legacySelectedIds: chosen, ...rest } = prefs;
  if (!chosen) return prefs;
  const base = defaults ?? known;
  return {
    ...rest,
    off: base.filter((id) => !chosen.includes(id)),
    on: chosen.filter((id) => !base.includes(id)),
  };
}

/** Flip one source, recording only how the choice differs from the predefined list. */
export function toggleSource(
  prefs: SourcePrefs,
  id: string,
  known: string[],
  defaults: string[] | null = null,
): SourcePrefs {
  const current = fromLegacy(prefs, defaults, known);
  const wasOn = isSelected(current, id, defaults);
  const inDefaults = defaults?.includes(id) ?? true;
  const off = current.off.filter((x) => x !== id);
  const on = current.on.filter((x) => x !== id);
  if (wasOn && inDefaults) off.push(id);
  if (!wasOn && !inDefaults) on.push(id);
  return { ...current, off, on };
}

/** Remember a source the reader added and switch it on. */
export function addCustomSource(prefs: SourcePrefs, source: Source): SourcePrefs {
  const custom = prefs.custom.some((s) => s.id === source.id)
    ? prefs.custom
    : [...prefs.custom, source];
  // Added sources are in the predefined list, so switching one on means "not off".
  const next = { ...prefs, custom, off: prefs.off.filter((id) => id !== source.id) };
  const legacy = prefs.legacySelectedIds;
  if (legacy && !legacy.includes(source.id)) next.legacySelectedIds = [...legacy, source.id];
  return next;
}

/** Forget a source the reader added. */
export function removeCustomSource(prefs: SourcePrefs, id: string): SourcePrefs {
  const without = (ids: string[]) => ids.filter((other) => other !== id);
  const next: SourcePrefs = {
    ...prefs,
    custom: prefs.custom.filter((s) => s.id !== id),
    off: without(prefs.off),
    on: without(prefs.on),
  };
  if (prefs.legacySelectedIds) next.legacySelectedIds = without(prefs.legacySelectedIds);
  return next;
}

/** Back to the predefined list; added sources are kept for later. */
export function resetToPredefined(prefs: SourcePrefs): SourcePrefs {
  const next: SourcePrefs = { ...prefs, off: [], on: [] };
  delete next.legacySelectedIds;
  return next;
}

/** Remember the reader's region; the predefined list follows it. */
export const setRegion = (prefs: SourcePrefs, region: Region): SourcePrefs => ({
  ...prefs,
  region,
});

/**
 * The feed filter for a choice, or null when nothing is selected (the API rejects an
 * empty `sourceIds`, and "no sources" should show no stories, not all of them).
 * `defaults` and `known` are as in `selectedIds`.
 */
export function feedFilterFor(
  prefs: SourcePrefs,
  defaults: string[] | null = null,
  known: string[] | null = null,
): FeedFilter | null {
  const ids = selectedIds(prefs, defaults, known);
  if (ids === null) return {};
  if (ids.length === 0) return null;
  return { sourceIds: [...ids].sort() };
}

/**
 * What the picker lists: curated sources from the API plus the reader's own, those as the API
 * knows them when it does (it says whether the plan includes them).
 */
export function pickerSources(fromApi: Source[], prefs: SourcePrefs): Source[] {
  const curated = fromApi.filter((s) => s.isCurated);
  const known = new Set(curated.map((s) => s.id));
  const byId = new Map(fromApi.map((s) => [s.id, s]));
  const own = prefs.custom.filter((s) => !known.has(s.id));
  return [...curated, ...own.map((s) => byId.get(s.id) ?? s)];
}

export interface CountryGroup {
  country: string;
  data: Source[];
}

/** Sources grouped by country (sorted by code), each group sorted by name. */
export function groupByCountry(sources: Source[]): CountryGroup[] {
  const groups = new Map<string, Source[]>();
  for (const s of sources) groups.set(s.country, [...(groups.get(s.country) ?? []), s]);
  return [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([country, data]) => ({
      country,
      data: [...data].sort((a, b) => a.name.localeCompare(b.name)),
    }));
}
