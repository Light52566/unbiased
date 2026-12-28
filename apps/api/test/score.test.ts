import { describe, expect, it, vi } from 'vitest';
// app.js first: it loads @hono/zod-openapi, which must extend zod before shared schemas load.
import { buildOpenApiDocument, createApp, type AppDeps } from '../src/app.js';
import { MAX_SNIPPET_CHARS, SCORE_ERROR_CODES, ScoreSnippetResponseSchema } from '@unbiased/shared';
import { SCORE_MAX_BYTES, ScoreErrorSchema } from '../src/score.js';
import type { PlanStore } from '../src/plans/store.js';
import { as, bearerAuth } from './lists-fixtures.js';

const WORKER_URL = 'http://worker.test:8000';

// Non-English fixture: scoring must never assume English.
const TURKISH_TEXT = 'Merkez Bankası faiz kararını açıkladı. Hükümet kararı övdü.';

const workerAnswer = {
  language: 'tr',
  country: 'TR',
  words: 8,
  scores: [
    {
      axis: 'economic',
      score: 0.1,
      confidence: 0.6,
      low: -0.2,
      high: 0.4,
      evidence: [{ start: 0, end: 14, quote: 'Merkez Bankası' }],
      scorer_version: 'llm-rubric@1.0.0',
      calibrated: false,
    },
    {
      axis: 'social',
      score: 0,
      confidence: 0.3,
      low: -0.6,
      high: 0.6,
      evidence: [],
      scorer_version: 'llm-rubric@1.0.0',
      calibrated: false,
    },
    {
      axis: 'government_alignment',
      score: 0.7,
      confidence: 0.8,
      low: 0.5,
      high: 0.9,
      evidence: [{ start: 39, end: 58, quote: 'Hükümet kararı övdü' }],
      scorer_version: 'llm-rubric@1.0.0',
      calibrated: false,
    },
  ],
};

interface Call {
  url: string;
  body: unknown;
}

/** Fetch stub standing in for the worker; records every call. No network. */
function stubWorker(answer: (call: Call, init?: RequestInit) => Promise<Response> | Response) {
  const calls: Call[] = [];
  const fetchStub = (async (input: string | URL, init?: RequestInit) => {
    const call = { url: String(input), body: JSON.parse(String(init?.body)) as unknown };
    calls.push(call);
    return answer(call, init);
  }) as typeof fetch;
  return { fetch: fetchStub, calls };
}

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function makeApp(fetchStub: typeof fetch, extra: Partial<AppDeps> = {}) {
  return createApp({
    version: 'x',
    checkDb: async () => 'ok',
    score: { workerUrl: WORKER_URL, fetch: fetchStub, timeoutMs: 50 },
    ...extra,
  });
}

