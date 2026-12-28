import { createRoute, z, type OpenAPIHono } from '@hono/zod-openapi';
import { requireUser } from '../auth.js';
import type { AccountStore } from './store.js';

export interface AccountRouteDeps {
  /** Undefined when there is no database; the routes then answer 503 (after the 401 check). */
  account?: AccountStore;
}

const AccountErrorSchema = z
  .object({
    error: z.enum([
      'invalid_request',
      'unauthorized',
      'reauthentication_required',
      'unavailable',
      'not_found',
    ]),
    message: z.string(),
  })
  .openapi('AccountError');

/**
 * DELETE /me needs a sign-in this recent (session creation time), so a device left signed in,
 * or a stolen session cookie, cannot erase the account.
 */
export const RECENT_SIGN_IN_MAX_AGE_MS = 10 * 60 * 1000;

const at = z.string().datetime({ offset: true });
export const AccountExportSchema = z
  .object({
    exportedAt: at,
    user: z.object({
      id: z.string(),
      name: z.string(),
      email: z.string(),
      emailVerified: z.boolean(),
      createdAt: at,
    }),
    signInMethods: z.array(z.object({ providerId: z.string(), createdAt: at })),
    sessions: z.array(
      z.object({
        createdAt: at,
        expiresAt: at,
        ipAddress: z.string().nullable(),
        userAgent: z.string().nullable(),
      }),
    ),
    lists: z.array(
      z.object({
        name: z.string(),
        isDefault: z.boolean(),
        shared: z.boolean(),
        createdAt: at,
        items: z.array(
          z.object({
            articleId: z.string(),
            url: z.string().nullable(),
            title: z.string().nullable(),
            note: z.string().nullable(),
            addedAt: at,
          }),
        ),
      }),
    ),
    settings: z.array(z.object({ kind: z.string(), data: z.unknown(), updatedAt: at })),
    plan: z
      .object({ plan: z.string(), grantedBy: z.string(), since: at, endsAt: at.nullable() })
      .nullable(),
    snippetUsage: z.array(z.object({ month: z.string(), words: z.number().int() })),
    ownSources: z.array(z.object({ name: z.string(), url: z.string(), addedAt: at })),
    feedback: z.array(
      z.object({
        text: z.string(),
        appVersion: z.string(),
        platform: z.string(),
        language: z.string(),
        sentAt: at,
      }),
    ),
  })
  .openapi('AccountExport');

export const DeleteAccountSchema = z
  .object({
    /** Must be true: guards against a stray or replayed request erasing an account. */
    confirm: z.literal(true),
  })
  .openapi('DeleteAccount');

const json = <T extends z.ZodType>(schema: T, description: string) => ({
  description,
  content: { 'application/json': { schema } },
});
const errors = {
  401: json(AccountErrorSchema, 'Not signed in'),
  404: json(AccountErrorSchema, 'The account no longer exists'),
  503: json(AccountErrorSchema, 'No database is configured'),
};
const tags = ['account'];
// The `session` scheme is registered with the list routes.
const security = [{ session: [] }];

const exportRoute = createRoute({
  method: 'get',
  path: '/me/export',
  tags,
  security,
  summary:
    'Download everything stored about the signed-in reader (GDPR art. 15 and 20, KVKK art. 11)',
  description:
    'Profile, sign-in methods (without tokens), signed-in devices, lists with their items ' +
    'and notes, synced settings, added sources, paid plan, words scored per month and feedback ' +
    'sent while signed in, as one JSON file.',
  responses: { 200: json(AccountExportSchema, 'The reader’s data'), ...errors },
});

const deleteRoute = createRoute({
  method: 'delete',
  path: '/me',
  tags,
  security,
  summary: 'Erase the signed-in reader’s account and all personal data (GDPR art. 17, KVKK art. 7)',
  description:
    'Deletes the account, its sessions and sign-in methods, lists and their items, synced ' +
    'settings, paid plan, feedback and pending sign-in links, at once and for good. The reader is signed out. ' +
    'Send `{"confirm": true}`. The reader must have signed in within the last 10 minutes; ' +
    'otherwise the answer is 403 `reauthentication_required` and they should sign in again. ' +
    'Each erasure is logged with its time only, never the user id or email.',
  request: {
    body: { required: true, content: { 'application/json': { schema: DeleteAccountSchema } } },
  },
  responses: {
    204: { description: 'Erased' },
    400: json(AccountErrorSchema, 'Missing confirmation'),
    403: json(AccountErrorSchema, 'The sign-in is too old: sign in again, then retry'),
    ...errors,
  },
});

const unavailable = { error: 'unavailable' as const, message: 'No database is configured' };
const gone = { error: 'not_found' as const, message: 'The account no longer exists' };
const stale = {
  error: 'reauthentication_required' as const,
  message: 'Sign in again to delete your account',
};

export function registerAccountRoutes(app: OpenAPIHono, deps: AccountRouteDeps) {
  app.use('/me', requireUser);
  app.use('/me/export', requireUser);

  app.openapi(exportRoute, async (c) => {
    if (!deps.account) return c.json(unavailable, 503);
    const data = await deps.account.export(c.get('user')!.id);
    if (!data) return c.json(gone, 404);
    c.header('Cache-Control', 'no-store');
    c.header('Content-Disposition', 'attachment; filename="unbiased-account.json"');
    return c.json(data, 200);
  });

  app.openapi(deleteRoute, async (c) => {
    if (!deps.account) return c.json(unavailable, 503);
    // A missing or unreadable sign-in time counts as stale (NaN fails the comparison).
    const signedInAt = new Date(c.get('session')?.createdAt ?? 0).getTime();
    if (!(Date.now() - signedInAt <= RECENT_SIGN_IN_MAX_AGE_MS)) return c.json(stale, 403);
    if (!(await deps.account.delete(c.get('user')!.id))) return c.json(gone, 404);
    return c.body(null, 204);
  });
}
