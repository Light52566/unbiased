import { z } from 'zod';

/**
 * Types of the admin dashboard API (GET /admin/stats, POST /admin/llm-control). These
 * routes need `Authorization: Bearer <ADMIN_TOKEN>` and are not part of the public API.
 */

/** Window of the stats, ending today (UTC): today, the last 7, 30 or 365 days, or all. */
export const STATS_PERIODS = ['day', 'week', 'month', 'year', 'all'] as const;
export const StatsPeriodSchema = z.enum(STATS_PERIODS);
export type StatsPeriod = z.infer<typeof StatsPeriodSchema>;

/**
 * What the LLM scorers are doing now: `off` (switched off on the dashboard),
 * `no_key` (no API key configured), `budget_reached` (today's budget is spent),
 * `active` (a call in the last 15 minutes) or `idle`.
 */
export const LlmStateSchema = z.enum(['off', 'no_key', 'budget_reached', 'active', 'idle']);
export type LlmState = z.infer<typeof LlmStateSchema>;

/** What pauses as the day's LLM spend grows, least essential first (#315). */
export const SPEND_TIERS = ['custom_sources', 'snippets', 'curated'] as const;
export const SpendTierSchema = z.enum(SPEND_TIERS);
export type SpendTier = z.infer<typeof SpendTierSchema>;

/**
 * The spend tiers (#315), as shares of the budget in force: an alert at `alertShare`,
 * custom sources pause at `customSourcesShare`, snippets at `snippetsShare` and curated
 * feeds at the whole budget. Measured on today's whole budget; with LLM_BUDGET_SLOTS the
 * worker may pause a tier earlier in the day, while only part of the budget is open.
 */
export const LlmSpendTiersSchema = z.object({
  alertShare: z.number(),
  customSourcesShare: z.number(),
  snippetsShare: z.number(),
  /** Today's spend reached `alertShare` of the budget. */
  alert: z.boolean(),
  /** What is paused by today's spend, in `SPEND_TIERS` order. Empty without a budget. */
  paused: z.array(SpendTierSchema),
});
export type LlmSpendTiers = z.infer<typeof LlmSpendTiersSchema>;

export const LlmStatusSchema = z.object({
  enabled: z.boolean(),
  state: LlmStateSchema,
  /** The budget in force: the dashboard's when set, else LLM_DAILY_BUDGET_USD; null = no cap. */
  dailyBudgetUsd: z.number().nullable(),
  /** Where `dailyBudgetUsd` comes from. */
  budgetSource: z.enum(['dashboard', 'env', 'none']),
  /** LLM_DAILY_BUDGET_USD, the fallback when the dashboard sets no budget. */
  envBudgetUsd: z.number().nullable(),
  /** Share of the budget Gemini may use (GEMINI_BUDGET_SHARE). */
  geminiBudgetShare: z.number(),
  tiers: LlmSpendTiersSchema,
  todaySpentUsd: z.number(),
  lastCallAt: z.string().nullable(),
  /** Whether each provider's key is configured. The keys themselves never leave the server. */
  providers: z.object({ anthropic: z.boolean(), gemini: z.boolean() }),
});
export type LlmStatus = z.infer<typeof LlmStatusSchema>;

export const ModelUsageSchema = z.object({
  model: z.string(),
  calls: z.number().int(),
  inputTokens: z.number().int(),
  outputTokens: z.number().int(),
  costUsd: z.number(),
});
export type ModelUsage = z.infer<typeof ModelUsageSchema>;

/** One model's cost (USD) in every window of `STATS_PERIODS`, whatever period was asked. */
export const ModelCostsSchema = z.object({
  model: z.string(),
  costUsd: z.object({
    day: z.number(),
    week: z.number(),
    month: z.number(),
    year: z.number(),
    all: z.number(),
  }),
});
export type ModelCosts = z.infer<typeof ModelCostsSchema>;

/** What an LLM call scored: a pasted snippet (POST /score) or a fetched story. */
export const LLM_PURPOSES = ['snippet', 'story'] as const;
export const LlmPurposeSchema = z.enum(LLM_PURPOSES);
export type LlmPurpose = z.infer<typeof LlmPurposeSchema>;

export const PurposeUsageSchema = ModelUsageSchema.omit({ model: true }).extend({
  purpose: LlmPurposeSchema,
});
export type PurposeUsage = z.infer<typeof PurposeUsageSchema>;

export const StatsPointSchema = z.object({
  /** First day of the bucket (YYYY-MM-DD). */
  start: z.string(),
  costUsd: z.number(),
  inputTokens: z.number().int(),
  outputTokens: z.number().int(),
  articlesScored: z.number().int(),
  activeUsers: z.number().int(),
  /** Feed fetches that succeeded (`ok` or `not_modified`), see `FETCH_OUTCOME_GROUPS`. */
  fetchesOk: z.number().int(),
  /** Feed fetches that failed (any error status). */
  fetchesFailed: z.number().int(),
  /** Feed fetches skipped because of robots.txt. */
  fetchesSkipped: z.number().int(),
});
export type StatsPoint = z.infer<typeof StatsPointSchema>;

