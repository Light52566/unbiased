import type { ArticleAxisScore, AxisId, RelativeScore } from '@unbiased/shared';

/** Peer sets a relative score can be measured against, in the order the toggle lists them. */
export const PEER_SETS = ['event', 'feed', 'outlet'] as const;
export type PeerSet = (typeof PEER_SETS)[number];

/** What the story screen's meters show: the global score, or the score relative to a peer set. */
export type Scale = 'global' | PeerSet;

/** One meter's figures on the chosen scale. */
export interface MeterData {
  axis: AxisId;
  /** Position on the meter, -1 to 1. */
  value: number;
  band?: { low: number; high: number };
  calibrated: boolean;
  /** Set on a relative scale: where the article sits among its peers. */
  relative?: RelativeScore;
}

const clamp = (value: number) => Math.min(1, Math.max(-1, value));

/** Scores on the reader's axes, in the order the API sends them (AXIS_IDS). */
export function selectedScores(
  scores: readonly ArticleAxisScore[],
  axes: readonly AxisId[],
): ArticleAxisScore[] {
  return scores.filter((s) => axes.includes(s.axis));
}

/** True when at least one axis has a score; false means the article is not scored yet. */
export function hasScores(scores: readonly ArticleAxisScore[]): boolean {
  return scores.some((s) => s.score !== null);
}

/** Scales worth offering: global, then each peer set that has figures on at least one axis. */
export function availableScales(scores: readonly ArticleAxisScore[]): Scale[] {
  return ['global', ...PEER_SETS.filter((set) => scores.some((s) => s.relative[set] !== null))];
}

/** Relative scales default to the event; fall back to global when the scale is not offered. */
export function defaultRelativeScale(scales: readonly Scale[]): Scale {
  return scales.find((s) => s !== 'global') ?? 'global';
}

/**
 * The meter for one axis on `scale`, or null when there is nothing to draw (no score, or no
 * peers in that set). A relative meter centres on the peer median: the marker is the article
 * minus the median, and the band moves with it.
 */
export function meterData(score: ArticleAxisScore, scale: Scale): MeterData | null {
  if (score.score === null) return null;
  const calibrated = score.calibrated === true;
  const band =
    score.low !== null && score.high !== null ? { low: score.low, high: score.high } : undefined;
  if (scale === 'global') return { axis: score.axis, value: score.score, band, calibrated };

  const relative = score.relative[scale];
  if (!relative) return null;
  const shift = (v: number) => clamp(v - relative.median);
  return {
    axis: score.axis,
    value: clamp(relative.relative),
    band: band ? { low: shift(band.low), high: shift(band.high) } : undefined,
    calibrated,
    relative,
  };
}
