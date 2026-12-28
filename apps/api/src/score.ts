import { createRoute, z, type OpenAPIHono } from '@hono/zod-openapi';
import {
  blankHiddenCharacters,
  countSnippetWords,
  MAX_SNIPPET_CHARS,
  ScoreErrorCodeSchema,
  ScoreSnippetRequestSchema,
  ScoreSnippetResponseSchema,
  SnippetAxisScoreSchema,
  type ScoreErrorCode,
  type ScoreSnippetRequest,
  type ScoreSnippetResponse,
} from '@unbiased/shared';
import { bodyLimit } from 'hono/body-limit';

import type { PlanStore } from './plans/store.js';

/** How long one worker call may take, body included, before the API answers 502. */
export const DEFAULT_SCORE_TIMEOUT_MS = 15_000;

/**
 * Largest request body POST /score reads: the longest snippet with every character sent as a
 * six-byte JSON escape, plus room for the other fields.
 */
export const SCORE_MAX_BYTES = MAX_SNIPPET_CHARS * 6 + 1024;

export interface ScoreRouteDeps {
  /** Base URL of the worker, e.g. http://worker:8000. Undefined: POST /score answers 503. */
  workerUrl?: string;
  /** Fetch used to call the worker; injectable for tests. */
  fetch?: typeof fetch;
  /** Deadline for one worker call; defaults to DEFAULT_SCORE_TIMEOUT_MS. */
  timeoutMs?: number;
  /**
   * Where the words are counted. Set = scoring needs a signed-in reader and stops at their
   * plan's monthly words; undefined = open to everyone (no way to sign in on this server).
   */
  plans?: Pick<PlanStore, 'reserveWords'>;
}

export const ScoreErrorSchema = z
  .object({
    error: ScoreErrorCodeSchema.openapi({
      description:
        'Machine-readable code. `rate_limited` (429): wait for Retry-After. ' +
        '`scorer_failed`, `scorer_timeout` (502): retrying may succeed. ' +
        '`unavailable` (503): scoring is not configured. ' +
        "`llm_budget_exhausted` (503): today's LLM budget is spent; retry the next UTC day. " +
        "`scorer_busy` (503): the LLM's rate limit is reached; retry in a minute. " +
        '`account_required` (401): sign in first. `plan_limit_reached` (403): the text has more ' +
        'words than the plan has left this month; see GET /me/usage.',
      example: 'scorer_timeout',
    }),
    message: z.string(),
    issues: z
      .array(z.object({ path: z.array(z.union([z.string(), z.number()])), message: z.string() }))
      .optional(),
  })
  .openapi('ScoreError');

const json = <T extends z.ZodType>(schema: T, description: string) => ({
  description,
  content: { 'application/json': { schema } },
});

const ScoreRequestOut = ScoreSnippetRequestSchema.openapi('ScoreRequest', {
  example: {
    text: 'Merkez Bankası faiz kararını açıkladı.',
    country: 'TR',
    language: 'tr',
  },
});
SnippetAxisScoreSchema.openapi('SnippetAxisScore');
const ScoreResponseOut = ScoreSnippetResponseSchema.openapi('ScoreResponse');

const scoreRoute = createRoute({
  method: 'post',
  path: '/score',
  tags: ['score'],
  summary: 'Score a pasted snippet on every bias axis',
  description:
    'Scores the text with the LLM rubric scorer. Each axis score comes with a `low`/`high` ' +
    'band (wider for low confidence and short text) and evidence spans: character offsets ' +
    'into `text`. Rate limited per client. Where sign-in is on it needs an account, and the ' +
    "words count towards the reader's plan for the month; a failed scoring costs none.",
  request: {
    body: { required: true, content: { 'application/json': { schema: ScoreRequestOut } } },
  },
  responses: {
    200: json(ScoreResponseOut, 'Scores on every axis'),
    400: json(ScoreErrorSchema, 'Invalid request body'),
    401: json(ScoreErrorSchema, 'Scoring needs an account'),
    403: json(ScoreErrorSchema, "More words than the reader's plan has left this month"),
    413: json(ScoreErrorSchema, 'Body too large'),
    429: {
      ...json(ScoreErrorSchema, 'Too many requests from this client'),
      headers: z.object({
        'Retry-After': z.string().openapi({ description: 'Seconds until the limit resets' }),
      }),
    },
    502: json(ScoreErrorSchema, 'The scorer failed or did not answer in time'),
    503: json(
      ScoreErrorSchema,
      "Scoring is not configured, today's LLM budget is spent, or the scorer is busy",
    ),
  },
});

const scoreError = (code: ScoreErrorCode, message: string) => ({ error: code, message });

/** One axis score as the worker sends it (snake_case). */
const WorkerAxisScoreSchema = z.object({
  axis: z.string(),
  score: z.number(),
  confidence: z.number(),
  low: z.number(),
  high: z.number(),
  evidence: z.array(z.object({ start: z.number(), end: z.number(), quote: z.string() })),
  scorer_version: z.string(),
  calibrated: z.boolean(),
});
const WorkerResponseSchema = z.object({
  language: z.string(),
  country: z.string(),
  words: z.number(),
  scores: z.array(WorkerAxisScoreSchema),
});

