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

interface LoadOptions {
  /** API base URL reachable from the web server, e.g. `http://api:3000`. */
  apiUrl: string | undefined;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/**
 * Metadata for `/story/<id>`. Never throws: an unknown id, a slow or failing API, or a
 * missing `API_INTERNAL_URL` all give the generic tags, so crawlers still get a page.
 */
export async function loadStoryMetadata(
  id: string | undefined,
  { apiUrl, fetch: customFetch, timeoutMs = FETCH_TIMEOUT_MS }: LoadOptions,
): Promise<Metadata> {
  if (!id?.trim() || !apiUrl) return genericMetadata;
  try {
    const api = createApiClient({ baseUrl: apiUrl, fetch: customFetch });
    const article = await api.getArticle(id, { signal: AbortSignal.timeout(timeoutMs) });
    return storyMetadata(article);
  } catch {
    return genericMetadata;
  }
}
