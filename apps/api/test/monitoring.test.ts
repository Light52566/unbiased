import * as Sentry from '@sentry/node';
import { afterAll, describe, expect, it } from 'vitest';

import { createApp } from '../src/app.js';
import { flushMonitoring, initMonitoring } from '../src/monitoring.js';

/** Sentry events, as the transport would have sent them over the network. */
const sent: Record<string, unknown>[] = [];
const captureTransport: Sentry.NodeOptions['transport'] = (options) =>
  Sentry.createTransport(options, async (request) => {
    const body =
      typeof request.body === 'string' ? request.body : new TextDecoder().decode(request.body);
    // An envelope is newline-separated JSON: a header, then item header / payload pairs.
    const lines = body.split('\n').filter(Boolean);
    for (let i = 1; i + 1 < lines.length; i += 2) {
      const item = JSON.parse(lines[i]!) as { type: string };
      if (item.type === 'event') sent.push(JSON.parse(lines[i + 1]!) as Record<string, unknown>);
    }
    return { statusCode: 200 };
  });

afterAll(async () => {
  await Sentry.close(1000);
});

describe('initMonitoring', () => {
  it('is off without a DSN', () => {
    expect(initMonitoring({ release: 'abc' })).toBeUndefined();
    expect(initMonitoring({ dsn: '  ', release: 'abc' })).toBeUndefined();
  });

  it('reports an induced error with the release and commit tags', async () => {
    const reportError = initMonitoring({
      dsn: 'https://public@o0.ingest.sentry.io/0',
      release: '0123abcd',
      environment: 'test',
      transport: captureTransport,
    });
    const app = createApp({
      version: '0123abcd',
      checkDb: async () => 'ok',
      reportError,
      listAxes: () => Promise.reject(new Error('induced failure')),
    });

    const res = await app.request('/axes?secret=1');
    expect(res.status).toBe(500);
    await flushMonitoring();

    const event = sent.find((e) => JSON.stringify(e.exception).includes('induced failure')) as {
      release: string;
      environment: string;
      tags: Record<string, string>;
      request?: unknown;
    };
    expect(event).toBeDefined();
    expect(event.release).toBe('0123abcd');
    expect(event.environment).toBe('test');
    expect(event.tags).toMatchObject({
      service: 'api',
      commit: '0123abcd',
      'http.method': 'GET',
      'http.path': '/axes',
    });
    // No query strings (they may carry user input).
    expect(JSON.stringify(event.request ?? {})).not.toContain('secret');
  });

  it('does not report client errors', async () => {
    const reported: unknown[] = [];
    const app = createApp({
      version: 'x',
      checkDb: async () => 'ok',
      reportError: (err) => reported.push(err),
    });
    expect((await app.request('/feed?limit=nope')).status).toBe(400);
    expect((await app.request('/no-such-route')).status).toBe(404);
    expect(reported).toEqual([]);
  });
});
