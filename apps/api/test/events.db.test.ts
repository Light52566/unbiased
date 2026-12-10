// GET /events against a real Postgres, migrated by @unbiased/db. Skipped without DATABASE_URL.
//
// The database is shared with other suites, so this suite's events are last seen on a random
// day far in the future: they are the newest events, and the first page holds only them.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
// Load the app first: it extends zod with `.openapi()` before the shared schemas are built.
import { createApp } from '../src/app.js';
import { connect, type Sql } from '../src/db.js';
import { EventPageSchema, makeListEvents, type EventPage } from '../src/events.js';

const url = process.env.DATABASE_URL;

describe.skipIf(!url)('GET /events on Postgres', () => {
  let sql: Sql;
  let app: ReturnType<typeof createApp>;
  const run = `${process.pid}-${Date.now()}`;
  // Rows this run inserted: afterAll deletes exactly these, never another run's.
  const inserted = { sources: [] as string[], events: [] as string[], articles: [] as string[] };
  const day = new Date(Date.UTC(3000, 0, 1) + Math.floor(Math.random() * 35_000) * 86_400_000);
  const at = (time: string) => `${day.toISOString().slice(0, 10)}T${time}Z`;
  const titles = {
    budget: 'Meclis bütçeyi kabul etti',
    storm: 'Storm hits the coast',
    rates: 'Faiz kararı / Rate decision',
  };

  const get = async (query: string): Promise<EventPage> => {
    const res = await app.request(`/events?${query}`);
    expect(res.status).toBe(200);
    return EventPageSchema.parse(await res.json());
  };
  const summary = (page: EventPage) => page.items.map((e) => [e.title, e.articleCount]);

  beforeAll(async () => {
    sql = connect(url)!;
    app = createApp({
      version: 'test',
      checkDb: async () => 'ok',
      listEvents: makeListEvents(sql),
    });
    const [source] = await sql<{ id: string }[]>`
      insert into sources (name, url, country, language)
      values ('Events test', ${`https://events-test.example/${run}`}, 'TR', 'tr') returning id`;
    inserted.sources.push(source!.id);
    const event = async (title: string, lastSeen: string, articles: [string, string][]) => {
      const [row] = await sql<{ id: string }[]>`
        insert into events (title, first_seen_at, last_seen_at)
        values (${title}, ${at('00:00:00')}::timestamptz, ${at(lastSeen)}::timestamptz)
        returning id`;
      inserted.events.push(row!.id);
      for (const [language, country] of articles) {
        const [link] = await sql<{ article_id: string }[]>`
          with a as (
            insert into articles (source_id, url, title, language, country, published_at)
            values (${source!.id}, ${`https://events-test.example/${run}/${crypto.randomUUID()}`},
              ${title}, ${language}, ${country}, ${at('00:00:00')}::timestamptz)
            returning id)
          insert into event_articles (event_id, article_id) select ${row!.id}, id from a
          returning article_id`;
        inserted.articles.push(link!.article_id);
      }
    };
    await event(titles.rates, '18:00:00', [
      ['tr', 'TR'],
      ['tr', 'TR'],
      ['en', 'US'],
    ]);
    // Inside the same millisecond as the next event: the cursor keeps microseconds.
    await event(titles.budget, '12:00:00.000999', [['tr', 'TR']]);
    await event(titles.storm, '12:00:00.000500', [['en', 'US']]);
  });

  afterAll(async () => {
    if (!sql) return;
    await sql`delete from articles where id = any(${inserted.articles}::uuid[])`;
    await sql`delete from events where id = any(${inserted.events}::uuid[])`;
    await sql`delete from sources where id = any(${inserted.sources}::uuid[])`;
    await sql.end({ timeout: 1 });
  });

  it('lists the newest events with every article counted', async () => {
    const page = await get('limit=3');
    expect(summary(page)).toEqual([
      [titles.rates, 3],
      [titles.budget, 1],
      [titles.storm, 1],
    ]);
    expect(page.items[0]?.lastSeenAt).toBe(at('18:00:00.000'));
  });

  it('keeps only events with a matching article and counts only those', async () => {
    const page = await get('countries=TR&languages=tr&limit=2');
    expect(summary(page)).toEqual([
      [titles.rates, 2],
      [titles.budget, 1],
    ]);
  });

  it('pages without gaps or repeats inside one millisecond', async () => {
    const first = await get('limit=2');
    const second = await get(`limit=1&cursor=${first.nextCursor}`);
    expect(summary(second)).toEqual([[titles.storm, 1]]);
  });
});
