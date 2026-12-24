// Integration tests against a real Postgres + pgvector (CI service, or the compose database).
// Skipped when DATABASE_URL is not set.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { fileURLToPath } from 'node:url';

import { CATEGORIES } from '@unbiased/shared';
import { and, eq, inArray, or, sql } from 'drizzle-orm';

import { createDb } from './client.ts';
import { runMigrations } from './migrate.ts';
import {
  articles,
  articleScores,
  EMBEDDING_DIMENSIONS,
  rawItems,
  sources,
  topics,
} from './schema.ts';
import { seed } from './seed.ts';
import { loadSourceLists } from './source-list.ts';

const url = process.env.DATABASE_URL;

describe('database', { skip: url ? false : 'DATABASE_URL not set' }, () => {
  let conn: ReturnType<typeof createDb>;
  let sourceId: string;
  let articleId: string;
  const run = `${process.pid}-${Date.now()}`;

  before(async () => {
    // Running twice proves migrate and seed are idempotent.
    await runMigrations(url);
    await runMigrations(url);
    await seed(url);
    await seed(url);
    conn = createDb(url);

    // Turkish fixture: the schema must not assume English.
    const [source] = await conn.db
      .insert(sources)
      .values({
        name: 'Örnek Gazete',
        url: `https://ornek.example/${run}`,
        country: 'TR',
        language: 'tr',
        ownership: 'Örnek Medya A.Ş.',
        isCurated: true,
      })
      .returning();
    sourceId = source!.id;

    const [article] = await conn.db
      .insert(articles)
      .values({
        sourceId,
        url: `https://ornek.example/${run}/haber`,
        title: 'Merkez Bankası faiz kararını açıkladı',
        language: 'tr',
        country: 'TR',
        publishedAt: new Date('2026-12-01T09:00:00+03:00'),
        embedding: Array.from({ length: EMBEDDING_DIMENSIONS }, (_, i) => (i % 7) / 7),
      })
      .returning();
    articleId = article!.id;
  });

  after(async () => {
    if (!conn) return;
    if (sourceId) await conn.db.delete(sources).where(eq(sources.id, sourceId));
    await conn.close();
  });

  it('has the vector extension and the HNSW index', async () => {
    const ext = await conn.db.execute(sql`SELECT 1 FROM pg_extension WHERE extname = 'vector'`);
    assert.equal(ext.length, 1);
    const idx = await conn.db.execute(
      sql`SELECT indexdef FROM pg_indexes WHERE indexname = 'articles_embedding_hnsw_idx'`,
    );
    assert.match(String(idx[0]?.indexdef), /USING hnsw .*vector_cosine_ops/);
  });

  it('seeds the reader-facing categories with their labels', async () => {
    const ids = CATEGORIES.map((c) => c.id);
    const rows = await conn.db.select().from(topics).where(inArray(topics.id, ids));
    assert.equal(rows.length, CATEGORIES.length);
    assert.equal(rows.find((r) => r.id === 'economy')?.name.tr, 'Ekonomi');
  });

  it('keeps old scores when a new scorer version scores the same article and axis', async () => {
    const base = { articleId, axisId: 'economic' as const, confidence: 0.8, evidence: [] };
    await conn.db.insert(articleScores).values({ ...base, scorerVersion: 'test@1', value: -0.5 });
    await conn.db.insert(articleScores).values({ ...base, scorerVersion: 'test@2', value: 0.25 });

    const rows = await conn.db
      .select()
      .from(articleScores)
      .where(and(eq(articleScores.articleId, articleId), eq(articleScores.axisId, 'economic')));
    assert.deepEqual(rows.map((r) => [r.scorerVersion, r.value]).sort(), [
      ['test@1', -0.5],
      ['test@2', 0.25],
    ]);
  });

  it('rejects a second score with the same scorer version', async () => {
    const row = {
      articleId,
      axisId: 'social' as const,
      scorerVersion: 'test@1',
      value: 0,
      confidence: 0.5,
    };
    await conn.db.insert(articleScores).values(row);
    await assert.rejects(conn.db.insert(articleScores).values({ ...row, value: 0.9 }));
  });

  it('rejects scores outside -1..1', async () => {
    await assert.rejects(
      conn.db.insert(articleScores).values({
        articleId,
        axisId: 'government_alignment',
        scorerVersion: 'test@1',
        value: 1.5,
        confidence: 0.5,
      }),
    );
  });

  it('allows one source per feed URL and any number without a feed', async () => {
    const base = { country: 'TR', language: 'tr', name: 'Örnek Haber' };
    const site = (n: number) => `https://feed-key-${run}-${n}.example.com.tr/`;
    const feedUrl = `https://feed-key-${run}.example.com.tr/rss`;
    try {
      await conn.db.insert(sources).values([
        { ...base, url: site(1), feedUrl },
        { ...base, url: site(2) },
        { ...base, url: site(3) },
      ]);
      await assert.rejects(
        conn.db.insert(sources).values({ ...base, url: site(4), feedUrl }),
        (err: unknown) =>
          /sources_feed_url_key/.test(String((err as { cause?: unknown }).cause ?? err)),
      );
    } finally {
      await conn.db.delete(sources).where(sql`${sources.url} LIKE ${`%feed-key-${run}%`}`);
    }
  });

  it('seeds curated sources from YAML idempotently', async () => {
    const sourcesDir = fileURLToPath(new URL('./fixtures/sources/valid/', import.meta.url));
    const urls = loadSourceLists(sourcesDir).map((s) => s.homepage);
    try {
      await seed(url, { sourcesDir });
      await seed(url, { sourcesDir });
      const rows = await conn.db.select().from(sources).where(inArray(sources.url, urls));
      assert.equal(rows.length, urls.length);
      const tr = rows.find((r) => r.url === 'https://ornek-gazete.example.com.tr/');
      assert.equal(tr?.language, 'tr');
      assert.equal(tr?.ownership, 'Örnek Medya Grubu');
      assert.equal(tr?.kind, 'newspaper');
      assert.equal(tr?.isCurated, true);
      assert.equal(tr?.priorRatings[0]?.rater, 'Örnek Medya Gözlemevi');
    } finally {
      await conn.db.delete(sources).where(inArray(sources.url, urls));
    }
  });

  it('takes the free list from YAML once, then keeps what the dashboard chose', async () => {
    const sourcesDir = fileURLToPath(new URL('../../../data/sources/', import.meta.url));
    const sabah = eq(sources.url, 'https://www.sabah.com.tr/'); // free_plan: true
    const birgun = eq(sources.url, 'https://www.birgun.net/'); // not on the free list
    const free = async (where: typeof sabah) =>
      (await conn.db.select({ free: sources.inFreePlan }).from(sources).where(where))[0]?.free;
    // As on a database from before the column: nothing chosen yet.
    await conn.db.update(sources).set({ inFreePlan: null }).where(or(sabah, birgun));
    await seed(url, { sourcesDir });
    assert.deepEqual([await free(sabah), await free(birgun)], [true, false]);
    try {
      await conn.db.update(sources).set({ inFreePlan: false }).where(sabah);
      await conn.db.update(sources).set({ inFreePlan: true }).where(birgun);
      await seed(url, { sourcesDir });
      assert.deepEqual([await free(sabah), await free(birgun)], [false, true]);
    } finally {
      await conn.db.update(sources).set({ inFreePlan: null }).where(or(sabah, birgun));
      await seed(url, { sourcesDir });
    }
  });

  it('seeds a list with no prior ratings, clearing ratings that were removed', async () => {
    const fixture = (name: string) =>
      fileURLToPath(new URL(`./fixtures/sources/${name}/`, import.meta.url));
    const urls = loadSourceLists(fixture('no-ratings')).map((s) => s.homepage);
    try {
      await seed(url, { sourcesDir: fixture('valid') });
      const result = await seed(url, { sourcesDir: fixture('no-ratings') });
      assert.equal(result.sources, urls.length);
      const rows = await conn.db.select().from(sources).where(inArray(sources.url, urls));
      assert.equal(rows.length, urls.length);
      for (const row of rows) assert.deepEqual(row.priorRatings, [], row.url);
    } finally {
      await conn.db.delete(sources).where(
        inArray(
          sources.url,
          loadSourceLists(fixture('valid')).map((s) => s.homepage),
        ),
      );
    }
  });

  it('moves a feed URL from a user-added source to the curated entry that lists it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sources-'));
    const curated = `https://feed-claim-${run}.example.com.tr/`;
    const userAdded = `https://feed-claim-${run}-user.example.com.tr/`;
    const feedUrl = `https://feed-claim-${run}.example.com.tr/rss`;
    const like = sql`${sources.url} LIKE ${`%feed-claim-${run}%`}`;
    try {
      const [user] = await conn.db
        .insert(sources)
        .values({
          name: 'Kullanıcı Kaynağı',
          url: userAdded,
          country: 'TR',
          language: 'tr',
          feedUrl,
        })
        .returning();
      writeFileSync(
        join(dir, 'tr.yaml'),
        `sources:\n  - { name: Örnek Haber, homepage: "${curated}", feed_url: "${feedUrl}", kind: digital, country: TR, language: tr, owner: null }\n`,
      );
      const result = await seed(url, { sourcesDir: dir });
      assert.deepEqual(result.releasedFeeds, [{ url: userAdded, feedUrl }]);
      // Idempotent: nothing left to release on the second run.
      assert.deepEqual((await seed(url, { sourcesDir: dir })).releasedFeeds, []);

      const rows = await conn.db.select().from(sources).where(like);
      const byUrl = new Map(rows.map((r) => [r.url, r]));
      assert.equal(byUrl.get(curated)?.feedUrl, feedUrl);
      assert.equal(byUrl.get(curated)?.isCurated, true);
      // The user-added row is kept (with its id, so its articles survive) but loses the feed.
      assert.equal(byUrl.get(userAdded)?.id, user!.id);
      assert.equal(byUrl.get(userAdded)?.feedUrl, null);
    } finally {
      await conn.db.delete(sources).where(like);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('seeds two curated entries that swap feed URLs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sources-'));
    const site = (n: number) => `https://feed-swap-${run}-${n}.example.com.tr/`;
    const feed = (n: number) => `https://feed-swap-${run}-${n}.example.com.tr/rss`;
    const list = (a: number, b: number) =>
      `sources:\n` +
      `  - { name: Bir, homepage: "${site(1)}", feed_url: "${feed(a)}", kind: digital, country: TR, language: tr, owner: null }\n` +
      `  - { name: İki, homepage: "${site(2)}", feed_url: "${feed(b)}", kind: digital, country: TR, language: tr, owner: null }\n`;
    const like = sql`${sources.url} LIKE ${`%feed-swap-${run}%`}`;
    try {
      writeFileSync(join(dir, 'tr.yaml'), list(1, 2));
      await seed(url, { sourcesDir: dir });
      writeFileSync(join(dir, 'tr.yaml'), list(2, 1));
      await seed(url, { sourcesDir: dir });
      const rows = await conn.db.select().from(sources).where(like);
      assert.deepEqual(rows.map((r) => [r.url, r.feedUrl]).sort(), [
        [site(1), feed(2)],
        [site(2), feed(1)],
      ]);
    } finally {
      await conn.db.delete(sources).where(like);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('a curated source whose homepage changed (previous_homepages)', () => {
    const entry = (name: string, homepage: string, feed: string | null, previous?: string) =>
      `  - { name: ${name}, homepage: "${homepage}", feed_url: ${feed ? `"${feed}"` : 'null'}, ` +
      `kind: digital, country: TR, language: tr, owner: null` +
      `${previous ? `, previous_homepages: ["${previous}"]` : ''} }\n`;

    const setup = (tag: string) => {
      const dir = mkdtempSync(join(tmpdir(), 'sources-'));
      const oldHome = `https://${tag}-${run}-eski.example.com.tr/`;
      const newHome = `https://${tag}-${run}-yeni.example.com.tr/`;
      const like = sql`${sources.url} LIKE ${`%${tag}-${run}-%`}`;
      const write = (body: string) => writeFileSync(join(dir, 'tr.yaml'), `sources:\n${body}`);
      const addArticle = (source: string, slug: string) =>
        conn.db
          .insert(articles)
          .values({
            sourceId: source,
            url: `${oldHome}${slug}`,
            title: 'Seçim sonuçları açıklandı',
            language: 'tr',
            country: 'TR',
            publishedAt: new Date('2026-12-01T09:00:00+03:00'),
          })
          .returning();
      const cleanup = async () => {
        await conn.db.delete(sources).where(like);
        rmSync(dir, { recursive: true, force: true });
      };
      return { dir, oldHome, newHome, like, write, addArticle, cleanup };
    };

    it('moves the old row to the new homepage, keeping its id and articles', async () => {
      const t = setup('rename-move');
      try {
        t.write(entry('Eski Gazete', t.oldHome, null));
        await seed(url, { sourcesDir: t.dir });
        const [old] = await conn.db.select().from(sources).where(t.like);
        const [article] = await t.addArticle(old!.id, 'haber');

        t.write(entry('Yeni Gazete', t.newHome, `${t.newHome}rss`, t.oldHome));
        const result = await seed(url, { sourcesDir: t.dir });
        assert.deepEqual(result.renamed, [{ from: t.oldHome, to: t.newHome, action: 'moved' }]);
        // Idempotent: nothing left under the old homepage.
        assert.deepEqual((await seed(url, { sourcesDir: t.dir })).renamed, []);

        const rows = await conn.db.select().from(sources).where(t.like);
        assert.deepEqual(
          rows.map((r) => [r.id, r.url, r.name, r.feedUrl, r.isCurated]),
          [[old!.id, t.newHome, 'Yeni Gazete', `${t.newHome}rss`, true]],
        );
        const [kept] = await conn.db.select().from(articles).where(eq(articles.id, article!.id));
        assert.equal(kept?.sourceId, old!.id);
      } finally {
        await t.cleanup();
      }
    });

    it('merges the old row into a row already seeded under the new homepage', async () => {
      // The #296 case: the list was re-seeded after the rename, before previous_homepages.
      const t = setup('rename-merge');
      try {
        t.write(entry('Eski Gazete', t.oldHome, null));
        await seed(url, { sourcesDir: t.dir });
        t.write(entry('Yeni Gazete', t.newHome, `${t.newHome}rss`));
        await seed(url, { sourcesDir: t.dir });
        const before = await conn.db.select().from(sources).where(t.like);
        assert.equal(before.length, 2, 'without previous_homepages a stale row is left');
        const oldRow = before.find((r) => r.url === t.oldHome)!;
        const newRow = before.find((r) => r.url === t.newHome)!;
        const [oldArticle] = await t.addArticle(oldRow.id, 'eski-haber');
        const [newArticle] = await t.addArticle(newRow.id, 'yeni-haber');
        // One raw item only the old row has, one both have (same guid).
        const raw = (sourceId: string, guid: string) => ({
          sourceId,
          guid,
          url: `${t.oldHome}${guid}`,
          title: 'Haber',
          language: 'tr',
          country: 'TR',
          publishedAt: new Date('2026-12-01T09:00:00+03:00'),
        });
        await conn.db
          .insert(rawItems)
          .values([raw(oldRow.id, 'only-old'), raw(oldRow.id, 'both'), raw(newRow.id, 'both')]);

        t.write(entry('Yeni Gazete', t.newHome, `${t.newHome}rss`, t.oldHome));
        const result = await seed(url, { sourcesDir: t.dir });
        assert.deepEqual(result.renamed, [{ from: t.oldHome, to: t.newHome, action: 'merged' }]);

        const rows = await conn.db.select().from(sources).where(t.like);
        assert.deepEqual(
          rows.map((r) => [r.id, r.url]),
          [[newRow.id, t.newHome]],
        );
        const moved = await conn.db
          .select()
          .from(articles)
          .where(inArray(articles.id, [oldArticle!.id, newArticle!.id]));
        assert.equal(moved.length, 2, 'no article was deleted');
        assert.ok(moved.every((a) => a.sourceId === newRow.id));
        const items = await conn.db
          .select({ guid: rawItems.guid })
          .from(rawItems)
          .where(eq(rawItems.sourceId, newRow.id));
        assert.deepEqual(items.map((i) => i.guid).sort(), ['both', 'only-old']);
      } finally {
        await t.cleanup();
      }
    });
  });

  it('keeps one row when a list switches between spellings of a homepage', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sources-'));
    const host = `respelled-${run}.example.com.tr`;
    const list = (name: string, homepage: string) =>
      `sources:\n  - { name: ${name}, homepage: "${homepage}", feed_url: null, kind: digital, country: TR, language: tr, owner: null }\n`;
    try {
      writeFileSync(join(dir, 'tr.yaml'), list('Örnek Haber', `https://${host}/`));
      await seed(url, { sourcesDir: dir });
      writeFileSync(
        join(dir, 'tr.yaml'),
        list('Örnek Haber Sitesi', `https://${host.toUpperCase()}:443`),
      );
      await seed(url, { sourcesDir: dir });
      const rows = await conn.db
        .select()
        .from(sources)
        .where(sql`lower(${sources.url}) LIKE ${`%${host}%`}`);
      assert.deepEqual(
        rows.map((r) => [r.url, r.name]),
        [[`https://${host}/`, 'Örnek Haber Sitesi']],
      );
    } finally {
      await conn.db.delete(sources).where(sql`lower(${sources.url}) LIKE ${`%${host}%`}`);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
