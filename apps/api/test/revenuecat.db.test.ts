// Purchases from the RevenueCat webhook next to admin grants, against a real Postgres migrated
// by @unbiased/db. RevenueCat itself is a stub. Skipped when DATABASE_URL is not set.
import { createHmac, randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
// Load the app first: it extends zod with `.openapi()` before the shared schemas are built.
import { createApp } from '../src/app.js';
import { connect, type Sql } from '../src/db.js';
import { REVENUECAT_WEBHOOK_PATH } from '../src/plans/revenuecat.js';
import { createPgPlanStore, type PlanStore } from '../src/plans/store.js';

const url = process.env.DATABASE_URL;
const SECRET = 'test-webhook-secret';

describe.skipIf(!url)('RevenueCat purchases on Postgres', () => {
  let sql: Sql;
  let plans: PlanStore;
  let app: ReturnType<typeof createApp>;
  const reader = `zeynep-${randomUUID()}`;
  const email = `${reader}@example.com.tr`;
  /** What RevenueCat says the reader holds now, keyed by entitlement. */
  let held: Record<string, { expires: string | null }> = {};

  const send = (type: string, to = app, id = reader) => {
    const body = JSON.stringify({ event: { type, app_user_id: id } });
    const t = Math.floor(Date.now() / 1000);
    const v1 = createHmac('sha256', SECRET).update(`${t}.${body}`).digest('hex');
    return to.request(REVENUECAT_WEBHOOK_PATH, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-RevenueCat-Webhook-Signature': `t=${t},v1=${v1}`,
      },
      body,
    });
  };
  const subscriberOf = (state: typeof held) => {
    const entitlements: Record<string, unknown> = {};
    const subscriptions: Record<string, unknown> = {};
    for (const [id, { expires }] of Object.entries(state)) {
      entitlements[id] = { expires_date: expires, product_identifier: `${id}_monthly` };
      subscriptions[`${id}_monthly`] = { expires_date: expires, is_sandbox: false };
    }
    return Response.json({ subscriber: { entitlements, subscriptions } });
  };
  const fetchStub = (async () => subscriberOf(held)) as typeof fetch;
  const planOf = async () => (await plans.forUser(reader)).id;
  const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();

  beforeAll(async () => {
    sql = connect(url)!;
    plans = createPgPlanStore(sql);
    await sql`insert into "user" (id, name, email) values (${reader}, 'Zeynep', ${email})`;
    app = createApp({
      version: 'test',
      checkDb: async () => 'ok',
      plans,
      revenueCat: { webhookSecret: SECRET, apiKey: 'test-api-key', fetch: fetchStub },
    });
  });

  afterAll(async () => {
    if (!sql) return;
    await sql`delete from "user" where id = ${reader}`;
    await sql.end({ timeout: 1 });
  });

  it('keys entitlements on the reader and who granted the plan', async () => {
    const rows = await sql<{ column_name: string }[]>`
      select k.column_name from information_schema.table_constraints c
      join information_schema.key_column_usage k using (constraint_schema, constraint_name)
      where c.table_name = 'entitlements' and c.constraint_type = 'PRIMARY KEY'
      order by k.ordinal_position`;
    expect(rows.map((r) => r.column_name)).toEqual(['user_id', 'granted_by']);
    await expect(
      sql`insert into entitlements (user_id, plan_id, granted_by)
        values (${reader}, 'gold', 'stripe')`,
    ).rejects.toThrow(/entitlements_granted_by_check/);
  });

  it('puts a buyer on their plan until it ends, next to an admin gift; the higher wins', async () => {
    expect(await planOf()).toBe('free');

    held = { gold: { expires: inDays(30) } };
    expect((await send('INITIAL_PURCHASE')).status).toBe(200);
    expect(await planOf()).toBe('gold');
    const [row] = await sql<{ ends_at: Date }[]>`
      select ends_at from entitlements where user_id = ${reader} and granted_by = 'revenuecat'`;
    expect(row!.ends_at.toISOString()).toBe(held.gold!.expires);

    // An admin gift of a higher plan wins; the purchase stays underneath.
    await plans.grant({ email, plan: 'diamond' });
    expect(await planOf()).toBe('diamond');
    expect((await plans.readers()).filter((r) => r.email === email)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ plan: 'diamond', grantedBy: 'admin', endsAt: null }),
        expect.objectContaining({ plan: 'gold', grantedBy: 'revenuecat' }),
      ]),
    );

    // Free on the admin board ends only the gift.
    await plans.grant({ email, plan: 'free' });
    expect(await planOf()).toBe('gold');

    // The same event again, and an old one late, change nothing.
    await send('INITIAL_PURCHASE');
    await send('EXPIRATION');
    expect(await planOf()).toBe('gold');

    // Expiry ends the purchase: back to the admin plan if there is one, else Free.
    await plans.grant({ email, plan: 'gold' });
    held = { gold: { expires: inDays(-1) } };
    await send('EXPIRATION');
    expect(await planOf()).toBe('gold');
    const sources = await sql<{ granted_by: string }[]>`
      select granted_by from entitlements where user_id = ${reader}`;
    expect(sources.map((r) => r.granted_by)).toEqual(['admin']);
    await plans.grant({ email, plan: 'free' });
    expect(await planOf()).toBe('free');
  });

  /** Lets a test hold a RevenueCat read open until it calls `release`. */
  const gate = () => {
    let release!: () => void;
    const opened = new Promise<void>((resolve) => (release = resolve));
    return { opened, release };
  };
  const tick = (ms = 200) => new Promise((resolve) => setTimeout(resolve, ms));
  /** RevenueCat answering each call in turn: the n-th read waits for its gate, if it has one. */
  const sequenced = (answers: { held: typeof held; wait?: Promise<void> }[]) => {
    let calls = 0;
    const stub = (async () => {
      const answer = answers[calls++]!;
      await answer.wait;
      return subscriberOf(answer.held);
    }) as typeof globalThis.fetch;
    return { fetch: stub, calls: () => calls };
  };
  const appWith = (fetch: typeof globalThis.fetch, store = plans) =>
    createApp({
      version: 'test',
      checkDb: async () => 'ok',
      plans: store,
      revenueCat: { webhookSecret: SECRET, apiKey: 'test-api-key', fetch },
    });

  it('stores the newer read when two events for one reader overlap', async () => {
    // The first read (diamond) is slow; the second, made later, says gold. Without the lock the
    // second would store gold first and the slow first read would then overwrite it.
    const slow = gate();
    const rc = sequenced([
      { held: { diamond: { expires: inDays(30) } }, wait: slow.opened },
      { held: { gold: { expires: inDays(30) } } },
    ]);
    const overlap = appWith(rc.fetch);
    const first = send('RENEWAL', overlap);
    await tick();
    const second = send('PRODUCT_CHANGE', overlap);
    await tick();
    expect(rc.calls()).toBe(1); // the second waits for the first to finish
    slow.release();
    expect((await first).status).toBe(200);
    expect((await second).status).toBe(200);
    expect(rc.calls()).toBe(2);
    expect(await planOf()).toBe('gold');
    await plans.setPurchase(reader, null);
  });

  it('serializes one reader across API processes with an advisory lock', async () => {
    // A second pool and store stand in for a second API instance.
    const other = connect(url)!;
    try {
      const slow = gate();
      const order: string[] = [];
      const first = plans.syncPurchase(reader, async () => {
        order.push('first read');
        await slow.opened;
        return { plan: 'diamond', endsAt: null };
      });
      await tick();
      const second = createPgPlanStore(other).syncPurchase(reader, async () => {
        order.push('second read');
        return { plan: 'gold', endsAt: null };
      });
      await tick();
      expect(order).toEqual(['first read']);
      slow.release();
      expect(await first).toBe(true);
      expect(await second).toBe(true);
      expect(order).toEqual(['first read', 'second read']);
      expect(await planOf()).toBe('gold');
    } finally {
      await plans.setPurchase(reader, null);
      await other.end({ timeout: 1 });
    }
  });

  it('does not make one reader wait on another', async () => {
    const otherReader = `emre-${randomUUID()}`;
    await sql`insert into "user" (id, name, email)
      values (${otherReader}, 'Emre', ${`${otherReader}@example.com.tr`})`;
    try {
      const slow = gate();
      const rc = sequenced([
        { held: { diamond: { expires: inDays(30) } }, wait: slow.opened },
        { held: { gold: { expires: inDays(30) } } },
      ]);
      const both = appWith(rc.fetch);
      const first = send('RENEWAL', both);
      await tick();
      // The first reader's read is still open; the other reader goes through meanwhile.
      expect((await send('INITIAL_PURCHASE', both, otherReader)).status).toBe(200);
      expect((await plans.forUser(otherReader)).id).toBe('gold');
      slow.release();
      expect((await first).status).toBe(200);
      expect(await planOf()).toBe('diamond');
    } finally {
      await plans.setPurchase(reader, null);
      await sql`delete from "user" where id = ${otherReader}`;
    }
  });

  it('writes nothing when the RevenueCat read fails', async () => {
    await expect(
      plans.syncPurchase(reader, async () => {
        throw new Error('RevenueCat is unreachable');
      }),
    ).rejects.toThrow('unreachable');
    expect(await planOf()).toBe('free');
    // The lock is free again.
    expect(await plans.syncPurchase(reader, async () => null)).toBe(true);
  });

  it('writes nothing for an id that is no account', async () => {
    expect(await plans.setPurchase(`gone-${randomUUID()}`, { plan: 'gold', endsAt: null })).toBe(
      false,
    );
    expect(await plans.hasReader(reader)).toBe(true);
  });
});
