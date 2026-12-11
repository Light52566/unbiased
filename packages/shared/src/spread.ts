// Coverage spread of an event. GET /events/{id} (apps/api) and the app's demo mode both
// use this one implementation, so the demo cannot drift from the API.
import { AXIS_IDS } from './axis.ts';
import {
  BLINDSPOT_MIN_SCORED,
  BLINDSPOT_SHARE,
  SPREAD_BINS,
  type EventAxisSpread,
} from './event.ts';
import type { FeedItem } from './feed.ts';

/**
 * Inner edges of the fifths of [-1, 1]. Compared directly rather than computed with
 * `(v + 1) / 0.4`, which puts 0.2 in the centre fifth through rounding.
 */
const EDGES = [-0.6, -0.2, 0.2, 0.6] as const;

/** Fifth of the axis that `value` falls in: 0 for [-1, -0.6) up to 4 for [0.6, 1]. */
export function fifth(value: number): number {
  return EDGES.filter((edge) => value >= edge).length;
}

/**
 * Per-axis coverage spread of an event's articles: the share of scored articles in each
 * fifth, and the side (two outer fifths) holding under BLINDSPOT_SHARE of them, if any.
 * An axis with fewer than BLINDSPOT_MIN_SCORED scored articles has no blindspot.
 */
export function coverageSpread(articles: readonly Pick<FeedItem, 'scores'>[]): EventAxisSpread[] {
  return AXIS_IDS.map((axis) => {
    const counts: number[] = Array.from({ length: SPREAD_BINS }, () => 0);
    for (const article of articles) {
      const score = article.scores.find((s) => s.axis === axis)?.score;
      if (score !== null && score !== undefined) counts[fifth(score)]! += 1;
    }
    const scoredCount = counts.reduce((sum, n) => sum + n, 0);
    const shares = counts.map((n) => (scoredCount > 0 ? n / scoredCount : 0));
    const negative = shares[0]! + shares[1]!;
    const positive = shares[3]! + shares[4]!;
    const enough = scoredCount >= BLINDSPOT_MIN_SCORED;
    const thinNegative = enough && negative < BLINDSPOT_SHARE;
    const thinPositive = enough && positive < BLINDSPOT_SHARE;
    const blindspot =
      thinNegative && thinPositive
        ? 'both'
        : thinNegative
          ? 'negative'
          : thinPositive
            ? 'positive'
            : null;
    return { axis, scoredCount, shares, blindspot };
  });
}
