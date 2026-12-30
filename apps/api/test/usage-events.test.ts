// Usage event routes without a database. The SQL is covered in usage-events.db.test.ts.
import { describe, expect, it } from 'vitest';
// Load the app first: it extends zod with `.openapi()` before the shared schemas are built.
import { createApp, type AppDeps } from '../src/app.js';
import type { AdminStore } from '../src/admin-store.js';
import { hashInstallId } from '../src/usage-events/routes.js';
import { buildFunnel, weekStart, type UsageEventStore } from '../src/usage-events/store.js';
import type { UsageEventName, UsageFunnel } from '@unbiased/shared';

const TOKEN = 'test-admin-token-0123456789abcdef';
const INSTALL = '3f1c2a9e-6b1d-4c8e-9a0f-2b7d5e4c1a00';

/** Keeps rows like the table: one per install, event and day. */
function fakeStore() {
  const rows = new Set<string>();
  const store: UsageEventStore = {
    async record(day, event, installHash) {
      rows.add(`${day}|${event}|${installHash}`);
    },
    async funnel() {
      return [];
    },
  };
  return { store, rows };
}

const make = (usageEvents?: UsageEventStore, overrides: Partial<AppDeps> = {}, now?: Date) =>
  createApp({
    version: 't',
    checkDb: async () => 'ok',
    usageEvents,
    usageEventsRateLimit: { limit: 100 },
    admin: {
      token: TOKEN,
      store: {} as AdminStore, // The usage routes never touch it.
      envBudgetUsd: null,
      geminiBudgetShare: 0.5,
      providers: { anthropic: false, gemini: false },
      now: now ? () => now : undefined,
    },
    ...overrides,
  });

const send = (app: ReturnType<typeof make>, body: unknown, headers: Record<string, string> = {}) =>
  app.request('/usage-events', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

describe('POST /usage-events', () => {
  it('stores the event with the hashed install id, never cached', async () => {
    const { store, rows } = fakeStore();
    const app = make(store, {}, new Date('2026-12-28T23:59:00Z'));
    const res = await send(app, { event: 'snippet_scored', installId: INSTALL });
    expect(res.status).toBe(204);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect([...rows]).toEqual([`2026-12-28|snippet_scored|${hashInstallId(INSTALL)}`]);
    expect([...rows][0]).not.toContain(INSTALL);
  });

  it('refuses unknown events, extra fields and bad install ids', async () => {
    const { store, rows } = fakeStore();
    const app = make(store);
    for (const body of [
      { event: 'purchase', installId: INSTALL },
      { event: 'feed_open', installId: INSTALL, articleId: 'a1' },
      { event: 'feed_open', installId: INSTALL, note: 'serbest metin' },
      { event: 'feed_open', installId: 'not-a-uuid' },
      { event: 'feed_open', installId: '3f1c2a9e-6b1d-1c8e-9a0f-2b7d5e4c1a00' }, // not v4
      { event: 'feed_open', installId: `${INSTALL}0` },
      { event: 'feed_open', installId: 'a'.repeat(500) },
      { event: 'feed_open', installId: 42 },
      { event: 'feed_open' },
      'not json',
    ]) {
      const res = await send(app, body);
      expect(res.status).toBe(400);
      expect(res.headers.get('cache-control')).toBe('no-store');
    }
    expect(rows.size).toBe(0);
  });

  it('counts the same event twice in a day once, the same install in another case too', async () => {
    const { store, rows } = fakeStore();
    let now = new Date('2026-12-28T08:00:00Z');
    const app = createApp({
      version: 't',
      checkDb: async () => 'ok',
      usageEvents: store,
      usageEventsRateLimit: { limit: 100 },
      admin: {
        envBudgetUsd: null,
        geminiBudgetShare: 0.5,
        providers: { anthropic: false, gemini: false },
        now: () => now,
      },
    });
    await send(app, { event: 'feed_open', installId: INSTALL });
    now = new Date('2026-12-28T21:00:00Z');
    await send(app, { event: 'feed_open', installId: INSTALL.toUpperCase() });
    expect(rows.size).toBe(1);
    now = new Date('2026-12-29T00:01:00Z');
    await send(app, { event: 'feed_open', installId: INSTALL });
    expect(rows.size).toBe(2);
  });

  it('rate limits per client address', async () => {
    const { store } = fakeStore();
    const app = make(store, {
      usageEventsRateLimit: { limit: 2, clientKey: (c) => c.req.header('x-test-ip') ?? 'none' },
    });
    const from = (ip: string) =>
      send(app, { event: 'feed_open', installId: INSTALL }, { 'x-test-ip': ip });
    expect((await from('198.51.100.1')).status).toBe(204);
    expect((await from('198.51.100.1')).status).toBe(204);
    const limited = await from('198.51.100.1');
    expect(limited.status).toBe(429);
    expect(limited.headers.get('cache-control')).toBe('no-store');
    expect((await from('198.51.100.2')).status).toBe(204);
  });

  it('answers 503 without a database', async () => {
    expect((await send(make(undefined), { event: 'sign_up', installId: INSTALL })).status).toBe(
      503,
    );
  });
});

describe('weekly funnel', () => {
  it('weeks start on Monday, UTC', () => {
    expect(weekStart(new Date('2026-12-28T00:00:00Z'))).toBe('2026-12-28'); // a Monday
    expect(weekStart(new Date('2027-01-03T23:59:59Z'))).toBe('2026-12-28'); // the Sunday after
    expect(weekStart(new Date('2026-12-27T12:00:00Z'))).toBe('2026-12-21');
  });

  it('fills every week and event, oldest first, and drops rows outside the range', () => {
    const rows: { week: string; event: UsageEventName; installs: number }[] = [
      { week: '2026-12-14', event: 'feed_open', installs: 4 },
      { week: '2026-12-28', event: 'sign_up', installs: 2 },
      { week: '2026-11-30', event: 'feed_open', installs: 9 }, // before the range
    ];
    const weeks = buildFunnel(rows, 3, new Date('2026-12-30T10:00:00Z'));
    const zero = { sign_up: 0, feed_open: 0, snippet_scored: 0, limit_reached: 0 };
    expect(weeks).toEqual([
      { week: '2026-12-14', installs: { ...zero, feed_open: 4 } },
      { week: '2026-12-21', installs: zero },
      { week: '2026-12-28', installs: { ...zero, sign_up: 2 } },
    ]);
  });
});

describe('GET /admin/usage-funnel', () => {
  const admin = { authorization: `Bearer ${TOKEN}` };

  it('needs the admin token', async () => {
    const res = await make(fakeStore().store).request('/admin/usage-funnel');
    expect(res.status).toBe(401);
  });

  it('asks the store from the first Monday of the range', async () => {
    const froms: string[] = [];
    const store: UsageEventStore = {
      async record() {},
      async funnel(from) {
        froms.push(from);
        return [{ week: '2026-12-21', event: 'limit_reached', installs: 1 }];
      },
    };
    const app = make(store, {}, new Date('2026-12-28T12:00:00Z'));
    const res = await app.request('/admin/usage-funnel?weeks=2', { headers: admin });
    expect(res.status).toBe(200);
    const body = (await res.json()) as UsageFunnel;
    expect(froms).toEqual(['2026-12-21']);
    expect(body.weeks.map((w) => [w.week, w.installs.limit_reached])).toEqual([
      ['2026-12-21', 1],
      ['2026-12-28', 0],
    ]);
    expect((await app.request('/admin/usage-funnel?weeks=0', { headers: admin })).status).toBe(400);
  });
});
