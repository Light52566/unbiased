import { SourceSchema, type FeedFilter, type Source } from '@unbiased/shared';
import { z } from 'zod';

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
   * Every saved list (format v2), kept so a write does not drop lists this version of
   * the app cannot edit yet. `off`/`on` above are the active list's and replace its
   * entry on write. Absent when the only list is `main`.
   */
  lists?: SavedList[];
  /** The id of the list `off`/`on` belong to; absent means `main`. */
  active?: string;
}

/** One saved list of changes to the predefined list (see `SourcePrefs`). */
export interface SavedList {
  id: string;
  off: string[];
  on: string[];
}

export const DEFAULT_PREFS: SourcePrefs = { off: [], on: [], custom: [] };

/**
 * Version 2 keeps a `lists` array so readers can later save several named lists; today
 * there is one, `main`, and `active` names the list in use.
 */
const StoredListSchema = z.object({
  id: z.string().min(1),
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
    if (lists.length > 1 || list.id !== MAIN_LIST) {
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
  const { off, on, custom, region, legacySelectedIds } = prefs;
  const regionField = region === undefined ? {} : { region };
  if (legacySelectedIds) {
    return JSON.stringify({ selectedIds: legacySelectedIds, custom, ...regionField });
  }
  const active = prefs.active ?? MAIN_LIST;
  const lists = prefs.lists ?? [];
  const current = { id: active, off, on };
  const saved = lists.some((l) => l.id === active)
    ? lists.map((l) => (l.id === active ? current : l))
    : [...lists, current];
  return JSON.stringify({
    version: 2,
    active,
    lists: saved,
    custom,
    ...regionField,
  });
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

/** What the picker lists: curated sources from the API plus the reader's own. */
export function pickerSources(fromApi: Source[], prefs: SourcePrefs): Source[] {
  const curated = fromApi.filter((s) => s.isCurated);
  const known = new Set(curated.map((s) => s.id));
  return [...curated, ...prefs.custom.filter((s) => !known.has(s.id))];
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
