// Usage events against a real Postgres (CI service, or the compose database), migrated by
// @unbiased/db. Skipped when DATABASE_URL is not set.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
// Load the app first: it extends zod with `.openapi()` before the shared schemas are built.
import { createApp } from '../src/app.js';
import type { AdminStore } from '../src/admin-store.js';
import { connect, type Sql } from '../src/db.js';
import { hashInstallId } from '../src/usage-events/routes.js';
import { createPgUsageEventStore } from '../src/usage-events/store.js';
import { UsageFunnelSchema, type UsageEventName } from '@unbiased/shared';

const url = process.env.DATABASE_URL;
const TOKEN = 'test-admin-token-0123456789abcdef';
const install = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

describe.skipIf(!url)('usage events on Postgres', () => {
  let sql: Sql;
  let now = new Date('2026-12-30T12:00:00Z'); // a Wednesday
  let app: ReturnType<typeof createApp>;

  beforeAll(() => {
    sql = connect(url)!;
    app = createApp({
      version: 'test',
      checkDb: async () => 'ok',
      usageEvents: createPgUsageEventStore(sql),
      usageEventsRateLimit: { limit: 1000 },
      admin: {
        token: TOKEN,
        store: {} as AdminStore,
        envBudgetUsd: null,
        geminiBudgetShare: 0.5,
        providers: { anthropic: false, gemini: false },
        now: () => now,
      },
    });
  });

  beforeEach(async () => {
    await sql`delete from usage_events`;
  });

  afterAll(async () => {
    await sql`delete from usage_events`;
    await sql?.end({ timeout: 1 });
  });

  const send = (event: UsageEventName, id: string, at: string) => {
    now = new Date(at);
    return app.request('/usage-events', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ event, installId: id }),
    });
  };

  it('stores one hashed row per install, event and UTC day', async () => {
    expect((await send('feed_open', install(1), '2026-12-28T08:00:00Z')).status).toBe(204);
    expect((await send('feed_open', install(1), '2026-12-28T23:00:00Z')).status).toBe(204);
    expect((await send('feed_open', install(1), '2026-12-29T00:30:00Z')).status).toBe(204);
    const rows = await sql<{ day: string; event: string; install_hash: string }[]>`
      select day::text, event, install_hash from usage_events order by day`;
    expect(rows).toEqual([
      { day: '2026-12-28', event: 'feed_open', install_hash: hashInstallId(install(1)) },
      { day: '2026-12-29', event: 'feed_open', install_hash: hashInstallId(install(1)) },
    ]);
  });

  it('refuses an event the table does not know', async () => {
    await expect(
      sql`insert into usage_events (day, event, install_hash)
        values ('2026-12-28', 'purchase', ${hashInstallId(install(1))})`,
    ).rejects.toThrow(/usage_events_event_check/);
  });

  it('counts distinct installs per step and ISO week over several weeks', async () => {
    // Week of 2026-12-14: three installs open the feed (one on two days), one signs up.
    await send('feed_open', install(1), '2026-12-14T09:00:00Z');
    await send('feed_open', install(1), '2026-12-16T09:00:00Z');
    await send('feed_open', install(2), '2026-12-20T23:59:00Z'); // Sunday: still that week
    await send('feed_open', install(3), '2026-12-15T10:00:00Z');
    await send('sign_up', install(1), '2026-12-14T09:01:00Z');
    // Week of 2026-12-21: nothing. Week of 2026-12-28: one install comes back and scores twice.
    await send('feed_open', install(1), '2026-12-28T00:00:00Z'); // Monday: the new week
    await send('snippet_scored', install(1), '2026-12-28T08:00:00Z');
    await send('snippet_scored', install(1), '2026-12-29T08:00:00Z');
    await send('limit_reached', install(1), '2026-12-29T09:00:00Z');
    // Before the range: left out.
    await send('feed_open', install(4), '2026-12-13T12:00:00Z');

    now = new Date('2026-12-30T12:00:00Z');
    const res = await app.request('/admin/usage-funnel?weeks=3', {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(res.status).toBe(200);
    expect(UsageFunnelSchema.parse(await res.json())).toEqual({
      weeks: [
        {
          week: '2026-12-14',
          installs: { sign_up: 1, feed_open: 3, snippet_scored: 0, limit_reached: 0 },
        },
        {
          week: '2026-12-21',
          installs: { sign_up: 0, feed_open: 0, snippet_scored: 0, limit_reached: 0 },
        },
        {
          week: '2026-12-28',
          installs: { sign_up: 0, feed_open: 1, snippet_scored: 1, limit_reached: 1 },
        },
      ],
    });
  });
});
