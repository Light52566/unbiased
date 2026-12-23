import * as Sentry from '@sentry/react-native';

import { initMonitoring, monitoringEnabled, monitoringTunnel, scrubEvent } from '@/monitoring';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { buildCommit } = require('../../app.config.js') as {
  buildCommit: (env: Record<string, string | undefined>) => string | undefined;
};

/** Sentry events, as the transport would have sent them over the network. */
const sent: Record<string, unknown>[] = [];
const captureTransport: Sentry.ReactNativeOptions['transport'] = () => ({
  send: async (envelope) => {
    // An envelope is [headers, [[item header, payload], ...]]; round-trip it like the network.
    const [, items] = JSON.parse(JSON.stringify(envelope)) as [
      unknown,
      [{ type: string }, Record<string, unknown>][],
    ];
    for (const [header, payload] of items) if (header.type === 'event') sent.push(payload);
    return { statusCode: 200 };
  },
  flush: async () => true,
});

afterAll(async () => {
  await Sentry.close();
});

describe('initMonitoring', () => {
  it('initialises nothing without a DSN', () => {
    expect(initMonitoring({ commit: 'abc' })).toBe(false);
    expect(initMonitoring({ dsn: '  ', commit: 'abc' })).toBe(false);
    // No client means Sentry.init never ran: no handlers, no native SDK, nothing sent.
    expect(Sentry.getClient()).toBeUndefined();
    expect(monitoringEnabled()).toBe(false);
  });

  it('reports an induced error with the release and commit tags, without reader data', async () => {
    expect(
      initMonitoring({
        dsn: 'https://public@o0.ingest.sentry.io/0',
        commit: '0123abcd',
        environment: 'test',
        overrides: { transport: captureTransport, enableNative: false },
      }),
    ).toBe(true);
    expect(monitoringEnabled()).toBe(true);

    // Reader data that must not leave the device.
    Sentry.setUser({ id: 'reader-1', email: 'reader@example.org' });
    Sentry.setExtra('snippet', 'Hükümet yeni bütçeyi açıkladı');
    Sentry.addBreadcrumb({ message: 'GET /api/feed?axes=economic&list=secret' });

    Sentry.captureException(new Error('induced app failure'));
    // Events are processed and handed to the transport asynchronously.
    for (let i = 0; i < 50 && sent.length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    const event = sent.find((e) => JSON.stringify(e.exception).includes('induced app failure')) as
      Record<string, unknown> | undefined;
    expect(event).toBeDefined();
    expect(event!.release).toBe('0123abcd');
    expect(event!.environment).toBe('test');
    expect(event!.tags).toMatchObject({ service: 'app', commit: '0123abcd' });
    expect(event!.user).toBeUndefined();
    expect(event!.extra).toBeUndefined();
    expect(event!.breadcrumbs ?? []).toEqual([]);
    const text = JSON.stringify(event);
    expect(text).not.toContain('reader@example.org');
    expect(text).not.toContain('Hükümet');
    expect(text).not.toContain('secret');
  });
});

describe('tunnel', () => {
  // The options Sentry.init received, as the live client holds them.
  it('passes the tunnel to Sentry.init when an API base is set', () => {
    initMonitoring({
      dsn: 'https://public@o0.ingest.sentry.io/0',
      tunnel: 'https://example.org/api/monitoring',
      overrides: { transport: captureTransport, enableNative: false },
    });
    expect(Sentry.getClient()?.getOptions().tunnel).toBe('https://example.org/api/monitoring');
  });

  it('leaves the tunnel out without an API base', () => {
    initMonitoring({
      dsn: 'https://public@o0.ingest.sentry.io/0',
      overrides: { transport: captureTransport, enableNative: false },
    });
    expect(Sentry.getClient()?.getOptions().tunnel).toBeUndefined();
  });

  it('points at <API base>/monitoring when the API base is known', () => {
    expect(monitoringTunnel('https://example.org/api/', 'ios')).toBe(
      'https://example.org/api/monitoring',
    );
    expect(monitoringTunnel('http://localhost:3000', 'web')).toBe(
      'http://localhost:3000/monitoring',
    );
    // Web without an API URL: same origin, behind Caddy's /api.
    expect(monitoringTunnel(undefined, 'web')).toBe('/api/monitoring');
    expect(monitoringTunnel('', 'android')).toBeUndefined();
    expect(monitoringTunnel(undefined, 'ios')).toBeUndefined();
  });
});

describe('scrubEvent', () => {
  it('drops user, request, breadcrumbs, extras and transaction', () => {
    const event = scrubEvent({
      message: 'x',
      user: { id: '1' },
      request: { url: 'https://example.org/shared/token' },
      breadcrumbs: [{ message: 'tap' }],
      extra: { list: 'mine' },
      transaction: '/shared/token',
      tags: { commit: 'abc' },
    });
    expect(event).toEqual({ message: 'x', tags: { commit: 'abc' } });
  });
});

describe('buildCommit (app.config.js)', () => {
  it('takes the commit from EAS Build, the web image or GitHub Actions', () => {
    expect(buildCommit({ EAS_BUILD_GIT_COMMIT_HASH: 'eas1', APP_VERSION: 'img' })).toBe('eas1');
    expect(buildCommit({ APP_VERSION: ' img2 ' })).toBe('img2');
    expect(buildCommit({ GITHUB_SHA: 'gh3' })).toBe('gh3');
    expect(buildCommit({ APP_VERSION: '' })).toBeUndefined();
  });
});
