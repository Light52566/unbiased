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

  const send = (type: string) => {
    const body = JSON.stringify({ event: { type, app_user_id: reader } });
    const t = Math.floor(Date.now() / 1000);
    const v1 = createHmac('sha256', SECRET).update(`${t}.${body}`).digest('hex');
    return app.request(REVENUECAT_WEBHOOK_PATH, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-RevenueCat-Webhook-Signature': `t=${t},v1=${v1}`,
      },
      body,
    });
  };
  const fetchStub = (async () => {
    const entitlements: Record<string, unknown> = {};
    const subscriptions: Record<string, unknown> = {};
    for (const [id, { expires }] of Object.entries(held)) {
      entitlements[id] = { expires_date: expires, product_identifier: `${id}_monthly` };
      subscriptions[`${id}_monthly`] = { expires_date: expires, is_sandbox: false };
    }
    return Response.json({ subscriber: { entitlements, subscriptions } });
  }) as typeof fetch;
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

  it('writes nothing for an id that is no account', async () => {
    expect(await plans.setPurchase(`gone-${randomUUID()}`, { plan: 'gold', endsAt: null })).toBe(
      false,
    );
    expect(await plans.hasReader(reader)).toBe(true);
  });
});
