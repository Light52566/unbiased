import { z } from '@hono/zod-openapi';
import {
  ArticleDetailSchema as SharedArticleDetailSchema,
  AXIS_IDS,
  EvidenceSpanSchema,
  type ArticleAxisScore,
  type ArticleDetail,
  type AxisId,
  type EvidenceSpan,
  type ModelScore,
} from '@unbiased/shared';

import { globalScore, latestBlends, type BlendRow } from './blend.js';
import type { Sql } from './db.js';
import { feedConditions, FeedQuerySchema, type FeedFilter } from './feed.js';
import { outletCondition, type OutletAccess } from './plans/outlets.js';
import { relativeScores, type PeerSets } from './relative.js';

/**
 * Reads one article with its source and scores; undefined when no article has this id.
 * `feed` is the reader's feed filter, the peer set for `relative.feed`. An
 * article from an outlet outside `outlets` gives only `{ locked: true }`.
 */
export type GetArticle = (
  id: string,
  feed?: FeedFilter,
  options?: { outlets?: OutletAccess },
) => Promise<ArticleDetail | { locked: true } | undefined>;

export const ArticleParamsSchema = z.object({
  id: z.uuid().openapi({
    param: { name: 'id', in: 'path' },
    example: '7f8e9d0c-1b2a-4c3d-8e4f-5a6b7c8d9e0f',
  }),
});

/** The reader's feed filter, same params as GET /feed; omit them all and `relative.feed` is null. */
export const ArticleQuerySchema = FeedQuerySchema.omit({ limit: true, cursor: true });

export const ArticleDetailSchema = SharedArticleDetailSchema.openapi('ArticleDetail');

/** Days of the same source's articles, up to this one, that make the outlet peer set. */
export const OUTLET_WINDOW_DAYS = 90;

/** Default cap on the feed peer set: the newest this many articles matching the filter. */
export const FEED_PEER_LIMIT_DEFAULT = 500;

export interface GetArticleOptions {
  /** Newest articles by published_at, other than this one, that make the feed peer set. */
  feedPeerLimit?: number;
}

interface ArticleRow {
  id: string;
  source_id: string;
  url: string;
  title: string;
  summary: string | null;
  language: string;
  country: string;
  published_at: Date;
  unscored_topic: string | null;
  source_name: string;
  source_url: string;
  allowed: boolean;
}

interface PeerRow {
  peer_set: keyof PeerSets;
  axis_id: AxisId;
  value: number;
}

/** A blend row with its stored evidence (the union of its scorers' spans) and judge spread. */
interface BlendEvidenceRow extends BlendRow {
  evidence: unknown;
  /** Spread of the LLM judges' scores; null with one judge. */
  disagreement: number | null;
}

/**
 * Stored spans that satisfy the API contract, ordered by start. Stored offsets are Python code
 * points (#425), so they are passed through as they are and clients show `quote`.
 */
export function evidenceSpans(stored: unknown): EvidenceSpan[] {
  if (!Array.isArray(stored)) return [];
  return stored
    .map((span: unknown) => EvidenceSpanSchema.safeParse(span))
    .flatMap((parsed) =>
      parsed.success
        ? [{ start: parsed.data.start, end: parsed.data.end, quote: parsed.data.quote }]
        : [],
    )
    .sort((a, b) => a.start - b.start);
}

/** Latest blend row per axis. */
function readBlends(sql: Sql, id: string) {
  return sql<BlendEvidenceRow[]>`
    select axis_id, scorer_version, value, confidence, calibrated, basis, evidence, disagreement
    from (${latestBlends(sql, sql`article_id = ${id}::uuid`)}) b
  `;
}

interface ModelRow {
  axis_id: AxisId;
  scorer_version: string;
  value: number;
  confidence: number;
}

/** scorer_version prefix of the trained classifiers (worker.scoring.CLASSIFIER_PREFIX). */
const CLASSIFIER_PREFIX = 'clf-';

/**
 * Latest row per axis and model (the scorer version up to "@"), leaving out blends and the
 * source prior. A classifier's "not covered" answer has confidence 0 and is never stored.
 */
function readModels(sql: Sql, id: string) {
  return sql<ModelRow[]>`
    select distinct on (axis_id, split_part(scorer_version, '@', 1))
      axis_id, scorer_version, value, confidence
    from article_scores
    where article_id = ${id}::uuid
      and scorer_version not like 'blend@%' and scorer_version not like 'source-prior@%'
    order by axis_id, split_part(scorer_version, '@', 1), created_at desc, scorer_version desc
  `;
}

