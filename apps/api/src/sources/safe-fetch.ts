import { lookup as dnsLookup } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';

/** Why a URL fetch was refused or failed. */
export type FetchErrorCode =
  | 'invalid_url'
  | 'blocked_address'
  | 'too_large'
  | 'timeout'
  | 'too_many_redirects'
  | 'http_error'
  | 'fetch_failed';

export class FetchError extends Error {
  constructor(
    readonly code: FetchErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'FetchError';
  }
}

export interface FetchedPage {
  /** Final URL after redirects. */
  url: string;
  contentType: string;
  body: string;
}

/**
 * Fetches one URL. Implementations must refuse non-public destinations and
 * should stop the request when `signal` aborts.
 */
export type PageFetcher = (url: string, signal?: AbortSignal) => Promise<FetchedPage>;

export interface ResolvedAddress {
  address: string;
  family: number;
}

export interface SafeFetchOptions {
  /** Deadline for the whole fetch, redirects included. */
  timeoutMs?: number;
  /** Maximum response body size in bytes. */
  maxBytes?: number;
  maxRedirects?: number;
  /** Ports a URL may use. Defaults to 80 and 443. */
  allowedPorts?: readonly number[];
  /** DNS resolver; injectable for tests. */
  resolve?: (hostname: string) => Promise<ResolvedAddress[]>;
  /** Address policy; defaults to {@link isPublicAddress}. Overridable only for tests. */
  isAllowedAddress?: (ip: string) => boolean;
}

export const DEFAULT_TIMEOUT_MS = 5_000;
export const DEFAULT_MAX_BYTES = 1024 * 1024;
const DEFAULT_MAX_REDIRECTS = 3;

/**
 * Loopback, private, link-local, CGNAT, documentation, multicast and other
 * reserved ranges. IPv6 forms that embed an IPv4 address (mapped, NAT64, 6to4)
 * are blocked outright, since no news feed needs them.
 *
 * Two lists, because a BlockList matches IPv4 addresses against IPv6-mapped
 * subnets, so `::ffff:0:0/96` would otherwise block every IPv4 address.
 */
const NON_PUBLIC_V4 = new BlockList();
const NON_PUBLIC_V6 = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  NON_PUBLIC_V4.addSubnet(net, prefix, 'ipv4');
}
for (const [net, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['::ffff:0:0', 96],
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
] as const) {
  NON_PUBLIC_V6.addSubnet(net, prefix, 'ipv6');
}

/** True only for globally routable unicast addresses. Non-IP input is not public. */
export function isPublicAddress(ip: string): boolean {
  const family = isIP(ip);
  if (family === 0) return false;
  return family === 4 ? !NON_PUBLIC_V4.check(ip, 'ipv4') : !NON_PUBLIC_V6.check(ip, 'ipv6');
}

/** Parse a user-supplied URL, accepting only http(s) on an allowed port with no credentials. */
export function parsePublicUrl(raw: string, allowedPorts: readonly number[] = [80, 443]): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new FetchError('invalid_url', 'Not a valid URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new FetchError('invalid_url', 'Only http and https URLs are allowed');
  }
  if (url.username || url.password) {
    throw new FetchError('invalid_url', 'URLs with credentials are not allowed');
  }
  const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
  if (!allowedPorts.includes(port)) {
    throw new FetchError('invalid_url', `Port ${port} is not allowed`);
  }
  if (!url.hostname) throw new FetchError('invalid_url', 'URL has no host');
  return url;
}

const defaultResolve = (hostname: string) =>
  new Promise<ResolvedAddress[]>((resolve, reject) => {
    dnsLookup(hostname, { all: true }, (err, addresses) =>
      err ? reject(err) : resolve(addresses),
    );
  });

/**
 * A `lookup` for http.request that refuses the connection if any resolved
 * address is non-public. Checking at connect time (rather than before the
 * request) leaves no window for DNS rebinding.
 */
function guardedLookup(
  resolve: NonNullable<SafeFetchOptions['resolve']>,
  allowed: (ip: string) => boolean,
): LookupFunction {
  return (hostname, options, callback) => {
    resolve(hostname).then(
      (addresses) => {
        if (addresses.length === 0) {
          callback(new FetchError('fetch_failed', `${hostname} did not resolve`), '', 0);
        } else if (addresses.some((a) => !allowed(a.address))) {
          callback(
            new FetchError('blocked_address', `${hostname} resolves to a non-public address`),
            '',
            0,
          );
        } else if (options.all) {
          (callback as unknown as (e: null, a: ResolvedAddress[]) => void)(null, addresses);
        } else {
          const first = addresses[0]!;
          callback(null, first.address, first.family);
        }
      },
      (err: Error) => callback(err as NodeJS.ErrnoException, '', 0),
    );
  };
}

