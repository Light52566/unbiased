import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  char,
  check,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  real,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  vector,
} from 'drizzle-orm/pg-core';
import type {
  AxisId,
  EvidenceSpan,
  LlmPurpose,
  LocalizedText,
  PlanGrantor,
  PlanId,
  ScoreBasis,
} from '@unbiased/shared';

/** Dimension of article embeddings (BGE-M3 dense vectors). */
export const EMBEDDING_DIMENSIONS = 1024;

/** Shape of one entry in sources.prior_ratings (validated by PriorRatingSchema). */
export interface SourcePriorRating {
  rater: string;
  label: string;
  axis?: AxisId;
  url: string;
  retrieved: string;
}

/** Shape of one entry in source_fetch_state.skipped_sitemaps. */
export interface SkippedSitemap {
  url: string;
  reason: string;
}

const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();

/** A news outlet (or one language edition of it). */
export const sources = pgTable(
  'sources',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    url: text('url').notNull(),
    /** ISO 3166-1 alpha-2, upper case. */
    country: char('country', { length: 2 }).notNull(),
    /** BCP 47 language tag of the main publishing language. */
    language: text('language').notNull(),
    ownership: text('ownership'),
    /** RSS or Atom feed URL, when the outlet has one. */
    feedUrl: text('feed_url'),
    /** How often the worker polls feed_url, 15 to 60 minutes. */
    fetchIntervalMinutes: integer('fetch_interval_minutes').notNull().default(30),
    /** newspaper, broadcaster, news_agency, … (see SOURCE_KINDS in source-list.ts). */
    kind: text('kind'),
    /** Third-party ratings from the curated lists, each with its rater and URL. */
    priorRatings: jsonb('prior_ratings').$type<SourcePriorRating[]>().notNull().default([]),
    isCurated: boolean('is_curated').notNull().default(false),
    /** Keep only the feed's title and summary, never the article's full text. */
    summaryOnly: boolean('summary_only').notNull().default(false),
    /**
     * Set when feed_url is a plain sitemap (no RSS, no news sitemap): only URLs containing
     * this path, e.g. "/haber/", are articles. Null for feeds and news sitemaps.
     */
    articlePath: text('article_path'),
    /** Fetched by the worker. Switched on the admin dashboard; off keeps old articles. */
    active: boolean('active').notNull().default(true),
    /**
     * True once no reader has this reader-added source any more (`user_sources`); the worker
     * then skips it unless it is curated or free. Apart from `active`, which is the admin's.
     */
    orphaned: boolean('orphaned').notNull().default(false),
    /**
     * Free readers get this outlet (`plans.all_sources` = false). Null until chosen: the seed
     * then takes `free_plan` from the curated list; a choice on the admin dashboard stays.
     */
    inFreePlan: boolean('in_free_plan'),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('sources_url_key').on(t.url),
    // NULLs stay distinct, so any number of sources may have no feed.
    uniqueIndex('sources_feed_url_key').on(t.feedUrl),
    index('sources_country_language_idx').on(t.country, t.language),
    check('sources_country_check', sql`${t.country} ~ '^[A-Z]{2}$'`),
    check('sources_fetch_interval_minutes_check', sql`${t.fetchIntervalMinutes} BETWEEN 15 AND 60`),
  ],
);

/** Feed fetch state of one source, kept between worker runs (worker.fetch.FetchState). */
export const sourceFetchState = pgTable(
  'source_fetch_state',
  {
    sourceId: uuid('source_id')
      .primaryKey()
      .references(() => sources.id, { onDelete: 'cascade' }),
    etag: text('etag'),
    lastModified: text('last_modified'),
    lastFetchedAt: timestamp('last_fetched_at', { withTimezone: true }),
    nextFetchAt: timestamp('next_fetch_at', { withTimezone: true }),
    /** ok, not_modified, http_error, timeout, … (worker.fetch.FetchStatus). */
    lastStatus: text('last_status'),
    lastHttpStatus: integer('last_http_status'),
    lastError: text('last_error'),
    consecutiveFailures: integer('consecutive_failures').notNull().default(0),
    /**
     * Child sitemaps of an index skipped by the last fetch that read the index, with why.
     * Empty once a fetch reads every child (worker.fetch.SkippedSitemap).
     */
    skippedSitemaps: jsonb('skipped_sitemaps').$type<SkippedSitemap[]>().notNull().default([]),
  },
  (t) => [index('source_fetch_state_next_fetch_idx').on(t.nextFetchAt)],
);