/** Each model's score on `axis`, LLMs first. */
export function modelScores(rows: readonly ModelRow[], axis: AxisId): ModelScore[] {
  return rows
    .filter((r) => r.axis_id === axis)
    .map((r): ModelScore => ({
      kind: r.scorer_version.startsWith(CLASSIFIER_PREFIX) ? 'classifier' : 'llm',
      scorerVersion: r.scorer_version,
      score: r.value,
      confidence: r.confidence,
    }))
    .sort((a, b) => Number(a.kind === 'classifier') - Number(b.kind === 'classifier'));
}

/** Peer scores on the same axis and scorer version as `blends`, excluding the article itself. */
function readPeers(
  sql: Sql,
  id: string,
  blends: readonly BlendRow[],
  feed: FeedFilter | undefined,
  feedPeerLimit: number,
) {
  const sets = [
    sql`select 'event'::text, other.article_id
      from event_articles mine join event_articles other on other.event_id = mine.event_id
      where mine.article_id = ${id}::uuid`,
    sql`select 'outlet'::text, a.id
      from articles me join articles a on a.source_id = me.source_id
      where me.id = ${id}::uuid and a.published_at <= me.published_at
        and a.published_at > me.published_at - make_interval(days => ${OUTLET_WINDOW_DAYS})`,
  ];
  const conditions = feed ? feedConditions(sql, feed) : [];
  if (conditions.length > 0) {
    // Capped so a broad filter (one country, all time) does not join every article's scores.
    sets.push(sql`(select 'feed'::text, a.id from articles a
      where a.id <> ${id}::uuid and ${sql` and `.join(conditions)}
      order by a.published_at desc, a.id desc
      limit ${feedPeerLimit})`);
  }
  // distinct: an article in two of this article's events still counts once.
  return sql<PeerRow[]>`
    with mine (axis_id, scorer_version) as (
      select * from unnest(${blends.map((b) => b.axis_id)}::text[],
        ${blends.map((b) => b.scorer_version)}::text[])
    ),
    peers (peer_set, article_id) as (${sql` union all `.join(sets)})
    select distinct p.peer_set, s.article_id, s.axis_id, s.value
    from peers p
    join article_scores s on s.article_id = p.article_id
    join mine m on m.axis_id = s.axis_id and m.scorer_version = s.scorer_version
    where p.article_id <> ${id}::uuid
  `;
}

/** One entry per axis: the global score, its band and the three relative values, or nulls. */
async function readScores(
  sql: Sql,
  id: string,
  feed: FeedFilter | undefined,
  feedPeerLimit: number,
): Promise<ArticleAxisScore[]> {
  const blends = await readBlends(sql, id);
  const peers = blends.length > 0 ? await readPeers(sql, id, blends, feed, feedPeerLimit) : [];
  const models = blends.length > 0 ? await readModels(sql, id) : [];
  return AXIS_IDS.map((axis) => {
    const blend = blends.find((b) => b.axis_id === axis);
    const global = globalScore(axis, blend);
    if (!blend) {
      return {
        ...global,
        disagreement: null,
        evidence: [],
        models: modelScores(models, axis),
        relative: { event: null, feed: null, outlet: null },
      };
    }
    const values = (set: keyof PeerSets) =>
      peers.filter((p) => p.axis_id === axis && p.peer_set === set).map((p) => p.value);
    return {
      ...global,
      disagreement: blend.disagreement,
      evidence: evidenceSpans(blend.evidence),
      models: modelScores(models, axis),
      relative: relativeScores(blend.value, {
        event: values('event'),
        feed: values('feed'),
        outlet: values('outlet'),
      }),
    };
  });
}

/** Article lookup backed by Postgres. */
export function makeGetArticle(
  sql: Sql,
  { feedPeerLimit = FEED_PEER_LIMIT_DEFAULT }: GetArticleOptions = {},
): GetArticle {
  return async (id, feed, { outlets } = {}) => {
    const [row] = await sql<ArticleRow[]>`
      select a.id, a.source_id, a.url, a.title, a.summary, a.language, a.country, a.published_at,
        a.unscored_topic, s.name as source_name, s.url as source_url,
        ${outletCondition(sql, outlets)} as allowed
      from articles a
      join sources s on s.id = a.source_id
      where a.id = ${id}::uuid
    `;
    if (!row) return undefined;
    if (!row.allowed) return { locked: true };
    return {
      id: row.id,
      sourceId: row.source_id,
      url: row.url,
      title: row.title,
      summary: row.summary,
      language: row.language,
      country: row.country,
      publishedAt: row.published_at.toISOString(),
      unscoredTopic: row.unscored_topic,
      source: { id: row.source_id, name: row.source_name, url: row.source_url },
      scores: await readScores(sql, id, feed, feedPeerLimit),
    };
  };
}
