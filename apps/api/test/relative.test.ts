// Relative scores on fixed fixtures: medians, mid-rank percentiles and labels.
import { describe, expect, it } from 'vitest';
import {
  median,
  percentileLabel,
  percentileOf,
  relativeScore,
  relativeScores,
} from '../src/relative.js';

describe('median', () => {
  it('is undefined for no values', () => {
    expect(median([])).toBeUndefined();
  });

  it('takes the middle value of an odd count, unsorted input', () => {
    expect(median([0.4, -0.2, 0.1])).toBe(0.1);
  });

  it('averages the middle two of an even count', () => {
    expect(median([-0.5, 0.5, 0.1, -0.1])).toBe(0);
  });

  it('does not reorder its input', () => {
    const values = [0.3, -0.3, 0];
    median(values);
    expect(values).toEqual([0.3, -0.3, 0]);
  });
});

describe('percentileOf', () => {
  const peers = [-0.8, -0.4, 0, 0.4, 0.8];

  it.each([
    [-1, 0],
    [-0.4, 30], // 1 below + half of 1 tie, of 5
    [0.2, 60],
    [0.8, 90],
    [1, 100],
  ])('puts %d at the %dth percentile', (score, expected) => {
    expect(percentileOf(score, peers)).toBe(expected);
  });

  it('puts a score equal to every peer at 50', () => {
    expect(percentileOf(0.2, [0.2, 0.2, 0.2])).toBe(50);
  });

  it('is undefined for no peers', () => {
    expect(percentileOf(0.5, [])).toBeUndefined();
  });
});

describe('percentileLabel', () => {
  it.each([
    [0, 'much_lower'],
    [19, 'much_lower'],
    [20, 'lower'],
    [39, 'lower'],
    [40, 'similar'],
    [60, 'similar'],
    [61, 'higher'],
    [80, 'higher'],
    [81, 'much_higher'],
    [100, 'much_higher'],
  ] as const)('labels %d as %s', (percentile, label) => {
    expect(percentileLabel(percentile)).toBe(label);
  });
});

describe('relativeScore', () => {
  it('is null with no peers', () => {
    expect(relativeScore(0.3, [])).toBeNull();
  });

  it('compares with a single peer', () => {
    expect(relativeScore(0.3, [0.1])).toEqual({
      relative: expect.closeTo(0.2, 10),
      median: 0.1,
      percentile: 100,
      label: 'much_higher',
      peerCount: 1,
    });
    expect(relativeScore(0.1, [0.1])).toMatchObject({
      relative: 0,
      percentile: 50,
      label: 'similar',
    });
  });

  it('can be negative', () => {
    expect(relativeScore(-0.6, [-0.2, 0, 0.2])).toMatchObject({
      relative: expect.closeTo(-0.6, 10),
      median: 0,
      percentile: 0,
      label: 'much_lower',
      peerCount: 3,
    });
  });
});

// A Turkish event: coverage of a central bank rate decision, scored on government_alignment.
// Scores are blended (blend@) global scores; the article under test is from a pro-government
// outlet, the peers are the rest of the event, the reader's chosen sources and the outlet's
// own last 90 days.
describe('relativeScores on a Turkish-source fixture', () => {
  const article = {
    title: 'Merkez Bankası faizi sabit tuttu',
    language: 'tr',
    country: 'TR',
    governmentAlignment: 0.62,
  };
  const event = [
    { title: 'Faiz kararı piyasaları rahatlattı', score: 0.55 },
    { title: 'Merkez Bankası beklentilere uydu', score: 0.1 },
    { title: 'Faiz sabit, enflasyon hâlâ yüksek', score: -0.35 },
    { title: 'Muhalefet faiz kararını eleştirdi', score: -0.7 },
  ];
  // Reader follows a mix of opposition and centrist outlets.
  const feed = [-0.6, -0.4, -0.1, 0.0, 0.2, 0.62];
  // The outlet itself leans further toward the government than this article.
  const outlet = [0.5, 0.7, 0.75, 0.8, 0.85];

  const result = relativeScores(article.governmentAlignment, {
    event: event.map((a) => a.score),
    feed,
    outlet,
  });

  it('is more government-aligned than most of the event', () => {
    expect(result.event).toMatchObject({
      median: expect.closeTo(-0.125, 10),
      relative: expect.closeTo(0.745, 10),
      percentile: 100,
      label: 'much_higher',
      peerCount: 4,
    });
  });

  it('is near the top of the reader feed', () => {
    // 5 below, 1 tie, of 6: (5 + 0.5) / 6 = 91.67
    expect(result.feed).toMatchObject({
      median: expect.closeTo(-0.05, 10),
      relative: expect.closeTo(0.67, 10),
      percentile: 92,
      label: 'much_higher',
      peerCount: 6,
    });
  });

  it('is less government-aligned than the outlet usually is', () => {
    expect(result.outlet).toMatchObject({
      median: 0.75,
      relative: expect.closeTo(-0.13, 10),
      percentile: 20,
      label: 'lower',
      peerCount: 5,
    });
  });

  it('gives null for a set with no peers', () => {
    expect(relativeScores(0.62, { event: [], feed, outlet: [] })).toMatchObject({
      event: null,
      outlet: null,
      feed: { percentile: 92 },
    });
  });
});