const post = (
  app: ReturnType<typeof createApp>,
  body: unknown,
  headers: Record<string, string> = {},
) =>
  app.request('/score', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

describe('POST /score', () => {
  it('forwards the snippet to the worker and answers its scores in camelCase', async () => {
    const worker = stubWorker(() => jsonResponse(workerAnswer));
    const res = await post(makeApp(worker.fetch), {
      text: TURKISH_TEXT,
      country: 'TR',
      language: 'tr-TR',
    });

    expect(res.status).toBe(200);
    const body = ScoreSnippetResponseSchema.parse(await res.json());
    expect(body.language).toBe('tr');
    expect(body.scores.map((s) => s.axis)).toEqual(['economic', 'social', 'government_alignment']);
    expect(body.scores[2]).toMatchObject({
      score: 0.7,
      low: 0.5,
      high: 0.9,
      scorerVersion: 'llm-rubric@1.0.0',
      evidence: [{ start: 39, end: 58, quote: 'Hükümet kararı övdü' }],
    });
    expect(TURKISH_TEXT.slice(39, 58)).toBe('Hükümet kararı övdü');

    expect(worker.calls).toEqual([
      // The worker takes a bare ISO 639 code as the language fallback.
      { url: `${WORKER_URL}/score`, body: { text: TURKISH_TEXT, country: 'TR', language: 'tr' } },
    ]);
  });

  it('blanks characters the reader cannot see before the text reaches the LLM', async () => {
    const worker = stubWorker(() => jsonResponse(workerAnswer));
    // A tag character (two UTF-16 units), a NUL and a lone surrogate.
    const text = 'Merkez\u{E0041}Bankası\u0000faizi\uD800açıkladı';
    expect((await post(makeApp(worker.fetch), { text })).status).toBe(200);
    expect(worker.calls[0]!.body).toEqual({ text: 'Merkez  Bankası faizi açıkladı' });
  });

  it('reads the longest snippet fully escaped and refuses a larger body', async () => {
    const worker = stubWorker(() => jsonResponse(workerAnswer));
    const app = makeApp(worker.fetch);
    const send = (body: string) =>
      app.request('/score', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      });
    const longest = await send(`{"text":"${'\\u015f'.repeat(MAX_SNIPPET_CHARS)}"}`);
    expect(longest.status).toBe(200);
    const larger = await send(JSON.stringify({ text: 'x', pad: 'a'.repeat(SCORE_MAX_BYTES) }));
    expect(larger.status).toBe(413);
    expect(ScoreErrorSchema.parse(await larger.json()).error).toBe('invalid_request');
    expect(worker.calls).toHaveLength(1);
  });

  it('passes UTF-16 evidence offsets through, so slicing the text after an emoji gives the quote', async () => {
    const text = 'Fiyatlar 🚀 uçtu 😀. Hükümet vergileri düşürmeli.';
    const quote = 'Hükümet vergileri düşürmeli.';
    // What the worker answers for this text: 19 code points before the quote, 21 UTF-16 units.
    const span = { start: 21, end: 49, quote };
    const answer = {
      ...workerAnswer,
      scores: workerAnswer.scores.map((s) => ({ ...s, evidence: [span] })),
    };
    const worker = stubWorker(() => jsonResponse(answer));
    const res = await post(makeApp(worker.fetch), { text, country: 'TR' });

    expect(res.status).toBe(200);
    const body = ScoreSnippetResponseSchema.parse(await res.json());
    for (const score of body.scores) {
      expect(score.evidence).toEqual([span]);
      for (const { start, end } of score.evidence) expect(text.slice(start, end)).toBe(quote);
    }
  });

  it.each([
    ['empty text', { text: '' }],
    ['blank text', { text: '   \n' }],
    ['too long text', { text: 'a'.repeat(20_001) }],
    ['lower-case country', { text: 'x', country: 'tr' }],
    ['unknown field', { text: 'x', axis: 'economic' }],
  ])('answers 400 for %s without calling the worker', async (_name, body) => {
    const worker = stubWorker(() => jsonResponse(workerAnswer));
    const res = await post(makeApp(worker.fetch), body);
    expect(res.status).toBe(400);
    expect(ScoreErrorSchema.parse(await res.json()).error).toBe('invalid_request');
    expect(worker.calls).toHaveLength(0);
  });

  it.each([
    [503, 503, 'unavailable'],
    [502, 502, 'scorer_failed'],
    [500, 502, 'scorer_failed'],
    [422, 400, 'invalid_request'],
  ] as const)('maps worker %i to %i %s', async (workerStatus, status, code) => {
    const worker = stubWorker(() => jsonResponse({ detail: 'x' }, workerStatus));
    const res = await post(makeApp(worker.fetch), { text: TURKISH_TEXT });
    expect(res.status).toBe(status);
    expect(ScoreErrorSchema.parse(await res.json()).error).toBe(code);
  });

  it('answers 503 llm_budget_exhausted when the worker says the LLM budget is spent', async () => {
    const worker = stubWorker(() =>
      jsonResponse(
        {
          detail: {
            code: 'llm_budget_exhausted',
            message: "Today's LLM scoring budget is spent; try tomorrow",
          },
        },
        503,
      ),
    );
    const res = await post(makeApp(worker.fetch), { text: TURKISH_TEXT });
    expect(res.status).toBe(503);
    expect(ScoreErrorSchema.parse(await res.json()).error).toBe('llm_budget_exhausted');
  });

  it("answers 503 scorer_busy when the worker says the LLM's rate limit is reached", async () => {
    const worker = stubWorker(() => jsonResponse({ detail: { code: 'llm_rate_limited' } }, 503));
    const res = await post(makeApp(worker.fetch), { text: TURKISH_TEXT });
    expect(res.status).toBe(503);
    expect(ScoreErrorSchema.parse(await res.json()).error).toBe('scorer_busy');
  });

  it.each([
    ['no API key', jsonResponse({ detail: 'Scoring is unavailable' }, 503)],
    ['another detail code', jsonResponse({ detail: { code: 'something_else' } }, 503)],
    ['a body that is not JSON', new Response('Service Unavailable', { status: 503 })],
  ])('keeps a worker 503 with %s as unavailable', async (_name, answer) => {
    const worker = stubWorker(() => answer);
    const res = await post(makeApp(worker.fetch), { text: TURKISH_TEXT });
    expect(res.status).toBe(503);
    expect(ScoreErrorSchema.parse(await res.json()).error).toBe('unavailable');
  });

  it('answers 502 scorer_timeout when the worker does not answer in time', async () => {
    const worker = stubWorker(
      (_call, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        }),
    );
    const res = await post(makeApp(worker.fetch), { text: TURKISH_TEXT });
    expect(res.status).toBe(502);
    expect(ScoreErrorSchema.parse(await res.json()).error).toBe('scorer_timeout');
  });

  it('answers 502 when the worker is unreachable or breaks the contract', async () => {
    const down = stubWorker(() => {
      throw new TypeError('fetch failed');
    });
    const unreachable = await post(makeApp(down.fetch), { text: TURKISH_TEXT });
    expect(unreachable.status).toBe(502);
    expect(ScoreErrorSchema.parse(await unreachable.json()).error).toBe('scorer_failed');

    const odd = stubWorker(() => jsonResponse({ ...workerAnswer, scores: [{ axis: 'economic' }] }));
    const broken = await post(makeApp(odd.fetch), { text: TURKISH_TEXT });
    expect(broken.status).toBe(502);
    expect(ScoreErrorSchema.parse(await broken.json()).error).toBe('scorer_failed');
  });

  it('answers 503 when no worker is configured', async () => {
    const app = createApp({ version: 'x', checkDb: async () => 'ok' });
    const res = await post(app, { text: TURKISH_TEXT });
    expect(res.status).toBe(503);
    expect(ScoreErrorSchema.parse(await res.json()).error).toBe('unavailable');
  });

  it('answers 429 with Retry-After over the per-client limit', async () => {
    const worker = stubWorker(() => jsonResponse(workerAnswer));
    const app = makeApp(worker.fetch, {
      scoreRateLimit: {
        limit: 2,
        windowMs: 60_000,
        clientKey: (c) => c.req.header('x-client') ?? 'anon',
      },
    });

    const a = { 'x-client': 'a' };
    expect((await post(app, { text: TURKISH_TEXT }, a)).status).toBe(200);
    expect((await post(app, { text: TURKISH_TEXT }, a)).status).toBe(200);
    const limited = await post(app, { text: TURKISH_TEXT }, a);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(ScoreErrorSchema.parse(await limited.json()).error).toBe('rate_limited');
    expect(worker.calls).toHaveLength(2);

    // Another client has its own budget.
    expect((await post(app, { text: TURKISH_TEXT }, { 'x-client': 'b' })).status).toBe(200);
  });
});

