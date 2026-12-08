import { getConnInfo } from '@hono/node-server/conninfo';
import type { Context, MiddlewareHandler } from 'hono';

export interface RateLimitOptions {
  /** Requests allowed per client per window. */
  limit: number;
  /** Window length in milliseconds. */
  windowMs: number;
  /** Identifies the client; requests with the same key share one budget. */
  clientKey: (c: Context) => string;
  /** Clock; injectable for tests. */
  now?: () => number;
}

/** Above this many tracked clients, expired windows are swept before adding another. */
const SWEEP_THRESHOLD = 10_000;

/**
 * Fixed-window, in-memory rate limit. Over the limit it answers 429 with a
 * `Retry-After` header (seconds until the client's window resets).
 * State is per process: run one API instance, or move this to Redis first.
 */
export function rateLimit(options: RateLimitOptions): MiddlewareHandler {
  const now = options.now ?? Date.now;
  const windows = new Map<string, { count: number; resetAt: number }>();

  return async (c, next) => {
    const t = now();
    const key = options.clientKey(c);
    let entry = windows.get(key);
    if (!entry || entry.resetAt <= t) {
      if (!entry && windows.size >= SWEEP_THRESHOLD) {
        for (const [k, w] of windows) if (w.resetAt <= t) windows.delete(k);
      }
      entry = { count: 0, resetAt: t + options.windowMs };
      windows.set(key, entry);
    }
    entry.count++;
    if (entry.count > options.limit) {
      c.header('Retry-After', String(Math.max(1, Math.ceil((entry.resetAt - t) / 1000))));
      return c.json({ error: 'rate_limited', message: 'Too many requests; try again later' }, 429);
    }
    await next();
  };
}

/**
 * Client address. With `trustProxy`, the last `X-Forwarded-For` hop (the one
 * our own proxy appended); otherwise the socket's remote address.
 */
export function clientAddress(trustProxy: boolean): (c: Context) => string {
  return (c) => {
    if (trustProxy) {
      const hops = c.req.header('x-forwarded-for')?.split(',');
      const last = hops?.at(-1)?.trim();
      if (last) return last;
    }
    try {
      return getConnInfo(c).remote.address ?? 'unknown';
    } catch {
      return 'unknown'; // Not served by @hono/node-server (e.g. app.request in tests).
    }
  };
}

/** Positive integer from an env var, or the fallback when unset or invalid. */
export function envInt(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return value && Number.isInteger(n) && n > 0 ? n : fallback;
}
