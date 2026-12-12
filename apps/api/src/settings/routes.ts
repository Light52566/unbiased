import { createRoute, z, type OpenAPIHono } from '@hono/zod-openapi';
import {
  UserSettingsInputSchema,
  UserSettingsPatchSchema,
  UserSettingsSchema,
} from '@unbiased/shared';
import { requireUser } from '../auth.js';
import { SettingsConflictError, type SettingsStore } from './store.js';

export interface SettingsRouteDeps {
  /** Undefined when there is no database; the routes then answer 503 (after the 401 check). */
  settings?: SettingsStore;
}

export const SettingsErrorSchema = z
  .object({
    error: z.enum(['invalid_request', 'unauthorized', 'unavailable']),
    message: z.string(),
    issues: z
      .array(z.object({ path: z.array(z.union([z.string(), z.number()])), message: z.string() }))
      .optional(),
  })
  .openapi('SettingsError');

const SettingsOut = UserSettingsSchema.openapi('UserSettings');
const SettingsIn = UserSettingsInputSchema.openapi('UserSettingsInput');
const SettingsPatchIn = UserSettingsPatchSchema.openapi('UserSettingsPatch');

export const SettingsConflictSchema = z
  .object({
    error: z.literal('conflict'),
    message: z.string(),
    /** What the account holds now, with the `updatedAt` to send on the retry. */
    settings: SettingsOut,
  })
  .openapi('SettingsConflict');

const json = <T extends z.ZodType>(schema: T, description: string) => ({
  description,
  content: { 'application/json': { schema } },
});

const errors = {
  401: json(SettingsErrorSchema, 'Not signed in'),
  503: json(SettingsErrorSchema, 'No database is configured'),
};
const invalid = { 400: json(SettingsErrorSchema, 'Invalid body') };
const tags = ['settings'];
// The `session` scheme is registered with the list routes.
const security = [{ session: [] }];
const request = {
  body: { required: true, content: { 'application/json': { schema: SettingsIn } } },
};

const getRoute = createRoute({
  method: 'get',
  path: '/me/settings',
  tags,
  security,
  summary: "The signed-in reader's sources, region, axes and saved feeds",
  description: 'Each kind is null until the reader saves it from some device.',
  responses: { 200: json(SettingsOut, 'Every synced setting'), ...errors },
});

const patchRoute = createRoute({
  method: 'patch',
  path: '/me/settings',
  tags,
  security,
  summary: 'Replace the kinds given; the others stay as they are',
  description:
    'Send `ifUpdatedAt` with, per kind, the `updatedAt` last read (null when none was ' +
    'saved) to refuse the write if another device changed that kind since. On 409 nothing ' +
    'is written; the body holds the settings as they are now. The device should adopt ' +
    'them (or reapply its change on top) and send the PATCH again with the new ' +
    '`updatedAt` values. Without `ifUpdatedAt` the write always goes through.',
  request: {
    body: { required: true, content: { 'application/json': { schema: SettingsPatchIn } } },
  },
  responses: {
    200: json(SettingsOut, 'The settings after the change'),
    ...invalid,
    409: json(SettingsConflictSchema, 'Another device changed a kind named in `ifUpdatedAt`'),
    ...errors,
  },
});

const importRoute = createRoute({
  method: 'post',
  path: '/me/settings/import',
  tags,
  security,
  summary: "Upload a device's local settings on first sign-in",
  description:
    'Writes each kind given only when the account has none yet, so signing in on a second ' +
    'device keeps the settings made on the first. Answers with what the account holds after, ' +
    'which the device should adopt.',
  request,
  responses: { 200: json(SettingsOut, 'The settings after the import'), ...invalid, ...errors },
});

const unavailable = { error: 'unavailable' as const, message: 'No database is configured' };

export function registerSettingsRoutes(app: OpenAPIHono, deps: SettingsRouteDeps) {
  app.use('/me/settings', requireUser);
  app.use('/me/settings/*', requireUser);
  // requireUser ran, so there is a reader.
  const userId = (c: { get: (key: 'user') => { id: string } | null }) => c.get('user')!.id;

  app.openapi(getRoute, async (c) => {
    if (!deps.settings) return c.json(unavailable, 503);
    return c.json(await deps.settings.get(userId(c)), 200);
  });

  app.openapi(patchRoute, async (c) => {
    if (!deps.settings) return c.json(unavailable, 503);
    const { ifUpdatedAt, ...input } = c.req.valid('json');
    try {
      return c.json(await deps.settings.put(userId(c), input, 'replace', ifUpdatedAt), 200);
    } catch (error) {
      if (!(error instanceof SettingsConflictError)) throw error;
      const message = 'Settings changed on another device since they were read';
      return c.json({ error: 'conflict' as const, message, settings: error.current }, 409);
    }
  });

  app.openapi(importRoute, async (c) => {
    if (!deps.settings) return c.json(unavailable, 503);
    return c.json(await deps.settings.put(userId(c), c.req.valid('json'), 'ifAbsent'), 200);
  });
}
