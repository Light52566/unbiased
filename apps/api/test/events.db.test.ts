// GET /events against a real Postgres, migrated by @unbiased/db. Skipped without DATABASE_URL.
//
// The database is shared with other suites, so this suite's events are last seen on a random
// day far in the future: they are the newest events, and the first page holds only them.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
// Load the app first: it extends zod with `.openapi()` before the shared schemas are built.
import { createApp } from '../src/app.js';
import { connect, type Sql } from '../src/db.js';
import {
  EVENT_LIST_WINDOW_DAYS,
  EventDetailSchema,
  EventPageSchema,
  makeGetEvent,
  makeListEvents,
  type EventPage,
} from '../src/events.js';
import { seedAxes } from './seed-axes.js';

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
    // Three articles, all from one outlet: never listed.
    quake: 'Deprem bölgesinde yeni konutlar teslim edildi',
  };

  const eventIds: Record<string, string> = {};

  const get = async (query: string): Promise<EventPage> => {
    const res = await app.request(`/events?${query}`);
    expect(res.status).toBe(200);
    return EventPageSchema.parse(await res.json());
  };
  const summary = (page: EventPage) =>
    page.items.map((e) => [e.title, e.articleCount, e.sourceCount]);

  beforeAll(async () => {
    sql = connect(url)!;
    app = createApp({
      version: 'test',
      checkDb: async () => 'ok',
      listEvents: makeListEvents(sql),
      getEvent: makeGetEvent(sql),
    });
    await seedAxes(sql);
    // Two outlets: an event is listed only when both cover it.
    for (const [name, country, language] of [
      ['Events test', 'TR', 'tr'],
      ['Events test 2', 'US', 'en'],
    ]) {
      const [source] = await sql<{ id: string }[]>`
        insert into sources (name, url, country, language)
        values (${name!}, ${`https://events-test.example/${run}/${name}`}, ${country!},
          ${language!}) returning id`;
      inserted.sources.push(source!.id);
    }
    await event(titles.rates, at('18:00:00'), [
      ['tr', 'TR', 0],
      ['tr', 'TR', 1],
      ['en', 'US', 1],
    ]);
    // Newer than budget and storm: paging must skip it without losing either.
    await event(titles.quake, at('15:00:00'), [
      ['tr', 'TR', 0],
      ['tr', 'TR', 0],
      ['tr', 'TR', 0],
    ]);
    // Inside the same millisecond as the next event: the cursor keeps microseconds.
    await event(titles.budget, at('12:00:00.000999'), [
      ['tr', 'TR', 0],
      ['tr', 'TR', 1],
    ]);
    await event(titles.storm, at('12:00:00.000500'), [
      ['en', 'US', 0],
      ['en', 'US', 1],
    ]);
  });

  /** Inserts an event last seen at `lastSeen` with one article per [language, country, source]. */
  const event = async (
    title: string,
    lastSeen: string,
    articles: [string, string, number][],
  ): Promise<string> => {
    const [row] = await sql<{ id: string }[]>`
      insert into events (title, first_seen_at, last_seen_at)
      values (${title}, ${lastSeen}::timestamptz, ${lastSeen}::timestamptz)
      returning id`;
    inserted.events.push(row!.id);
    eventIds[title] = row!.id;
    for (const [language, country, source] of articles)
      await member(row!.id, title, language, country, source);
    return row!.id;
  };

  const member = async (
    eventId: string,
    title: string,
    language: string,
    country: string,
    source: number,
  ) => {
    const [link] = await sql<{ article_id: string }[]>`
      with a as (
        insert into articles (source_id, url, title, language, country, published_at)
        values (${inserted.sources[source]!},
          ${`https://events-test.example/${run}/${crypto.randomUUID()}`},
          ${title}, ${language}, ${country}, ${at('00:00:00')}::timestamptz)
        returning id)
      insert into event_articles (event_id, article_id) select ${eventId}, id from a
      returning article_id`;
    inserted.articles.push(link!.article_id);
  };

  afterAll(async () => {
    if (!sql) return;
    await sql`delete from articles where id = any(${inserted.articles}::uuid[])`;
    await sql`delete from events where id = any(${inserted.events}::uuid[])`;
    await sql`delete from sources where id = any(${inserted.sources}::uuid[])`;
    await sql.end({ timeout: 1 });
  });

  it('lists the newest events with every article and source counted', async () => {
    const page = await get('limit=3');
    expect(summary(page)).toEqual([
      [titles.rates, 3, 2],
      [titles.budget, 2, 2],
      [titles.storm, 2, 2],
    ]);
    expect(page.items[0]?.lastSeenAt).toBe(at('18:00:00.000'));
  });

  it('keeps only events with a matching article and counts only those', async () => {
    const page = await get('countries=TR&languages=tr&limit=2');
    expect(summary(page)).toEqual([
      [titles.rates, 2, 2],
      [titles.budget, 2, 2],
    ]);
  });

  it('leaves out a one-source event, however many articles it has', async () => {
    const page = await get('limit=100');
    expect(page.items.map((e) => e.id)).not.toContain(eventIds[titles.quake]);
    // A direct link still opens it.
    const res = await app.request(`/events/${eventIds[titles.quake]}`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).not.toHaveProperty('sourceCount');
    expect(EventDetailSchema.parse(body)).toMatchObject({ title: titles.quake, articleCount: 3 });
  });

  it('counts sources after the filter', async () => {
    // Rates has one US article, from one outlet: not enough for a US reader.
    const page = await get('countries=US&limit=2');
    expect(summary(page)).toEqual([[titles.storm, 2, 2]]);
  });

  it('pages without gaps or repeats inside one millisecond', async () => {
    const first = await get('limit=2');
    const second = await get(`limit=1&cursor=${first.nextCursor}`);
    expect(summary(second)).toEqual([[titles.storm, 2, 2]]);
  });

  it('pages past a one-source event without losing the next one', async () => {
    const first = await get('limit=1');
    expect(summary(first)).toEqual([[titles.rates, 3, 2]]);
    const second = await get(`limit=1&cursor=${first.nextCursor}`);
    expect(summary(second)).toEqual([[titles.budget, 2, 2]]);
  });

  describe('the recent window', () => {
    // A cursor just past `lastSeen`: the first item is this event if it is listed.
    const firstFrom = async (lastSeen: string) => {
      const page = await makeListEvents(sql)({
        limit: 1,
        cursor: { publishedAt: lastSeen, id: 'ffffffff-ffff-ffff-ffff-ffffffffffff' },
      });
      return page.items[0];
    };
    const ago = async (interval: string) => {
      const [row] = await sql<{ at: string }[]>`
        select to_char((now() - ${interval}::interval) at time zone 'UTC',
          'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at`;
      return row!.at;
    };

    it(`leaves out events without a new story in ${EVENT_LIST_WINDOW_DAYS} days`, async () => {
      const lastSeen = await ago(`${EVENT_LIST_WINDOW_DAYS} days 1 hour`);
      const id = await event('Seçim takvimi açıklandı', lastSeen, [
        ['tr', 'TR', 0],
        ['tr', 'TR', 1],
      ]);
      expect((await firstFrom(lastSeen))?.id).not.toBe(id);

      // A new story brings it back, counted with every member.
      const now = await ago('1 hour');
      await member(id, 'Seçim takvimi Resmi Gazete’de', 'tr', 'TR', 0);
      await sql`update events set last_seen_at = ${now}::timestamptz where id = ${id}::uuid`;
      expect(await firstFrom(now)).toMatchObject({ id, articleCount: 3, sourceCount: 2 });
    });
  });

  it('returns one event with its articles, outlet scores, spread and blindspot', async () => {
    // The rates event's three articles, inserted first.
    const [left, nearLeft, centre] = inserted.articles;
    const score = (articleId: string, version: string, value: number, at: string) =>
      sql`insert into article_scores
          (article_id, axis_id, scorer_version, value, confidence, created_at)
        values (${articleId}, 'economic', ${version}, ${value}, 0.8, ${at}::timestamptz)`;
    // The older blend sits on the right; only the latest one counts.
    await score(left!, 'blend@1.0.0+old', 0.9, '2026-01-01T00:00:00Z');
    await score(left!, 'blend@1.0.0+new', -0.8, '2026-02-01T00:00:00Z');
    await score(nearLeft!, 'blend@1.0.0+new', -0.5, '2026-02-01T00:00:00Z');
    await score(centre!, 'blend@1.0.0+new', 0.1, '2026-02-01T00:00:00Z');

    const res = await app.request(`/events/${eventIds[titles.rates]}`);
    expect(res.status).toBe(200);
    const event = EventDetailSchema.parse(await res.json());
    expect(event.title).toBe(titles.rates);
    expect(event.articleCount).toBe(3);
    expect(event.articles.map((a) => a.id).sort()).toEqual([left, nearLeft, centre].sort());
    expect(new Set(event.articles.map((a) => a.source.name))).toEqual(
      new Set(['Events test', 'Events test 2']),
    );
    const leftScore = event.articles
      .find((a) => a.id === left)!
      .scores.find((s) => s.axis === 'economic');
    expect(leftScore).toMatchObject({ score: -0.8, scorerVersion: 'blend@1.0.0+new' });

    const economic = event.spread.find((s) => s.axis === 'economic')!;
    expect(economic.scoredCount).toBe(3);
    expect(economic.shares.map((x) => Math.round(x * 3))).toEqual([1, 1, 1, 0, 0]);
    // Nothing on the right, but 3 scored articles is under BLINDSPOT_MIN_SCORED.
    expect(economic.blindspot).toBeNull();
    expect(event.spread.find((s) => s.axis === 'social')).toMatchObject({
      scoredCount: 0,
      blindspot: null,
    });
    expect(event.blindspot).toBe(false);
  });

  it('pages member articles while spread covers every member', async () => {
    // Runs after the test above, so the rates event has three scored articles. Same
    // published_at: paging falls back to id order, so ties are neither skipped nor repeated.
    const detail = async (query: string) => {
      const res = await app.request(`/events/${eventIds[titles.rates]}?${query}`);
      expect(res.status).toBe(200);
      return EventDetailSchema.parse(await res.json());
    };
    const all = await detail('limit=100');
    expect(all.nextCursor).toBeNull();

    const first = await detail('limit=2');
    expect(first.articles.map((a) => a.id)).toEqual(all.articles.slice(0, 2).map((a) => a.id));
    expect(first.nextCursor).not.toBeNull();
    const second = await detail(`limit=2&cursor=${first.nextCursor}`);
    expect(second.articles.map((a) => a.id)).toEqual(all.articles.slice(2).map((a) => a.id));
    expect(second.nextCursor).toBeNull();

    // Spread, blindspot and count describe the whole event on every page.
    for (const page of [first, second]) {
      expect(page.articleCount).toBe(3);
      expect(page.spread).toEqual(all.spread);
      expect(page.blindspot).toBe(all.blindspot);
    }
    expect(second.spread.find((s) => s.axis === 'economic')?.scoredCount).toBe(3);
  });

  it('redirects an event the merge absorbed to the surviving event', async () => {
    // Deleted with the surviving event in afterAll (on delete cascade).
    const absorbed = crypto.randomUUID();
    const kept = eventIds[titles.rates]!;
    await sql`insert into event_redirects (from_event_id, to_event_id) values (${absorbed}, ${kept})`;
    const res = await app.request(`/events/${absorbed}?limit=2`);
    expect(res.status).toBe(301);
    expect(res.headers.get('location')).toBe(`${kept}?limit=2`);
    const followed = await app.request(`/events/${kept}?limit=2`);
    expect(EventDetailSchema.parse(await followed.json()).title).toBe(titles.rates);
  });

  it('reads one snapshot when membership changes between reads', async () => {
    // After the member-id read resolves, a second connection adds an article to the event and
    // commits. Without one transaction the page would see it while articleCount would not.
    const storm = eventIds[titles.storm]!;
    let added: string | undefined;
    const addMember = async () => {
      const [link] = await sql<{ article_id: string }[]>`
        with a as (
          insert into articles (source_id, url, title, language, country, published_at)
          values (${inserted.sources[0]!}, ${`https://events-test.example/${run}/late`},
            'Fırtına sahili vurdu', 'tr', 'TR', ${at('01:00:00')}::timestamptz)
          returning id)
        insert into event_articles (event_id, article_id) select ${storm}, id from a
        returning article_id`;
      added = link!.article_id;
      inserted.articles.push(added);
    };
    const isMemberRead = (args: unknown[]) =>
      Array.isArray(args[0]) &&
      String(args[0][0]).includes('select article_id from event_articles');
    // Proxies the pool and any transaction it begins; only the member-id query is delayed.
    const intercept = <T extends object>(target: T): T =>
      new Proxy(target, {
        apply(fn, self, args: unknown[]) {
          const query = Reflect.apply(fn as (...a: unknown[]) => unknown, self, args);
          if (!isMemberRead(args)) return query;
          const rows = (query as Promise<unknown>).then(async (r) => {
            await addMember();
            return r;
          });
          return { then: rows.then.bind(rows) };
        },
        get(obj, prop, receiver) {
          if (prop !== 'begin') return Reflect.get(obj, prop, receiver);
          return (...args: unknown[]) => {
            const cb = args.pop() as (tx: object) => unknown;
            return (obj as unknown as Sql).begin(
              ...(args as [string]),
              (tx) => cb(intercept(tx)) as Promise<unknown>,
            );
          };
        },
      });

    const event = await makeGetEvent(intercept(sql))(storm, { limit: 100 });
    expect(added).toBeDefined();
    expect(event).toMatchObject({ articleCount: 2 });
    const detail = event as { articles: { id: string }[]; articleCount: number };
    expect(detail.articles.map((a) => a.id)).not.toContain(added);
    expect(detail.articles).toHaveLength(detail.articleCount);

    // The next request sees the new member everywhere.
    const after = EventDetailSchema.parse(
      await (await app.request(`/events/${storm}?limit=100`)).json(),
    );
    expect(after.articleCount).toBe(3);
    expect(after.articles.map((a) => a.id)).toContain(added);
  });

  describe('an event without a stored title', () => {
    const untitled = {
      en: 'Central bank raises rates',
      trBest: 'Merkez bankası faiz artırımına gitti',
      trLater: 'Merkez bankası faizi artırdı',
      trUnscored: 'Faiz kararı açıklandı',
    };
    let id: string;

    beforeAll(async () => {
      // Last seen before the other events, so the paging tests above keep their pages.
      const [row] = await sql<{ id: string }[]>`
        insert into events (first_seen_at, last_seen_at)
        values (${at('00:00:00')}::timestamptz, ${at('06:00:00')}::timestamptz)
        returning id`;
      id = row!.id;
      inserted.events.push(id);
      // Two outlets among the Turkish members too, so it is listed with languages=tr.
      const members: [string, string, string, number | null, string, number][] = [
        [untitled.en, 'en', 'US', 0.95, '03:00:00', 1],
        [untitled.trLater, 'tr', 'TR', 0.8, '02:00:00', 1],
        // Ties with the one above on similarity; published earlier, so it is the tr pick.
        [untitled.trBest, 'tr', 'TR', 0.8, '01:00:00', 0],
        [untitled.trUnscored, 'tr', 'TR', null, '00:30:00', 0],
      ];
      for (const [title, language, country, similarity, published, source] of members) {
        const [link] = await sql<{ article_id: string }[]>`
          with a as (
            insert into articles (source_id, url, title, language, country, published_at)
            values (${inserted.sources[source]!},
              ${`https://events-test.example/${run}/${crypto.randomUUID()}`},
              ${title}, ${language}, ${country}, ${at(published)}::timestamptz)
            returning id)
          insert into event_articles (event_id, article_id, similarity)
          select ${id}, id, ${similarity}::real from a
          returning article_id`;
        inserted.articles.push(link!.article_id);
      }
    });

    const listed = async (query: string) => {
      const page = await get(`limit=100&${query}`);
      return page.items.find((e) => e.id === id)?.title;
    };
    const detailTitle = async (query = '') => {
      const res = await app.request(`/events/${id}?${query}`);
      expect(res.status).toBe(200);
      return EventDetailSchema.parse(await res.json()).title;
    };

    it('takes the most similar member title', async () => {
      expect(await listed('')).toBe(untitled.en);
      expect(await detailTitle()).toBe(untitled.en);
    });

    it('prefers the best member in the requested languages', async () => {
      expect(await listed('languages=tr')).toBe(untitled.trBest);
      expect(await detailTitle('languages=tr')).toBe(untitled.trBest);
      // A language the event has no member in falls back to the overall best.
      expect(await detailTitle('languages=de')).toBe(untitled.en);
    });

    it('keeps a stored title over every member title', async () => {
      await sql`update events set title = 'Faiz kararı' where id = ${id}::uuid`;
      expect(await listed('languages=tr')).toBe('Faiz kararı');
      expect(await detailTitle('languages=tr')).toBe('Faiz kararı');
      await sql`update events set title = null where id = ${id}::uuid`;
    });
  });

  it('answers 404 for an unknown event', async () => {
    const res = await app.request(`/events/${crypto.randomUUID()}`);
    expect(res.status).toBe(404);
  });
});
