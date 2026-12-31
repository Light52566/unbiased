import { createHmac, timingSafeEqual } from 'node:crypto';

import type { OpenAPIHono } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';

import type { PlanStore, Purchase } from './store.js';

/** Where RevenueCat posts its events (`/api/webhooks/revenuecat` behind Caddy). */
export const REVENUECAT_WEBHOOK_PATH = '/webhooks/revenuecat';
/** Header RevenueCat signs each event in: `t=<unix seconds>,v1=<hex HMAC-SHA256>`. */
export const SIGNATURE_HEADER = 'x-revenuecat-webhook-signature';
/** A signature older or newer than this is refused, so a captured event cannot be replayed. */
export const SIGNATURE_MAX_SKEW_SECONDS = 5 * 60;
/** Events are a few kilobytes; anything far bigger is not one. */
export const WEBHOOK_MAX_BYTES = 256 * 1024;
/** Deadline for one read of a subscriber from RevenueCat. */
export const SUBSCRIBER_FETCH_TIMEOUT_MS = 10_000;
export const REVENUECAT_API = 'https://api.revenuecat.com/v1';

/** RevenueCat entitlement ids, highest plan last, and the plan each gives. */
const ENTITLEMENT_PLANS = ['gold', 'diamond'] as const satisfies readonly Purchase['plan'][];
/** Ids the SDK makes up before sign-in; they are never one of our readers. */
const ANONYMOUS_PREFIX = '$RCAnonymousID:';

export interface RevenueCatDeps {
  /** REVENUECAT_WEBHOOK_SECRET: signs the events. Unset: the route answers 503. */
  webhookSecret?: string;
  /** REVENUECAT_API_KEY: secret API key for reading subscribers. Unset: the route answers 503. */
  apiKey?: string;
  /** REVENUECAT_ALLOW_SANDBOX=yes: sandbox (TestFlight, test card) purchases give plans too. */
  allowSandbox?: boolean;
  /** Where plans are stored. Unset (no database): the route answers 503. */
  plans?: Pick<PlanStore, 'hasReader' | 'syncPurchase'>;
  /** Outbound fetch; injectable for tests. */
  fetch?: typeof fetch;
  /** Deadline for reading a subscriber. Default SUBSCRIBER_FETCH_TIMEOUT_MS. */
  timeoutMs?: number;
  /** Clock; injectable for tests. */
  now?: () => Date;
}

/**
 * Checks `t=<unix seconds>,v1=<hex>`: HMAC-SHA256 with `secret` over `<t>.<raw body>`,
 * compared in constant time, with `t` at most SIGNATURE_MAX_SKEW_SECONDS from `now`.
 */
export function verifySignature(
  header: string | undefined,
  body: Uint8Array,
  secret: string,
  now: Date,
): boolean {
  if (!header) return false;
  let t: string | undefined;
  const signatures: string[] = [];
  for (const part of header.split(',')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (key === 't') t = value;
    else if (key === 'v1') signatures.push(value);
  }
  if (!t || !/^\d{1,12}$/.test(t) || signatures.length === 0) return false;
  if (Math.abs(now.getTime() / 1000 - Number(t)) > SIGNATURE_MAX_SKEW_SECONDS) return false;
  const expected = createHmac('sha256', secret).update(`${t}.`).update(body).digest();
  return signatures.some((hex) => {
    if (!/^[0-9a-f]+$/i.test(hex) || hex.length !== expected.length * 2) return false;
    return timingSafeEqual(Buffer.from(hex, 'hex'), expected);
  });
}

const EventSchema = z.object({
  event: z.object({
    type: z.string(),
    app_user_id: z.string().nullish(),
    transferred_from: z.array(z.string()).nullish(),
    transferred_to: z.array(z.string()).nullish(),
  }),
});

/** The readers an event names, without anonymous ids. TEST events name nobody. */
export function readersOf(event: z.infer<typeof EventSchema>['event']): string[] {
  if (event.type === 'TEST') return [];
  const ids =
    event.type === 'TRANSFER'
      ? [...(event.transferred_from ?? []), ...(event.transferred_to ?? [])]
      : [event.app_user_id ?? ''];
  return [...new Set(ids)].filter((id) => id && !id.startsWith(ANONYMOUS_PREFIX));
}

const date = z.string().nullish();
const SubscriberSchema = z.object({
  subscriber: z.object({
    entitlements: z
      .record(
        z.string(),
        z.object({
          expires_date: date,
          grace_period_expires_date: date,
          product_identifier: z.string().nullish(),
        }),
      )
      .default({}),
    subscriptions: z
      .record(z.string(), z.object({ is_sandbox: z.boolean().nullish() }))
      .default({}),
  }),
});
export type Subscriber = z.infer<typeof SubscriberSchema>['subscriber'];

