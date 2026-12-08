import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createSafeFetcher,
  decodeBody,
  FetchError,
  isPublicAddress,
  parsePublicUrl,
} from '../src/sources/safe-fetch.js';

async function rejection(p: Promise<unknown>): Promise<FetchError> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(FetchError);
  return err as FetchError;
}

describe('isPublicAddress', () => {
  it.each([
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '224.0.0.1',
    '255.255.255.255',
    '::1',
    '::',
    '::ffff:127.0.0.1',
    '::ffff:a00:1',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    '64:ff9b::7f00:1',
    'not-an-ip',
  ])('rejects %s', (ip) => {
    expect(isPublicAddress(ip)).toBe(false);
  });

  it.each(['93.184.216.34', '1.1.1.1', '172.32.0.1', '78.135.82.1', '2606:4700:4700::1111'])(
    'accepts %s',
    (ip) => {
      expect(isPublicAddress(ip)).toBe(true);
    },
  );
});

describe('parsePublicUrl', () => {
  it.each([
    ['not a url'],
    ['ftp://example.com/feed'],
    ['file:///etc/passwd'],
    ['javascript:alert(1)'],
    ['https://user:pass@example.com/'],
    ['http://example.com:22/'],
    ['http://example.com:6379/'],
  ])('rejects %s as invalid_url', (raw) => {
    expect(() => parsePublicUrl(raw)).toThrow(FetchError);
    try {
      parsePublicUrl(raw);
    } catch (e) {
      expect((e as FetchError).code).toBe('invalid_url');
    }
  });

  it('accepts http and https on default ports', () => {
    expect(parsePublicUrl('https://example.com/feed').hostname).toBe('example.com');
    expect(parsePublicUrl('http://example.com:80/').hostname).toBe('example.com');
  });
});

describe('createSafeFetcher: private-IP rejection', () => {
  const fetcher = createSafeFetcher({
    resolve: async () => {
      throw new Error('resolver must not be called for IP literals');
    },
  });

  it.each([
    'http://127.0.0.1/',
    'http://10.0.0.1/feed',
    'http://169.254.169.254/latest/meta-data/',
    'http://[::1]/',
    'http://[::ffff:127.0.0.1]/',
    'http://0x7f.1/',
    'http://2130706433/',
  ])('refuses literal %s', async (url) => {
    expect((await rejection(fetcher(url))).code).toBe('blocked_address');
  });

  it('refuses a hostname that resolves to a private address', async () => {
    const f = createSafeFetcher({ resolve: async () => [{ address: '10.0.0.5', family: 4 }] });
    expect((await rejection(f('http://intranet.example.com/'))).code).toBe('blocked_address');
  });

  it('refuses when any resolved address is private', async () => {
    const f = createSafeFetcher({
      resolve: async () => [
        { address: '93.184.216.34', family: 4 },
        { address: '127.0.0.1', family: 4 },
      ],
    });
    expect((await rejection(f('http://mixed.example.com/'))).code).toBe('blocked_address');
  });
});

describe('createSafeFetcher against a local server', () => {
  // The test server is on loopback, so allow exactly 127.0.0.1 and route `*.test` to it.
  let server: Server;
  let base: string;
  const big = 'x'.repeat(4096);

  beforeAll(async () => {
    server = createServer((req, res) => {
      switch (req.url) {
        case '/feed':
          res.writeHead(200, { 'content-type': 'application/rss+xml; charset=utf-8' });
          res.end('<rss version="2.0"><channel><title>Ok</title></channel></rss>');
          return;
        case '/to-private':
          // Same (allowed) port, so only the address check can stop it.
          res.writeHead(302, {
            location: `http://10.0.0.1:${(server.address() as AddressInfo).port}/feed`,
          });
          res.end();
          return;
        case '/to-feed':
          res.writeHead(301, { location: '/feed' });
          res.end();
          return;
        case '/loop':
          res.writeHead(302, { location: '/loop' });
          res.end();
          return;
        case '/big':
          res.writeHead(200, { 'content-type': 'text/html' });
          res.end(big);
          return;
        case '/big-chunked':
          res.writeHead(200, { 'content-type': 'text/html' });
          res.write(big);
          res.end(big);
          return;
        case '/slow':
          setTimeout(() => res.end('late'), 500);
          return;
        default:
          res.writeHead(404);
          res.end();
      }
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://local.test:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  const make = (opts: Parameters<typeof createSafeFetcher>[0] = {}) =>
    createSafeFetcher({
      allowedPorts: [(server.address() as AddressInfo).port],
      resolve: async () => [{ address: '127.0.0.1', family: 4 }],
      isAllowedAddress: (ip) => ip === '127.0.0.1',
      ...opts,
    });

  it('fetches a page and reports the final URL after redirects', async () => {
    const page = await make()(`${base}/to-feed`);
    expect(page.url).toBe(`${base}/feed`);
    expect(page.contentType).toMatch(/rss/);
    expect(page.body).toContain('<title>Ok</title>');
  });

  it('re-checks every redirect hop and refuses a redirect to a private IP', async () => {
    expect((await rejection(make()(`${base}/to-private`))).code).toBe('blocked_address');
  });

  it('stops after too many redirects', async () => {
    expect((await rejection(make()(`${base}/loop`))).code).toBe('too_many_redirects');
  });

  it('enforces the size limit from Content-Length and while streaming', async () => {
    const f = make({ maxBytes: 1024 });
    expect((await rejection(f(`${base}/big`))).code).toBe('too_large');
    expect((await rejection(f(`${base}/big-chunked`))).code).toBe('too_large');
  });

  it('enforces the time limit', async () => {
    expect((await rejection(make({ timeoutMs: 100 })(`${base}/slow`))).code).toBe('timeout');
  });

  it('cancels an in-flight request when its signal aborts', async () => {
    const controller = new AbortController();
    const started = Date.now();
    const pending = make()(`${base}/slow`, controller.signal);
    setTimeout(() => controller.abort(), 20);
    expect((await rejection(pending)).code).toBe('timeout');
    expect(Date.now() - started).toBeLessThan(400);
  });

  it('reports upstream HTTP errors', async () => {
    expect((await rejection(make()(`${base}/missing`))).code).toBe('http_error');
  });
});

describe('decodeBody', () => {
  it('decodes a windows-1254 (Turkish) feed using its XML prolog', () => {
    // "Gündem" with ü = 0xFC in windows-1254.
    const bytes = Buffer.concat([
      Buffer.from('<?xml version="1.0" encoding="windows-1254"?><rss><channel><title>G'),
      Buffer.from([0xfc]),
      Buffer.from('ndem</title></channel></rss>'),
    ]);
    expect(decodeBody(bytes, 'application/rss+xml')).toContain('<title>Gündem</title>');
  });

  it('prefers the Content-Type charset and falls back to UTF-8 for unknown labels', () => {
    expect(decodeBody(Buffer.from('ğ'), 'text/xml; charset=utf-8')).toBe('ğ');
    expect(decodeBody(Buffer.from('ğ'), 'text/xml; charset=bogus-charset')).toBe('ğ');
  });
});
