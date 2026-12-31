import { createHmac } from 'node:crypto';

import { describe, expect, it } from 'vitest';
// app.js first: it loads @hono/zod-openapi, which must extend zod before shared schemas load.
import { createApp, type AppDeps } from '../src/app.js';
import {
  purchaseOf,
  readersOf,
  REVENUECAT_WEBHOOK_PATH,
  verifySignature,
  type Subscriber,
} from '../src/plans/revenuecat.js';
import type { PlanStore, Purchase } from '../src/plans/store.js';

const SECRET = 'test-webhook-secret';
const API_KEY = 'test-api-key';
const NOW = new Date('2027-01-15T12:00:00.000Z');
const NOW_S = Math.floor(NOW.getTime() / 1000);
const READER = 'ayse-reader-id';
const LATER = '2027-02-15T12:00:00.000Z';
const EARLIER = '2027-01-01T12:00:00.000Z';

const sign = (body: string, t = NOW_S, secret = SECRET) =>
  `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`;

interface Held {
  plan: 'gold' | 'diamond';
  expires: string | null;
  grace?: string | null;
  sandbox?: boolean;
}

/** RevenueCat's GET /subscribers answer for these entitlements. */
function subscriberBody(held: Partial<Record<string, Held>> = {}) {
  const entitlements: Record<string, unknown> = {};
  const subscriptions: Record<string, unknown> = {};
  for (const [id, h] of Object.entries(held)) {
    if (!h) continue;
    const product = `unbiased_${h.plan}_monthly`;
    entitlements[id] = {
      expires_date: h.expires,
      grace_period_expires_date: h.grace ?? null,
      product_identifier: product,
      purchase_date: EARLIER,
    };
    subscriptions[product] = {
      expires_date: h.expires,
      is_sandbox: h.sandbox ?? false,
      period_type: 'normal',
      store: 'app_store',
      unsubscribe_detected_at: null,
    };
  }
  return {
    request_date: NOW.toISOString(),
    subscriber: {
      entitlements,
      subscriptions,
      non_subscriptions: {},
      original_app_user_id: READER,
    },
  };
}

/** Stands in for RevenueCat: answers each reader's current state. No network. */
function stubRevenueCat(state: Record<string, Partial<Record<string, Held>>> = {}) {
  const calls: { url: string; headers: Headers; signal: AbortSignal | null | undefined }[] = [];
  let answer: ((id: string) => Response | Promise<Response>) | null = null;
  const fetchStub = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, headers: new Headers(init?.headers), signal: init?.signal });
    const id = decodeURIComponent(url.split('/subscribers/')[1]!);
    if (answer) return answer(id);
    return Response.json(subscriberBody(state[id] ?? {}));
  }) as typeof fetch;
  return { calls, fetchStub, state, failWith: (fn: typeof answer) => (answer = fn) };
}

/** The two PlanStore methods the webhook uses, in memory (no locking: see the db test). */
function fakePlans(readers = [READER]) {
  const purchases = new Map<string, Purchase | null>();
  let fail = false;
  const store: Pick<PlanStore, 'hasReader' | 'syncPurchase'> = {
    hasReader: async (id) => readers.includes(id),
    syncPurchase: async (id, read) => {
      const purchase = await read();
      if (fail) throw new Error('database is down');
      purchases.set(id, purchase);
      return readers.includes(id);
    },
  };
  return { store, purchases, failDb: () => (fail = true) };
}

function setup(
  options: { allowSandbox?: boolean; readers?: string[]; overrides?: Partial<AppDeps> } = {},
) {
  const rc = stubRevenueCat();
  const plans = fakePlans(options.readers);
  const app = createApp({
    version: 'test',
    checkDb: async () => 'ok',
    plans: plans.store as PlanStore,
    revenueCat: {
      webhookSecret: SECRET,
      apiKey: API_KEY,
      allowSandbox: options.allowSandbox,
      fetch: rc.fetchStub,
      now: () => NOW,
    },
    ...options.overrides,
  });
  return { app, rc, plans };
}

const eventBody = (type: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    api_version: '1.0',
    event: { id: `evt-${type}`, type, app_user_id: READER, environment: 'PRODUCTION', ...extra },
  });

