import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  ApiError,
  articleQueryKey,
  axesQueryKey,
  createApiClient,
  eventQueryKey,
  feedQueryKey,
  feedSearchParams,
  isSourceErrorCode,
  SOURCE_ERROR_CODES,
  sourcesQueryKey,
  type ArticleDetail,
  type Axis,
  type EventDetail,
  type EventPage,
  type FeedPage,
  type Plan,
  type SharedList,
  type Source,
} from './index.ts';

const PAGE: FeedPage = {
  items: [
    {
      id: '3f2b8c1e-5d4a-4c6b-9e7f-1a2b3c4d5e6f',
      sourceId: '0b6f0d6e-1c1a-4a57-9a4e-6f4f0f0d2a10',
      url: 'https://example.com.tr/haber/1',
      title: 'Merkez Bankası faiz kararını açıkladı',
      summary: null,
      language: 'tr',
      country: 'TR',
      publishedAt: '2026-12-07T09:00:00.000Z',
      source: {
        id: '0b6f0d6e-1c1a-4a57-9a4e-6f4f0f0d2a10',
        name: 'Örnek Haber',
        url: 'https://example.com.tr',
      },
      scores: [
        {
          axis: 'government_alignment',
          score: 0.6,
          confidence: 0.7,
          low: 0.3,
          high: 0.9,
          scorerVersion: 'blend@1.0.0+abc',
          calibrated: false,
        },
      ],
    },
  ],
  nextCursor: 'abc',
};

function recordingFetch(response: () => Response) {
  const urls: string[] = [];
  const fetchFn = (async (input: string | URL | Request) => {
    urls.push(String(input));
    return response();
  }) as typeof fetch;
  return { urls, fetchFn };
}

describe('feedSearchParams', () => {
  test('joins lists with commas and maps the date range to from/to', () => {
    const params = feedSearchParams({
      filter: {
        countries: ['US', 'TR'],
        languages: ['en', 'tr'],
        dateRange: { from: '2026-12-01T00:00:00Z' },
      },
      cursor: 'xyz',
      limit: 10,
    });
    assert.equal(
      params.toString(),
      'countries=US%2CTR&languages=en%2Ctr&from=2026-12-01T00%3A00%3A00Z&limit=10&cursor=xyz',
    );
  });

  test('an empty filter gives an empty query', () => {
    assert.equal(feedSearchParams({}).toString(), '');
  });

  test('joins event ids and writes each axis range as axis.<id>=min,max, open bounds empty', () => {
    const params = feedSearchParams({
      filter: {
        eventIds: ['3f2a1b0c-9d8e-4f7a-8b6c-5d4e3f2a1b0c', '5d3c1f6a-8e2b-4c7d-9f10-2a3b4c5d6e7f'],
        axisRanges: [
          { axis: 'government_alignment', min: -0.5, max: 0.25 },
          { axis: 'economic', min: 1e-7 },
          { axis: 'social', max: -0 },
        ],
      },
    });
    assert.deepEqual(
      [...params],
      [
        ['eventIds', '3f2a1b0c-9d8e-4f7a-8b6c-5d4e3f2a1b0c,5d3c1f6a-8e2b-4c7d-9f10-2a3b4c5d6e7f'],
        ['axis.government_alignment', '-0.5,0.25'],
        ['axis.economic', '1e-7,'],
        ['axis.social', ',-0'],
      ],
    );
  });
});

describe('feedQueryKey', () => {
  test('equal filters give equal keys', () => {
    assert.deepEqual(feedQueryKey({ countries: ['TR'] }), feedQueryKey({ countries: ['TR'] }));
    assert.deepEqual(feedQueryKey(), ['feed', {}]);
  });
});

