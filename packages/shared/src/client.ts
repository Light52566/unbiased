import { ArticleDetailSchema, type ArticleDetail } from './article.ts';
import { FeedPageSchema, feedSearchParams, type FeedPage, type FeedPageRequest } from './feed.ts';

/** A request to the Unbiased API failed: a network error, an error status, or a bad body. */
export class ApiError extends Error {
  /** HTTP status, or undefined when no valid response arrived. */
  readonly status: number | undefined;

  constructor(message: string, status?: number, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'ApiError';
    this.status = status;
  }
}

export interface ApiClientOptions {
  /** API root, e.g. `https://example.org/api` or `http://localhost:3000`. */
  baseUrl: string;
  /** Defaults to the global fetch; pass one in tests. */
  fetch?: typeof fetch;
}

export interface ApiClient {
  getFeed(request?: FeedPageRequest & { signal?: AbortSignal }): Promise<FeedPage>;
  /** One article with its source. A missing article throws ApiError with status 404. */
  getArticle(id: string, options?: { signal?: AbortSignal }): Promise<ArticleDetail>;
}

/** Typed client for the Unbiased REST API. Responses are validated with the shared schemas. */
export function createApiClient({ baseUrl, fetch: customFetch }: ApiClientOptions): ApiClient {
  const root = baseUrl.replace(/\/+$/, '');
  // Read the global at call time, so polyfills and test doubles installed later are used.
  const fetchFn: typeof fetch = (input, init) => (customFetch ?? globalThis.fetch)(input, init);

  async function getJson(path: string, signal?: AbortSignal): Promise<unknown> {
    let response: Response;
    try {
      response = await fetchFn(`${root}${path}`, {
        headers: { accept: 'application/json' },
        signal,
      });
    } catch (cause) {
      throw new ApiError(`Network error for ${path}`, undefined, { cause });
    }
    if (!response.ok) throw new ApiError(`${path} answered ${response.status}`, response.status);
    try {
      return await response.json();
    } catch (cause) {
      throw new ApiError(`${path} returned invalid JSON`, response.status, { cause });
    }
  }

  return {
    async getFeed({ signal, ...request } = {}) {
      const query = feedSearchParams(request).toString();
      const body = await getJson(query ? `/feed?${query}` : '/feed', signal);
      const parsed = FeedPageSchema.safeParse(body);
      if (!parsed.success) {
        throw new ApiError('/feed returned an unexpected body', 200, { cause: parsed.error });
      }
      return parsed.data;
    },

    async getArticle(id, { signal } = {}) {
      const path = `/articles/${encodeURIComponent(id)}`;
      const body = await getJson(path, signal);
      const parsed = ArticleDetailSchema.safeParse(body);
      if (!parsed.success) {
        throw new ApiError(`${path} returned an unexpected body`, 200, { cause: parsed.error });
      }
      return parsed.data;
    },
  };
}