function post(
  app: ReturnType<typeof createApp>,
  body: string,
  headers: Record<string, string> = { 'X-RevenueCat-Webhook-Signature': sign(body) },
) {
  return app.request(REVENUECAT_WEBHOOK_PATH, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body,
  });
}

describe('verifySignature', () => {
  const body = new TextEncoder().encode('{"event":{"type":"TEST"}}');
  const header = sign('{"event":{"type":"TEST"}}');

  it('accepts the right HMAC within five minutes either way', () => {
    expect(verifySignature(header, body, SECRET, NOW)).toBe(true);
    expect(verifySignature(header, body, SECRET, new Date(NOW.getTime() + 299_000))).toBe(true);
    expect(verifySignature(header, body, SECRET, new Date(NOW.getTime() - 299_000))).toBe(true);
  });

  it('refuses a wrong secret, an old or future time, a missing or malformed header', () => {
    expect(verifySignature(header, body, 'another-secret', NOW)).toBe(false);
    expect(verifySignature(header, body, SECRET, new Date(NOW.getTime() + 301_000))).toBe(false);
    expect(verifySignature(header, body, SECRET, new Date(NOW.getTime() - 301_000))).toBe(false);
    expect(verifySignature(undefined, body, SECRET, NOW)).toBe(false);
    expect(verifySignature('', body, SECRET, NOW)).toBe(false);
    expect(verifySignature(`t=${NOW_S}`, body, SECRET, NOW)).toBe(false);
    expect(verifySignature(header.replace(/v1=../, 'v1=zz'), body, SECRET, NOW)).toBe(false);
    expect(verifySignature(`${header}00`, body, SECRET, NOW)).toBe(false);
  });

  it('accepts any of several v1 signatures (secret rotation)', () => {
    const v1 = header.split('v1=')[1];
    expect(verifySignature(`t=${NOW_S},v1=${'0'.repeat(64)},v1=${v1}`, body, SECRET, NOW)).toBe(
      true,
    );
  });
});

describe('readersOf', () => {
  it('names the reader, both sides of a transfer, nobody for TEST or anonymous ids', () => {
    expect(readersOf({ type: 'RENEWAL', app_user_id: 'a' })).toEqual(['a']);
    expect(
      readersOf({
        type: 'TRANSFER',
        app_user_id: null,
        transferred_from: ['a', '$RCAnonymousID:123'],
        transferred_to: ['b'],
      }),
    ).toEqual(['a', 'b']);
    expect(readersOf({ type: 'TEST', app_user_id: 'a' })).toEqual([]);
    expect(readersOf({ type: 'INITIAL_PURCHASE', app_user_id: '$RCAnonymousID:abc' })).toEqual([]);
  });
});

describe('purchaseOf', () => {
  const of = (held: Partial<Record<string, Held>>, allowSandbox = false) =>
    purchaseOf(subscriberBody(held).subscriber as Subscriber, NOW, allowSandbox);

  it('gives the highest active plan, with the later of expiry and grace as its end', () => {
    expect(of({ gold: { plan: 'gold', expires: LATER } })).toEqual({
      plan: 'gold',
      endsAt: new Date(LATER),
    });
    expect(
      of({ gold: { plan: 'gold', expires: LATER }, diamond: { plan: 'diamond', expires: LATER } }),
    ).toEqual({ plan: 'diamond', endsAt: new Date(LATER) });
    expect(of({ gold: { plan: 'gold', expires: EARLIER, grace: LATER } })).toEqual({
      plan: 'gold',
      endsAt: new Date(LATER),
    });
    expect(of({ diamond: { plan: 'diamond', expires: null } })).toEqual({
      plan: 'diamond',
      endsAt: null,
    });
  });

  it('gives nothing for ended, unknown or sandbox entitlements (sandbox only with the switch)', () => {
    expect(of({})).toBeNull();
    expect(of({ gold: { plan: 'gold', expires: EARLIER } })).toBeNull();
    expect(of({ gold: { plan: 'gold', expires: EARLIER, grace: EARLIER } })).toBeNull();
    expect(of({ platinum: { plan: 'diamond', expires: LATER } })).toBeNull();
    expect(of({ gold: { plan: 'gold', expires: LATER, sandbox: true } })).toBeNull();
    expect(of({ gold: { plan: 'gold', expires: LATER, sandbox: true } }, true)).toEqual({
      plan: 'gold',
      endsAt: new Date(LATER),
    });
  });
});

