import { getConnInfo } from '@hono/node-server/conninfo';
import type { SourceErrorCode } from '@unbiased/shared';
import type { Context, MiddlewareHandler } from 'hono';

/** 429 body. Typed so a rename in SOURCE_ERROR_CODES fails typecheck here too. */
const RATE_LIMITED_BODY: { error: SourceErrorCode; message: string } = {
  error: 'rate_limited',
  message: 'Too many requests; try again later',
};

/** One counted request: the client's count in its current window and ms until it resets. */
export interface Hit {
  count: number;
  resetMs: number;
}

/** Where windows are counted. Shared (Redis) when several API processes run. */
export interface RateLimitStore {
  /** Counts one request for `key` in a fixed window of `windowMs`. */
  hit(key: string, windowMs: number): Promise<Hit>;
}

export interface RateLimitOptions {
  /** Requests allowed per client per window; may depend on the request. */
  limit: number | ((c: Context) => number);
  /** Window length in milliseconds. */
  windowMs: number;
  /**
   * Identifies the client; requests with the same key share one budget. May be async, e.g.
   * to key on a field of the request body. Return null to leave the request unlimited.
   */
  clientKey: (c: Context) => string | null | Promise<string | null>;
  /**
   * Shared counter store. Default: an in-memory store for this limiter alone (`now` and
   * `maxKeys` configure it). Limiters that share a store need distinct `name`s.
   */
  store?: RateLimitStore;
  /** Namespace of this limiter's keys in a shared store, e.g. `score:ip`. */
  name?: string;
  /** Clock; injectable for tests. */
  now?: () => number;
  /** Most clients tracked at once by the default in-memory store. */
  maxKeys?: number;
}

/** Default cap on tracked clients. */
const MAX_KEYS = 10_000;

export type MemoryStore = RateLimitStore & {
  /** Number of clients currently tracked. */
  size: () => number;
};

/**
 * Fixed windows in this process's memory. Use it for one API process, or as the fallback
 * when Redis is down.
 *
 * At most `maxKeys` clients are tracked. When full, expired windows are dropped first; if
 * all are still live, the oldest window is evicted (that client gets a fresh budget on its
 * next request). A client that rotates keys (e.g. spoofed addresses) can so reset other
 * clients' budgets; the Redis store has no such cap.
 */
export function memoryStore(options: { now?: () => number; maxKeys?: number } = {}): MemoryStore {
  const now = options.now ?? Date.now;
  // At least 1: the current client is always tracked, so a cap of 0 or less
  // could never be met.
  const maxKeys = Math.max(1, options.maxKeys ?? MAX_KEYS);
  // Insertion order == window start order (entries are re-inserted on reset),
  // so the first entry is always the oldest window.
  const windows = new Map<string, { count: number; resetAt: number }>();

  return {
    size: () => windows.size,
    hit: async (key, windowMs) => {
      const t = now();
      let entry = windows.get(key);
      if (!entry || entry.resetAt <= t) {
        windows.delete(key);
        // The early `break` relies on map order == window start order, which holds only
        // while every window has the same length: true per limiter, which is why each
        // limiter gets its own memory store.
        for (const [k, w] of windows) {
          if (w.resetAt > t && windows.size < maxKeys) break;
          windows.delete(k); // Expired, or the oldest live window when full.
        }
        entry = { count: 0, resetAt: t + windowMs };
        windows.set(key, entry);
      }
      entry.count++;
      return { count: entry.count, resetMs: entry.resetAt - t };
    },
  };
}

/** The one Redis command the store needs (ioredis' `eval`). */
export interface RedisEval {
  eval(script: string, numKeys: number, ...args: (string | number)[]): Promise<unknown>;
}

// INCR, start the window on the first hit, and return the count and ms left. The PTTL
// check repairs a key that lost its expiry, so no client is limited forever.
const HIT_SCRIPT = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return {count, ttl}`;

/**
 * Fixed windows in Redis, shared by every API process and kept across restarts. If Redis
 * fails, the request is counted in `fallback` (per process) instead, so an outage neither
 * blocks readers nor lifts the limits.
 */
export function redisStore(
  redis: RedisEval,
  options: { prefix?: string; fallback?: RateLimitStore; onError?: (err: unknown) => void } = {},
): RateLimitStore {
  const prefix = options.prefix ?? 'ratelimit:';
  const fallback = options.fallback ?? memoryStore();
  return {
    hit: async (key, windowMs) => {
      try {
        const [count, resetMs] = (await redis.eval(HIT_SCRIPT, 1, prefix + key, windowMs)) as [
          number,
          number,
        ];
        return { count: Number(count), resetMs: Number(resetMs) };
      } catch (err) {
        options.onError?.(err);
        return fallback.hit(key, windowMs);
      }
    },
  };
}

export type RateLimitMiddleware = MiddlewareHandler;

/**
 * Fixed-window rate limit. Over the limit it answers 429 with a `Retry-After` header
 * (seconds until the client's window resets).
 */
export function rateLimit(options: RateLimitOptions): RateLimitMiddleware {
  const store = options.store ?? memoryStore({ now: options.now, maxKeys: options.maxKeys });
  const prefix = options.name ? `${options.name}:` : '';
  return async (c, next) => {
    const key = await options.clientKey(c);
    if (key === null) return next();
    const limit = typeof options.limit === 'function' ? options.limit(c) : options.limit;
    const { count, resetMs } = await store.hit(prefix + key, options.windowMs);
    if (count > limit) {
      c.header('Retry-After', String(Math.max(1, Math.ceil(resetMs / 1000))));
      return c.json(RATE_LIMITED_BODY, 429);
    }
    await next();
  };
}

/** Key of the signed-in reader (set by sessionMiddleware), or null for anonymous requests. */
export function signedInUser(c: Context): string | null {
  return c.get('user')?.id ?? null;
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
