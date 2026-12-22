import {
  FETCH_OUTCOME_GROUPS,
  LLM_PURPOSES,
  MAX_FAILING_SOURCES,
  type AdminSource,
  type FailingSource,
  type LlmControlUpdate,
  type ModelCosts,
  type PurposeUsage,
  type StatsPeriod,
} from '@unbiased/shared';

import type { Sql } from './db.js';

/** The runtime LLM switches in `llm_control` (defaults when the row does not exist). */
export interface LlmControlRow {
  enabled: boolean;
  dailyBudgetUsd: number | null;
}

export interface UsageTotals {
  costUsd: number;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  articlesFetched: number;
  articlesScored: number;
  articlesLlmScored: number;
  activeUsers: number;
}

export interface BucketRow {
  start: string;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  articlesScored: number;
  activeUsers: number;
  fetchesOk: number;
  fetchesFailed: number;
  fetchesSkipped: number;
}

export interface ModelRow {
  model: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

/** Raw numbers for one window; `AdminStats` is assembled from them in admin.ts. */
export interface StatsSnapshot {
  control: LlmControlRow;
  todaySpentUsd: number;
  lastCallAt: string | null;
  totals: UsageTotals;
  models: ModelRow[];
  /** One entry per LLM_PURPOSES, zeros when nothing was recorded. */
  purposes: PurposeUsage[];
  /** Every model's cost today, over 7, 30 and 365 days and all time. */
  modelCosts: ModelCosts[];
  /** Only buckets with data, oldest first. */
  buckets: BucketRow[];
  /** Sources with the most failed fetches in the window, most first. */
  failingSources: FailingSource[];
}

export interface StatsQuery {
  /** First day counted (YYYY-MM-DD, UTC), or null for all time. */
  from: string | null;
  today: string;
  bucket: 'day' | 'month';
}

export interface AdminStore {
  stats(query: StatsQuery): Promise<StatsSnapshot>;
  /** Applies the update and returns the new switches. */
  updateControl(update: LlmControlUpdate): Promise<LlmControlRow>;
  /** Counts an anonymous app install as active on `day`. Idempotent. */
  recordClient(day: string, clientHash: string): Promise<void>;
  /** Every source, by country then name. */
  listSources(): Promise<AdminSource[]>;
  /** Switches the sources on or off; returns how many exist. */
  setSourcesActive(ids: string[], active: boolean): Promise<number>;
}

/** Window start for a period, counting today as the last day. */
export function periodStart(period: StatsPeriod, today: string): string | null {
  const days = { day: 1, week: 7, month: 30, year: 365, all: 0 }[period];
  if (!days) return null;
  const start = new Date(`${today}T00:00:00Z`);
  start.setUTCDate(start.getUTCDate() - (days - 1));
  return start.toISOString().slice(0, 10);
}

const num = (value: unknown) => (value == null ? 0 : Number(value));

const LLM_SCORERS = ['llm-rubric@%', 'gemini-rubric@%'];
const FETCH_OK: string[] = [...FETCH_OUTCOME_GROUPS.ok];
const FETCH_SKIPPED: string[] = [...FETCH_OUTCOME_GROUPS.skipped];

export function createPgAdminStore(sql: Sql): AdminStore {
  async function readControl(): Promise<LlmControlRow> {
    const [row] = await sql<{ enabled: boolean; daily_budget_usd: string | null }[]>`
      select enabled, daily_budget_usd from llm_control where id = 1`;
    if (!row) return { enabled: true, dailyBudgetUsd: null };
    return {
      enabled: row.enabled,
      dailyBudgetUsd: row.daily_budget_usd === null ? null : Number(row.daily_budget_usd),
    };
  }

  return {
    async stats({ from, today, bucket }) {
      // `from` is a date or null (all time); timestamps are compared from 00:00 UTC.
      const since = sql`(${from}::date is null or day >= ${from}::date)`;
      const sinceTs = (column: string) =>
        sql`(${from}::date is null or ${sql(column)} >= (${from}::date)::timestamp at time zone 'UTC')`;
      const unit = bucket;
      const tsBucket = (column: string) =>
        sql`date_trunc(${unit}, ${sql(column)} at time zone 'UTC')::date::text`;

      const [
        control,
        [spend],
        [today_],
        [last],
        models,
        purposes,
        costs,
        [fetched],
        [scored],
        [users],
        spendBuckets,
        tokenBuckets,
        scoredBuckets,
        userBuckets,
        fetchBuckets,
        failing,
      ] = await Promise.all([
        readControl(),
        sql`select coalesce(sum(usd), 0) as usd from llm_spend where ${since}`,
        sql`select coalesce(sum(usd), 0) as usd from llm_spend where day = ${today}::date`,
        sql`select max(updated_at) as at from llm_spend`,
        sql`
          select model, sum(calls) as calls, sum(input_tokens) as input_tokens,
            sum(output_tokens) as output_tokens, sum(usd) as usd
          from llm_usage where ${since}
          group by model order by sum(usd) desc, model`,
        sql`
          select purpose, sum(calls) as calls, sum(input_tokens) as input_tokens,
            sum(output_tokens) as output_tokens, sum(usd) as usd
          from llm_purpose_usage where ${since}
          group by purpose`,
        sql`
          select model,
            sum(usd) filter (where day >= ${periodStart('day', today)}::date) as c_day,
            sum(usd) filter (where day >= ${periodStart('week', today)}::date) as c_week,
            sum(usd) filter (where day >= ${periodStart('month', today)}::date) as c_month,
            sum(usd) filter (where day >= ${periodStart('year', today)}::date) as c_year,
            sum(usd) as c_all
          from llm_usage group by model order by sum(usd) desc, model`,
        sql`select count(*) as n from articles where ${sinceTs('fetched_at')}`,
        sql`
          select
            count(distinct article_id) filter (where scorer_version like 'blend@%') as blended,
            count(distinct article_id) filter (where scorer_version like any(${LLM_SCORERS})) as llm
          from article_scores where ${sinceTs('created_at')}`,
        sql`select count(distinct client_hash) as n from client_activity where ${since}`,
        sql`
          select date_trunc(${unit}, day)::date::text as start, sum(usd) as usd
          from llm_spend where ${since} group by 1`,
        sql`
          select date_trunc(${unit}, day)::date::text as start,
            sum(input_tokens) as input_tokens, sum(output_tokens) as output_tokens
          from llm_usage where ${since} group by 1`,
        sql`
          select ${tsBucket('created_at')} as start, count(distinct article_id) as n
          from article_scores
          where scorer_version like 'blend@%' and ${sinceTs('created_at')} group by 1`,
        sql`
          select date_trunc(${unit}, day)::date::text as start, count(distinct client_hash) as n
          from client_activity where ${since} group by 1`,
        sql`
          select date_trunc(${unit}, day)::date::text as start,
            sum(count) filter (where status = any(${FETCH_OK})) as ok,
            sum(count) filter (where status = any(${FETCH_SKIPPED})) as skipped,
            sum(count) filter (
              where not (status = any(${FETCH_OK}) or status = any(${FETCH_SKIPPED}))
            ) as failed
          from fetch_outcomes where ${since} group by 1`,
        sql`
          select s.id, s.name, s.country, o.failed, o.fetches,
            f.last_status, f.last_error
          from (
            select source_id,
              sum(count) filter (
                where not (status = any(${FETCH_OK}) or status = any(${FETCH_SKIPPED}))
              ) as failed,
              sum(count) as fetches
            from fetch_outcomes where ${since} group by source_id
          ) o
          join sources s on s.id = o.source_id
          left join source_fetch_state f on f.source_id = o.source_id
          where o.failed > 0
          order by o.failed desc, o.failed::float / o.fetches desc, s.name, s.id
          limit ${MAX_FAILING_SOURCES}`,
      ]);

      const buckets = new Map<string, BucketRow>();
      const at = (start: string) => {
        let row = buckets.get(start);
        if (!row) {
          row = {
            start,
            costUsd: 0,
            inputTokens: 0,
            outputTokens: 0,
            articlesScored: 0,
            activeUsers: 0,
            fetchesOk: 0,
            fetchesFailed: 0,
            fetchesSkipped: 0,
          };
          buckets.set(start, row);
        }
        return row;
      };
      for (const r of spendBuckets) at(r.start).costUsd = num(r.usd);
      for (const r of tokenBuckets) {
        at(r.start).inputTokens = num(r.input_tokens);
        at(r.start).outputTokens = num(r.output_tokens);
      }
      for (const r of scoredBuckets) at(r.start).articlesScored = num(r.n);
      for (const r of userBuckets) at(r.start).activeUsers = num(r.n);
      for (const r of fetchBuckets) {
        const row = at(r.start);
        row.fetchesOk = num(r.ok);
        row.fetchesFailed = num(r.failed);
        row.fetchesSkipped = num(r.skipped);
      }

      const modelRows = models.map((r) => ({
        model: String(r.model),
        calls: num(r.calls),
        inputTokens: num(r.input_tokens),
        outputTokens: num(r.output_tokens),
        costUsd: num(r.usd),
      }));
      return {
        control,
        todaySpentUsd: num(today_?.usd),
        lastCallAt: last?.at ? new Date(last.at as string).toISOString() : null,
        totals: {
          costUsd: num(spend?.usd),
          calls: modelRows.reduce((sum, m) => sum + m.calls, 0),
          inputTokens: modelRows.reduce((sum, m) => sum + m.inputTokens, 0),
          outputTokens: modelRows.reduce((sum, m) => sum + m.outputTokens, 0),
          articlesFetched: num(fetched?.n),
          articlesScored: num(scored?.blended),
          articlesLlmScored: num(scored?.llm),
          activeUsers: num(users?.n),
        },
        models: modelRows,
        purposes: LLM_PURPOSES.map((purpose) => {
          const r = purposes.find((row) => row.purpose === purpose);
          return {
            purpose,
            calls: num(r?.calls),
            inputTokens: num(r?.input_tokens),
            outputTokens: num(r?.output_tokens),
            costUsd: num(r?.usd),
          };
        }),
        modelCosts: costs.map((r) => ({
          model: String(r.model),
          costUsd: {
            day: num(r.c_day),
            week: num(r.c_week),
            month: num(r.c_month),
            year: num(r.c_year),
            all: num(r.c_all),
          },
        })),
        buckets: [...buckets.values()].sort((a, b) => a.start.localeCompare(b.start)),
        failingSources: failing.map((r) => ({
          id: String(r.id),
          name: String(r.name),
          country: String(r.country),
          failed: num(r.failed),
          fetches: num(r.fetches),
          lastStatus: r.last_status == null ? null : String(r.last_status),
          lastError: r.last_error == null ? null : String(r.last_error),
        })),
      };
    },

    async updateControl(update) {
      return sql.begin(async (tx) => {
        const [row] = await tx<{ enabled: boolean; daily_budget_usd: string | null }[]>`
          select enabled, daily_budget_usd from llm_control where id = 1 for update`;
        const enabled = update.enabled ?? row?.enabled ?? true;
        const budget =
          update.dailyBudgetUsd !== undefined
            ? update.dailyBudgetUsd
            : row?.daily_budget_usd == null
              ? null
              : Number(row.daily_budget_usd);
        await tx`
          insert into llm_control (id, enabled, daily_budget_usd, updated_at)
          values (1, ${enabled}, ${budget}, now())
          on conflict (id) do update set enabled = excluded.enabled,
            daily_budget_usd = excluded.daily_budget_usd, updated_at = now()`;
        return { enabled, dailyBudgetUsd: budget };
      });
    },

    async recordClient(day, clientHash) {
      await sql`
        insert into client_activity (day, client_hash) values (${day}::date, ${clientHash})
        on conflict do nothing`;
    },

    async listSources() {
      const rows = await sql`
        select s.id, s.name, s.url, s.country, s.language, s.feed_url is not null as has_feed,
          s.active, s.orphaned and not s.is_curated and s.in_free_plan is not true as orphaned,
          s.is_curated, s.in_free_plan, f.last_fetched_at,
          (select count(*) from articles a
            where a.source_id = s.id and a.fetched_at >= now() - interval '7 days') as recent
        from sources s left join source_fetch_state f on f.source_id = s.id
        order by s.country, lower(s.name), s.id`;
      return rows.map((r) => ({
        id: String(r.id),
        name: String(r.name),
        url: String(r.url),
        country: String(r.country),
        language: String(r.language),
        hasFeed: Boolean(r.has_feed),
        active: Boolean(r.active),
        orphaned: Boolean(r.orphaned),
        isCurated: Boolean(r.is_curated),
        inFreePlan: Boolean(r.in_free_plan),
        articlesLast7Days: num(r.recent),
        lastFetchedAt: r.last_fetched_at
          ? new Date(r.last_fetched_at as string).toISOString()
          : null,
      }));
    },

    async setSourcesActive(ids, active) {
      const rows = await sql`
        update sources set active = ${active} where id = any(${ids}::uuid[]) returning id`;
      return rows.length;
    },
  };
}
