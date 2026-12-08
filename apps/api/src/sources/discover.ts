import { LanguageTagSchema } from '@unbiased/shared';
import { getDomain } from 'tldts';
import { FetchError, type FetchedPage, type PageFetcher } from './safe-fetch.js';

export interface DiscoveredFeed {
  /** URL of the RSS/Atom feed. */
  feedUrl: string;
  /**
   * Homepage of the outlet: the feed's own site link when it is on the feed's
   * registrable domain, else the feed URL itself, so feeds on a shared host
   * get distinct `sources.url` values.
   */
  siteUrl: string;
  /** Feed title, when present. */
  title: string | null;
  /** Primary language subtag declared by the feed (`en`, `tr`), when valid. */
  language: string | null;
}

export class DiscoveryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DiscoveryError';
  }
}

/** Paths tried on the site's origin when the page advertises no feed. */
export const FALLBACK_FEED_PATHS = ['/feed', '/rss', '/feed.xml', '/rss.xml', '/atom.xml'];

// `\s` also matches a leading byte-order mark (U+FEFF).
const FEED_ROOT =
  /^\s*(?:<\?xml[^>]*\?>\s*)?(?:(?:<!--[\s\S]*?-->|<\?xml-stylesheet[^>]*\?>|<!DOCTYPE[^>]*>)\s*)*<(rss|feed|rdf:RDF)\b/i;

/** True when the body is an RSS 2.0, Atom or RSS 1.0 (RDF) document. */
export function isFeed(page: Pick<FetchedPage, 'body'>): boolean {
  return FEED_ROOT.test(page.body);
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

function decodeText(raw: string): string {
  const cdata = /^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/.exec(raw);
  const text = cdata ? cdata[1]! : raw;
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&([a-z]+);/gi, (m, name: string) => ENTITIES[name.toLowerCase()] ?? m)
    .replace(/\s+/g, ' ')
    .trim();
}

function attr(tag: string, name: string): string | undefined {
  const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag);
  const value = m?.[1] ?? m?.[2] ?? m?.[3];
  return value === undefined ? undefined : decodeText(value);
}

/** Reduce a declared language (`en-us`, `TR`, `tr_TR`) to a valid primary subtag, or null. */
export function normalizeLanguage(raw: string | undefined): string | null {
  if (!raw) return null;
  const primary = raw.trim().split(/[-_]/)[0]!.toLowerCase();
  return LanguageTagSchema.safeParse(primary).success ? primary : null;
}

function absoluteHttpUrl(href: string | undefined, base: string): string | null {
  if (!href) return null;
  try {
    const url = new URL(href, base);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : null;
  } catch {
    return null;
  }
}

/** Registrable domain (eTLD+1) of a host, or the host itself for IPs and bare suffixes. */
function siteOf(host: string): string {
  return getDomain(host, { allowPrivateDomains: true }) ?? host;
}

/**
 * True when a feed may speak for `declared` as its homepage: both URLs share a
 * registrable domain. Private suffixes (`github.io`, `blogspot.com`) count as
 * public, so one tenant cannot claim another's site.
 */
export function sameSite(declared: string, feedUrl: string): boolean {
  return siteOf(new URL(declared).hostname) === siteOf(new URL(feedUrl).hostname);
}

/** Title, language and site link of a feed. Text before the first item/entry is the channel. */
export function readFeedMeta(page: FetchedPage): Omit<DiscoveredFeed, 'feedUrl'> {
  const head = page.body.split(/<(?:item|entry)\b/i)[0]!;
  const title = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(head)?.[1];
  const rootTag = /<(?:rss|feed|rdf:RDF)\b[^>]*>/i.exec(head)?.[0] ?? '';
  const language =
    /<(?:dc:)?language\b[^>]*>([\s\S]*?)<\/(?:dc:)?language>/i.exec(head)?.[1] ??
    attr(rootTag, 'xml:lang');

  // RSS: <link>https://…</link>. Atom: <link rel="alternate" href="…"/> (rel defaults to alternate).
  let site = /<link\b[^>]*>([^<]+)<\/link>/i.exec(head)?.[1];
  if (!site) {
    for (const tag of head.match(/<link\b[^>]*>/gi) ?? []) {
      const rel = attr(tag, 'rel') ?? 'alternate';
      if (rel === 'alternate' && attr(tag, 'href')) {
        site = attr(tag, 'href');
        break;
      }
    }
  }

  const titleText = title ? decodeText(title) : '';
  const declared = absoluteHttpUrl(site?.trim(), page.url);
  return {
    // Not the origin: on a shared feed host (feedburner) every feed has the same origin,
    // and sources.url is unique, so each feed would collide with the first one (#172).
    siteUrl: declared && sameSite(declared, page.url) ? declared : page.url,
    title: titleText || null,
    language: normalizeLanguage(language ? decodeText(language) : undefined),
  };
}