describe('createApiClient().getArticle', () => {
  const ARTICLE: ArticleDetail = {
    ...PAGE.items[0]!,
    summary: 'Kurul politika faizini sabit tuttu.',
    source: {
      id: '0b6f0d6e-1c1a-4a57-9a4e-6f4f0f0d2a10',
      name: 'Örnek Haber',
      url: 'https://example.com.tr/',
    },
    scores: [],
  };

  test('calls /articles/{id} under the base URL and returns the parsed article', async () => {
    const { urls, fetchFn } = recordingFetch(() => Response.json(ARTICLE));
    const client = createApiClient({ baseUrl: 'https://example.org/api/', fetch: fetchFn });

    assert.deepEqual(await client.getArticle(ARTICLE.id), ARTICLE);
    assert.deepEqual(urls, [`https://example.org/api/articles/${ARTICLE.id}`]);
  });

  test('sends the feed filter as the same query params as /feed', async () => {
    const { urls, fetchFn } = recordingFetch(() => Response.json(ARTICLE));
    const client = createApiClient({ baseUrl: 'http://localhost:3000', fetch: fetchFn });

    await client.getArticle(ARTICLE.id, {
      filter: {
        sourceIds: [ARTICLE.sourceId],
        countries: ['TR', 'DE'],
        languages: ['tr'],
        dateRange: { from: '2026-12-01T00:00:00Z', to: '2026-12-08T00:00:00+03:00' },
      },
    });
    await client.getArticle(ARTICLE.id, { filter: {} });
    assert.deepEqual(urls, [
      `http://localhost:3000/articles/${ARTICLE.id}?sourceIds=${ARTICLE.sourceId}` +
        '&countries=TR%2CDE&languages=tr&from=2026-12-01T00%3A00%3A00Z' +
        '&to=2026-12-08T00%3A00%3A00%2B03%3A00',
      `http://localhost:3000/articles/${ARTICLE.id}`,
    ]);
  });

  test('encodes the id into one path segment', async () => {
    const { urls, fetchFn } = recordingFetch(() => Response.json(ARTICLE));
    const client = createApiClient({ baseUrl: 'http://localhost:3000', fetch: fetchFn });

    await client.getArticle('../feed?x=1');
    assert.deepEqual(urls, ['http://localhost:3000/articles/..%2Ffeed%3Fx%3D1']);
  });

  test('throws ApiError with status 404 for a missing article', async () => {
    const { fetchFn } = recordingFetch(() =>
      Response.json({ error: 'not_found' }, { status: 404 }),
    );
    const client = createApiClient({ baseUrl: 'http://localhost:3000', fetch: fetchFn });

    await assert.rejects(
      client.getArticle(ARTICLE.id),
      (err) => err instanceof ApiError && err.status === 404,
    );
  });

  test('throws ApiError when the body has no source', async () => {
    const { fetchFn } = recordingFetch(() => Response.json(PAGE.items[0]));
    const client = createApiClient({ baseUrl: 'http://localhost:3000', fetch: fetchFn });

    await assert.rejects(client.getArticle(ARTICLE.id), ApiError);
  });
});

describe('articleQueryKey', () => {
  test('is keyed by id', () => {
    assert.deepEqual(articleQueryKey('a'), ['article', 'a']);
  });

  test('includes the feed filter when there is one', () => {
    const filter = { sourceIds: ['s'] };
    assert.deepEqual(articleQueryKey('a', filter), ['article', 'a', filter]);
  });
});

describe('createApiClient().getEvents', () => {
  const EVENTS: EventPage = {
    items: [
      {
        id: '3f2a1b0c-9d8e-4f7a-8b6c-5d4e3f2a1b0c',
        title: 'Merkez Bankası faiz kararı',
        articleCount: 3,
        sourceCount: 2,
        firstSeenAt: '2026-12-07T09:00:00.000Z',
        lastSeenAt: '2026-12-08T09:00:00.000Z',
      },
    ],
    nextCursor: null,
  };

  test('calls GET /events with the country, language, limit and cursor', async () => {
    const { urls, fetchFn } = recordingFetch(() => Response.json(EVENTS));
    const client = createApiClient({ baseUrl: 'https://example.org/api', fetch: fetchFn });

    assert.deepEqual(await client.getEvents(), EVENTS);
    await client.getEvents({ countries: ['TR'], languages: ['tr', 'en'], limit: 5, cursor: 'c' });
    assert.deepEqual(urls, [
      'https://example.org/api/events',
      'https://example.org/api/events?countries=TR&languages=tr%2Cen&limit=5&cursor=c',
    ]);
  });

  test('throws ApiError for an event without articles', async () => {
    const bad = { ...EVENTS, items: [{ ...EVENTS.items[0], articleCount: 0 }] };
    const { fetchFn } = recordingFetch(() => Response.json(bad));
    const client = createApiClient({ baseUrl: 'http://localhost:3000', fetch: fetchFn });

    await assert.rejects(client.getEvents(), ApiError);
  });
});

