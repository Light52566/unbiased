import { afterAll, describe, expect, it } from 'vitest';
import { connect } from '../src/db.js';
import { createPgSourceStore } from '../src/sources/store.js';

// CI's node job provides a migrated Postgres via DATABASE_URL.
const url = process.env.DATABASE_URL;
const sql = url ? connect(url) : undefined;
const suffix = Math.random().toString(36).slice(2);
const siteUrl = `https://pg-test-${suffix}.example.com.tr/`;
const feedUrl = `${siteUrl}rss`;

describe.skipIf(!sql)('createPgSourceStore (Postgres)', () => {
  afterAll(async () => {
    await sql!`delete from sources where url = ${siteUrl}`;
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
});
