import { describe, expect, it } from 'vitest';
// app.js first: it loads @hono/zod-openapi, which must extend zod before shared schemas load.
import { createApp, type AppDeps } from '../src/app.js';
import { envelopeDsn, envelopeUrl, parseDsn } from '../src/sentry-tunnel.js';

const APP_DSN = 'https://publickey@o123.ingest.de.sentry.io/4507';

interface Forwarded {
  url: string;
  headers: Headers;
  body: string;
}

/** Fetch stub standing in for Sentry's ingest; records every call. No network. */
function stubSentry(answer: () => Response = () => new Response('{"id":"abc"}', { status: 200 })) {
  const calls: Forwarded[] = [];
  const fetchStub = (async (input: string | URL, init?: RequestInit) => {
    calls.push({
      url: String(input),
      headers: new Headers(init?.headers),
      body: new TextDecoder().decode(init?.body as Uint8Array),
    });
    return answer();
  }) as typeof fetch;
  return { calls, fetchStub };
}

function makeApp(overrides: Partial<AppDeps> = {}) {
  return createApp({ version: 'test', checkDb: async () => 'ok', ...overrides });
}

/** A Sentry envelope: header line, item header, payload. Turkish text: never assume English. */
function envelope(dsn: string, message = 'Akış yüklenemedi') {
  return [
    JSON.stringify({ event_id: '9ec79c33ec9942ab8353589fcb2e04dc', dsn }),
    JSON.stringify({ type: 'event' }),
    JSON.stringify({ message }),
  ].join('\n');
}

function post(app: ReturnType<typeof makeApp>, body: string, headers: Record<string, string> = {}) {
  return app.request('/monitoring', {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=UTF-8', ...headers },
    body,
  });
}

describe('POST /monitoring', () => {
  it('forwards an envelope for the app DSN to its ingest URL and project', async () => {
    const { calls, fetchStub } = stubSentry();
    const app = makeApp({ appSentryDsn: APP_DSN, sentryFetch: fetchStub });
    const body = envelope(APP_DSN);

    const res = await post(app, body);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: 'abc' });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://o123.ingest.de.sentry.io/api/4507/envelope/');
    expect(calls[0]!.body).toBe(body);
  });

  it('passes back Sentry rate-limit answers so the SDK backs off', async () => {
    const { fetchStub } = stubSentry(
      () =>
        new Response('', {
          status: 429,
          headers: { 'Retry-After': '60', 'X-Sentry-Rate-Limits': '60::organization' },
        }),
    );
    const app = makeApp({ appSentryDsn: APP_DSN, sentryFetch: fetchStub });

    const res = await post(app, envelope(APP_DSN));

    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('60');
    expect(res.headers.get('x-sentry-rate-limits')).toBe('60::organization');
  });

  it.each([
    ['another project', 'https://publickey@o123.ingest.de.sentry.io/9999'],
    ['another host', 'https://publickey@evil.example.org/4507'],
    ['a look-alike host', 'https://publickey@o123.ingest.de.sentry.io.evil.example.org/4507'],
    ['a malformed DSN', 'not a dsn'],
  ])('rejects an envelope for %s and forwards nothing', async (_name, dsn) => {
    const { calls, fetchStub } = stubSentry();
    const app = makeApp({ appSentryDsn: APP_DSN, sentryFetch: fetchStub });

    const res = await post(app, envelope(dsn));

    expect(res.status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it('rejects a body that is not an envelope', async () => {
    const { calls, fetchStub } = stubSentry();
    const app = makeApp({ appSentryDsn: APP_DSN, sentryFetch: fetchStub });

    expect((await post(app, 'hello')).status).toBe(400);
    expect((await post(app, '{"event_id":"x"}\n{}')).status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it('rejects oversized bodies without forwarding them', async () => {
    const { calls, fetchStub } = stubSentry();
    const app = makeApp({ appSentryDsn: APP_DSN, sentryFetch: fetchStub });

    const res = await post(app, envelope(APP_DSN, 'x'.repeat(1024 * 1024)));

    expect(res.status).toBe(413);
    expect(calls).toHaveLength(0);
  });

  it("forwards none of the client's address, cookies or forwarding headers", async () => {
    const { calls, fetchStub } = stubSentry();
    const app = makeApp({ appSentryDsn: APP_DSN, sentryFetch: fetchStub });

    await post(app, envelope(APP_DSN), {
      'X-Forwarded-For': '203.0.113.7',
      'X-Real-IP': '203.0.113.7',
      Forwarded: 'for=203.0.113.7',
      Cookie: 'better-auth.session_token=secret',
      'User-Agent': 'Reader Browser',
    });

    expect(calls).toHaveLength(1);
    expect([...calls[0]!.headers.keys()]).toEqual(['content-type']);
    expect(calls[0]!.headers.get('content-type')).toBe('application/x-sentry-envelope');
  });

  it('rate-limits per client address', async () => {
    const { calls, fetchStub } = stubSentry();
    const app = makeApp({
      appSentryDsn: APP_DSN,
      sentryFetch: fetchStub,
      monitoringRateLimit: { limit: 2, clientKey: () => 'client-1' },
    });

    expect((await post(app, envelope(APP_DSN))).status).toBe(200);
    expect((await post(app, envelope(APP_DSN))).status).toBe(200);
    const limited = await post(app, envelope(APP_DSN));
    expect(limited.status).toBe(429);
    expect(calls).toHaveLength(2);
  });

  it('answers 502 when Sentry is unreachable', async () => {
    const failing = (async () => {
      throw new Error('ECONNREFUSED');
    }) as typeof fetch;
    const app = makeApp({ appSentryDsn: APP_DSN, sentryFetch: failing });

    expect((await post(app, envelope(APP_DSN))).status).toBe(502);
  });

  it('answers 404 when APP_SENTRY_DSN is unset', async () => {
    const { calls, fetchStub } = stubSentry();
    const app = makeApp({ sentryFetch: fetchStub });

    expect((await post(app, envelope(APP_DSN))).status).toBe(404);
    expect(calls).toHaveLength(0);
  });
});

describe('Sentry DSN helpers', () => {
  it('parses a DSN and builds its envelope URL, keeping a path prefix and port', () => {
    const dsn = parseDsn('http://key@sentry.local:9000/sub/path/42');
    expect(dsn).toEqual({
      protocol: 'http:',
      host: 'sentry.local:9000',
      pathPrefix: '/sub/path',
      projectId: '42',
    });
    expect(envelopeUrl(dsn!)).toBe('http://sentry.local:9000/sub/path/api/42/envelope/');
  });

  it('rejects DSNs without a key or a numeric project id', () => {
    expect(parseDsn('https://o1.ingest.sentry.io/1')).toBeNull();
    expect(parseDsn('https://key@o1.ingest.sentry.io/abc')).toBeNull();
    expect(parseDsn('ftp://key@o1.ingest.sentry.io/1')).toBeNull();
  });

  it('reads the DSN from the envelope header only', () => {
    const bytes = new TextEncoder().encode(envelope(APP_DSN));
    expect(envelopeDsn(bytes)).toBe(APP_DSN);
    expect(envelopeDsn(new TextEncoder().encode('{}\n{"dsn":"x"}'))).toBeNull();
  });
});
