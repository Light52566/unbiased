import type { OpenAPIHono } from '@hono/zod-openapi';
import type { MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';

/** Largest envelope the tunnel accepts. App events carry no attachments or replays. */
export const SENTRY_TUNNEL_MAX_BYTES = 1024 * 1024;

/** Where the tunnel route lives (`/api/monitoring` behind Caddy). */
export const SENTRY_TUNNEL_PATH = '/monitoring';

/** The parts of a Sentry DSN the tunnel compares and forwards to. */
export interface ParsedDsn {
  /** `https:` or `http:`. */
  protocol: string;
  /** Host with port, e.g. `o1.ingest.de.sentry.io`. */
  host: string;
  /** Path before the project id, without a trailing slash (usually empty). */
  pathPrefix: string;
  projectId: string;
}

/**
 * Parses `https://<key>@<host>[/<path>]/<project id>`. Returns null for anything else, so a
 * malformed DSN never matches.
 */
export function parseDsn(dsn: string): ParsedDsn | null {
  let url: URL;
  try {
    url = new URL(dsn.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (!url.username) return null;
  const parts = url.pathname.split('/');
  const projectId = parts.pop() ?? '';
  if (!/^\d+$/.test(projectId)) return null;
  return { protocol: url.protocol, host: url.host, pathPrefix: parts.join('/'), projectId };
}

/** Sentry's envelope endpoint for a DSN. */
export function envelopeUrl(dsn: ParsedDsn): string {
  return `${dsn.protocol}//${dsn.host}${dsn.pathPrefix}/api/${dsn.projectId}/envelope/`;
}

/** The DSN in an envelope's header (its first line), or null when there is none. */
export function envelopeDsn(body: Uint8Array): string | null {
  const end = body.indexOf(0x0a);
  const firstLine = new TextDecoder().decode(end === -1 ? body : body.subarray(0, end));
  try {
    const header = JSON.parse(firstLine) as unknown;
    if (header && typeof header === 'object' && 'dsn' in header) {
      const { dsn } = header as { dsn: unknown };
      return typeof dsn === 'string' ? dsn : null;
    }
  } catch {
    // Not JSON: not an envelope.
  }
  return null;
}

/** Headers from Sentry's answer the SDK uses to back off. */
const PASSED_BACK_HEADERS = ['retry-after', 'x-sentry-rate-limits'] as const;

export interface SentryTunnelDeps {
  /** APP_SENTRY_DSN: the only DSN envelopes may target. Unset or invalid: no route (404). */
  appDsn?: string;
  /** Per-client rate limit, run before the body is read. */
  rateLimit?: MiddlewareHandler;
  /** Outbound fetch; injectable for tests. */
  fetch?: typeof fetch;
  /** Body cap in bytes. Default SENTRY_TUNNEL_MAX_BYTES. */
  maxBytes?: number;
}

const invalidEnvelope = { error: 'invalid_request', message: 'Not an envelope for this app' };

/**
 * POST /monitoring: forwards the app's Sentry envelopes from a same-site URL ad blockers leave
 * alone. Only envelopes for APP_SENTRY_DSN's host and project are forwarded (anything else is
 * 400, so this is never an open proxy). The request goes out with only a content type: no
 * client address, cookies or forwarding headers, so Sentry sees our server, not the reader.
 */
export function registerSentryTunnel(app: OpenAPIHono, deps: SentryTunnelDeps): void {
  const target = deps.appDsn ? parseDsn(deps.appDsn) : null;
  if (!target) return;
  const doFetch = deps.fetch ?? globalThis.fetch;
  const passRateLimit: MiddlewareHandler = deps.rateLimit ?? ((_c, next) => next());

  app.post(
    SENTRY_TUNNEL_PATH,
    passRateLimit,
    bodyLimit({
      maxSize: deps.maxBytes ?? SENTRY_TUNNEL_MAX_BYTES,
      onError: (c) => c.json({ error: 'too_large', message: 'Envelope too large' }, 413),
    }),
    async (c) => {
      const body = new Uint8Array(await c.req.arrayBuffer());
      const dsn = envelopeDsn(body);
      const parsed = dsn ? parseDsn(dsn) : null;
      if (!parsed || parsed.host !== target.host || parsed.projectId !== target.projectId) {
        return c.json(invalidEnvelope, 400);
      }
      let upstream: Response;
      try {
        upstream = await doFetch(envelopeUrl(target), {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-sentry-envelope' },
          body,
        });
      } catch {
        return c.json({ error: 'unavailable', message: 'Error reporting is unreachable' }, 502);
      }
      const headers = new Headers();
      for (const name of PASSED_BACK_HEADERS) {
        const value = upstream.headers.get(name);
        if (value) headers.set(name, value);
      }
      return new Response(upstream.body, { status: upstream.status, headers });
    },
  );
}
