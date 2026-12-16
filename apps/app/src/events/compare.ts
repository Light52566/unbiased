import type { AxisId, EventAxisSpread, EventPageRequest, FeedItem, Source } from '@unbiased/shared';

/** One article of an event, placed on one axis by its global score. */
export interface Placement {
  articleId: string;
  sourceId: string;
  sourceName: string;
  language: string;
  country: string;
  /** Global score, -1 to 1. */
  value: number;
  calibrated: boolean;
}

/**
 * Where each member article sits on `axis`, from the negative pole to the positive one,
 * and how many articles have no score there yet.
 */
export function placementsOn(
  articles: readonly FeedItem[],
  axis: AxisId,
): { placed: Placement[]; unscored: number } {
  const placed: Placement[] = [];
  let unscored = 0;
  for (const article of articles) {
    const score = article.scores.find((s) => s.axis === axis);
    if (!score || score.score === null) {
      unscored += 1;
      continue;
    }
    placed.push({
      articleId: article.id,
      sourceId: article.source.id,
      sourceName: article.source.name,
      language: article.language,
      country: article.country,
      value: score.score,
      calibrated: score.calibrated === true,
    });
  }
  placed.sort((a, b) => a.value - b.value || a.sourceName.localeCompare(b.sourceName));
  return { placed, unscored };
}

/**
 * Which outlet colour each outlet of an event gets: an index into the theme's `outlets`
 * palette, keyed by source id. Outlets are numbered in the order their first article comes,
 * so an outlet has the same colour on every axis, and loading more articles only adds
 * outlets without recolouring the ones already shown. With more outlets than colours the
 * palette repeats; the highlight and the row order still tell those outlets apart.
 */
export function outletColorIndex(
  articles: readonly Pick<FeedItem, 'source'>[],
  paletteSize: number,
): Map<string, number> {
  const index = new Map<string, number>();
  for (const { source } of articles) {
    if (!index.has(source.id)) index.set(source.id, index.size % paletteSize);
  }
  return index;
}

/** Where one dot is drawn: `x` is its centre in pixels from the track's left edge. */
export interface DotSlot {
  x: number;
  /** Lane, 0 on the track, then 1, 2… stacked below it. */
  lane: number;
}

/**
 * Lays dots for `values` (-1 to 1, any order) on a track `width` pixels wide so that no two
 * dots in the same lane are closer than `size` pixels centre to centre: a dot that would
 * overlap goes to the first lane below with room. Returns one slot per value, in input order.
 */
export function layoutDots(values: readonly number[], width: number, size: number): DotSlot[] {
  const toX = (v: number) => ((Math.min(1, Math.max(-1, v)) + 1) / 2) * width;
  const order = values.map((v, i) => ({ x: toX(v), i })).sort((a, b) => a.x - b.x || a.i - b.i);
  // Right-most centre taken in each lane so far.
  const lastX: number[] = [];
  const slots: DotSlot[] = new Array<DotSlot>(values.length);
  for (const { x, i } of order) {
    let lane = lastX.findIndex((last) => x - last >= size);
    if (lane === -1) lane = lastX.length;
    lastX[lane] = x;
    slots[i] = { x, lane };
  }
  return slots;
}

/** The distinct countries and languages an event's articles come from, sorted. */
export function eventCoverage(articles: readonly Pick<FeedItem, 'country' | 'language'>[]) {
  const sorted = (values: string[]) => [...new Set(values)].sort();
  return {
    countries: sorted(articles.map((a) => a.country)),
    languages: sorted(articles.map((a) => a.language)),
  };
}

/** Spreads on the reader's axes that have a blindspot, in the order the API sends them. */
export function blindspotsOn(
  spread: readonly EventAxisSpread[],
  axes: readonly AxisId[],
): EventAxisSpread[] {
  return spread.filter((s) => s.blindspot !== null && axes.includes(s.axis));
}

/**
 * Which events the Events tab lists: those with an article for the countries and languages
 * of the reader's sources. No constraint when the reader has not narrowed their sources
 * (`sourceIds` undefined) or none of them are known yet.
 */
export function eventScope(
  sources: readonly Source[],
  sourceIds: readonly string[] | undefined,
): Pick<EventPageRequest, 'countries' | 'languages'> {
  if (!sourceIds) return {};
  const picked = sources.filter((s) => sourceIds.includes(s.id));
  if (picked.length === 0) return {};
  const { countries, languages } = eventCoverage(picked);
  return { countries, languages };
}
