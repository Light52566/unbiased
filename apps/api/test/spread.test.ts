import { AXIS_IDS, BLINDSPOT_MIN_SCORED, type AxisId, type FeedAxisScore } from '@unbiased/shared';
import { describe, expect, it } from 'vitest';

import { coverageSpread, fifth } from '../src/spread.js';

const score = (axis: AxisId, value: number | null): FeedAxisScore => ({
  axis,
  score: value,
  confidence: value === null ? null : 0.8,
  low: null,
  high: null,
  scorerVersion: value === null ? null : 'blend@test',
  calibrated: value === null ? null : false,
});

/** Articles scored only on `economic`, null on every other axis. */
const economic = (...values: (number | null)[]) =>
  values.map((value) => ({
    scores: AXIS_IDS.map((axis) => score(axis, axis === 'economic' ? value : null)),
  }));

const economicSpread = (...values: (number | null)[]) =>
  coverageSpread(economic(...values)).find((s) => s.axis === 'economic')!;

describe('fifth', () => {
  it.each([
    [-1, 0],
    [-0.6000001, 0],
    [-0.6, 1],
    [-0.2, 2],
    [0, 2],
    // (0.2 + 1) / 0.4 rounds to 2.999…, so this edge is compared directly.
    [0.2, 3],
    [0.6, 4],
    [1, 4],
  ])('puts %d in fifth %d', (value, bin) => {
    expect(fifth(value)).toBe(bin);
  });
});

describe('coverageSpread', () => {
  it('has one entry per axis in AXIS_IDS order', () => {
    expect(coverageSpread([]).map((s) => s.axis)).toEqual([...AXIS_IDS]);
  });

  it('gives the share in each fifth of the scored articles only', () => {
    const spread = economicSpread(-0.9, -0.5, 0, 0.1, 0.4, null);
    expect(spread.scoredCount).toBe(5);
    expect(spread.shares).toEqual([0.2, 0.2, 0.4, 0.2, 0]);
    expect(spread.blindspot).toBeNull();
  });

  it('has no blindspot and zero shares when nothing is scored', () => {
    const spread = economicSpread(null, null);
    expect(spread).toEqual({
      axis: 'economic',
      scoredCount: 0,
      shares: [0, 0, 0, 0, 0],
      blindspot: null,
    });
  });

  it('flags the side with under 10% of coverage', () => {
    // 1 of 11 on the right (9%): a blindspot.
    const right = economicSpread(...Array<number>(10).fill(-0.7), 0.7);
    expect(right.blindspot).toBe('positive');
    const left = economicSpread(-0.3, ...Array<number>(10).fill(0.3));
    expect(left.blindspot).toBe('negative');
  });

  it('does not flag a side with exactly 10%', () => {
    expect(economicSpread(...Array<number>(9).fill(-0.7), 0.7).blindspot).toBeNull();
  });

  it('counts the centre fifth on neither side', () => {
    // 1 left, 1 right, 8 centre: each side has 10%.
    expect(economicSpread(-0.7, 0.7, ...Array<number>(8).fill(0)).blindspot).toBeNull();
    expect(economicSpread(0, 0.1, -0.1, 0, 0).blindspot).toBe('both');
  });

  it('has no blindspot below BLINDSPOT_MIN_SCORED scored articles', () => {
    expect(BLINDSPOT_MIN_SCORED).toBe(5);
    // One or two articles always leave a side empty; that alone is not a blindspot.
    expect(economicSpread(-0.7).blindspot).toBeNull();
    expect(economicSpread(-0.7, -0.7).blindspot).toBeNull();
    // Just below the minimum: 4 scored (unscored ones do not count).
    const below = economicSpread(-0.7, -0.7, -0.7, -0.7, null, null);
    expect(below.scoredCount).toBe(4);
    expect(below.shares).toEqual([1, 0, 0, 0, 0]);
    expect(below.blindspot).toBeNull();
    expect(economicSpread(0, 0, 0, 0).blindspot).toBeNull();
  });

  it('flags a blindspot at exactly BLINDSPOT_MIN_SCORED scored articles', () => {
    expect(economicSpread(-0.7, -0.7, -0.7, -0.7, -0.7, null).blindspot).toBe('positive');
    expect(economicSpread(0, 0, 0, 0, 0).blindspot).toBe('both');
  });
});