describe('createApiClient().getEvent', () => {
  const EVENT: EventDetail = {
    id: '3f2a1b0c-9d8e-4f7a-8b6c-5d4e3f2a1b0c',
    title: 'Merkez Bankası faiz kararı',
    articleCount: 1,
    firstSeenAt: '2026-12-07T09:00:00.000Z',
    lastSeenAt: '2026-12-08T09:00:00.000Z',
    articles: PAGE.items,
    nextCursor: null,
    spread: [
      {
        axis: 'government_alignment',
        scoredCount: 1,
        shares: [0, 0, 0, 0, 1],
        blindspot: 'negative',
      },
    ],
    blindspot: true,
  };

  test('calls GET /events/{id} and returns the event', async () => {
    const { urls, fetchFn } = recordingFetch(() => Response.json(EVENT));
    const client = createApiClient({ baseUrl: 'https://example.org/api', fetch: fetchFn });

    assert.deepEqual(await client.getEvent(EVENT.id), EVENT);
    assert.deepEqual(urls, [`https://example.org/api/events/${EVENT.id}`]);
    assert.deepEqual(eventQueryKey(EVENT.id), ['event', EVENT.id]);
  });

  test('sends the article limit and cursor', async () => {
    const { urls, fetchFn } = recordingFetch(() => Response.json(EVENT));
    const client = createApiClient({ baseUrl: 'https://example.org/api', fetch: fetchFn });

    await client.getEvent(EVENT.id, { limit: 10, cursor: 'abc' });
    assert.deepEqual(urls, [`https://example.org/api/events/${EVENT.id}?limit=10&cursor=abc`]);
  });

  test("sends the reader's languages comma-separated for the fallback title", async () => {
    const { urls, fetchFn } = recordingFetch(() => Response.json(EVENT));
    const client = createApiClient({ baseUrl: 'https://example.org/api', fetch: fetchFn });

    await client.getEvent(EVENT.id, { languages: ['tr', 'en'], limit: 10 });
    assert.deepEqual(urls, [
      `https://example.org/api/events/${EVENT.id}?languages=tr%2Cen&limit=10`,
    ]);
    assert.deepEqual(eventQueryKey(EVENT.id, ['tr', 'en']), [
      'event',
      EVENT.id,
      { languages: ['tr', 'en'] },
    ]);
  });

  test('omits languages when the reader has none', async () => {
    const { urls, fetchFn } = recordingFetch(() => Response.json(EVENT));
    const client = createApiClient({ baseUrl: 'https://example.org/api', fetch: fetchFn });

    await client.getEvent(EVENT.id, { languages: [] });
    assert.deepEqual(urls, [`https://example.org/api/events/${EVENT.id}`]);
    assert.deepEqual(eventQueryKey(EVENT.id, []), ['event', EVENT.id]);
  });

  test('throws ApiError with status 404 for a missing event', async () => {
    const { fetchFn } = recordingFetch(() =>
      Response.json({ error: 'not_found', message: 'No event' }, { status: 404 }),
    );
    const client = createApiClient({ baseUrl: 'http://localhost:3000', fetch: fetchFn });

    await assert.rejects(
      client.getEvent(EVENT.id),
      (e) => e instanceof ApiError && e.status === 404,
    );
  });
});

describe('createApiClient() axes', () => {
  const AXIS: Axis = {
    id: 'government_alignment',
    name: { en: 'Government alignment', tr: 'Hükümete yakınlık' },
    description: { en: 'How closely coverage follows the government line.' },
    negativePole: { en: 'Opposition', tr: 'Muhalif' },
    positivePole: { en: 'Government-aligned', tr: 'Hükümet yanlısı' },
  };

  test('getAxes calls GET /axes and returns the list', async () => {
    const { urls, fetchFn } = recordingFetch(() => Response.json({ axes: [AXIS] }));
    const client = createApiClient({ baseUrl: 'https://example.org/api/', fetch: fetchFn });

    assert.deepEqual(await client.getAxes(), [AXIS]);
    assert.deepEqual(urls, ['https://example.org/api/axes']);
  });

  test('throws ApiError for an unknown axis id', async () => {
    const { fetchFn } = recordingFetch(() =>
      Response.json({ axes: [{ ...AXIS, id: 'religious' }] }),
    );
    const client = createApiClient({ baseUrl: 'http://localhost:3000', fetch: fetchFn });

    await assert.rejects(client.getAxes(), ApiError);
  });

  test('axesQueryKey is stable', () => {
    assert.deepEqual(axesQueryKey(), ['axes']);
  });
});