/**
 * Feed fetches per UTC day, source and outcome, for the admin dashboard's daily success
 * rate. Counted by the worker with every source_fetch_state save; kept 90 days.
 */
export const fetchOutcomes = pgTable(
  'fetch_outcomes',
  {
    day: date('day').notNull(),
    sourceId: uuid('source_id')
      .notNull()
      .references(() => sources.id, { onDelete: 'cascade' }),
    /** ok, not_modified, http_error, timeout, … (worker.fetch.FetchStatus). */
    status: text('status').notNull(),
    count: integer('count').notNull().default(0),
  },
  (t) => [primaryKey({ name: 'fetch_outcomes_pkey', columns: [t.day, t.sourceId, t.status] })],
);

/** Feed entries as fetched, before extraction. One row per source and feed guid. */
export const rawItems = pgTable(
  'raw_items',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    sourceId: uuid('source_id')
      .notNull()
      .references(() => sources.id, { onDelete: 'cascade' }),
    /** Feed-provided id, or the link when the feed has none. */
    guid: text('guid').notNull(),
    url: text('url').notNull(),
    title: text('title').notNull(),
    summary: text('summary'),
    /** BCP 47 tag from the feed, or the source's language. */
    language: text('language').notNull(),
    /** ISO 3166-1 alpha-2, upper case. */
    country: char('country', { length: 2 }).notNull(),
    publishedAt: timestamp('published_at', { withTimezone: true }).notNull(),
    fetchedAt: timestamp('fetched_at', { withTimezone: true }).notNull().defaultNow(),
    /** When the extract step turned this item into an article (or matched a duplicate). */
    extractedAt: timestamp('extracted_at', { withTimezone: true }),
    /** Extract attempts that failed transiently (timeout, 5xx, 429) and will be retried. */
    extractAttempts: integer('extract_attempts').notNull().default(0),
    /** Earliest time the next extract attempt may run; null when it may run now. */
    nextExtractAt: timestamp('next_extract_at', { withTimezone: true }),
    /** The feed's categories for this item; the worker's off-topic filter reads them. */
    categories: text('categories')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
  },
  (t) => [
    uniqueIndex('raw_items_source_guid_key').on(t.sourceId, t.guid),
    index('raw_items_published_idx').on(t.publishedAt),
    index('raw_items_pending_idx')
      .on(t.fetchedAt)
      .where(sql`${t.extractedAt} IS NULL`),
    check('raw_items_country_check', sql`${t.country} ~ '^[A-Z]{2}$'`),
  ],
);

export const articles = pgTable(
  'articles',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    sourceId: uuid('source_id')
      .notNull()
      .references(() => sources.id, { onDelete: 'cascade' }),
    url: text('url').notNull(),
    title: text('title').notNull(),
    summary: text('summary'),
    /** Extracted full text; null for summary-only sources or when extraction failed. */
    text: text('text'),
    /**
     * sha256 of the normalised body text (worker.extract.content_hash); duplicates share it.
     * Without text it is worker.extract.summary_hash (source + title + summary), so it only
     * dedupes within one source. See docs/decisions/0001-article-dedupe.md.
     */
    contentHash: text('content_hash'),
    /** Language the article is written in (may differ from its source's main language). */
    language: text('language').notNull(),
    /** ISO 3166-1 alpha-2 country the article is published for. */
    country: char('country', { length: 2 }).notNull(),
    publishedAt: timestamp('published_at', { withTimezone: true }).notNull(),
    fetchedAt: timestamp('fetched_at', { withTimezone: true }).notNull().defaultNow(),
    /** Multilingual embedding; null until the worker has embedded the article. */
    embedding: vector('embedding', { dimensions: EMBEDDING_DIMENSIONS }),
    /** Model (and revision) that produced `embedding`, e.g. BAAI/bge-m3@<revision>. */
    embeddingModel: text('embedding_model'),
    /** Failed embed attempts (bad vector or embedder error) since the last success. */
    embedAttempts: integer('embed_attempts').notNull().default(0),
    /** When the worker gave up embedding this article; such articles are no longer pending. */
    embedFailedAt: timestamp('embed_failed_at', { withTimezone: true }),
    /**
     * Topic (worker UNSCORED_TOPICS, e.g. `sports`) whose stories are stored but never scored,
     * so they use no LLM budget; null = scored as usual (#846).
     */
    unscoredTopic: text('unscored_topic'),
    /**
     * Articles of custom (reader-added) sources only: the UTC day the article took one of
     * its source's daily scoring places (worker CUSTOM_SOURCE_DAILY_ARTICLES, #314). Null
     * until then; an article over the cap stays null and waits for a later day.
     */
    scoreDay: date('score_day'),
  },
  (t) => [
    uniqueIndex('articles_url_key').on(t.url),
    index('articles_source_score_day_idx')
      .on(t.sourceId, t.scoreDay)
      .where(sql`${t.scoreDay} IS NOT NULL`),
    uniqueIndex('articles_content_hash_key').on(t.contentHash),
    index('articles_source_published_idx').on(t.sourceId, t.publishedAt),
    index('articles_published_idx').on(t.publishedAt),
    index('articles_embedding_hnsw_idx').using('hnsw', t.embedding.op('vector_cosine_ops')),
    check('articles_country_check', sql`${t.country} ~ '^[A-Z]{2}$'`),
  ],
);