/** Worker answer in the API's shape, or undefined when it does not match the contract. */
function fromWorker(body: unknown): ScoreSnippetResponse | undefined {
  const raw = WorkerResponseSchema.safeParse(body);
  if (!raw.success) return undefined;
  const mapped = ScoreSnippetResponseSchema.safeParse({
    language: raw.data.language,
    country: raw.data.country,
    words: raw.data.words,
    scores: raw.data.scores.map(({ scorer_version, ...s }) => ({
      ...s,
      scorerVersion: scorer_version,
    })),
  });
  return mapped.success ? mapped.data : undefined;
}

/**
 * Request body for the worker. It takes a bare ISO 639 code as the language fallback. Hidden
 * characters are blanked, so nothing the reader cannot see reaches the LLM; the evidence
 * offsets still fit the text the reader sent.
 */
const toWorker = (body: ScoreSnippetRequest) => ({
  text: blankHiddenCharacters(body.text),
  country: body.country,
  language: body.language?.split('-')[0],
});

/** The worker's 503 body when the LLM budget is spent (#417) or its rate limit reached (#867). */
const WorkerUnavailableSchema = z.object({
  detail: z.object({ code: z.enum(['llm_budget_exhausted', 'llm_rate_limited']) }),
});

/** Why a worker 503 says it cannot score, if it is a known reason; consumes the body. */
async function unavailableReason(res: Response) {
  try {
    return WorkerUnavailableSchema.safeParse(await res.json()).data?.detail.code;
  } catch {
    // Not JSON: a plain "unavailable".
    return undefined;
  }
}

type Outcome =
  | { ok: true; body: ScoreSnippetResponse }
  | { ok: false; status: 400 | 502 | 503; code: ScoreErrorCode; message: string };

async function callWorker(
  body: ScoreSnippetRequest,
  workerUrl: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<Outcome> {
  const failed = (message: string): Outcome => ({
    ok: false,
    status: 502,
    code: 'scorer_failed',
    message,
  });
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const res = await fetchImpl(new URL('/score', workerUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(toWorker(body)),
      signal,
    });
    if (res.status === 503) {
      const reason = await unavailableReason(res);
      if (reason === 'llm_rate_limited') {
        return {
          ok: false,
          status: 503,
          code: 'scorer_busy',
          message: 'The scorer is busy; try again shortly',
        };
      }
      if (reason === 'llm_budget_exhausted') {
        return {
          ok: false,
          status: 503,
          code: 'llm_budget_exhausted',
          message: "Today's LLM scoring budget is spent; try again tomorrow",
        };
      }
      return {
        ok: false,
        status: 503,
        code: 'unavailable',
        message: 'Scoring is unavailable: the scorer is not configured',
      };
    }
    if (res.status === 422) {
      await res.body?.cancel();
      return {
        ok: false,
        status: 400,
        code: 'invalid_request',
        message: 'The scorer rejected the text',
      };
    }
    if (!res.ok) {
      await res.body?.cancel();
      return failed('The scorer gave no usable answer; try again');
    }
    const scored = fromWorker(await res.json());
    return scored ? { ok: true, body: scored } : failed('The scorer sent an unexpected answer');
  } catch (err) {
    if (signal.aborted) {
      return {
        ok: false,
        status: 502,
        code: 'scorer_timeout',
        message: 'The scorer did not answer in time; try again',
      };
    }
    // Unreachable worker, or a body that is not JSON.
    console.warn('POST /score: worker call failed', err);
    return failed('The scorer could not be reached; try again');
  }
}

export function registerScoreRoute(app: OpenAPIHono, deps: ScoreRouteDeps) {
  const fetchImpl = deps.fetch ?? fetch;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_SCORE_TIMEOUT_MS;

  app.use(
    '/score',
    bodyLimit({
      maxSize: SCORE_MAX_BYTES,
      onError: (c) => c.json(scoreError('invalid_request', 'Body too large'), 413),
    }),
  );

  app.openapi(scoreRoute, async (c) => {
    if (!deps.workerUrl) {
      return c.json(scoreError('unavailable', 'Scoring is unavailable: no worker'), 503);
    }
    const body = c.req.valid('json');
    let giveBack: (() => Promise<void>) | null = null;
    if (deps.plans) {
      const user = c.get('user');
      if (!user) return c.json(scoreError('account_required', 'Sign in to score text'), 401);
      giveBack = await deps.plans.reserveWords(user.id, countSnippetWords(body.text));
      if (!giveBack) {
        return c.json(scoreError('plan_limit_reached', 'Not enough words left this month'), 403);
      }
    }
    let outcome: Outcome | undefined;
    try {
      outcome = await callWorker(body, deps.workerUrl, fetchImpl, timeoutMs);
    } finally {
      // Words are spent only on a successful scoring: a failed or thrown call gives them back.
      if (!outcome?.ok && giveBack) {
        // The reader should still learn why scoring failed if this write fails too.
        await giveBack().catch((err: unknown) => console.warn('could not give words back', err));
      }
    }
    if (outcome.ok) return c.json(outcome.body, 200);
    return c.json(scoreError(outcome.code, outcome.message), outcome.status);
  });
}
