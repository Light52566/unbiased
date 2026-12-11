import type { AxisId, EventAxisSpread, EventPageRequest, FeedItem, Source } from '@unbiased/shared';

/** One article of an event, placed on one axis by its global score. */
export interface Placement {
  articleId: string;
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
