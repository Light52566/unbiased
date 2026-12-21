// Admin dashboard SQL against a real Postgres (CI service, or the compose database), migrated
// by @unbiased/db. Skipped when DATABASE_URL is not set. The database is shared with other
// suites, so counts are checked as differences and the LLM switch is restored afterwards.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
// Load the app first: it extends zod with `.openapi()` before the shared schemas are built.
import '../src/app.js';
import { createPgAdminStore, periodStart, type AdminStore } from '../src/admin-store.js';
import { connect, type Sql } from '../src/db.js';

const url = process.env.DATABASE_URL;

describe.skipIf(!url)('admin store on Postgres', () => {
  let sql: Sql;
  let store: AdminStore;
  const today = new Date().toISOString().slice(0, 10);
  const query = { from: today, today, bucket: 'day' as const };
  const sourceId = randomUUID();
  const model = `test-model-${randomUUID()}`;

  beforeAll(async () => {
    sql = connect(url)!;
    store = createPgAdminStore(sql);
    await sql`
      insert into sources (id, name, url, feed_url, country, language)
      values (${sourceId}, 'Örnek Haber', ${`https://${sourceId}.example.com.tr/`},
        ${`https://${sourceId}.example.com.tr/rss`}, 'TR', 'tr')`;
  });

  afterAll(async () => {
    await sql`delete from sources where id = ${sourceId}`;
    await sql`delete from llm_usage where model = ${model}`;
    await sql`delete from llm_control`;
    await sql?.end({ timeout: 1 });
  });

  it('counts each install once a day and reads token usage per model', async () => {
    const before = await store.stats(query);
    const hashes = [randomUUID(), randomUUID()].map((id) => id.replaceAll('-', '').padEnd(64, '0'));
    for (const hash of [...hashes, hashes[0]!]) await store.recordClient(today, hash);
    await sql`
      insert into llm_usage (day, model, calls, input_tokens, output_tokens, usd)
      values (${today}::date, ${model}, 3, 3000, 600, 0.0012)`;

    const after = await store.stats(query);
    expect(after.totals.activeUsers - before.totals.activeUsers).toBe(2);
    expect(after.totals.inputTokens - before.totals.inputTokens).toBe(3000);
    expect(after.totals.calls - before.totals.calls).toBe(3);
    expect(after.models.find((m) => m.model === model)).toEqual({
      model,
      calls: 3,
      inputTokens: 3000,
      outputTokens: 600,
      costUsd: 0.0012,
    });
    const point = after.buckets.find((b) => b.start === today);
    expect(point?.inputTokens).toBeGreaterThanOrEqual(3000);
  });

  it('splits usage between snippets and stories, with zeros for a purpose without calls', async () => {
    // No other suite writes this table; a far-future day keeps the window to our rows.
    const day = '2999-01-15';
    const window = { from: day, today: day, bucket: 'day' as const };
    const none = { calls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 };
    await sql`
      insert into llm_purpose_usage (day, purpose, calls, input_tokens, output_tokens, usd)
      values (${day}::date, 'snippet', 2, 500, 40, 0.0003)`;
    try {
      expect((await store.stats(window)).purposes).toEqual([
        { purpose: 'snippet', calls: 2, inputTokens: 500, outputTokens: 40, costUsd: 0.0003 },
        { purpose: 'story', ...none },
      ]);
    } finally {
      await sql`delete from llm_purpose_usage where day = ${day}::date`;
    }
  });

  it("sums each model's cost for every period, whatever the window asked", async () => {
    const daysAgo = (n: number) => {
      const d = new Date(`${today}T00:00:00Z`);
      d.setUTCDate(d.getUTCDate() - n);
      return d.toISOString().slice(0, 10);
    };
    const windowed = `test-model-${randomUUID()}`;
    const costly = `test-model-${randomUUID()}`;
    for (const [day, usd] of [
      [today, 0.0012],
      [daysAgo(10), 0.2],
      [daysAgo(100), 0.5],
      [daysAgo(400), 1],
    ] as const) {
      await sql`
        insert into llm_usage (day, model, calls, input_tokens, output_tokens, usd)
        values (${day}::date, ${windowed}, 1, 100, 10, ${usd})`;
    }
    await sql`
      insert into llm_usage (day, model, calls, input_tokens, output_tokens, usd)
      values (${today}::date, ${costly}, 1, 100, 10, 9)`;
    try {
      const { modelCosts } = await store.stats(query);
      expect(modelCosts.find((m) => m.model === windowed)?.costUsd).toEqual({
        day: 0.0012,
        week: 0.0012,
        month: 0.2012,
        year: 0.7012,
        all: 1.7012,
      });
      const order = modelCosts.map((m) => m.model);
      expect(order.indexOf(costly)).toBeLessThan(order.indexOf(windowed));
    } finally {
      await sql`delete from llm_usage where model in (${windowed}, ${costly})`;
    }
  });

  it('keeps the LLM switch and budget, and puts the budget back to the env value', async () => {
    await sql`delete from llm_control`;
    expect((await store.stats(query)).control).toEqual({ enabled: true, dailyBudgetUsd: null });
    expect(await store.updateControl({ enabled: false })).toEqual({
      enabled: false,
      dailyBudgetUsd: null,
    });
    expect(await store.updateControl({ dailyBudgetUsd: 0.75 })).toEqual({
      enabled: false,
      dailyBudgetUsd: 0.75,
    });
    expect((await store.stats(query)).control).toEqual({ enabled: false, dailyBudgetUsd: 0.75 });
    await store.updateControl({ enabled: true, dailyBudgetUsd: null });
    expect((await store.stats(query)).control).toEqual({ enabled: true, dailyBudgetUsd: null });
  });

  it('groups fetch outcomes per bucket and lists the sources that fail most', async () => {
    const before = await store.stats(query);
    const day = (b: typeof before) =>
      b.buckets.find((p) => p.start === today) ?? {
        fetchesOk: 0,
        fetchesFailed: 0,
        fetchesSkipped: 0,
      };
    // A large count keeps this source first even if other suites recorded failures today.
    const outcomes = [
      ['ok', 3],
      ['not_modified', 2],
      ['timeout', 900_000],
      ['http_error', 100_000],
      ['blocked_by_robots', 1],
      ['robots_unavailable', 1],
    ] as const;
    for (const [status, count] of outcomes) {
      await sql`
        insert into fetch_outcomes (day, source_id, status, count)
        values (${today}::date, ${sourceId}, ${status}, ${count})`;
    }
    await sql`
      insert into source_fetch_state (source_id, last_status, last_error, consecutive_failures)
      values (${sourceId}, 'timeout', 'read timed out', 4)`;
    // Older than the window: not counted today.
    await sql`
      insert into fetch_outcomes (day, source_id, status, count)
      values (${today}::date - 3, ${sourceId}, 'parse_error', 7)`;

    const after = await store.stats(query);
    expect(day(after).fetchesOk - day(before).fetchesOk).toBe(5);
    expect(day(after).fetchesFailed - day(before).fetchesFailed).toBe(1_000_000);
    expect(day(after).fetchesSkipped - day(before).fetchesSkipped).toBe(2);
    expect(after.failingSources[0]).toEqual({
      id: sourceId,
      name: 'Örnek Haber',
      country: 'TR',
      failed: 1_000_000,
      fetches: 1_000_007,
      lastStatus: 'timeout',
      lastError: 'read timed out',
    });
    expect(after.failingSources.length).toBeLessThanOrEqual(10);

    const week = await store.stats({ ...query, from: periodStart('week', today) });
    expect(week.failingSources.find((s) => s.id === sourceId)?.failed).toBe(1_000_007);
  });

  it('switches a source off and on', async () => {
    const listed = async () => (await store.listSources()).find((s) => s.id === sourceId);
    expect(await listed()).toMatchObject({ name: 'Örnek Haber', active: true, hasFeed: true });
    expect(await store.setSourcesActive([sourceId, randomUUID()], false)).toBe(1);
    expect((await listed())?.active).toBe(false);
    await store.setSourcesActive([sourceId], true);
    expect((await listed())?.active).toBe(true);
  });
});