/** Decode a body using the charset from Content-Type or the XML/HTML prolog; UTF-8 otherwise. */
export function decodeBody(bytes: Buffer, contentType: string): string {
  const head = bytes.subarray(0, 1024).toString('latin1');
  const charset =
    /charset\s*=\s*["']?([\w-]+)/i.exec(contentType)?.[1] ??
    /<\?xml[^>]*encoding\s*=\s*["']([\w-]+)["']/i.exec(head)?.[1] ??
    /<meta[^>]*charset\s*=\s*["']?([\w-]+)/i.exec(head)?.[1] ??
    'utf-8';
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder('utf-8').decode(bytes);
  }
}

/**
 * Build a fetcher that only talks to public http(s) hosts, follows a few
 * redirects (re-checking each hop), and enforces a deadline and a size cap.
 */
export function createSafeFetcher(options: SafeFetchOptions = {}): PageFetcher {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const allowedPorts = options.allowedPorts ?? [80, 443];
  const allowed = options.isAllowedAddress ?? isPublicAddress;
  const lookup = guardedLookup(options.resolve ?? defaultResolve, allowed);

  return async (rawUrl, signal) => {
    const deadline = Date.now() + timeoutMs;
    let url = parsePublicUrl(rawUrl, allowedPorts);
    for (let hop = 0; ; hop++) {
      const res = await requestOnce(url, {
        lookup,
        allowed,
        maxBytes,
        remainingMs: deadline - Date.now(),
        signal,
      });
      if (res.kind === 'page') return res.page;
      if (hop >= maxRedirects) throw new FetchError('too_many_redirects', 'Too many redirects');
      url = parsePublicUrl(new URL(res.location, url).toString(), allowedPorts);
    }
  };
}

type HopResult = { kind: 'page'; page: FetchedPage } | { kind: 'redirect'; location: string };

function requestOnce(
  url: URL,
  opts: {
    lookup: LookupFunction;
    allowed: (ip: string) => boolean;
    maxBytes: number;
    remainingMs: number;
    signal?: AbortSignal;
  },
): Promise<HopResult> {
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(new FetchError('timeout', 'Fetch cancelled'));
      return;
    }
    if (opts.remainingMs <= 0) {
      reject(new FetchError('timeout', 'Fetch timed out'));
      return;
    }
    // Node skips `lookup` for IP literals, so check those here.
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (isIP(host) && !opts.allowed(host)) {
      reject(new FetchError('blocked_address', 'URL points to a non-public address'));
      return;
    }

    const client = url.protocol === 'https:' ? https : http;
    const req = client.request(
      url,
      {
        method: 'GET',
        lookup: opts.lookup,
        agent: false,
        headers: {
          'user-agent': 'UnbiasedBot/0.1 (+feed discovery)',
          accept:
            'application/rss+xml, application/atom+xml, application/xml;q=0.9, text/html;q=0.8, */*;q=0.5',
          'accept-encoding': 'identity',
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          finish(() => resolve({ kind: 'redirect', location: res.headers.location! }));
          return;
        }
        if (status < 200 || status >= 300) {
          res.resume();
          finish(() => reject(new FetchError('http_error', `Upstream answered ${status}`)));
          return;
        }
        const declared = Number(res.headers['content-length']);
        if (Number.isFinite(declared) && declared > opts.maxBytes) {
          req.destroy();
          finish(() => reject(new FetchError('too_large', 'Response is too large')));
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > opts.maxBytes) {
            req.destroy();
            finish(() => reject(new FetchError('too_large', 'Response is too large')));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          const contentType = res.headers['content-type'] ?? '';
          const body = decodeBody(Buffer.concat(chunks), contentType);
          finish(() => resolve({ kind: 'page', page: { url: url.toString(), contentType, body } }));
        });
        res.on('error', (err) => finish(() => reject(toFetchError(err))));
      },
    );

    let done = false;
    const timer = setTimeout(() => {
      req.destroy();
      finish(() => reject(new FetchError('timeout', 'Fetch timed out')));
    }, opts.remainingMs);
    const onAbort = () => {
      req.destroy();
      finish(() => reject(new FetchError('timeout', 'Fetch cancelled')));
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    function finish(settle: () => void) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      settle();
    }

    req.on('error', (err) => finish(() => reject(toFetchError(err))));
    req.end();
  });
}

function toFetchError(err: unknown): FetchError {
  if (err instanceof FetchError) return err;
  return new FetchError('fetch_failed', err instanceof Error ? err.message : 'Fetch failed');
}