/** The bias axes readers can pick. Rows are seeded; ids match `AXIS_IDS` in @unbiased/shared. */
export const biasAxes = pgTable('bias_axes', {
  id: text('id').$type<AxisId>().primaryKey(),
  name: jsonb('name').$type<LocalizedText>().notNull(),
  description: jsonb('description').$type<LocalizedText>().notNull(),
  negativePole: jsonb('negative_pole').$type<LocalizedText>().notNull(),
  positivePole: jsonb('positive_pole').$type<LocalizedText>().notNull(),
});

/**
 * One scorer's score for one article on one axis.
 * `scorer_version` is part of the primary key, so a new scorer version adds rows
 * instead of overwriting old scores.
 */
export const articleScores = pgTable(
  'article_scores',
  {
    articleId: uuid('article_id')
      .notNull()
      .references(() => articles.id, { onDelete: 'cascade' }),
    axisId: text('axis_id')
      .$type<AxisId>()
      .notNull()
      .references(() => biasAxes.id),
    scorerVersion: text('scorer_version').notNull(),
    /** Position on the axis, -1 to 1. */
    value: real('value').notNull(),
    /** Scorer confidence, 0 to 1. */
    confidence: real('confidence').notNull(),
    evidence: jsonb('evidence').$type<EvidenceSpan[]>().notNull().default([]),
    /** False when no labelled evaluation set exists yet for this country/language. */
    calibrated: boolean('calibrated').notNull().default(false),
    /**
     * Blended rows of two or more LLM judges only: the spread (max - min) of their scores.
     * Above the blend threshold it has already lowered `confidence` (#30). Null otherwise.
     */
    disagreement: real('disagreement'),
    /**
     * Blended rows only: what the blend rests on besides the source prior (#694). `llm`
     * when an LLM scored the axis, else `classifier` (a trained model stood in, e.g. when
     * the LLM budget ran out), else `prior`. Null on component rows and older blends.
     */
    basis: text('basis').$type<ScoreBasis>(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({
      name: 'article_scores_pkey',
      columns: [t.articleId, t.axisId, t.scorerVersion],
    }),
    index('article_scores_axis_version_idx').on(t.axisId, t.scorerVersion),
    /**
     * Latest blend per (article, axis) in one index probe: the read behind feed scores,
     * article detail and axis-range filters (latestBlends in apps/api/src/blend.ts).
     * NULLS FIRST is what `order by … desc` means, so the index provides that order.
     */
    index('article_scores_latest_blend_idx')
      .on(
        t.articleId,
        t.axisId,
        t.createdAt.desc().nullsFirst(),
        t.scorerVersion.desc().nullsFirst(),
      )
      .where(sql`${t.scorerVersion} like 'blend@%'`),
    check('article_scores_value_check', sql`${t.value} BETWEEN -1 AND 1`),
    check('article_scores_confidence_check', sql`${t.confidence} BETWEEN 0 AND 1`),
  ],
);

/**
 * Failed scoring attempts per article, axis and blended `scorer_version` (#374). The
 * worker's score step skips the pair until `next_attempt_at` (doubling per failure) and
 * gives up once `attempts` reaches SCORE_MAX_ATTEMPTS. A new scorer version is a new
 * blend version, so it starts with no attempts.
 */
export const articleScoreAttempts = pgTable(
  'article_score_attempts',
  {
    articleId: uuid('article_id')
      .notNull()
      .references(() => articles.id, { onDelete: 'cascade' }),
    axisId: text('axis_id')
      .$type<AxisId>()
      .notNull()
      .references(() => biasAxes.id),
    scorerVersion: text('scorer_version').notNull(),
    attempts: integer('attempts').notNull().default(0),
    lastAttemptAt: timestamp('last_attempt_at', { withTimezone: true }).notNull(),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    primaryKey({
      name: 'article_score_attempts_pkey',
      columns: [t.articleId, t.axisId, t.scorerVersion],
    }),
  ],
);

/** A group of articles (in any language) covering the same real-world event. */
export const events = pgTable(
  'events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    title: text('title'),
    /** Publication time of the earliest and latest member article. */
    firstSeenAt: timestamp('first_seen_at', { withTimezone: true }).notNull(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull(),
    /** Mean of the member articles' embeddings; the worker's cluster step compares new
     * articles against it. Null for events not built by the cluster step. */
    centroid: vector('centroid', { dimensions: EMBEDDING_DIMENSIONS }),
    /** Embedding model of `centroid`; only articles embedded by the same model join. */
    embeddingModel: text('embedding_model'),
    /** Member articles, kept up to date by the cluster step. */
    articleCount: integer('article_count').notNull().default(0),
    createdAt: createdAt(),
  },
  (t) => [index('events_last_seen_idx').on(t.lastSeenAt)],
);

export const eventArticles = pgTable(
  'event_articles',
  {
    eventId: uuid('event_id')
      .notNull()
      .references(() => events.id, { onDelete: 'cascade' }),
    articleId: uuid('article_id')
      .notNull()
      .references(() => articles.id, { onDelete: 'cascade' }),
    /** Similarity to the event when the article was attached, if known. */
    similarity: real('similarity'),
    addedAt: timestamp('added_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'event_articles_pkey', columns: [t.eventId, t.articleId] }),
    /** An article belongs to at most one event. */
    uniqueIndex('event_articles_article_idx').on(t.articleId),
  ],
);

/**
 * Where events deleted by the worker's nightly merge went, so links to them keep working.
 * Chains are collapsed when written: `to_event_id` is always the final, surviving event,
 * so one lookup resolves any absorbed id. The row goes when the surviving event does.
 */
export const eventRedirects = pgTable(
  'event_redirects',
  {
    /** The absorbed (deleted) event; no foreign key, since that row is gone. */
    fromEventId: uuid('from_event_id').primaryKey(),
    toEventId: uuid('to_event_id')
      .notNull()
      .references(() => events.id, { onDelete: 'cascade' }),
    mergedAt: timestamp('merged_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('event_redirects_to_idx').on(t.toEventId),
    check('event_redirects_not_self_check', sql`${t.fromEventId} <> ${t.toEventId}`),
  ],
);

/**
 * Topics readers can filter on. The id is a language-neutral slug (TopicIdSchema in
 * @unbiased/shared); `name` holds the label per UI locale. See docs/decisions/0002-topics.md.
 */
export const topics = pgTable(
  'topics',
  {
    id: text('id').primaryKey(),
    name: jsonb('name').$type<LocalizedText>().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    check('topics_id_check', sql`${t.id} ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND length(${t.id}) <= 64`),
  ],
);

/**
 * Topics of an article, in any language. An article may have several topics. Rows written
 * by an assigner record its version in `assigned_by`, e.g. `topic-embed@1.0.0`.
 */
export const articleTopics = pgTable(
  'article_topics',
  {
    articleId: uuid('article_id')
      .notNull()
      .references(() => articles.id, { onDelete: 'cascade' }),
    topicId: text('topic_id')
      .notNull()
      .references(() => topics.id, { onDelete: 'cascade' }),
    /** Assigner and version that tagged the article, e.g. `topic-embed@1.0.0`. */
    assignedBy: text('assigned_by').notNull(),
    /** Assigner confidence, 0 to 1, when it has one. */
    confidence: real('confidence'),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ name: 'article_topics_pkey', columns: [t.articleId, t.topicId] }),
    /** The topic filter: `exists (… where article_id = a.id and topic_id = any(…))`. */
    index('article_topics_topic_article_idx').on(t.topicId, t.articleId),
    check(
      'article_topics_confidence_check',
      sql`${t.confidence} IS NULL OR ${t.confidence} BETWEEN 0 AND 1`,
    ),
  ],
);

/** Text pasted by a reader for scoring (POST /score). */
export const snippets = pgTable('snippets', {
  id: uuid('id').primaryKey().defaultRandom(),
  text: text('text').notNull(),
  /** Detected BCP 47 language tag. */
  language: text('language').notNull(),
  createdAt: createdAt(),
});

/** Logged cost of LLM scorer calls per UTC day, checked against LLM_DAILY_BUDGET_USD. */
export const llmSpend = pgTable(
  'llm_spend',
  {
    day: date('day').primaryKey(),
    usd: numeric('usd', { precision: 12, scale: 6 }).notNull().default('0'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check('llm_spend_usd_check', sql`${t.usd} >= 0`)],
);

/**
 * Tokens and cost of LLM calls per UTC day and model, for the admin dashboard. Written next
 * to llm_spend by the worker; llm_spend stays the budget's source of truth.
 */
export const llmUsage = pgTable(
  'llm_usage',
  {
    day: date('day').notNull(),
    model: text('model').notNull(),
    calls: integer('calls').notNull().default(0),
    inputTokens: bigint('input_tokens', { mode: 'number' }).notNull().default(0),
    outputTokens: bigint('output_tokens', { mode: 'number' }).notNull().default(0),
    usd: numeric('usd', { precision: 12, scale: 6 }).notNull().default('0'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ name: 'llm_usage_pkey', columns: [t.day, t.model] })],
);

/**
 * Tokens and cost of LLM calls per UTC day and what they scored: `snippet` (text a reader
 * pasted, POST /score) or `story` (fetched articles). Written in the same transaction as
 * llm_usage. Days from before this table have no rows, so their cost is known only in total.
 */
export const llmPurposeUsage = pgTable(
  'llm_purpose_usage',
  {
    day: date('day').notNull(),
    purpose: text('purpose').$type<LlmPurpose>().notNull(),
    calls: integer('calls').notNull().default(0),
    inputTokens: bigint('input_tokens', { mode: 'number' }).notNull().default(0),
    outputTokens: bigint('output_tokens', { mode: 'number' }).notNull().default(0),
    usd: numeric('usd', { precision: 12, scale: 6 }).notNull().default('0'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'llm_purpose_usage_pkey', columns: [t.day, t.purpose] }),
    // Matches LLM_PURPOSES in @unbiased/shared.
    check('llm_purpose_usage_purpose_check', sql`${t.purpose} IN ('snippet', 'story')`),
  ],
);

