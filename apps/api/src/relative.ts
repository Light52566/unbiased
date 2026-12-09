// Relative score: where an article's blended (global) score sits among a set of peer scores
// on the same axis. Computed at read time; nothing here is stored. Pure, so it can be tested
// on fixed fixtures without a database.

/**
 * Coarse position of the article among its peers, as an i18n key the app translates.
 * Bands are by percentile: <20 much_lower, <40 lower, 40 to 60 similar, >60 higher, >80 much_higher.
 */
export const PERCENTILE_LABELS = [
  'much_lower',
  'lower',
  'similar',
  'higher',
  'much_higher',
] as const;
export type PercentileLabel = (typeof PERCENTILE_LABELS)[number];

export interface RelativeScore {
  /** Article score minus the peer median, from -2 to 2. */
  relative: number;
  /** Median of the peer scores. */
  median: number;
  /** Share of peers below the article, ties counted as half, 0 to 100 (rounded). */
  percentile: number;
  label: PercentileLabel;
  /** How many peers the figures are based on, so the app can hide thin comparisons. */
  peerCount: number;
}

/** Median of `values`; undefined when empty. Even counts take the mean of the middle two. */
export function median(values: readonly number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/**
 * Mid-rank percentile of `score` among `peers`: peers strictly below count fully and peers
 * equal count half, so a score equal to every peer sits at 50. Undefined when there are no peers.
 */
export function percentileOf(score: number, peers: readonly number[]): number | undefined {
  if (peers.length === 0) return undefined;
  let below = 0;
  let equal = 0;
  for (const p of peers) {
    if (p < score) below += 1;
    else if (p === score) equal += 1;
  }
  return Math.round(((below + equal / 2) / peers.length) * 100);
}

export function percentileLabel(percentile: number): PercentileLabel {
  if (percentile < 20) return 'much_lower';
  if (percentile < 40) return 'lower';
  if (percentile <= 60) return 'similar';
  if (percentile <= 80) return 'higher';
  return 'much_higher';
}

/**
 * Relative score of `score` against `peers` (the other articles in the set, not including this
 * one). Null when there are no peers to compare with.
 */
export function relativeScore(score: number, peers: readonly number[]): RelativeScore | null {
  const med = median(peers);
  const percentile = percentileOf(score, peers);
  if (med === undefined || percentile === undefined) return null;
  return {
    relative: score - med,
    median: med,
    percentile,
    label: percentileLabel(percentile),
    peerCount: peers.length,
  };
}

/** Peer sets the API compares an article with. */
export interface PeerSets {
  /** Other articles in the same event (cluster). */
  event: readonly number[];
  /** Other articles from the reader's selected sources (the feed filter). */
  feed: readonly number[];
  /** Other articles from the same outlet over the last 90 days. */
  outlet: readonly number[];
}

export type RelativeScores = { [K in keyof PeerSets]: RelativeScore | null };

/** Relative score of `score` against each peer set. */
export function relativeScores(score: number, peers: PeerSets): RelativeScores {
  return {
    event: relativeScore(score, peers.event),
    feed: relativeScore(score, peers.feed),
    outlet: relativeScore(score, peers.outlet),
  };
}
