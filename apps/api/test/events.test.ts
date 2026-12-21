// GET /events request handling without a database. The SQL is covered in events.db.test.ts.
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { AXIS_IDS } from '@unbiased/shared';
import {
  EVENT_ARTICLES_DEFAULT_LIMIT,
  EVENTS_DEFAULT_LIMIT,
  EventDetailSchema,
  EventPageSchema,
  type EventArticlesQuery,
  type EventDetail,
  type EventQuery,
} from '../src/events.js';
import { encodeCursor } from '../src/feed.js';

const page = {
  items: [
    {
      id: '3f2a1b0c-9d8e-4f7a-8b6c-5d4e3f2a1b0c',
      title: 'Merkez Bankası faiz kararı',
      articleCount: 2,
      sourceCount: 2,
      firstSeenAt: '2026-12-07T09:00:00.000Z',
      lastSeenAt: '2026-12-08T09:00:00.000Z',
    },
  ],
  nextCursor: null,
};

function recordingApp(withDb = true) {
  const calls: EventQuery[] = [];
  const app = createApp({
    version: 'test',
    checkDb: async () => 'ok',
    listEvents: withDb
      ? async (query) => {
          calls.push(query);
          return page;
        }
      : undefined,
  });
  return { app, calls };
}

describe('GET /events', () => {
  it('returns a page with the default limit and no filter', async () => {
    const { app, calls } = recordingApp();
    const res = await app.request('/events');
    expect(res.status).toBe(200);
    expect(EventPageSchema.parse(await res.json())).toEqual(page);
    expect(calls).toEqual([{ limit: EVENTS_DEFAULT_LIMIT, cursor: undefined, outlets: undefined }]);
  });

  it('passes countries and languages, the limit and the cursor', async () => {
    const { app, calls } = recordingApp();
    const cursor = { publishedAt: '2026-12-08T09:00:00.000000Z', id: page.items[0]!.id };
    const res = await app.request(
      `/events?countries=TR,US&languages=tr&limit=5&cursor=${encodeCursor(cursor)}`,
    );
    expect(res.status).toBe(200);
    expect(calls).toEqual([
      { countries: ['TR', 'US'], languages: ['tr'], limit: 5, cursor, outlets: undefined },
    ]);
  });

  it.each(['countries=tr', 'languages=TR', 'languages=', 'limit=0', 'limit=101', 'cursor=nope'])(
    'answers 400 for %s',
    async (query) => {
      const { app, calls } = recordingApp();
      const res = await app.request(`/events?${query}`);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: 'invalid_request' });
      expect(calls).toEqual([]);
    },
  );

  it('answers 503 without a database', async () => {
    const res = await recordingApp(false).app.request('/events');
    expect(res.status).toBe(503);
  });

  it('is in the OpenAPI document', async () => {
    const res = await recordingApp().app.request('/openapi.json');
    const doc = (await res.json()) as { paths: Record<string, unknown> };
    expect(doc.paths['/events']).toBeDefined();
    expect(doc.paths['/events/{id}']).toBeDefined();
  });

  it('returns sourceCount on list items only, as documented in OpenAPI', async () => {
    const res = await recordingApp().app.request('/openapi.json');
    const doc = (await res.json()) as {
      components: { schemas: Record<string, { required?: string[] }> };
    };
    expect(doc.components.schemas.EventSummary?.required).toEqual(
      expect.arrayContaining(['articleCount', 'sourceCount']),
    );
    expect(doc.components.schemas.EventDetail?.required).not.toContain('sourceCount');
    const { sourceCount: _, ...withoutSources } = page.items[0]!;
    expect(() => EventPageSchema.parse({ ...page, items: [withoutSources] })).toThrow();
  });
});

const { sourceCount: _sourceCount, ...summary } = page.items[0]!;
const eventId = summary.id;
const detail: EventDetail = {
  ...summary,
  articleCount: 0,
  articles: [],
  nextCursor: null,
  spread: AXIS_IDS.map((axis) => ({
    axis,
    scoredCount: 0,
    shares: [0, 0, 0, 0, 0],
    blindspot: null,
  })),
  blindspot: false,
};

const absorbedId = '11111111-1111-4111-8111-111111111111';

