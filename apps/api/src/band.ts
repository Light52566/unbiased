// Uncertainty band of a blended score. Mirrors `uncertainty_band` in
// services/worker/src/worker/blend.py: keep the two in step (band.test.ts checks shared values).
import { AXIS_MAX, AXIS_MIN } from '@unbiased/shared';

/** Confidence is capped below 1 so no component gets infinite weight (blend.MAX_CONFIDENCE). */
const MAX_CONFIDENCE = 0.999;

/** One-sigma interval around `score`, clipped to the axis; the whole axis at confidence 0. */
export function uncertaintyBand(score: number, confidence: number): { low: number; high: number } {
  if (confidence <= 0) return { low: AXIS_MIN, high: AXIS_MAX };
  // Confidence c is read as variance (1 - c) / c, so sigma = sqrt((1 - c) / c).
  const c = Math.min(confidence, MAX_CONFIDENCE);
  const sigma = Math.sqrt((1 - c) / c);
  return { low: Math.max(score - sigma, AXIS_MIN), high: Math.min(score + sigma, AXIS_MAX) };
}