/**
 * Tokens and cost of LLM calls per UTC day and custom (reader-added) source (#314). An
 * article is scored once and the score is shared by every reader following the source, so
 * this is what each custom source costs. Written in the same transaction as llm_usage.
 */
export const customSourceUsage = pgTable(
  'custom_source_usage',
  {
    day: date('day').notNull(),
    sourceId: uuid('source_id')
      .notNull()
      .references(() => sources.id, { onDelete: 'cascade' }),
    calls: integer('calls').notNull().default(0),
    inputTokens: bigint('input_tokens', { mode: 'number' }).notNull().default(0),
    outputTokens: bigint('output_tokens', { mode: 'number' }).notNull().default(0),
    usd: numeric('usd', { precision: 12, scale: 6 }).notNull().default('0'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ name: 'custom_source_usage_pkey', columns: [t.day, t.sourceId] })],
);

/**
 * Batch API submissions of custom-source articles (#888). A row is written before the
 * provider is called (`provider_id` null, status `submitting`), so a restart never loses
 * a batch; `ended` once its results are stored and its spend recorded (once per batch).
 */
export const llmBatches = pgTable('llm_batches', {
  id: uuid('id').primaryKey().defaultRandom(),
  providerId: text('provider_id'),
  model: text('model').notNull(),
  status: text('status').notNull().default('submitting'),
  submittedAt: timestamp('submitted_at', { withTimezone: true }).notNull().defaultNow(),
  endedAt: timestamp('ended_at', { withTimezone: true }),
});

