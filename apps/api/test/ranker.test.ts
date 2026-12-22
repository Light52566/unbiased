// Feed ranker: balance moves toward the target while recency stays within the bound.
import * as fc from 'fast-check';
import { AXIS_IDS, type AxisId } from '@unbiased/shared';
import { describe, expect, it } from 'vitest';

import {
  balanceDistance,
  binOf,
  DEFAULT_MAX_SHIFT,
  rankForBalance,
  type BalanceTarget,
} from '../src/ranker.js';

interface Item {
  id: number;
  /** Hours since publication; the input is newest first, so ages ascend. */
  ageHours: number;
  scores: { axis: AxisId; score: number | null }[];
}

const item = (id: number, scores: Partial<Record<AxisId, number>>): Item => ({
  id,
  ageHours: id,
  scores: AXIS_IDS.map((axis) => ({ axis, score: scores[axis] ?? null })),
});

/** Newest-first page where the newest stories crowd one side: 3 right, 1 left, 1 centre, repeat. */
const skewed: Item[] = Array.from({ length: 40 }, (_, i) => {
  const pattern = [0.7, 0.6, 0.8, -0.7, 0.05];
  return item(i, { economic: pattern[i % pattern.length]!, government_alignment: 0.5 });
});

const ids = (items: readonly Item[]) => items.map((it) => it.id);
const meanAge = (items: readonly Item[]) =>
  items.reduce((sum, it) => sum + it.ageHours, 0) / items.length;
/** Largest number of places any item moved from its newest-first rank. */
const maxDisplacement = (ranked: readonly Item[]) =>
  Math.max(0, ...ranked.map((it, place) => Math.abs(it.id - place)));

describe('binOf', () => {
  it.each([
    [-1, 0],
    [-0.34, 0],
    [0, 1],
    [0.33, 1],
    [0.34, 2],
    [1, 2],
  ])('puts %d in bin %d of 3', (score, bin) => {
    expect(binOf(score, 3)).toBe(bin);
  });
});

describe('balanceDistance', () => {
  const economic: BalanceTarget = { economic: [1, 1, 1] };

  it('is 0 when the spread matches the target', () => {
    expect(
      balanceDistance(
        [item(0, { economic: -0.9 }), item(1, { economic: 0 }), item(2, { economic: 0.9 })],
        economic,
      ),
    ).toBeCloseTo(0);
  });

  it('is 2/3 when every article sits in one third', () => {
    expect(
      balanceDistance([item(0, { economic: 0.9 }), item(1, { economic: 0.8 })], economic),
    ).toBeCloseTo(2 / 3);
  });

  it('ignores unscored axes and is 0 with nothing scored', () => {
    expect(balanceDistance([item(0, {})])).toBe(0);
  });

  it('rejects a target with no positive weight', () => {
    expect(() => balanceDistance([], { economic: [0, 0] })).toThrow(RangeError);
  });
});

describe('rankForBalance', () => {
  const target: BalanceTarget = { economic: [1, 1, 1] };

  it('improves balance on every page prefix without breaking the recency bound', () => {
    const ranked = rankForBalance(skewed, { target, maxShift: DEFAULT_MAX_SHIFT });
    for (const size of [5, 10, 20]) {
      const before = balanceDistance(skewed.slice(0, size), target);
      const after = balanceDistance(ranked.slice(0, size), target);
      expect(after).toBeLessThan(before);
    }
    // Recency threshold: nothing moves more than maxShift places, and the first page is at
    // most a couple of hours older on average than the newest-first page.
    expect(maxDisplacement(ranked)).toBeLessThanOrEqual(DEFAULT_MAX_SHIFT);
    expect(meanAge(ranked.slice(0, 10)) - meanAge(skewed.slice(0, 10))).toBeLessThanOrEqual(2);
  });

  it('balances the default target across axes', () => {
    const before = balanceDistance(skewed.slice(0, 10));
    const after = balanceDistance(rankForBalance(skewed).slice(0, 10));
    expect(after).toBeLessThan(before);
  });

  it('follows a non-uniform target', () => {
    const centreHeavy: BalanceTarget = { economic: [1, 2, 1] };
    const ranked = rankForBalance(skewed, { target: centreHeavy, maxShift: 10 });
    const centre = ranked.slice(0, 8).filter((it) => binOf(it.scores[0]!.score!, 3) === 1);
    expect(centre.length).toBeGreaterThan(
      skewed.slice(0, 8).filter((it) => binOf(it.scores[0]!.score!, 3) === 1).length,
    );
  });

  it('keeps the newest-first order when maxShift is 0 or the target is empty', () => {
    expect(ids(rankForBalance(skewed, { target, maxShift: 0 }))).toEqual(ids(skewed));
    expect(ids(rankForBalance(skewed, { target: {} }))).toEqual(ids(skewed));
  });

  it('keeps the order when articles are unscored, so ties go to the newer one', () => {
    const unscored = Array.from({ length: 8 }, (_, i) => item(i, {}));
    expect(ids(rankForBalance(unscored, { target }))).toEqual(ids(unscored));
  });

  it('leaves an already balanced feed alone', () => {
    const balanced = Array.from({ length: 9 }, (_, i) =>
      item(i, { economic: [-0.8, 0, 0.8][i % 3]! }),
    );
    expect(ids(rankForBalance(balanced, { target }))).toEqual(ids(balanced));
  });

  it('rejects a negative or fractional maxShift', () => {
    expect(() => rankForBalance(skewed, { maxShift: -1 })).toThrow(RangeError);
    expect(() => rankForBalance(skewed, { maxShift: 1.5 })).toThrow(RangeError);
  });

  const score = fc.option(fc.double({ min: -1, max: 1, noNaN: true }), { nil: undefined });
  const feedArb = fc
    .array(fc.record({ economic: score, social: score, government_alignment: score }), {
      maxLength: 60,
    })
    .map((rows) =>
      rows.map((row, i) =>
        item(
          i,
          Object.fromEntries(Object.entries(row).filter(([, v]) => v !== undefined)) as Partial<
            Record<AxisId, number>
          >,
        ),
      ),
    );

  it('is a permutation that never moves an item more than maxShift places', () => {
    fc.assert(
      fc.property(feedArb, fc.integer({ min: 0, max: 12 }), (feed, maxShift) => {
        const ranked = rankForBalance(feed, { maxShift });
        expect([...ids(ranked)].sort((a, b) => a - b)).toEqual(ids(feed));
        expect(maxDisplacement(ranked)).toBeLessThanOrEqual(maxShift);
      }),
    );
  });
});
