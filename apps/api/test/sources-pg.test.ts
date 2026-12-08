import { afterAll, describe, expect, it } from 'vitest';
import { connect } from '../src/db.js';
import { createPgSourceStore } from '../src/sources/store.js';

// CI's node job provides a migrated Postgres via DATABASE_URL.
const url = process.env.DATABASE_URL;
const sql = url ? connect(url) : undefined;
const suffix = Math.random().toString(36).slice(2);
const siteUrl = `https://pg-test-${suffix}.example.com.tr/`;
const feedUrl = `${siteUrl}rss`;
// Two feeds on one shared feed host: discovery stores each feed URL as its site URL.
const sharedHost = `https://feeds-${suffix}.feedburner.example/`;
const sharedFeeds = [`${sharedHost}ornek-gazete`, `${sharedHost}example-news`];

describe.skipIf(!sql)('createPgSourceStore (Postgres)', () => {
  afterAll(async () => {
    await sql!`delete from sources where url in ${sql!([siteUrl, ...sharedFeeds])}`;
    await sql!.end({ timeout: 1 });
  });

  it('inserts a non-curated source, filters it, and does not duplicate it', async () => {
    const store = createPgSourceStore(sql!);
    const first = await store.addUserSource({
      name: 'Örnek Gazete',
      url: siteUrl,
      feedUrl,
      country: 'TR',
      language: 'tr',
    });
    expect(first.created).toBe(true);
    expect(first.source).toMatchObject({ name: 'Örnek Gazete', isCurated: false, country: 'TR' });

    const again = await store.addUserSource({
      name: 'Other',
      url: siteUrl,
      feedUrl,
      country: 'TR',
      language: 'tr',
    });
    expect(again).toEqual({ source: first.source, created: false });

    expect(await store.findByUrl('https://nope.example/', feedUrl)).toEqual(first.source);
    const tr = await store.list({ country: 'TR', language: 'tr' });
    expect(tr.map((s) => s.id)).toContain(first.source.id);
    const us = await store.list({ country: 'US' });
    expect(us.map((s) => s.id)).not.toContain(first.source.id);
  });

  it('keeps two feeds from one shared host as two rows', async () => {
    const store = createPgSourceStore(sql!);
    const add = (url: string, name: string, country: string, language: string) =>
      store.addUserSource({ name, url, feedUrl: url, country, language });
    const tr = await add(sharedFeeds[0]!, 'Örnek Gazete', 'TR', 'tr');
    const en = await add(sharedFeeds[1]!, 'Example News', 'US', 'en');
    expect([tr.created, en.created]).toEqual([true, true]);
    expect(tr.source.id).not.toBe(en.source.id);

    const again = await add(sharedFeeds[0]!, 'Other', 'TR', 'tr');
    expect(again).toEqual({ source: tr.source, created: false });
    const rows = await sql!`select id from sources where url in ${sql!(sharedFeeds)}`;
    expect(rows).toHaveLength(2);
  });
});