/**
 * One (article, axis) request of a batch. `answered` rows hold the model's raw answer,
 * read by the score step through `cache_key`; `failed` rows (errored, expired) leave the
 * pair pending again. At most one live (not failed) row per article, axis and scorer version,
 * so no article is submitted twice.
 */
export const llmBatchItems = pgTable(
  'llm_batch_items',
  {
    batchId: uuid('batch_id')
      .notNull()
      .references(() => llmBatches.id, { onDelete: 'cascade' }),
    customId: text('custom_id').notNull(),
    articleId: uuid('article_id')
      .notNull()
      .references(() => articles.id, { onDelete: 'cascade' }),
    axisId: text('axis_id').notNull(),
    scorerVersion: text('scorer_version').notNull(),
    sourceId: uuid('source_id'),
    cacheKey: text('cache_key').notNull(),
    state: text('state').notNull().default('submitted'),
    answer: text('answer'),
  },
  (t) => [
    primaryKey({ name: 'llm_batch_items_pkey', columns: [t.batchId, t.customId] }),
    uniqueIndex('llm_batch_items_live_key')
      .on(t.articleId, t.axisId, t.scorerVersion)
      .where(sql`${t.state} <> 'failed'`),
    index('llm_batch_items_cache_key_idx').on(t.cacheKey),
  ],
);