const time = (value: string | null | undefined) => (value ? new Date(value) : null);

/**
 * The highest plan the subscriber holds now, or null. Active means `expires_date` is null or
 * later than `now`, or `grace_period_expires_date` is; the later of the two is the end. A sandbox
 * purchase counts only with `allowSandbox`; one without a matching subscription is not counted,
 * since we cannot tell it is real.
 */
export function purchaseOf(
  subscriber: Subscriber,
  now: Date,
  allowSandbox: boolean,
): Purchase | null {
  let best: Purchase | null = null;
  for (const plan of ENTITLEMENT_PLANS) {
    const entitlement = subscriber.entitlements[plan];
    if (!entitlement) continue;
    const subscription = entitlement.product_identifier
      ? subscriber.subscriptions[entitlement.product_identifier]
      : undefined;
    if (!subscription) continue;
    if (subscription.is_sandbox !== false && !allowSandbox) continue;
    const expires = time(entitlement.expires_date);
    const grace = time(entitlement.grace_period_expires_date);
    if (entitlement.expires_date != null && !expires) continue;
    const ends = expires && grace && grace > expires ? grace : expires;
    if (ends && !(ends > now)) continue;
    best = { plan, endsAt: ends };
  }
  return best;
}

class UpstreamError extends Error {}

async function fetchSubscriber(deps: RevenueCatDeps, appUserId: string): Promise<Subscriber> {
  let res: Response;
  try {
    res = await (deps.fetch ?? globalThis.fetch)(
      `${REVENUECAT_API}/subscribers/${encodeURIComponent(appUserId)}`,
      {
        headers: { Authorization: `Bearer ${deps.apiKey}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(deps.timeoutMs ?? SUBSCRIBER_FETCH_TIMEOUT_MS),
      },
    );
  } catch {
    throw new UpstreamError('RevenueCat is unreachable');
  }
  if (!res.ok) throw new UpstreamError(`RevenueCat answered ${res.status}`);
  const parsed = SubscriberSchema.safeParse(await res.json().catch(() => null));
  if (!parsed.success) throw new UpstreamError('RevenueCat sent an unexpected subscriber');
  return parsed.data.subscriber;
}

const unavailable = (c: Context, message: string, status: 502 | 503) =>
  c.json({ error: 'unavailable' as const, message }, status);

/**
 * POST /webhooks/revenuecat: RevenueCat says a reader's purchases changed. Signed events only;
 * the event type is not trusted to say what changed: each named reader's state is read from
 * RevenueCat and stored, so repeated and out-of-order events end in the same plan. Register it
 * before CORS and the session middleware: it needs neither, and answers are never cached.
 */
export function registerRevenueCatWebhook(app: OpenAPIHono, deps: RevenueCatDeps): void {
  const now = deps.now ?? (() => new Date());
  app.post(
    REVENUECAT_WEBHOOK_PATH,
    async (c, next) => {
      c.header('Cache-Control', 'no-store');
      await next();
    },
    bodyLimit({
      maxSize: WEBHOOK_MAX_BYTES,
      onError: (c) => c.json({ error: 'too_large', message: 'Event too large' }, 413),
    }),
    async (c) => {
      const { webhookSecret, apiKey, plans } = deps;
      if (!webhookSecret || !apiKey || !plans) {
        return unavailable(c, 'Purchases are not configured', 503);
      }
      const body = new Uint8Array(await c.req.arrayBuffer());
      if (!verifySignature(c.req.header(SIGNATURE_HEADER), body, webhookSecret, now())) {
        return c.json({ error: 'unauthorized' as const, message: 'Bad signature' }, 401);
      }
      let json: unknown;
      try {
        json = JSON.parse(new TextDecoder().decode(body));
      } catch {
        json = null;
      }
      const event = EventSchema.safeParse(json);
      if (!event.success) {
        return c.json({ error: 'invalid_request' as const, message: 'Not an event' }, 400);
      }
      for (const id of readersOf(event.data.event)) {
        // A deleted account or an id from elsewhere: nothing to store, and reading it from
        // RevenueCat would create a subscriber there.
        if (!(await plans.hasReader(id))) continue;
        // Read and write under one per-reader lock, so of two events at once the newer read is
        // stored last. A database failure throws to onError (500), so RevenueCat retries.
        try {
          await plans.syncPurchase(id, async () =>
            purchaseOf(await fetchSubscriber(deps, id), now(), deps.allowSandbox ?? false),
          );
        } catch (err) {
          if (!(err instanceof UpstreamError)) throw err;
          // Only our own message: never the body, the reader or the key.
          console.warn(`revenuecat webhook: ${err.message}`);
          return unavailable(c, 'RevenueCat is unavailable', 502);
        }
      }
      return c.json({ ok: true }, 200);
    },
  );
}
