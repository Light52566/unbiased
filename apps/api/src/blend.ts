import type { AxisId, FeedAxisScore, ScoreBasis } from '@unbiased/shared';
import type { PendingQuery, Row } from 'postgres';

import { uncertaintyBand } from './band.js';
import type { Queryable } from './db.js';

/**
 * The latest blend row per (article, axis) among the `article_scores` rows matching `where`:
 * newest created_at (blend versions carry a hash and do not sort), version as tie-break.
 * The one definition GET /feed, GET /articles/{id} and the axis-range filter share; the
 * partial index `article_scores_latest_blend_idx` serves it. Selects every column.
 */
export function latestBlends(sql: Queryable, where: PendingQuery<Row[]>) {
  return sql`
    select distinct on (article_id, axis_id) *
    from article_scores
    where scorer_version like 'blend@%' and ${where}
    order by article_id, axis_id, created_at desc, scorer_version desc
  `;
}

/** One blend row of `article_scores`, as read for the global score. */
export interface BlendRow {
  axis_id: AxisId;
  scorer_version: string;
  value: number;
  confidence: number;
  calibrated: boolean;
  /** What the blend rests on besides the prior; null on blends from before #694. */
  basis: ScoreBasis | null;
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
      basis: null,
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
    basis: blend.basis,
  };
}