/**
 * Runtime switches for LLM scoring, edited from the admin dashboard and read by the worker
 * before every paid call, so a change applies without a restart. One row (id = 1); no row
 * means LLM scoring is on with LLM_DAILY_BUDGET_USD as the budget.
 */
export const llmControl = pgTable(
  'llm_control',
  {
    id: integer('id').primaryKey().default(1),
    /** Off = no paid LLM call; articles wait, as when the budget is spent. */
    enabled: boolean('enabled').notNull().default(true),
    /** Daily budget in USD overriding LLM_DAILY_BUDGET_USD; null = use the env value. */
    dailyBudgetUsd: numeric('daily_budget_usd', { precision: 12, scale: 6 }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('llm_control_single_row', sql`${t.id} = 1`),
    check('llm_control_budget_check', sql`${t.dailyBudgetUsd} IS NULL OR ${t.dailyBudgetUsd} >= 0`),
  ],
);

/**
 * Anonymous app installs seen per UTC day, for the active-user count. `client_hash` is the
 * SHA-256 of a random id the app generates on first launch (no account, IP or device data).
 */
export const clientActivity = pgTable(
  'client_activity',
  {
    day: date('day').notNull(),
    clientHash: char('client_hash', { length: 64 }).notNull(),
  },
  (t) => [primaryKey({ name: 'client_activity_pkey', columns: [t.day, t.clientHash] })],
);

/**
 * One row per erased account (DELETE /me), written in the same transaction as the erasure.
 * Holds only when it happened: no user id, email or anything else that names the reader.
 */
export const accountErasures = pgTable('account_erasures', {
  id: uuid('id').primaryKey().defaultRandom(),
  erasedAt: timestamp('erased_at', { withTimezone: true }).notNull().defaultNow(),
});

/*
 * Accounts (Better Auth, docs/decisions/0004-auth-provider.md). The four tables and their
 * columns follow Better Auth's core schema; the API's Drizzle adapter maps them by the
 * property names below. Ids are random strings Better Auth makes, not uuids.
 */
const authTimestamps = () => ({
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/** A reader with an account. Reading needs none; lists, bookmarks and sync do. */
export const user = pgTable('user', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  email: text('email').notNull().unique(),
  emailVerified: boolean('email_verified').notNull().default(false),
  image: text('image'),
  ...authTimestamps(),
});

/** A signed-in device. `token` is what the session cookie or bearer header carries. */
export const session = pgTable(
  'session',
  {
    id: text('id').primaryKey(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    token: text('token').notNull().unique(),
    ipAddress: text('ip_address'),
    userAgent: text('user_agent'),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    /** True only for the session made by the sign-in that created the account (#932). */
    newAccount: boolean('new_account').notNull().default(false),
    ...authTimestamps(),
  },
  (t) => [index('session_user_id_idx').on(t.userId)],
);

/** A sign-in method linked to a user (Apple, Google; the magic link needs no row). */
export const account = pgTable(
  'account',
  {
    id: text('id').primaryKey(),
    accountId: text('account_id').notNull(),
    providerId: text('provider_id').notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    accessToken: text('access_token'),
    refreshToken: text('refresh_token'),
    idToken: text('id_token'),
    accessTokenExpiresAt: timestamp('access_token_expires_at', { withTimezone: true }),
    refreshTokenExpiresAt: timestamp('refresh_token_expires_at', { withTimezone: true }),
    scope: text('scope'),
    password: text('password'),
    ...authTimestamps(),
  },
  (t) => [index('account_user_id_idx').on(t.userId)],
);

/** Short-lived tokens, e.g. the one inside a magic link. */
export const verification = pgTable(
  'verification',
  {
    id: text('id').primaryKey(),
    identifier: text('identifier').notNull(),
    value: text('value').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    ...authTimestamps(),
  },
  (t) => [index('verification_identifier_idx').on(t.identifier)],
);

/**
 * A reader's list of saved articles. Every list is private to its owner. Each reader has one
 * default list (`is_default`, "Saved"), made on sign-up; it cannot be deleted.
 */
export const lists = pgTable(
  'lists',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    /** As the reader typed it; the app shows the default list under its localized name. */
    name: text('name').notNull(),
    isDefault: boolean('is_default').notNull().default(false),
    /**
     * Secret of the list's public read-only link, null while the list is not shared. Revoking
     * sets it back to null; sharing again mints a new one, so an old link never works again.
     */
    shareToken: text('share_token'),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    /**
     * Goes up by one on every write to the list or its items, so two writes always differ
     * even within one millisecond (`updated_at` reaches readers in whole milliseconds).
     */
    version: integer('version').notNull().default(1),
  },
  (t) => [
    index('lists_user_id_idx').on(t.userId, t.createdAt),
    uniqueIndex('lists_share_token_key').on(t.shareToken),
    // At most one default list per reader. The limits match LIST_NAME_MAX and LIST_NOTE_MAX
    // in @unbiased/shared.
    uniqueIndex('lists_user_default_key')
      .on(t.userId)
      .where(sql`${t.isDefault}`),
    check('lists_name_check', sql`char_length(${t.name}) BETWEEN 1 AND 100`),
  ],
);

/**
 * A reader's synced settings, one row per kind: `sources` (source choice and region), `axes`
 * (axes switched off) and `savedFeeds`. `data` is the document the app keeps on the device,
 * validated by the matching schema in @unbiased/shared (UserSettingsInputSchema) before it is
 * written. Changing a setting on one device replaces the row; the others read it on refresh.
 */
export const userSettings = pgTable(
  'user_settings',
  {
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    data: jsonb('data').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'user_settings_pkey', columns: [t.userId, t.kind] }),
    // Matches SETTINGS_KINDS in @unbiased/shared.
    check('user_settings_kind_check', sql`${t.kind} IN ('sources', 'axes', 'savedFeeds')`),
  ],
);

