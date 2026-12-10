import type { AxisId, FeedAxisScore } from '@unbiased/shared';

import { uncertaintyBand } from './band.js';

/** One blend row of `article_scores`, as read for the global score. */
export interface BlendRow {
  axis_id: AxisId;
  scorer_version: string;
  value: number;
  confidence: number;
  calibrated: boolean;
}

/** The global score on `axis` from its blend row, or nulls when the axis has none. */
export function globalScore(axis: AxisId, blend: BlendRow | undefined): FeedAxisScore {
  if (!blend) {
    return {
      axis,
      score: null,
      confidence: null,
      low: null,
      high: null,
      scorerVersion: null,
      calibrated: null,
    };
  }
  const { low, high } = uncertaintyBand(blend.value, blend.confidence);
  return {
    axis,
    score: blend.value,
    confidence: blend.confidence,
    low,
    high,
    scorerVersion: blend.scorer_version,
    calibrated: blend.calibrated,
  };
}