function detailApp(withDb = true) {
  const calls: [string, EventArticlesQuery][] = [];
  const app = createApp({
    version: 'test',
    checkDb: async () => 'ok',
    getEvent: withDb
      ? async (id, query) => {
          calls.push([id, query]);
          if (id === absorbedId) return { movedTo: eventId };
          return id === eventId ? detail : undefined;
        }
      : undefined,
  });
  return { app, calls };
}

describe('GET /events/{id}', () => {
  it('returns the event with the default article limit', async () => {
    const { app, calls } = detailApp();
    const res = await app.request(`/events/${eventId}`);
    expect(res.status).toBe(200);
    expect(EventDetailSchema.parse(await res.json())).toEqual(detail);
    expect(calls).toEqual([
      [eventId, { limit: EVENT_ARTICLES_DEFAULT_LIMIT, cursor: undefined, outlets: undefined }],
    ]);
  });

  it('passes the article limit and cursor', async () => {
    const { app, calls } = detailApp();
    const cursor = { publishedAt: '2026-12-08T09:00:00.000000Z', id: eventId };
    const res = await app.request(`/events/${eventId}?limit=5&cursor=${encodeCursor(cursor)}`);
    expect(res.status).toBe(200);
    expect(calls).toEqual([[eventId, { limit: 5, cursor, outlets: undefined }]]);
  });

  it('passes the preferred title languages', async () => {
    const { app, calls } = detailApp();
    const res = await app.request(`/events/${eventId}?languages=tr,en`);
    expect(res.status).toBe(200);
    expect(calls).toEqual([
      [
        eventId,
        {
          languages: ['tr', 'en'],
          limit: EVENT_ARTICLES_DEFAULT_LIMIT,
          cursor: undefined,
          outlets: undefined,
        },
      ],
    ]);
  });

  it.each(['limit=0', 'limit=101', 'cursor=nope', 'languages=TR', 'languages='])(
    'answers 400 for %s',
    async (query) => {
      const { app, calls } = detailApp();
      const res = await app.request(`/events/${eventId}?${query}`);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: 'invalid_request' });
      expect(calls).toEqual([]);
    },
  );

  it('documents limit, cursor and nextCursor in OpenAPI', async () => {
    const res = await detailApp().app.request('/openapi.json');
    const doc = (await res.json()) as {
      paths: Record<string, { get: { parameters: { name: string }[] } }>;
      components: { schemas: Record<string, { required?: string[] }> };
    };
    const names = doc.paths['/events/{id}']!.get.parameters.map((p) => p.name);
    expect(names).toEqual(expect.arrayContaining(['id', 'limit', 'cursor']));
    expect(doc.components.schemas.EventDetail?.required).toContain('nextCursor');
  });

  it('redirects a merged event to the surviving one, keeping the query', async () => {
    const { app } = detailApp();
    const res = await app.request(`/events/${absorbedId}?limit=5`);
    expect(res.status).toBe(301);
    expect(res.headers.get('location')).toBe(`${eventId}?limit=5`);
    // Resolved against the request URL, it lands on the surviving event.
    const target = new URL(res.headers.get('location')!, `http://api.test/events/${absorbedId}`);
    expect(target.pathname).toBe(`/events/${eventId}`);
    const followed = await app.request(target.pathname + target.search);
    expect(followed.status).toBe(200);
  });

  it('documents the redirect in OpenAPI', async () => {
    const res = await detailApp().app.request('/openapi.json');
    const doc = (await res.json()) as {
      paths: Record<string, { get: { responses: Record<string, { headers?: object }> } }>;
    };
    expect(doc.paths['/events/{id}']!.get.responses['301']?.headers).toHaveProperty('Location');
  });

  it('answers 404 for an unknown id', async () => {
    const res = await detailApp().app.request('/events/00000000-0000-4000-8000-000000000000');
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: 'not_found' });
  });

  it('answers 400 for an id that is not a uuid', async () => {
    const { app, calls } = detailApp();
    const res = await app.request('/events/nope');
    expect(res.status).toBe(400);
    expect(calls).toEqual([]);
  });

  it('answers 503 without a database', async () => {
    const res = await detailApp(false).app.request(`/events/${eventId}`);
    expect(res.status).toBe(503);
  });
});