/**
 * What each plan allows, edited on the admin dashboard. The three rows are inserted by the
 * migration and never by the seed, so a deploy keeps the owner's numbers.
 */
export const plans = pgTable(
  'plans',
  {
    id: text('id').$type<PlanId>().primaryKey(),
    /** Words a reader may have scored per calendar month (UTC). */
    snippetWordsPerMonth: integer('snippet_words_per_month').notNull(),
    /** Own news sources a reader may add. */
    customSources: integer('custom_sources').notNull(),
    /** Every curated outlet; false = only those with `sources.in_free_plan`. */
    allSources: boolean('all_sources').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // Matches PLAN_IDS in @unbiased/shared.
    check('plans_id_check', sql`${t.id} IN ('free', 'gold', 'diamond')`),
    check('plans_limits_check', sql`${t.snippetWordsPerMonth} >= 0 AND ${t.customSources} >= 0`),
  ],
);

/**
 * The paid plans a reader holds, one row per source of a plan, so an admin gift and a purchase
 * never overwrite each other. The reader is on the highest plan (PLAN_IDS order) among the rows
 * that have not ended; none means Free.
 */
export const entitlements = pgTable(
  'entitlements',
  {
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    planId: text('plan_id')
      .$type<PlanId>()
      .notNull()
      .references(() => plans.id),
    /** Who granted it: `admin` (by hand on the dashboard) or `revenuecat` (a purchase). */
    grantedBy: text('granted_by').$type<PlanGrantor>().notNull(),
    /** When the plan ends; null = until changed. */
    endsAt: timestamp('ends_at', { withTimezone: true }),
    ...authTimestamps(),
  },
  (t) => [
    primaryKey({ name: 'entitlements_pkey', columns: [t.userId, t.grantedBy] }),
    check('entitlements_plan_check', sql`${t.planId} <> 'free'`),
    check('entitlements_granted_by_check', sql`${t.grantedBy} in ('admin', 'revenuecat')`),
  ],
);