describe('POST /webhooks/revenuecat', () => {
  it('puts a reader on the plan they bought until it ends, read from RevenueCat', async () => {
    const { app, rc, plans } = setup();
    rc.state[READER] = { gold: { plan: 'gold', expires: LATER } };

    const res = await post(app, eventBody('INITIAL_PURCHASE'));

    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(plans.purchases.get(READER)).toEqual({ plan: 'gold', endsAt: new Date(LATER) });
    expect(rc.calls).toHaveLength(1);
    expect(rc.calls[0]!.url).toBe(`https://api.revenuecat.com/v1/subscribers/${READER}`);
    expect(rc.calls[0]!.headers.get('authorization')).toBe(`Bearer ${API_KEY}`);
    expect(rc.calls[0]!.signal).toBeInstanceOf(AbortSignal);
  });

  it('keeps a cancelled plan until it ends, then ends it on expiry or refund', async () => {
    const { app, rc, plans } = setup();
    rc.state[READER] = { diamond: { plan: 'diamond', expires: LATER } };
    await post(app, eventBody('CANCELLATION'));
    expect(plans.purchases.get(READER)).toEqual({ plan: 'diamond', endsAt: new Date(LATER) });

    rc.state[READER] = { diamond: { plan: 'diamond', expires: EARLIER } };
    await post(app, eventBody('EXPIRATION'));
    expect(plans.purchases.get(READER)).toBeNull();

    rc.state[READER] = { diamond: { plan: 'diamond', expires: LATER } };
    await post(app, eventBody('RENEWAL'));
    rc.state[READER] = {};
    await post(app, eventBody('CANCELLATION', { cancel_reason: 'CUSTOMER_SUPPORT' }));
    expect(plans.purchases.get(READER)).toBeNull();
  });

  it('stores the current state whatever the event says: repeats and wrong order', async () => {
    const { app, rc, plans } = setup();
    rc.state[READER] = { gold: { plan: 'gold', expires: LATER } };
    // An old EXPIRATION arriving after the renewal must not end the renewed plan.
    await post(app, eventBody('RENEWAL'));
    await post(app, eventBody('EXPIRATION'));
    await post(app, eventBody('EXPIRATION'));
    expect(plans.purchases.get(READER)).toEqual({ plan: 'gold', endsAt: new Date(LATER) });

    rc.state[READER] = {};
    await post(app, eventBody('RENEWAL'));
    await post(app, eventBody('RENEWAL'));
    expect(plans.purchases.get(READER)).toBeNull();
  });

  it('answers 401 and writes nothing for a bad, old or missing signature or a changed body', async () => {
    const { app, rc, plans } = setup();
    rc.state[READER] = { gold: { plan: 'gold', expires: LATER } };
    const body = eventBody('INITIAL_PURCHASE');
    // One byte different: the reader id's last letter.
    const changed = body.replace(READER, `${READER.slice(0, -1)}e`);
    expect(changed).toHaveLength(body.length);
    expect(changed).not.toBe(body);

    for (const headers of [
      {} as Record<string, string>,
      { 'X-RevenueCat-Webhook-Signature': sign(body, NOW_S, 'wrong-secret') },
      { 'X-RevenueCat-Webhook-Signature': sign(body, NOW_S - 301) },
      { 'X-RevenueCat-Webhook-Signature': sign(body, NOW_S + 301) },
      { 'X-RevenueCat-Webhook-Signature': 'garbage' },
    ]) {
      expect((await post(app, body, headers)).status).toBe(401);
    }
    const signedOriginal = { 'X-RevenueCat-Webhook-Signature': sign(body) };
    expect((await post(app, changed, signedOriginal)).status).toBe(401);
    expect((await post(app, `${body} `, signedOriginal)).status).toBe(401);
    expect(rc.calls).toHaveLength(0);
    expect(plans.purchases.size).toBe(0);
  });

  it('ignores sandbox purchases by default and honours them with the switch on', async () => {
    const off = setup();
    off.rc.state[READER] = { gold: { plan: 'gold', expires: LATER, sandbox: true } };
    await post(off.app, eventBody('INITIAL_PURCHASE', { environment: 'SANDBOX' }));
    expect(off.plans.purchases.get(READER)).toBeNull();

    const on = setup({ allowSandbox: true });
    on.rc.state[READER] = { gold: { plan: 'gold', expires: LATER, sandbox: true } };
    await post(on.app, eventBody('INITIAL_PURCHASE', { environment: 'SANDBOX' }));
    expect(on.plans.purchases.get(READER)).toEqual({ plan: 'gold', endsAt: new Date(LATER) });
  });

  it('answers 200 and changes nothing for TEST events, anonymous ids and unknown readers', async () => {
    const { app, rc, plans } = setup();
    for (const body of [
      eventBody('TEST'),
      eventBody('INITIAL_PURCHASE', { app_user_id: '$RCAnonymousID:8f3a' }),
      eventBody('INITIAL_PURCHASE', { app_user_id: 'deleted-account' }),
    ]) {
      expect((await post(app, body)).status).toBe(200);
    }
    expect(rc.calls).toHaveLength(0);
    expect(plans.purchases.size).toBe(0);
  });

  it('syncs both sides of a transfer', async () => {
    const { app, rc, plans } = setup({ readers: ['old-owner', 'new-owner'] });
    rc.state['new-owner'] = { diamond: { plan: 'diamond', expires: LATER } };
    const res = await post(
      app,
      eventBody('TRANSFER', {
        app_user_id: undefined,
        transferred_from: ['old-owner'],
        transferred_to: ['new-owner'],
      }),
    );
    expect(res.status).toBe(200);
    expect(plans.purchases.get('old-owner')).toBeNull();
    expect(plans.purchases.get('new-owner')).toEqual({ plan: 'diamond', endsAt: new Date(LATER) });
  });

  it('answers 5xx, so RevenueCat retries, when RevenueCat or the database fails', async () => {
    const down = setup();
    down.rc.failWith(() => new Response('oops', { status: 500 }));
    expect((await post(down.app, eventBody('RENEWAL'))).status).toBe(502);
    down.rc.failWith(() => Promise.reject(new TypeError('fetch failed')));
    expect((await post(down.app, eventBody('RENEWAL'))).status).toBe(502);
    down.rc.failWith(() => new Response('<html>', { status: 200 }));
    expect((await post(down.app, eventBody('RENEWAL'))).status).toBe(502);
    expect(down.plans.purchases.size).toBe(0);

    const dbDown = setup();
    dbDown.plans.failDb();
    expect((await post(dbDown.app, eventBody('RENEWAL'))).status).toBe(500);
  });

  it('answers 400 for a signed body that is not an event', async () => {
    const { app } = setup();
    expect((await post(app, 'not json')).status).toBe(400);
    expect((await post(app, '{"event":{}}')).status).toBe(400);
  });

  it('answers 503 without either secret or without a database', async () => {
    const body = eventBody('TEST');
    for (const revenueCat of [{ apiKey: API_KEY }, { webhookSecret: SECRET }, undefined]) {
      const app = createApp({
        version: 'test',
        checkDb: async () => 'ok',
        plans: fakePlans().store as PlanStore,
        revenueCat: revenueCat && { ...revenueCat, now: () => NOW },
      });
      expect((await post(app, body)).status).toBe(503);
    }
    const noDb = createApp({
      version: 'test',
      checkDb: async () => 'ok',
      revenueCat: { webhookSecret: SECRET, apiKey: API_KEY, now: () => NOW },
    });
    expect((await post(noDb, body)).status).toBe(503);
  });

  it('sends no CORS headers, even where CORS is on', async () => {
    const { app } = setup({ overrides: { corsOrigins: ['http://localhost:8081'] } });
    const res = await post(app, eventBody('TEST'), {
      'X-RevenueCat-Webhook-Signature': sign(eventBody('TEST')),
      Origin: 'http://localhost:8081',
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });
});
