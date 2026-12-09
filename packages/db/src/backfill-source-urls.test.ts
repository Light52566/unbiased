import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { inArray, or, eq } from 'drizzle-orm';
import { normaliseHomepage } from '@unbiased/shared';

import {
  backfillSourceUrls,
  formatBackfillReport,
  planSourceUrlBackfill,
  type BackfillRow,
} from './backfill-source-urls.ts';
import { createDb } from './client.ts';
import { runMigrations } from './migrate.ts';
import { sources } from './schema.ts';

const at = (day: number) => new Date(Date.UTC(2026, 10, day));
const row = (id: string, url: string, day: number, isCurated = false): BackfillRow => ({
  id,
  url,
  isCurated,
  createdAt: at(day),
});

/** Applies a plan to in-memory rows, as backfillSourceUrls does to the table. */
const apply = (rows: BackfillRow[]) => {
  const plan = planSourceUrlBackfill(rows);
  const to = new Map(plan.updates.map((u) => [u.id, u.to]));
  return { plan, rows: rows.map((r) => ({ ...r, url: to.get(r.id) ?? r.url })) };
};

describe('planSourceUrlBackfill', () => {
  it('normalises Turkish IDN hosts and non-ASCII paths', () => {
    const { plan } = apply([
      row('a', 'https://ÖRNEK.example/tr/', 1),
      row('b', 'https://haber.example.com.tr/gündem/', 2),
    ]);
    assert.deepEqual(plan.updates, [
      { id: 'a', from: 'https://ÖRNEK.example/tr/', to: 'https://xn--rnek-4qa.example/tr' },
      {
        id: 'b',
        from: 'https://haber.example.com.tr/gündem/',
        to: 'https://haber.example.com.tr/g%C3%BCndem',
      },
    ]);
    assert.deepEqual(plan.collisions, []);
    assert.deepEqual(plan.invalid, []);
  });

  it('changes nothing on a second run', () => {
    const first = apply([
      row('a', 'https://ÖRNEK.example/tr/', 1),
      row('b', 'https://Example.com:443', 2),
      row('c', 'https://example.org/en', 3),
    ]);
    assert.equal(first.plan.updates.length, 2);
    const second = apply(first.rows);
    assert.deepEqual(second.plan.updates, []);
    assert.deepEqual(second.rows, first.rows);
  });

  it('keeps the oldest of colliding rows and reports the rest', () => {
    const { plan } = apply([
      row('new', 'https://ORNEK.example/gündem', 5),
      row('old', 'https://ornek.example/gündem/', 1),
      row('mid', 'https://ornek.example:443/gündem//', 3),
    ]);
    const url = 'https://ornek.example/g%C3%BCndem';
    assert.deepEqual(plan.updates, [{ id: 'old', from: 'https://ornek.example/gündem/', to: url }]);
    assert.deepEqual(plan.collisions, [
      {
        url,
        keptId: 'old',
        rows: [
          { id: 'mid', url: 'https://ornek.example:443/gündem//' },
          { id: 'new', url: 'https://ORNEK.example/gündem' },
        ],
      },
    ]);
  });

  it('leaves a row that already holds the normalised URL in place, even if newer', () => {
    const { plan } = apply([
      row('old', 'https://example.com/en/', 1),
      row('new', 'https://example.com/en', 2),
    ]);
    assert.deepEqual(plan.updates, []);
    assert.deepEqual(plan.collisions, [
      {
        url: 'https://example.com/en',
        keptId: 'new',
        rows: [{ id: 'old', url: 'https://example.com/en/' }],
      },
    ]);
  });

  it('never rewrites curated rows but reports user rows that collide with them', () => {
    const { plan } = apply([
      row('user', 'https://xn--rnek-4qa.example/tr/', 1),
      row('curated', 'https://xn--rnek-4qa.example/tr', 2, true),
      row('odd-curated', 'https://Curated.example/', 1, true),
    ]);
    // 'odd-curated' is not normalised but is curated, so it is left alone.
    assert.deepEqual(plan.updates, []);
    assert.deepEqual(plan.collisions, [
      {
        url: 'https://xn--rnek-4qa.example/tr',
        keptId: 'curated',
        rows: [{ id: 'user', url: 'https://xn--rnek-4qa.example/tr/' }],
      },
    ]);
  });

  it('reports rows whose URL does not parse and leaves them out', () => {
    const { plan } = apply([row('bad', 'haber sitesi', 1), row('ok', 'https://example.com/', 2)]);
    assert.deepEqual(plan.invalid, [{ id: 'bad', url: 'haber sitesi' }]);
    assert.deepEqual(plan.updates, []);
    const report = formatBackfillReport(plan);
    assert.match(report, /rewrote 0 source URL/);
    assert.match(report, /1 invalid URL\(s\), left unchanged:\n {2}bad: "haber sitesi"/);
  });

  it('lists collisions in the report', () => {
    const { plan } = apply([
      row('a', 'https://a.example/x/', 1),
      row('b', 'https://a.example/x', 2),
    ]);
    assert.equal(
      formatBackfillReport(plan, true),
      'would rewrite 0 source URL(s)\n' +
        '1 collision(s), left unchanged:\n' +
        '  a: https://a.example/x/ collides with b at https://a.example/x\n',
    );
  });
});

