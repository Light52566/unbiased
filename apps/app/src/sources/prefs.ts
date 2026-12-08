import { SourceSchema, type FeedFilter, type Source } from '@unbiased/shared';
import { z } from 'zod';

import { RegionSchema, type Region } from './region';

/**
 * The reader's source choice.
 * - `selectedIds: null` is the predefined list: the default sources for the region.
 * - An array is an explicit choice; the feed asks for those sources only.
 * - `custom` holds sources the reader added by URL. They stay on the device until
 *   accounts exist, because GET /sources lists everyone's additions.
 */
export interface SourcePrefs {
  selectedIds: string[] | null;
  custom: Source[];
  /** The region the reader confirmed; absent until then (the device locale suggests one). */
  region?: Region;
}

export const DEFAULT_PREFS: SourcePrefs = { selectedIds: null, custom: [] };

const StoredPrefsSchema = z.object({
  selectedIds: z.array(z.uuid()).nullable(),
  custom: z.array(SourceSchema),
  region: RegionSchema.optional(),
});

/** Stored text back into prefs. Missing or damaged data gives the predefined list. */
export function parsePrefs(text: string | null): SourcePrefs {
  if (!text) return DEFAULT_PREFS;
  try {
    const parsed = StoredPrefsSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : DEFAULT_PREFS;
  } catch {
    return DEFAULT_PREFS;
  }
}

/**
 * `defaults` is the region's predefined list (see `defaultSourceIds`); null means every
 * source, as when no curated source covers the region.
 */
export const isSelected = (prefs: SourcePrefs, id: string, defaults: string[] | null = null) =>
  (prefs.selectedIds ?? defaults)?.includes(id) ?? true;

/**
 * Flip one source. Leaving the predefined list starts from its sources (or every source
 * on screen, `visibleIds`, when it covers everything), so the rest stay as they were.
 */
export function toggleSource(
  prefs: SourcePrefs,
  id: string,
  visibleIds: string[],
  defaults: string[] | null = null,
): SourcePrefs {
  const current = prefs.selectedIds ?? defaults ?? visibleIds;
  const selectedIds = current.includes(id) ? current.filter((x) => x !== id) : [...current, id];
  return { ...prefs, selectedIds };
}

/** Remember a source the reader added and switch it on. */
export function addCustomSource(prefs: SourcePrefs, source: Source): SourcePrefs {
  const custom = prefs.custom.some((s) => s.id === source.id)
    ? prefs.custom
    : [...prefs.custom, source];
  const selectedIds =
    prefs.selectedIds === null || prefs.selectedIds.includes(source.id)
      ? prefs.selectedIds
      : [...prefs.selectedIds, source.id];
  return { ...prefs, selectedIds, custom };
}

/** Back to the predefined list; added sources are kept for later. */
export const resetToPredefined = (prefs: SourcePrefs): SourcePrefs => ({
  ...prefs,
  selectedIds: null,
});

/** Remember the reader's region; the predefined list follows it. */
export const setRegion = (prefs: SourcePrefs, region: Region): SourcePrefs => ({
  ...prefs,
  region,
});

/**
 * The feed filter for a choice, or null when nothing is selected (the API rejects an
 * empty `sourceIds`, and "no sources" should show no stories, not all of them).
 * `defaults` stands in for the predefined list, as in `isSelected`.
 */
export function feedFilterFor(
  prefs: SourcePrefs,
  defaults: string[] | null = null,
): FeedFilter | null {
  const ids = prefs.selectedIds ?? defaults;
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