describe('createApiClient() plans', () => {
  const PLANS: Plan[] = [
    { id: 'free', snippetWordsPerMonth: 2000, customSources: 1, allSources: false },
    { id: 'gold', snippetWordsPerMonth: 20000, customSources: 5, allSources: true },
  ];

  test('getPlans calls GET /plans and returns the list', async () => {
    const { urls, fetchFn } = recordingFetch(() => Response.json({ plans: PLANS }));
    const client = createApiClient({ baseUrl: 'https://example.org/api/', fetch: fetchFn });

    assert.deepEqual(await client.getPlans(), PLANS);
    assert.deepEqual(urls, ['https://example.org/api/plans']);
  });

  test('throws ApiError for an unknown plan id', async () => {
    const { fetchFn } = recordingFetch(() =>
      Response.json({ plans: [{ ...PLANS[0], id: 'platinum' }] }),
    );
    const client = createApiClient({ baseUrl: 'http://localhost:3000', fetch: fetchFn });

    await assert.rejects(client.getPlans(), ApiError);
  });
});

describe('createApiClient() sources', () => {
  const SOURCE: Source = {
    id: '0b6f0d6e-1c1a-4a57-9a4e-6f4f0f0d2a10',
    name: 'Örnek Haber',
    url: 'https://example.com.tr/',
    country: 'TR',
    language: 'tr',
    ownership: null,
    isCurated: false,
  };

  test('getSources passes country and language and returns the list', async () => {
    const { urls, fetchFn } = recordingFetch(() => Response.json({ sources: [SOURCE] }));
    const client = createApiClient({ baseUrl: 'https://example.org/api', fetch: fetchFn });

    assert.deepEqual(await client.getSources({ country: 'TR', language: 'tr' }), [SOURCE]);
    await client.getSources();
    assert.deepEqual(urls, [
      'https://example.org/api/sources?country=TR&language=tr',
      'https://example.org/api/sources',
    ]);
  });

  test('addSource POSTs the request as JSON and returns the source', async () => {
    const calls: { url: string; init: RequestInit | undefined }[] = [];
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return Response.json(SOURCE, { status: 201 });
    }) as typeof fetch;
    const client = createApiClient({ baseUrl: 'http://localhost:3000', fetch: fetchFn });

    const request = { url: 'https://example.com.tr/', country: 'TR' };
    assert.deepEqual(await client.addSource(request), SOURCE);
    assert.equal(calls[0]?.url, 'http://localhost:3000/sources');
    assert.equal(calls[0]?.init?.method, 'POST');
    assert.deepEqual(JSON.parse(String(calls[0]?.init?.body)), request);
  });

  test('a rejected URL throws ApiError with the API error code', async () => {
    const { fetchFn } = recordingFetch(() =>
      Response.json({ error: 'no_feed', message: 'No feed found' }, { status: 422 }),
    );
    const client = createApiClient({ baseUrl: 'http://localhost:3000', fetch: fetchFn });

    await assert.rejects(
      client.addSource({ url: 'https://example.com/', country: 'US' }),
      (err) => err instanceof ApiError && err.status === 422 && err.code === 'no_feed',
    );
  });

  test('sourcesQueryKey is keyed by the query', () => {
    assert.deepEqual(sourcesQueryKey({ country: 'TR' }), ['sources', { country: 'TR' }]);
  });
});

