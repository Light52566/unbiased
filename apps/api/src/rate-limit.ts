import { getConnInfo } from '@hono/node-server/conninfo';
import type { SourceErrorCode } from '@unbiased/shared';
import type { Context, MiddlewareHandler } from 'hono';

/** 429 body. Typed so a rename in SOURCE_ERROR_CODES fails typecheck here too. */
const RATE_LIMITED_BODY: { error: SourceErrorCode; message: string } = {
  error: 'rate_limited',
  message: 'Too many requests; try again later',
};

export interface RateLimitOptions {
  /** Requests allowed per client per window. */
  limit: number;
  /** Window length in milliseconds. */
  windowMs: number;
  /**
   * Identifies the client; requests with the same key share one budget. May be async, e.g.
   * to key on a field of the request body.
   */
  clientKey: (c: Context) => string | Promise<string>;
  /** Clock; injectable for tests. */
  now?: () => number;
  /** Most clients tracked at once; at the cap the oldest window is evicted. */
  maxKeys?: number;
}

/** Default cap on tracked clients. */
const MAX_KEYS = 10_000;

export type RateLimitMiddleware = MiddlewareHandler & {
  /** Number of clients currently tracked. */
  size: () => number;
};

/**
 * Fixed-window, in-memory rate limit. Over the limit it answers 429 with a
 * `Retry-After` header (seconds until the client's window resets).
 * State is per process: run one API instance, or move this to Redis first.
 *
 * At most `maxKeys` clients are tracked. When full, expired windows are
 * dropped first; if all are still live, the oldest window is evicted (that
 * client gets a fresh budget on its next request).
 *
 * Eviction caveat: a client that rotates keys (e.g. spoofed addresses) can
 * push other clients' windows out and so reset their budgets. The real fix is
 * shared state in Redis (#60) or a trustworthy client IP (#157).
 */
export function rateLimit(options: RateLimitOptions): RateLimitMiddleware {
  const now = options.now ?? Date.now;
  // At least 1: the current client is always tracked, so a cap of 0 or less
  // could never be met.
  const maxKeys = Math.max(1, options.maxKeys ?? MAX_KEYS);
  // Insertion order == window start order (entries are re-inserted on reset),
  // so the first entry is always the oldest window.
  const windows = new Map<string, { count: number; resetAt: number }>();

  const handler: MiddlewareHandler = async (c, next) => {
    const key = await options.clientKey(c);
    const t = now();
    let entry = windows.get(key);
    if (!entry || entry.resetAt <= t) {
      windows.delete(key);
      // The early `break` relies on map order == window start order, which
      // holds only while every window has the same `windowMs`. Per-key window
      // lengths would need a full scan (or a heap) here.
      for (const [k, w] of windows) {
        if (w.resetAt > t && windows.size < maxKeys) break;
        windows.delete(k); // Expired, or the oldest live window when full.
      }
      entry = { count: 0, resetAt: t + options.windowMs };
      windows.set(key, entry);
    }
    entry.count++;
    if (entry.count > options.limit) {
      c.header('Retry-After', String(Math.max(1, Math.ceil((entry.resetAt - t) / 1000))));
      return c.json(RATE_LIMITED_BODY, 429);
    }
    await next();
  };
  return Object.assign(handler, { size: () => windows.size });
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
