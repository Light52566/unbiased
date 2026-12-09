import { describe, expect, it } from 'vitest';
import { uncertaintyBand } from '../src/band.js';

// Expected values are the output of worker.blend.uncertainty_band for the same inputs.
const PYTHON: [score: number, confidence: number, low: number, high: number][] = [
  [0.2, 0.8, -0.29999999999999993, 0.7],
  [0.9, 0.5, -0.09999999999999998, 1.0],
  [0.2, 0.0, -1.0, 1.0],
  [-0.4, 0.3, -1.0, 1.0],
  [0.0, 1.0, -0.03163859985841665, 0.03163859985841665],
  [-0.95, 0.9, -1.0, -0.6166666666666667],
];

describe('uncertaintyBand', () => {
  it.each(PYTHON)('matches Python for score %s, confidence %s', (score, confidence, low, high) => {
    const band = uncertaintyBand(score, confidence);
    expect(band.low).toBeCloseTo(low, 12);
    expect(band.high).toBeCloseTo(high, 12);
  });
});
