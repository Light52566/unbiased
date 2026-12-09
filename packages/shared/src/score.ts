import { z } from 'zod';

import { AxisIdSchema, AxisValueSchema } from './axis.ts';
import { CountryCodeSchema, LanguageTagSchema } from './common.ts';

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

/** Longest snippet `POST /score` accepts (about 3,000 words); matches the worker's limit. */
export const MAX_SNIPPET_CHARS = 20_000;

/** Body of `POST /score`: a pasted snippet to score on every axis. */
export const ScoreSnippetRequestSchema = z
  .object({
    text: z
      .string()
      .max(MAX_SNIPPET_CHARS)
      .refine((text) => text.trim().length > 0, { message: 'text is blank' }),
    /** Country whose scale anchors the score; unknown when omitted. */
    country: CountryCodeSchema.optional(),
    /** Fallback when the worker cannot detect the language confidently. */
    language: LanguageTagSchema.optional(),
  })
  .strict();
export type ScoreSnippetRequest = z.infer<typeof ScoreSnippetRequestSchema>;

/** One axis score for a snippet, with the band it plausibly falls in. */
export const SnippetAxisScoreSchema = z.object({
  axis: AxisIdSchema,
  /** Position on the axis, -1 to 1. */
  score: AxisValueSchema,
  /** Scorer confidence, 0 to 1. */
  confidence: z.number().min(0).max(1),
  /** Low end of the band; wider for low confidence and short text. */
  low: AxisValueSchema,
  /** High end of the band. */
  high: AxisValueSchema,
  evidence: z.array(EvidenceSpanSchema),
  /** Version of the scorer, e.g. "llm-rubric@1.2.0". */
  scorerVersion: z.string().min(1),
  /** False when no labelled evaluation set exists yet for this country/language. */
  calibrated: z.boolean(),
});
export type SnippetAxisScore = z.infer<typeof SnippetAxisScoreSchema>;

/** Body of a `POST /score` answer. */
export const ScoreSnippetResponseSchema = z.object({
  /** Detected language, or the request's fallback (`und` when neither is known). */
  language: LanguageTagSchema,
  /** Country used for the anchors (`ZZ` when unknown). */
  country: CountryCodeSchema,
  words: z.int().nonnegative(),
  scores: z.array(SnippetAxisScoreSchema),
});
export type ScoreSnippetResponse = z.infer<typeof ScoreSnippetResponseSchema>;

/**
 * Every `error` code `POST /score` answers with. `rate_limited` (429): wait for
 * `Retry-After`; `scorer_failed` and `scorer_timeout` (502): retrying may succeed;
 * `unavailable` (503): scoring is not configured on this server.
 */
export const SCORE_ERROR_CODES = [
  'invalid_request',
  'rate_limited',
  'scorer_failed',
  'scorer_timeout',
  'unavailable',
] as const;
export const ScoreErrorCodeSchema = z.enum(SCORE_ERROR_CODES);
export type ScoreErrorCode = z.infer<typeof ScoreErrorCodeSchema>;
