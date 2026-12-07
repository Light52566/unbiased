import { z } from 'zod';

import { AxisIdSchema, AxisValueSchema } from './axis.ts';

/** A quoted passage that supports a score, located by character offsets in the scored text. */
export const EvidenceSpanSchema = z
  .object({
    /** Inclusive start offset. */
    start: z.int().nonnegative(),
    /** Exclusive end offset. */
    end: z.int().positive(),
    quote: z.string().min(1),
  })
  .refine((span) => span.end > span.start, {
    message: 'end must be greater than start',
    path: ['end'],
  });
export type EvidenceSpan = z.infer<typeof EvidenceSpanSchema>;

/** One scorer's score for one article on one axis. Scores are versioned and never overwritten. */
export const ScoreSchema = z.object({
  articleId: z.uuid(),
  axis: AxisIdSchema,
  /** Position on the axis, -1 to 1. */
  value: AxisValueSchema,
  /** Scorer confidence, 0 to 1. */
  confidence: z.number().min(0).max(1),
  evidence: z.array(EvidenceSpanSchema),
  /** Version of the scorer that produced this score, e.g. "llm-rubric@1.2.0". */
  scorerVersion: z.string().min(1),
  /** False when no labelled evaluation set exists yet for this country/language. */
  calibrated: z.boolean(),
});
export type Score = z.infer<typeof ScoreSchema>;
