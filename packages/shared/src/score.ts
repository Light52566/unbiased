import { z } from 'zod';

import { AxisIdSchema, AxisValueSchema } from './axis.ts';
import { CountryCodeSchema, LanguageTagSchema } from './common.ts';

/**
 * A quoted passage that supports a score, located by offsets in the scored text.
 *
 * Offsets are UTF-16 code units, the unit JavaScript strings index by, so
 * `text.slice(start, end) === quote`. The worker converts its Python code-point offsets
 * once, in its `POST /score` response (#375).
 */
export const EvidenceSpanSchema = z
  .object({
    /** Inclusive start offset, in UTF-16 code units. */
    start: z.int().nonnegative(),
    /** Exclusive end offset, in UTF-16 code units. */
    end: z.int().positive(),
    quote: z.string().min(1),
  })
  .refine((span) => span.end > span.start, {
    message: 'end must be greater than start',
    path: ['end'],
  });
export type EvidenceSpan = z.infer<typeof EvidenceSpanSchema>;

/**
 * What an article's blended score on an axis rests on besides the source prior (#694):
 * `llm` when an LLM scored it, `classifier` when only a trained model did (for example
 * while the LLM budget is spent), `prior` when neither did.
 */
export const ScoreBasisSchema = z.enum(['llm', 'classifier', 'prior']);
export type ScoreBasis = z.infer<typeof ScoreBasisSchema>;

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
 * `unavailable` (503): scoring is not configured on this server;
 * `llm_budget_exhausted` (503): today's LLM budget is spent, scoring resumes the next UTC day;
 * `scorer_busy` (503): the LLM's rate limit is reached, retrying in a minute may succeed;
 * `account_required` (401): sign in first; `plan_limit_reached` (403): the text has more words
 * than the reader's plan has left this month (see GET /me/usage).
 */
export const SCORE_ERROR_CODES = [
  'invalid_request',
  'rate_limited',
  'scorer_failed',
  'scorer_timeout',
  'unavailable',
  'llm_budget_exhausted',
  'scorer_busy',
  'account_required',
  'plan_limit_reached',
] as const;
export const ScoreErrorCodeSchema = z.enum(SCORE_ERROR_CODES);
export type ScoreErrorCode = z.infer<typeof ScoreErrorCodeSchema>;

/**
 * Where an article sits among its peers, as i18n keys for percentile bands
 * (<20 much_lower, <40 lower, 40 to 60 similar, >60 higher, >80 much_higher).
 */
export const PERCENTILE_LABELS = [
  'much_lower',
  'lower',
  'similar',
  'higher',
  'much_higher',
] as const;
export const PercentileLabelSchema = z.enum(PERCENTILE_LABELS);
export type PercentileLabel = z.infer<typeof PercentileLabelSchema>;

/** An article's score relative to one set of peer articles (same axis, same scorer version). */
export const RelativeScoreSchema = z.object({
  /** Article score minus the peer median, -2 to 2. */
  relative: z.number().min(-2).max(2),
  /** Median of the peer scores. */
  median: AxisValueSchema,
  /** Share of peers below the article, ties counted as half, 0 to 100. */
  percentile: z.int().min(0).max(100),
  label: PercentileLabelSchema,
  /** How many peers the figures are based on. */
  peerCount: z.int().positive(),
});
export type RelativeScore = z.infer<typeof RelativeScoreSchema>;

/**
 * One model's latest score for an article on one axis (#696): an LLM rubric scorer
 * (Claude, Gemini) or a trained classifier (e.g. BERTurk), shown next to the blend.
 */
export const ModelScoreSchema = z.object({
  kind: z.enum(['llm', 'classifier']),
  /** Scorer version, e.g. "llm-rubric@1.3.0+…" or "clf-berturk@1.0.0+…". */
  scorerVersion: z.string().min(1),
  score: AxisValueSchema,
  confidence: z.number().min(0).max(1),
});
export type ModelScore = z.infer<typeof ModelScoreSchema>;

/**
 * One axis of an article's global (blended) score. Score fields are null when the article has
 * no blend score on this axis; each relative value is null when its peer set is empty.
 */
export const ArticleAxisScoreSchema = z.object({
  axis: AxisIdSchema,
  score: AxisValueSchema.nullable(),
  confidence: z.number().min(0).max(1).nullable(),
  /** Uncertainty band: one sigma around the score, clipped to the axis. */
  low: AxisValueSchema.nullable(),
  high: AxisValueSchema.nullable(),
  /** Blend version, e.g. "blend@1.0.0+3f2a9c1b7d4e"; peers are compared on the same one. */
  scorerVersion: z.string().min(1).nullable(),
  calibrated: z.boolean().nullable(),
  /**
   * What the blend rests on besides the source prior: `llm`, or `classifier` while no LLM
   * has scored it (#694). Null for blends from before it was recorded or no blend; absent
   * from older API versions.
   */
  basis: ScoreBasisSchema.nullable().optional(),
  /**
   * Spread of the LLM judges' scores behind the blend (max minus min, 0 to 2); null with one
   * judge or no blend. Above a threshold it has already widened the band (#30).
   */
  disagreement: z.number().min(0).max(2).nullable(),
  /**
   * Quotes supporting the blend: the union of its scorers' spans, ordered by start; empty when
   * there are none. Exception to the UTF-16 unit: these stored offsets are still Python code
   * points (#425), so show `quote` rather than slicing the article text.
   */
  evidence: z.array(EvidenceSpanSchema),
  /**
   * Each model's latest score on this axis, LLMs first; the blend uses the LLMs when there
   * are any. Absent from older API versions.
   */
  models: z.array(ModelScoreSchema).optional(),
  relative: z.object({
    /** Other articles in the same event. */
    event: RelativeScoreSchema.nullable(),
    /** Other articles matching the reader's feed filter; null when no filter was given. */
    feed: RelativeScoreSchema.nullable(),
    /** Other articles from the same source in the 90 days up to this one. */
    outlet: RelativeScoreSchema.nullable(),
  }),
});
export type ArticleAxisScore = z.infer<typeof ArticleAxisScoreSchema>;

/**
 * One axis of a feed item: the global (blended) score, without relative values, evidence or
 * judge disagreement.
 */
export const FeedAxisScoreSchema = ArticleAxisScoreSchema.omit({
  relative: true,
  evidence: true,
  models: true,
  disagreement: true,
});
export type FeedAxisScore = z.infer<typeof FeedAxisScoreSchema>;