/** Feed URLs advertised by an HTML page via `<link rel="alternate" type="application/rss+xml">`. */
export function findFeedLinks(page: FetchedPage): string[] {
  const links: string[] = [];
  for (const tag of page.body.match(/<link\b[^>]*>/gi) ?? []) {
    const rel = (attr(tag, 'rel') ?? '').toLowerCase().split(/\s+/);
    const type = (attr(tag, 'type') ?? '').toLowerCase();
    if (!rel.includes('alternate')) continue;
    if (!/^application\/(rss|atom|rdf)\+xml$|^application\/(x-)?rss\+xml$/.test(type)) continue;
    const url = absoluteHttpUrl(attr(tag, 'href'), page.url);
    if (url && !links.includes(url)) links.push(url);
  }
  return links;
}

/** Raised when the whole discovery runs past its deadline. */
export class DiscoveryTimeoutError extends Error {
  constructor(readonly deadlineMs: number) {
    super(`Feed discovery took longer than ${deadlineMs} ms`);
    this.name = 'DiscoveryTimeoutError';
  }
}

/** Maximum feed candidates fetched per discovery, to bound the work one request can cause. */
export const MAX_CANDIDATES = 5;

/** Default deadline for one whole discovery, every fetch included. */
export const DEFAULT_DISCOVERY_DEADLINE_MS = 10_000;

export interface DiscoverOptions {
  /** One deadline for the whole discovery, not per fetch. */
  deadlineMs?: number;
}

/**
 * Find and validate the feed for a URL the user gave us. The URL may be the
 * feed itself or any page of the site. Throws {@link DiscoveryError} when no
 * feed is found, {@link FetchError} when the URL itself cannot be fetched and
 * {@link DiscoveryTimeoutError} when the deadline passes; in-flight fetches are
 * then cancelled through their abort signal.
 */
export async function discoverFeed(
  inputUrl: string,
  fetchPage: PageFetcher,
  options: DiscoverOptions = {},
): Promise<DiscoveredFeed> {
  const deadlineMs = options.deadlineMs ?? DEFAULT_DISCOVERY_DEADLINE_MS;
  const controller = new AbortController();
  let onDeadline!: (err: DiscoveryTimeoutError) => void;
  const expired = new Promise<never>((_, reject) => (onDeadline = reject));
  expired.catch(() => {}); // Only observed through the race below.
  const timer = setTimeout(() => {
    controller.abort();
    onDeadline(new DiscoveryTimeoutError(deadlineMs));
  }, deadlineMs);

  // The race enforces the deadline even if a fetcher ignores the signal.
  const fetchWithin = (url: string) => Promise.race([fetchPage(url, controller.signal), expired]);
  try {
    return await discoverWith(inputUrl, fetchWithin);
  } catch (err) {
    if (controller.signal.aborted) throw new DiscoveryTimeoutError(deadlineMs);
    throw err;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

async function discoverWith(
  inputUrl: string,
  fetchPage: (url: string) => Promise<FetchedPage>,
): Promise<DiscoveredFeed> {
  const page = await fetchPage(inputUrl);
  if (isFeed(page)) return { feedUrl: page.url, ...readFeedMeta(page) };

  const origin = new URL(page.url).origin;
  const candidates = [
    ...findFeedLinks(page),
    ...FALLBACK_FEED_PATHS.map((path) => origin + path),
  ].slice(0, MAX_CANDIDATES);

  for (const candidate of candidates) {
    let feed: FetchedPage;
    try {
      feed = await fetchPage(candidate);
    } catch (err) {
      // A blocked hop is a hard stop: never fall through to other guesses.
      if (err instanceof FetchError && err.code === 'blocked_address') throw err;
      if (err instanceof DiscoveryTimeoutError) throw err;
      continue;
    }
    if (isFeed(feed)) return { feedUrl: feed.url, ...readFeedMeta(feed) };
  }
  throw new DiscoveryError('No RSS or Atom feed found at this URL');
}