/**
 * How the worker's fetch statuses (`worker.fetch.FetchStatus`, counted in `fetch_outcomes`)
 * are grouped on the dashboard. Any status not listed here counts as failed.
 */
export const FETCH_OUTCOME_GROUPS = {
  ok: ['ok', 'not_modified'],
  skipped: ['blocked_by_robots', 'robots_unavailable'],
} as const;

export const MAX_FAILING_SOURCES = 10;

/** A source with failed fetches in the window (`failingSources` of GET /admin/stats). */
export const FailingSourceSchema = z.object({
  id: z.string(),
  name: z.string(),
  country: z.string(),
  /** Failed fetches in the window. */
  failed: z.number().int(),
  /** All its fetches in the window, skipped ones included. */
  fetches: z.number().int(),
  /** Its latest fetch status and error, from `source_fetch_state`. */
  lastStatus: z.string().nullable(),
  lastError: z.string().nullable(),
});
export type FailingSource = z.infer<typeof FailingSourceSchema>;

export const AdminStatsSchema = z.object({
  period: StatsPeriodSchema,
  /** First day counted (UTC), or null for all time. */
  from: z.string().nullable(),
  /** Today (UTC), the last day counted. */
  to: z.string(),
  /** Bucket size of `series`. */
  bucket: z.enum(['day', 'month']),
  llm: LlmStatusSchema,
  totals: z.object({
    /** From the budget ledger, so it includes days before token tracking started. */
    costUsd: z.number(),
    calls: z.number().int(),
    inputTokens: z.number().int(),
    outputTokens: z.number().int(),
    articlesFetched: z.number().int(),
    /** Articles that got a blended score in the window. */
    articlesScored: z.number().int(),
    /** Articles that got a Claude or Gemini score in the window. */
    articlesLlmScored: z.number().int(),
    /** Distinct app installs that loaded the feed in the window. */
    activeUsers: z.number().int(),
  }),
  models: z.array(ModelUsageSchema),
  /**
   * Usage per purpose in the window, one entry for each of `LLM_PURPOSES`. Calls from before
   * the split was tracked are in `totals` only, so the two can sum to less than the total.
   */
  purposes: z.array(PurposeUsageSchema),
  /** Cost per model for every period, most expensive (all time) first. */
  modelCosts: z.array(ModelCostsSchema),
  series: z.array(StatsPointSchema),
  /** Up to `MAX_FAILING_SOURCES` sources with the most failed fetches in the window. */
  failingSources: z.array(FailingSourceSchema),
});
export type AdminStats = z.infer<typeof AdminStatsSchema>;

/**
 * Body of POST /admin/llm-control. Omitted fields keep their value; a null budget goes
 * back to LLM_DAILY_BUDGET_USD.
 */
export const LlmControlUpdateSchema = z
  .object({
    enabled: z.boolean().optional(),
    dailyBudgetUsd: z.number().min(0).max(1000).nullable().optional(),
  })
  .strict();
export type LlmControlUpdate = z.infer<typeof LlmControlUpdateSchema>;

/** Header carrying the app's anonymous install id, for the active-user count. */
export const CLIENT_ID_HEADER = 'x-unbiased-client';

/**
 * An app install id, as the app makes them (`randomId` in apps/app): a random v4 UUID, 36
 * characters, either case. Anything else (other UUID versions, braces, padding) is refused.
 */
export const INSTALL_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const InstallIdSchema = z.string().length(36).regex(INSTALL_ID_PATTERN);

/** One source on the dashboard's source list (GET /admin/sources). */
export const AdminSourceSchema = z.object({
  id: z.string(),
  name: z.string(),
  url: z.string(),
  country: z.string(),
  language: z.string(),
  hasFeed: z.boolean(),
  /** The admin's switch. Off stops fetching and keeps the source's old articles. */
  active: z.boolean(),
  /** Readers added it and none has it any more: not fetched, whatever the switch says. */
  orphaned: z.boolean().default(false),
  isCurated: z.boolean(),
  /** On the free list: readers on a plan without every outlet still get it. */
  inFreePlan: z.boolean(),
  /** Articles fetched in the last 7 days. */
  articlesLast7Days: z.number().int(),
  lastFetchedAt: z.string().nullable(),
});
export type AdminSource = z.infer<typeof AdminSourceSchema>;

export const AdminSourceListSchema = z.object({ sources: z.array(AdminSourceSchema) });
export type AdminSourceList = z.infer<typeof AdminSourceListSchema>;

/** Body of POST /admin/sources/active: switch these sources on or off. */
export const SourceActiveUpdateSchema = z
  .object({ ids: z.array(z.uuid()).min(1).max(1000), active: z.boolean() })
  .strict();
export type SourceActiveUpdate = z.infer<typeof SourceActiveUpdateSchema>;