/**
 * Sources readers added themselves (`plans.custom_sources` each): only the readers linked here
 * see them. Oldest first counts, so a smaller plan keeps the first ones added.
 */
export const userSources = pgTable(
  'user_sources',
  {
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    sourceId: uuid('source_id')
      .notNull()
      .references(() => sources.id, { onDelete: 'cascade' }),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ name: 'user_sources_pkey', columns: [t.userId, t.sourceId] }),
    index('user_sources_source_idx').on(t.sourceId),
  ],
);

/**
 * Words each reader has had scored per calendar month (UTC), checked against
 * `plans.snippet_words_per_month`. Counts only: the text itself is not linked to the reader.
 */
export const snippetUsage = pgTable(
  'snippet_usage',
  {
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    /** First day of the month. */
    month: date('month').notNull(),
    words: integer('words').notNull().default(0),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'snippet_usage_pkey', columns: [t.userId, t.month] }),
    check('snippet_usage_words_check', sql`${t.words} >= 0`),
  ],
);

/** An article saved to a list, with the reader's optional note. */
export const listItems = pgTable(
  'list_items',
  {
    listId: uuid('list_id')
      .notNull()
      .references(() => lists.id, { onDelete: 'cascade' }),
    articleId: uuid('article_id')
      .notNull()
      .references(() => articles.id, { onDelete: 'cascade' }),
    note: text('note'),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ name: 'list_items_pkey', columns: [t.listId, t.articleId] }),
    index('list_items_article_id_idx').on(t.articleId),
    check('list_items_note_check', sql`char_length(${t.note}) <= 1000`),
  ],
);

/**
 * In-app feedback from beta testers (POST /feedback). Sent with or without an account; a
 * signed-in reader's messages are in their export and go with their account. Only admins
 * read them (GET /admin/feedback): never copied to public places such as GitHub issues.
 */
export const feedback = pgTable(
  'feedback',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** The signed-in reader who sent it; null when sent without an account. */
    userId: text('user_id').references(() => user.id, { onDelete: 'cascade' }),
    text: text('text').notNull(),
    appVersion: text('app_version').notNull(),
    /** `ios`, `android` or `web` (FEEDBACK_PLATFORMS in @unbiased/shared). */
    platform: text('platform').notNull(),
    /** The app's UI language (BCP 47). */
    language: text('language').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index('feedback_created_at_idx').on(t.createdAt.desc()),
    index('feedback_user_id_idx').on(t.userId),
    check('feedback_text_check', sql`char_length(${t.text}) between 1 and 2000`),
    check('feedback_platform_check', sql`${t.platform} in ('ios', 'android', 'web')`),
  ],
);

/**
 * When each scheduled worker job last finished, one row per job (#319). Read by
 * GET /health/worker so an outside monitor sees a stopped worker. Empty until the first run.
 */
export const workerHeartbeats = pgTable('worker_heartbeats', {
  job: text('job').primaryKey(),
  finishedAt: timestamp('finished_at', { withTimezone: true }).notNull(),
});

/**
 * Consented usage events (POST /usage-events, #320): one row per install, event and UTC day,
 * for the weekly funnel on the admin dashboard. `install_hash` is the SHA-256 of the app's
 * random install id, as in `client_activity`; no account, IP, article or free text. The
 * nightly prune deletes rows after USAGE_EVENT_RETENTION_DAYS (12 months).
 */
export const usageEvents = pgTable(
  'usage_events',
  {
    day: date('day').notNull(),
    /** One of USAGE_EVENTS in @unbiased/shared. */
    event: text('event').notNull(),
    installHash: char('install_hash', { length: 64 }).notNull(),
  },
  (t) => [
    primaryKey({ name: 'usage_events_pkey', columns: [t.day, t.event, t.installHash] }),
    check(
      'usage_events_event_check',
      sql`${t.event} in ('sign_up', 'feed_open', 'snippet_scored', 'limit_reached')`,
    ),
  ],
);