describe('createApiClient().getFeed', () => {
  test('calls /feed under the base URL and returns the parsed page', async () => {
    const { urls, fetchFn } = recordingFetch(() => Response.json(PAGE));
    const client = createApiClient({ baseUrl: 'https://example.org/api/', fetch: fetchFn });

    const page = await client.getFeed({ filter: { languages: ['tr'] }, cursor: 'c1' });

    assert.deepEqual(page, PAGE);
    assert.deepEqual(urls, ['https://example.org/api/feed?languages=tr&cursor=c1']);
  });

  test('sends axis ranges and event ids as query params', async () => {
    const { urls, fetchFn } = recordingFetch(() => Response.json(PAGE));
    const client = createApiClient({ baseUrl: 'https://example.org/api', fetch: fetchFn });

    await client.getFeed({
      filter: {
        countries: ['TR'],
        eventIds: ['3f2a1b0c-9d8e-4f7a-8b6c-5d4e3f2a1b0c'],
        axisRanges: [{ axis: 'government_alignment', min: 0.1 }],
      },
    });

    assert.deepEqual(urls, [
      'https://example.org/api/feed?countries=TR&eventIds=3f2a1b0c-9d8e-4f7a-8b6c-5d4e3f2a1b0c' +
        '&axis.government_alignment=0.1%2C',
    ]);
  });

  test('throws ApiError with the status on an error response', async () => {
    const { fetchFn } = recordingFetch(() => new Response('{}', { status: 503 }));
    const client = createApiClient({ baseUrl: 'http://localhost:3000', fetch: fetchFn });

    await assert.rejects(client.getFeed(), (err) => err instanceof ApiError && err.status === 503);
  });

  test('throws ApiError when the body does not match the schema', async () => {
    const { fetchFn } = recordingFetch(() => Response.json({ items: [{ id: 1 }] }));
    const client = createApiClient({ baseUrl: 'http://localhost:3000', fetch: fetchFn });

    await assert.rejects(client.getFeed(), ApiError);
  });

  test('wraps network failures in ApiError without a status', async () => {
    const fetchFn = (async () => {
      throw new TypeError('fetch failed');
    }) as typeof fetch;
    const client = createApiClient({ baseUrl: 'http://localhost:3000', fetch: fetchFn });

    await assert.rejects(
      client.getFeed(),
      (err) => err instanceof ApiError && err.status === undefined,
    );
  });
});

describe('createApiClient().scoreSnippet', () => {
  const RESULT = {
    language: 'tr',
    country: 'TR',
    words: 4,
    scores: [
      {
        axis: 'government_alignment',
        score: 0.5,
        confidence: 0.6,
        low: 0.2,
        high: 0.8,
        evidence: [{ start: 0, end: 7, quote: 'Hükümet' }],
        scorerVersion: 'llm-rubric@1.0.0',
        calibrated: false,
      },
    ],
  };

  test('POSTs the snippet to /score and returns the parsed scores', async () => {
    const calls: { url: string; init: RequestInit | undefined }[] = [];
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return Response.json(RESULT);
    }) as typeof fetch;
    const client = createApiClient({ baseUrl: 'http://localhost:3000', fetch: fetchFn });

    const request = { text: 'Hükümet bütçeyi açıkladı.', country: 'TR' };
    assert.deepEqual(await client.scoreSnippet(request), RESULT);
    assert.equal(calls[0]?.url, 'http://localhost:3000/score');
    assert.equal(calls[0]?.init?.method, 'POST');
    assert.deepEqual(JSON.parse(String(calls[0]?.init?.body)), request);
  });

  test('a 429 carries Retry-After in seconds; a 503 has none', async () => {
    for (const [status, code, header, expected] of [
      [429, 'rate_limited', '42', 42],
      [503, 'unavailable', undefined, undefined],
    ] as const) {
      const headers: Record<string, string> = header ? { 'retry-after': header } : {};
      const fetchFn = (async () =>
        Response.json({ error: code, message: 'x' }, { status, headers })) as typeof fetch;
      const client = createApiClient({ baseUrl: 'http://localhost:3000', fetch: fetchFn });
      await assert.rejects(
        client.scoreSnippet({ text: 'Taxes will be cut.' }),
        (err) =>
          err instanceof ApiError &&
          err.status === status &&
          err.code === code &&
          err.retryAfter === expected,
      );
    }
  });
});

describe('source error codes', () => {
  test('ApiError.code carries rate_limited and discovery_timeout as known codes', async () => {
    for (const [status, code] of [
      [429, 'rate_limited'],
      [504, 'discovery_timeout'],
    ] as const) {
      // Turkish message and IDN host: codes are language-independent.
      const fetchFn = (async () =>
        Response.json(
          { error: code, message: 'Lütfen daha sonra tekrar deneyin' },
          { status },
        )) as typeof fetch;
      const client = createApiClient({ baseUrl: 'http://localhost:3000', fetch: fetchFn });
      await assert.rejects(
        client.addSource({ url: 'https://gündem.example.com.tr/', country: 'TR', language: 'tr' }),
        (err) =>
          err instanceof ApiError &&
          err.status === status &&
          isSourceErrorCode(err.code) &&
          err.code === code,
      );
    }
  });

  test('isSourceErrorCode rejects unknown codes', () => {
    assert.equal(isSourceErrorCode('made_up'), false);
    assert.equal(isSourceErrorCode(undefined), false);
    assert.ok(SOURCE_ERROR_CODES.includes('rate_limited'));
    assert.ok(SOURCE_ERROR_CODES.includes('discovery_timeout'));
  });
});