describe('POST /score with accounts', () => {
  /** Everyone may have `limit` words; `used` counts them. */
  function wordStore(limit: number) {
    const state = { used: 0 };
    const plans = {
      reserveWords: async (_user: string, words: number) => {
        if (state.used + words > limit) return null;
        state.used += words;
        return async () => {
          state.used -= words;
        };
      },
    } as unknown as PlanStore;
    return { plans, state };
  }
  const auth = { ...bearerAuth(), methods: { emailLink: true, apple: false, google: false } };
  const text = TURKISH_TEXT; // 8 words

  it('needs a signed-in reader', async () => {
    const worker = stubWorker(() => jsonResponse(workerAnswer));
    const app = makeApp(worker.fetch, { auth, plans: wordStore(100).plans });
    const res = await post(app, { text });
    expect(res.status).toBe(401);
    expect(ScoreErrorSchema.parse(await res.json()).error).toBe('account_required');
    expect(worker.calls).toHaveLength(0);
  });

  it('counts the words and stops at the limit without calling the worker', async () => {
    const worker = stubWorker(() => jsonResponse(workerAnswer));
    const { plans, state } = wordStore(15);
    const app = makeApp(worker.fetch, { auth, plans });
    expect((await post(app, { text }, as('ayse'))).status).toBe(200);
    expect(state.used).toBe(8);
    const over = await post(app, { text }, as('ayse'));
    expect(over.status).toBe(403);
    expect(ScoreErrorSchema.parse(await over.json()).error).toBe('plan_limit_reached');
    expect(worker.calls).toHaveLength(1);
  });

  it('costs no words when scoring fails', async () => {
    const worker = stubWorker(() => jsonResponse({ detail: 'x' }, 502));
    const { plans, state } = wordStore(100);
    const app = makeApp(worker.fetch, { auth, plans });
    expect((await post(app, { text }, as('ayse'))).status).toBe(502);
    expect(state.used).toBe(0);
  });

  it('costs no words when the worker call is aborted', async () => {
    const worker = stubWorker(
      (_call, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        }),
    );
    const { plans, state } = wordStore(100);
    const app = makeApp(worker.fetch, { auth, plans });
    expect((await post(app, { text }, as('ayse'))).status).toBe(502);
    expect(state.used).toBe(0);
  });

  it('costs no words when the worker call throws all the way out', async () => {
    // The worker mock throws, and so does logging that failure, so the error escapes the call.
    const worker = stubWorker(() => {
      throw new TypeError('fetch failed');
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {
      throw new Error('log sink down');
    });
    try {
      const { plans, state } = wordStore(100);
      const app = makeApp(worker.fetch, { auth, plans });
      expect((await post(app, { text }, as('ayse'))).status).toBe(500);
      expect(state.used).toBe(0);
    } finally {
      warn.mockRestore();
    }
  });

  it('stays open where no sign-in method is on', async () => {
    const worker = stubWorker(() => jsonResponse(workerAnswer));
    const app = makeApp(worker.fetch, { auth: bearerAuth(), plans: wordStore(0).plans });
    expect((await post(app, { text })).status).toBe(200);
  });
});

