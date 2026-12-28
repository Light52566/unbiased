import { createRoute, z, type OpenAPIHono } from '@hono/zod-openapi';
import { FEEDBACK_MAX_LENGTH, FeedbackInputSchema } from '@unbiased/shared';
import { bodyLimit } from 'hono/body-limit';
import type { MiddlewareHandler } from 'hono';

import type { FeedbackStore } from './store.js';

export interface FeedbackRouteDeps {
  /** Undefined when there is no database; the routes then answer 503. */
  feedback?: FeedbackStore;
  /** Per-client limit on POST /feedback (see app.ts). */
  rateLimit: MiddlewareHandler;
}

/** Largest request body POST /feedback reads: ample for 2,000 characters of any script. */
export const FEEDBACK_MAX_BYTES = 16 * 1024;
/** Default and largest page of GET /admin/feedback. */
export const ADMIN_FEEDBACK_DEFAULT_LIMIT = 200;
export const ADMIN_FEEDBACK_MAX_LIMIT = 1000;

const FeedbackErrorSchema = z
  .object({
    error: z.enum(['invalid_request', 'too_large', 'rate_limited', 'unavailable']),
    message: z.string(),
  })
  .openapi('FeedbackError');

const json = <T extends z.ZodType>(schema: T, description: string) => ({
  description,
  content: { 'application/json': { schema } },
});

const postRoute = createRoute({
  method: 'post',
  path: '/feedback',
  tags: ['feedback'],
  summary: 'Send feedback from the app (open beta)',
  description:
    `Works signed in or not; a signed-in reader's message is linked to their account, is in ` +
    `their export and is deleted with it. \`text\` is at most ${FEEDBACK_MAX_LENGTH} characters. ` +
    'Only admins can read feedback; it is never published.',
  request: {
    body: {
      required: true,
      content: { 'application/json': { schema: FeedbackInputSchema.openapi('FeedbackInput') } },
    },
  },
  responses: {
    204: { description: 'Stored' },
    400: json(FeedbackErrorSchema, 'Invalid body, e.g. empty or too long text'),
    413: json(FeedbackErrorSchema, 'Body too large'),
    429: json(FeedbackErrorSchema, 'Too many messages from this address; see Retry-After'),
    503: json(FeedbackErrorSchema, 'No database is configured'),
  },
});

const unavailable = { error: 'unavailable' as const, message: 'No database is configured' };

export function registerFeedbackRoutes(app: OpenAPIHono, deps: FeedbackRouteDeps): void {
  app.use('/feedback', (c, next) => (c.req.method === 'POST' ? deps.rateLimit(c, next) : next()));
  app.use(
    '/feedback',
    bodyLimit({
      maxSize: FEEDBACK_MAX_BYTES,
      onError: (c) => c.json({ error: 'too_large' as const, message: 'Body too large' }, 413),
    }),
  );

  app.openapi(postRoute, async (c) => {
    if (!deps.feedback) return c.json(unavailable, 503);
    await deps.feedback.add(c.req.valid('json'), c.get('user')?.id ?? null);
    return c.body(null, 204);
  });
}

const AdminFeedbackQuerySchema = z.object({
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(ADMIN_FEEDBACK_MAX_LIMIT)
    .default(ADMIN_FEEDBACK_DEFAULT_LIMIT),
});

/**
 * GET /admin/feedback, newest first. Register after registerAdminRoutes: its guard on
 * `/admin/*` checks the admin token. Left out of the public OpenAPI document like the other
 * admin routes.
 */
export function registerFeedbackAdminRoute(app: OpenAPIHono, feedback?: FeedbackStore): void {
  app.get('/admin/feedback', async (c) => {
    const query = AdminFeedbackQuerySchema.safeParse({ limit: c.req.query('limit') });
    if (!query.success) {
      return c.json({ error: 'invalid_request' as const, message: 'Invalid limit' }, 400);
    }
    if (!feedback) return c.json(unavailable, 503);
    return c.json({ feedback: await feedback.list(query.data.limit) }, 200);
  });
}