describe('createApiClient().getSharedList', () => {
  const TOKEN = 'AbCdEfGhIjKlMnOpQrStUvWxYz012-_9';
  const SHARED: SharedList = {
    name: 'Seçim haberleri',
    isDefault: false,
    updatedAt: '2026-12-07T09:00:00.000Z',
    items: [
      {
        article: {
          id: '3f2b8c1e-5d4a-4c6b-9e7f-1a2b3c4d5e6f',
          url: 'https://example.com.tr/haber/1',
          title: 'Meclis bütçeyi kabul etti',
          language: 'tr',
          country: 'TR',
          publishedAt: '2026-12-07T09:00:00.000Z',
          source: { id: '0b6f0d6e-1c1a-4a57-9a4e-6f4f0f0d2a10', name: 'Örnek Haber' },
        },
        addedAt: '2026-12-07T10:00:00.000Z',
      },
    ],
  };

  test('reads /shared/lists/{token} without credentials', async () => {
    const { urls, fetchFn } = recordingFetch(() => Response.json(SHARED));
    const client = createApiClient({ baseUrl: 'http://localhost:3000/', fetch: fetchFn });
    assert.deepEqual(await client.getSharedList(TOKEN), SHARED);
    assert.deepEqual(urls, [`http://localhost:3000/shared/lists/${TOKEN}`]);
  });

  test('a revoked link throws ApiError 404', async () => {
    const { fetchFn } = recordingFetch(() =>
      Response.json({ error: 'not_found', message: 'No shared list' }, { status: 404 }),
    );
    const client = createApiClient({ baseUrl: 'http://localhost:3000', fetch: fetchFn });
    await assert.rejects(
      client.getSharedList(TOKEN),
      (err) => err instanceof ApiError && err.status === 404 && err.code === 'not_found',
    );
  });
});

describe('createApiClient() settings', () => {
  const SETTINGS = {
    sources: null,
    axes: { data: { version: 1, hidden: ['economic'] }, updatedAt: '2026-12-11T18:00:00.000Z' },
    savedFeeds: null,
  };

  function recording(body: unknown = SETTINGS, status = 200) {
    const calls: { url: string; init: RequestInit | undefined }[] = [];
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return Response.json(body, { status });
    }) as typeof fetch;
    return {
      calls,
      client: createApiClient({ baseUrl: 'http://localhost:3000/', fetch: fetchFn }),
    };
  }

  test('getSettings GETs /me/settings and parses every kind', async () => {
    const { calls, client } = recording();
    assert.deepEqual(await client.getSettings(), SETTINGS);
    assert.equal(calls[0]?.url, 'http://localhost:3000/me/settings');
    assert.equal(calls[0]?.init?.method, undefined);
  });

  test('patchSettings PATCHes only the kinds given', async () => {
    const { calls, client } = recording();
    const input = { axes: { version: 1 as const, hidden: ['economic'] } };
    await client.patchSettings(input);
    assert.equal(calls[0]?.url, 'http://localhost:3000/me/settings');
    assert.equal(calls[0]?.init?.method, 'PATCH');
    assert.deepEqual(JSON.parse(String(calls[0]?.init?.body)), input);
  });

  test('importSettings POSTs to /me/settings/import', async () => {
    const { calls, client } = recording();
    const input = { savedFeeds: { version: 1 as const, feeds: [] } };
    assert.deepEqual(await client.importSettings(input), SETTINGS);
    assert.equal(calls[0]?.url, 'http://localhost:3000/me/settings/import');
    assert.equal(calls[0]?.init?.method, 'POST');
    assert.deepEqual(JSON.parse(String(calls[0]?.init?.body)), input);
  });

  test('signed out is an ApiError 401; a bad body is rejected', async () => {
    const out = recording({ error: 'unauthorized', message: 'Sign in' }, 401);
    await assert.rejects(
      out.client.getSettings(),
      (err) => err instanceof ApiError && err.status === 401 && err.code === 'unauthorized',
    );
    const bad = recording({ sources: 'nope' });
    await assert.rejects(bad.client.getSettings(), ApiError);
  });
});