describe('GET /me/usage', () => {
  it('answers 401 signed out, and the usage of the reader who asks', async () => {
    const usage = {
      plan: { id: 'gold', snippetWordsPerMonth: 1000, customSources: 0, allSources: true },
      customSources: { used: 0, limit: 0 },
      snippetWords: { used: 8, limit: 1000, resetsAt: '2027-01-01T00:00:00.000Z' },
    };
    const asked: string[] = [];
    const plans = {
      usage: async (id: string) => (asked.push(id), usage),
    } as unknown as PlanStore;
    const app = createApp({ version: 'x', checkDb: async () => 'ok', auth: bearerAuth(), plans });
    expect((await app.request('/me/usage')).status).toBe(401);
    const res = await app.request('/me/usage', { headers: as('ayse') });
    expect(await res.json()).toEqual(usage);
    expect(asked).toEqual(['ayse']);
  });
});

describe('POST /score in the OpenAPI document', () => {
  it('documents the request, response and error codes', () => {
    const doc = buildOpenApiDocument();
    const op = doc.paths?.['/score']?.post;
    expect(Object.keys(op?.responses ?? {}).sort()).toEqual([
      '200',
      '400',
      '401',
      '403',
      '413',
      '429',
      '502',
      '503',
    ]);
    const schemas = doc.components?.schemas ?? {};
    expect(schemas).toHaveProperty('ScoreRequest');
    expect(schemas).toHaveProperty('ScoreResponse');
    const error = schemas.ScoreError as { properties: { error: { enum?: string[] } } };
    expect(error.properties.error.enum).toEqual([...SCORE_ERROR_CODES]);
  });
});
