// Feed ranker: re-orders a newest-first page so its spread on each bias axis approaches a
// target, while no article moves more than `maxShift` places from its newest-first rank.
import { AXIS_IDS, AXIS_MAX, AXIS_MIN, type AxisId } from '@unbiased/shared';

/**
 * Target spread on one axis: relative weights over equal-width bins from -1 to 1.
 * `[1, 1, 1]` asks for as many left, centre and right articles; `[1, 2, 1]` for twice as
 * many centre ones. Weights are normalised, so only their ratios matter.
 */
export type AxisTarget = readonly number[];

/** Target spread per axis; axes left out do not count toward balance. */
export type BalanceTarget = Partial<Record<AxisId, AxisTarget>>;

/** Equal thirds on every axis. */
export const DEFAULT_BALANCE_TARGET: BalanceTarget = Object.fromEntries(
  AXIS_IDS.map((axis) => [axis, [1, 1, 1]]),
);

/** Default recency bound: an article moves at most this many places from its newest-first rank. */
export const DEFAULT_MAX_SHIFT = 5;

/** What the ranker reads from an article: its score per axis, null when unscored. */
export interface Rankable {
  scores: readonly { axis: AxisId; score: number | null }[];
}

export interface RankOptions {
  target?: BalanceTarget;
  /** Most places an article may move up or down from its newest-first rank; 0 keeps the order. */
  maxShift?: number;
}

interface NormalisedAxis {
  axis: AxisId;
  weights: number[];
}

function normaliseTarget(target: BalanceTarget): NormalisedAxis[] {
  const axes: NormalisedAxis[] = [];
  for (const axis of AXIS_IDS) {
    const raw = target[axis];
    if (!raw) continue;
    if (raw.length === 0 || raw.some((w) => !Number.isFinite(w) || w < 0)) {
      throw new RangeError(`Balance target for ${axis} needs non-negative finite weights`);
    }
    const total = raw.reduce((sum, w) => sum + w, 0);
    if (total <= 0) throw new RangeError(`Balance target for ${axis} has no positive weight`);
    axes.push({ axis, weights: raw.map((w) => w / total) });
  }
  return axes;
}

/** Bin of `score` among `bins` equal-width bins over [-1, 1]; 1 falls in the last bin. */
export function binOf(score: number, bins: number): number {
  const position = (score - AXIS_MIN) / (AXIS_MAX - AXIS_MIN);
  return Math.min(bins - 1, Math.max(0, Math.floor(position * bins)));
}

/** Bin per target axis for one article; -1 where the article has no score on the axis. */
function articleBins(item: Rankable, axes: readonly NormalisedAxis[]): number[] {
  return axes.map(({ axis, weights }) => {
    const score = item.scores.find((s) => s.axis === axis)?.score;
    return score === null || score === undefined ? -1 : binOf(score, weights.length);
  });
}

/**
 * How far the counts are from the target: total-variation distance (0 to 1) per axis,
 * averaged over the axes that have at least one scored article. 0 when none do.
 */
function distance(counts: readonly number[][], axes: readonly NormalisedAxis[]): number {
  let sum = 0;
  let scoredAxes = 0;
  axes.forEach(({ weights }, a) => {
    const row = counts[a]!;
    const total = row.reduce((s, c) => s + c, 0);
    if (total === 0) return;
    scoredAxes += 1;
    let tv = 0;
    weights.forEach((w, b) => {
      tv += Math.abs(row[b]! / total - w);
    });
    sum += tv / 2;
  });
  return scoredAxes === 0 ? 0 : sum / scoredAxes;
}

const emptyCounts = (axes: readonly NormalisedAxis[]) => axes.map((a) => a.weights.map(() => 0));

function addBins(counts: number[][], bins: readonly number[], delta: 1 | -1) {
  bins.forEach((bin, a) => {
    if (bin >= 0) counts[a]![bin]! += delta;
  });
}

/**
 * How far `items` are from `target` (0 = exactly on target, 1 = as far as possible),
 * averaged over target axes with at least one scored article.
 */
export function balanceDistance(
  items: readonly Rankable[],
  target: BalanceTarget = DEFAULT_BALANCE_TARGET,
): number {
  const axes = normaliseTarget(target);
  const counts = emptyCounts(axes);
  for (const item of items) addBins(counts, articleBins(item, axes), 1);
  return distance(counts, axes);
}

/**
 * Re-ranks `items`, given newest first, so every prefix of the result is as close to the
 * target spread as the recency bound allows. Greedy: each place takes, from the articles
 * within `maxShift` places of it, the one that brings the feed so far closest to the target;
 * ties go to the newer one. An article whose deadline (its rank + maxShift) has come is placed
 * first, so none moves more than `maxShift` places in either direction. Returns a new array.
 */
export function rankForBalance<T extends Rankable>(
  items: readonly T[],
  { target = DEFAULT_BALANCE_TARGET, maxShift = DEFAULT_MAX_SHIFT }: RankOptions = {},
): T[] {
  if (!Number.isInteger(maxShift) || maxShift < 0) {
    throw new RangeError('maxShift must be a non-negative integer');
  }
  const axes = normaliseTarget(target);
  if (axes.length === 0 || maxShift === 0) return [...items];
  const bins = items.map((item) => articleBins(item, axes));
  const counts = emptyCounts(axes);
  // Original ranks not yet placed, in ascending order.
  const remaining = items.map((_, i) => i);
  const ranked: T[] = [];
  for (let place = 0; place < items.length; place++) {
    const oldest = remaining[0]!;
    let pick = 0;
    if (oldest + maxShift > place) {
      let best = Infinity;
      for (let r = 0; r < remaining.length && remaining[r]! <= place + maxShift; r++) {
        const candidate = bins[remaining[r]!]!;
        addBins(counts, candidate, 1);
        const d = distance(counts, axes);
        addBins(counts, candidate, -1);
        if (d < best) {
          best = d;
          pick = r;
        }
      }
    }
    const [index] = remaining.splice(pick, 1);
    addBins(counts, bins[index!]!, 1);
    ranked.push(items[index!]!);
  }
  return ranked;
}
