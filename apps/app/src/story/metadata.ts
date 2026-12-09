import { createApiClient, type ArticleDetail } from '@unbiased/shared';
import type { Metadata } from 'expo-router/server';

/** Brand name; not translated. */
const SITE_NAME = 'Unbiased';
/** Crawlers give up after a few seconds; answer with the generic tags well before that. */
const FETCH_TIMEOUT_MS = 2000;
/** Long summaries are cut by every preview anyway; keep the HTML small. */
const MAX_DESCRIPTION = 300;

/** Tags for a link that does not resolve to a story (unknown id, API down). */
export const genericMetadata: Metadata = {
  title: SITE_NAME,
  openGraph: { siteName: SITE_NAME, title: SITE_NAME, type: 'website' },
  twitter: { card: 'summary', title: SITE_NAME },
};

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1).trimEnd()}…`;
}

/**
 * `og:` and `twitter:` tags for one story. Values are plain text: Expo Router renders
 * them as React attributes, which escapes them.
 */
export function storyMetadata(article: ArticleDetail): Metadata {
  const description = article.summary?.trim()
    ? truncate(article.summary.trim(), MAX_DESCRIPTION)
    : undefined;
  return {
    title: `${article.title} · ${SITE_NAME}`,
    description,
    openGraph: {
      siteName: SITE_NAME,
      type: 'article',
      title: article.title,
      description,
      // Open Graph wants language_TERRITORY; the article's country fills the territory.
      locale: `${article.language.split('-')[0]}_${article.country}`,
      publishedTime: article.publishedAt,
    },
    twitter: { card: 'summary', title: article.title, description },
  };
}

/** `null` means the lookup failed; the caller answers with the generic tags. */
type MetadataResult = Metadata | null;

interface CacheEntry {
  expiresAt: number;
  value: Promise<MetadataResult>;
}

export interface StoryMetadataCacheOptions {
  /** How long a found story's tags are reused. */
  ttlMs?: number;
  /** How long a failed lookup is reused, so a down API is not hit by every crawler. */
  failureTtlMs?: number;
  /** Oldest entries are dropped beyond this many ids. */
  maxEntries?: number;
  now?: () => number;
}

/**
 * Small per-process cache of story metadata, keyed by article id. Concurrent requests
 * for the same id share one API call. Failures are kept only for `failureTtlMs`.
 */
export class StoryMetadataCache {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly ttlMs: number;
  private readonly failureTtlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor({
    ttlMs = 60_000,
    failureTtlMs = 5_000,
    maxEntries = 500,
    now = Date.now,
  }: StoryMetadataCacheOptions = {}) {
    this.ttlMs = ttlMs;
    this.failureTtlMs = failureTtlMs;
    this.maxEntries = maxEntries;
    this.now = now;
  }

  get size(): number {
    return this.entries.size;
  }

  get(key: string, load: () => Promise<MetadataResult>): Promise<MetadataResult> {
    const hit = this.entries.get(key);
    if (hit && hit.expiresAt > this.now()) {
      // Re-insert so the Map's order stays least-recently-used first.
      this.entries.delete(key);
      this.entries.set(key, hit);
      return hit.value;
    }
    this.entries.delete(key);

    const entry: CacheEntry = { expiresAt: this.now() + this.ttlMs, value: load() };
    void entry.value.then((result) => {
      if (result === null) {
        entry.expiresAt = Math.min(entry.expiresAt, this.now() + this.failureTtlMs);
      }
    });
    this.entries.set(key, entry);
    for (const oldest of this.entries.keys()) {
      if (this.entries.size <= this.maxEntries) break;
      this.entries.delete(oldest);
    }
    return entry.value;
  }
}

/** The cache the story route uses; one per web server process. */
export const storyMetadataCache = new StoryMetadataCache();

interface LoadOptions {
  /** API base URL reachable from the web server, e.g. `http://api:3000`. */
  apiUrl: string | undefined;
  fetch?: typeof fetch;
  timeoutMs?: number;
  /** Reuse recent lookups; without one, every call hits the API. */
  cache?: StoryMetadataCache;
}

async function fetchStoryMetadata(
  id: string,
  apiUrl: string,
  customFetch: typeof fetch | undefined,
  timeoutMs: number,
): Promise<MetadataResult> {
  try {
    const api = createApiClient({ baseUrl: apiUrl, fetch: customFetch });
    const article = await api.getArticle(id, { signal: AbortSignal.timeout(timeoutMs) });
    return storyMetadata(article);
  } catch {
    return null;
  }
}

/**
 * Metadata for `/story/<id>`. Never throws: an unknown id, a slow or failing API, or a
 * missing `API_INTERNAL_URL` all give the generic tags, so crawlers still get a page.
 */
export async function loadStoryMetadata(
  id: string | undefined,
  { apiUrl, fetch: customFetch, timeoutMs = FETCH_TIMEOUT_MS, cache }: LoadOptions,
): Promise<Metadata> {
  if (!id?.trim() || !apiUrl) return genericMetadata;
  const load = () => fetchStoryMetadata(id, apiUrl, customFetch, timeoutMs);
  const result = await (cache ? cache.get(id, load) : load());
  return result ?? genericMetadata;
}