const url = process.env.DATABASE_URL;

describe('backfillSourceUrls (Postgres)', { skip: url ? false : 'DATABASE_URL not set' }, () => {
  let conn: ReturnType<typeof createDb>;
  const run = `${process.pid}-${Date.now()}`;
  const raw = {
    idn: `https://ÖRNEK-${run}.example/tr/`,
    path: `https://haber-${run}.example.com.tr/gündem/`,
    oldDup: `https://dup-${run}.example/en/`,
    newDup: `https://DUP-${run}.example/en`,
    invalid: `not a url ${run}`,
  };
  const ids: Record<keyof typeof raw, string> = {} as never;

  before(async () => {
    await runMigrations(url);
    conn = createDb(url);
    let day = 1;
    for (const key of Object.keys(raw) as (keyof typeof raw)[]) {
      const [r] = await conn.db
        .insert(sources)
        .values({
          name: 'Örnek Haber',
          url: raw[key],
          feedUrl: `https://feeds-${run}.example/${key}.xml`,
          country: 'TR',
          language: 'tr',
          createdAt: at(day++),
        })
        .returning({ id: sources.id });
      ids[key] = r!.id;
    }
  });

  after(async () => {
    if (!conn) return;
    await conn.db.delete(sources).where(inArray(sources.id, Object.values(ids)));
    await conn.close();
  });

  const urls = async () => {
    const rows = await conn.db
      .select({ id: sources.id, url: sources.url })
      .from(sources)
      .where(inArray(sources.id, Object.values(ids)));
    return Object.fromEntries(rows.map((r) => [r.id, r.url]));
  };

  it('normalises user rows, reports collisions and invalid URLs, and is idempotent', async () => {
    const onlyIds = Object.values(ids);
    const first = await backfillSourceUrls(url, { onlyIds });
    assert.equal(first.updates.length, 3);
    assert.deepEqual(first.collisions, [
      {
        url: `https://dup-${run}.example/en`,
        keptId: ids.oldDup,
        rows: [{ id: ids.newDup, url: raw.newDup }],
      },
    ]);
    assert.deepEqual(first.invalid, [{ id: ids.invalid, url: raw.invalid }]);

    const after1 = await urls();
    assert.equal(after1[ids.idn], normaliseHomepage(raw.idn));
    assert.match(after1[ids.idn]!, /^https:\/\/xn--/);
    assert.equal(after1[ids.path], `https://haber-${run}.example.com.tr/g%C3%BCndem`);
    assert.equal(after1[ids.oldDup], `https://dup-${run}.example/en`);
    assert.equal(after1[ids.newDup], raw.newDup, 'colliding row is kept, not deleted');
    assert.equal(after1[ids.invalid], raw.invalid);

    const second = await backfillSourceUrls(url, { onlyIds });
    assert.deepEqual(second.updates, []);
    assert.deepEqual(second.collisions, first.collisions);
    assert.deepEqual(await urls(), after1);
  });

  it('lets POST /sources find the existing row by its normalised site URL', async () => {
    // Same lookup and insert as createPgSourceStore (apps/api/src/sources/store.ts),
    // with a feed URL that differs so only the site URL can match.
    const siteUrl = normaliseHomepage(raw.idn);
    const found = await conn.db
      .select({ id: sources.id })
      .from(sources)
      .where(or(eq(sources.url, siteUrl), eq(sources.feedUrl, `https://other-${run}.example/rss`)));
    assert.deepEqual(found, [{ id: ids.idn }]);

    const inserted = await conn.db
      .insert(sources)
      .values({ name: 'Yeni', url: siteUrl, country: 'TR', language: 'tr' })
      .onConflictDoNothing()
      .returning({ id: sources.id });
    assert.deepEqual(inserted, []);
  });
});
