// GET /events request handling without a database. The SQL is covered in events.db.test.ts.
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { EVENTS_DEFAULT_LIMIT, EventPageSchema, type EventQuery } from '../src/events.js';
import { encodeCursor } from '../src/feed.js';

const page = {
  items: [
    {
      id: '3f2a1b0c-9d8e-4f7a-8b6c-5d4e3f2a1b0c',
      title: 'Merkez Bankası faiz kararı',
      articleCount: 2,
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
    expect(calls).toEqual([{ limit: EVENTS_DEFAULT_LIMIT, cursor: undefined }]);
  });

  it('passes countries and languages, the limit and the cursor', async () => {
    const { app, calls } = recordingApp();
    const cursor = { publishedAt: '2026-12-08T09:00:00.000000Z', id: page.items[0]!.id };
    const res = await app.request(
      `/events?countries=TR,US&languages=tr&limit=5&cursor=${encodeCursor(cursor)}`,
    );
    expect(res.status).toBe(200);
    expect(calls).toEqual([{ countries: ['TR', 'US'], languages: ['tr'], limit: 5, cursor }]);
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
  });
});
