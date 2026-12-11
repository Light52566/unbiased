import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  AXIS_IDS,
  BLINDSPOT_MIN_SCORED,
  coverageSpread,
  fifth,
  type AxisId,
  type FeedAxisScore,
} from './index.ts';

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
  const cases: [value: number, bin: number][] = [
    [-1, 0],
    [-0.6000001, 0],
    [-0.6, 1],
    [-0.2, 2],
    [0, 2],
    // (0.2 + 1) / 0.4 rounds to 2.999…, so this edge is compared directly.
    [0.2, 3],
    [0.6, 4],
    [1, 4],
  ];
  for (const [value, bin] of cases) {
    test(`puts ${value} in fifth ${bin}`, () => {
      assert.equal(fifth(value), bin);
    });
  }
});

describe('coverageSpread', () => {
  test('has one entry per axis in AXIS_IDS order', () => {
    assert.deepEqual(
      coverageSpread([]).map((s) => s.axis),
      [...AXIS_IDS],
    );
  });

  test('gives the share in each fifth of the scored articles only', () => {
    const spread = economicSpread(-0.9, -0.5, 0, 0.1, 0.4, null);
    assert.equal(spread.scoredCount, 5);
    assert.deepEqual(spread.shares, [0.2, 0.2, 0.4, 0.2, 0]);
    assert.equal(spread.blindspot, null);
  });

  test('has no blindspot and zero shares when nothing is scored', () => {
    const spread = economicSpread(null, null);
    assert.deepEqual(spread, {
      axis: 'economic',
      scoredCount: 0,
      shares: [0, 0, 0, 0, 0],
      blindspot: null,
    });
  });

  test('flags the side with under 10% of coverage', () => {
    // 1 of 11 on the right (9%): a blindspot.
    const right = economicSpread(...Array<number>(10).fill(-0.7), 0.7);
    assert.equal(right.blindspot, 'positive');
    const left = economicSpread(-0.3, ...Array<number>(10).fill(0.3));
    assert.equal(left.blindspot, 'negative');
  });

  test('does not flag a side with exactly 10%', () => {
    assert.equal(economicSpread(...Array<number>(9).fill(-0.7), 0.7).blindspot, null);
  });

  test('counts the centre fifth on neither side', () => {
    // 1 left, 1 right, 8 centre: each side has 10%.
    assert.equal(economicSpread(-0.7, 0.7, ...Array<number>(8).fill(0)).blindspot, null);
    assert.equal(economicSpread(0, 0.1, -0.1, 0, 0).blindspot, 'both');
  });

  test('has no blindspot below BLINDSPOT_MIN_SCORED scored articles', () => {
    assert.equal(BLINDSPOT_MIN_SCORED, 5);
    // One or two articles always leave a side empty; that alone is not a blindspot.
    assert.equal(economicSpread(-0.7).blindspot, null);
    assert.equal(economicSpread(-0.7, -0.7).blindspot, null);
    // Just below the minimum: 4 scored (unscored ones do not count).
    const below = economicSpread(-0.7, -0.7, -0.7, -0.7, null, null);
    assert.equal(below.scoredCount, 4);
    assert.deepEqual(below.shares, [1, 0, 0, 0, 0]);
    assert.equal(below.blindspot, null);
    assert.equal(economicSpread(0, 0, 0, 0).blindspot, null);
  });

  test('flags a blindspot at exactly BLINDSPOT_MIN_SCORED scored articles', () => {
    assert.equal(economicSpread(-0.7, -0.7, -0.7, -0.7, -0.7, null).blindspot, 'positive');
    assert.equal(economicSpread(0, 0, 0, 0, 0).blindspot, 'both');
  });
});
