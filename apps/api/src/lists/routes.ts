import { createRoute, z, type OpenAPIHono } from '@hono/zod-openapi';
import {
  ListDetailSchema,
  ListInputSchema,
  ListItemInputSchema,
  ListSchema,
  ListShareSchema,
  SharedListSchema,
  ShareTokenSchema,
} from '@unbiased/shared';
import { requireUser } from '../auth.js';
import type { ListStore } from './store.js';

export interface ListRouteDeps {
  /** Undefined when there is no database; the routes then answer 503 (after the 401 check). */
  lists?: ListStore;
}

export const ListErrorSchema = z
  .object({
    error: z
      .enum(['invalid_request', 'unauthorized', 'not_found', 'default_list', 'unavailable'])
      .openapi({
        description:
          '`not_found` also answers for lists of other readers. ' +
          '`default_list` (409): the default list cannot be deleted.',
      }),
    message: z.string(),
    issues: z
      .array(z.object({ path: z.array(z.union([z.string(), z.number()])), message: z.string() }))
      .optional(),
  })
  .openapi('ListError');

const ListOut = ListSchema.openapi('List');
const ListDetailOut = ListDetailSchema.openapi('ListDetail');
const ListPageSchema = z.object({ lists: z.array(ListOut) }).openapi('ListPage');
const ListShareOut = ListShareSchema.openapi('ListShare');
const SharedListOut = SharedListSchema.openapi('SharedList');

const ListParamsSchema = z.object({
  id: z.uuid().openapi({ param: { name: 'id', in: 'path' } }),
});
const ItemParamsSchema = ListParamsSchema.extend({
  articleId: z.uuid().openapi({ param: { name: 'articleId', in: 'path' } }),
});

const json = <T extends z.ZodType>(schema: T, description: string) => ({
  description,
  content: { 'application/json': { schema } },
});
const body = <T extends z.ZodType>(schema: T) => ({
  required: true,
  content: { 'application/json': { schema } },
});

const errors = {
  401: json(ListErrorSchema, 'Not signed in'),
  503: json(ListErrorSchema, 'No database is configured'),
};
const notFound = { 404: json(ListErrorSchema, 'The reader has no list with this id') };
const invalid = { 400: json(ListErrorSchema, 'Invalid id or body') };
const tags = ['lists'];
const security = [{ session: [] }];

const listsRoute = createRoute({
  method: 'get',
  path: '/lists',
  tags,
  security,
  summary: "The signed-in reader's lists, the default Saved list first",
  responses: { 200: json(ListPageSchema, 'Every list of the reader'), ...errors },
});

const createListRoute = createRoute({
  method: 'post',
  path: '/lists',
  tags,
  security,
  summary: 'Create a list',
  request: { body: body(ListInputSchema) },
  responses: { 201: json(ListOut, 'The new list'), ...invalid, ...errors },
});

const getListRoute = createRoute({
  method: 'get',
  path: '/lists/{id}',
  tags,
  security,
  summary: 'One of the reader’s lists with its items, most recently saved first',
  request: { params: ListParamsSchema },
  responses: { 200: json(ListDetailOut, 'The list'), ...invalid, ...notFound, ...errors },
});

const renameListRoute = createRoute({
  method: 'patch',
  path: '/lists/{id}',
  tags,
  security,
  summary: 'Rename a list',
  request: { params: ListParamsSchema, body: body(ListInputSchema) },
  responses: { 200: json(ListOut, 'The renamed list'), ...invalid, ...notFound, ...errors },
});

const deleteListRoute = createRoute({
  method: 'delete',
  path: '/lists/{id}',
  tags,
  security,
  summary: 'Delete a list and its items',
  request: { params: ListParamsSchema },
  responses: {
    204: { description: 'Deleted' },
    409: json(ListErrorSchema, 'The default list cannot be deleted'),
    ...invalid,
    ...notFound,
    ...errors,
  },
});

const putItemRoute = createRoute({
  method: 'put',
  path: '/lists/{id}/items/{articleId}',
  tags,
  security,
  summary: 'Save an article to a list, or change its note',
  description: 'Without `note` an existing note is kept; `note: null` clears it.',
  request: { params: ItemParamsSchema, body: body(ListItemInputSchema) },
  responses: {
    201: { description: 'Saved' },
    204: { description: 'Already saved; the note was updated' },
    ...invalid,
    404: json(ListErrorSchema, 'The reader has no list with this id, or no article has this id'),
    ...errors,
  },
});

const deleteItemRoute = createRoute({
  method: 'delete',
  path: '/lists/{id}/items/{articleId}',
  tags,
  security,
  summary: 'Remove an article from a list',
  request: { params: ItemParamsSchema },
  responses: {
    204: { description: 'Removed' },
    ...invalid,
    404: json(ListErrorSchema, 'The reader has no such list, or the article is not on it'),
    ...errors,
  },
});

const shareRoute = createRoute({
  method: 'put',
  path: '/lists/{id}/share',
  tags,
  security,
  summary: 'Share a list by a public read-only link',
  description:
    'Returns the token of the link `/shared/<token>`. A shared list keeps its token; ' +
    'after a revoke, sharing again makes a new one.',
  request: { params: ListParamsSchema },
  responses: { 200: json(ListShareOut, 'The link token'), ...invalid, ...notFound, ...errors },
});

const unshareRoute = createRoute({
  method: 'delete',
  path: '/lists/{id}/share',
  tags,
  security,
  summary: 'Revoke the public link of a list',
  description: 'The old link stops working at once. Revoking a list that is not shared is fine.',
  request: { params: ListParamsSchema },
  responses: { 204: { description: 'Revoked' }, ...invalid, ...notFound, ...errors },
});

const sharedListRoute = createRoute({
  method: 'get',
  path: '/shared/lists/{token}',
  tags,
  summary: 'A list shared by link, for anyone with the link',
  description: 'No sign-in. The owner and their notes are left out.',
  request: {
    params: z.object({
      token: ShareTokenSchema.openapi({ param: { name: 'token', in: 'path' } }),
    }),
  },
  responses: {
    200: json(SharedListOut, 'The shared list'),
    400: json(ListErrorSchema, 'Not a share token'),
    404: json(ListErrorSchema, 'No list is shared under this token (revoked or never made)'),
    503: json(ListErrorSchema, 'No database is configured'),
  },
});

const notFoundBody = (message = 'No list has this id') => ({
  error: 'not_found' as const,
  message,
});
const unavailable = { error: 'unavailable' as const, message: 'No database is configured' };

export function registerListRoutes(app: OpenAPIHono, deps: ListRouteDeps) {
  app.openAPIRegistry.registerComponent('securitySchemes', 'session', {
    type: 'apiKey',
    in: 'cookie',
    name: 'better-auth.session_token',
    description: 'Session cookie set by /auth/* (or `Authorization: Bearer` from the app)',
  });
  app.use('/lists', requireUser);
  app.use('/lists/*', requireUser);
  // requireUser ran, so there is a reader.
  const userId = (c: { get: (key: 'user') => { id: string } | null }) => c.get('user')!.id;

  app.openapi(listsRoute, async (c) => {
    if (!deps.lists) return c.json(unavailable, 503);
    const id = userId(c);
    // Readers who signed up before lists existed (or whose sign-up hook failed) get theirs now.
    await deps.lists.ensureDefault(id);
    return c.json({ lists: await deps.lists.list(id) }, 200);
  });

  app.openapi(createListRoute, async (c) => {
    if (!deps.lists) return c.json(unavailable, 503);
    const { name } = c.req.valid('json');
    return c.json(await deps.lists.create(userId(c), name), 201);
  });

  app.openapi(getListRoute, async (c) => {
    if (!deps.lists) return c.json(unavailable, 503);
    const list = await deps.lists.get(userId(c), c.req.valid('param').id);
    return list ? c.json(list, 200) : c.json(notFoundBody(), 404);
  });

  app.openapi(renameListRoute, async (c) => {
    if (!deps.lists) return c.json(unavailable, 503);
    const { name } = c.req.valid('json');
    const list = await deps.lists.rename(userId(c), c.req.valid('param').id, name);
    return list ? c.json(list, 200) : c.json(notFoundBody(), 404);
  });

  app.openapi(deleteListRoute, async (c) => {
    if (!deps.lists) return c.json(unavailable, 503);
    const result = await deps.lists.remove(userId(c), c.req.valid('param').id);
    if (result === 'not_found') return c.json(notFoundBody(), 404);
    if (result === 'default') {
      return c.json(
        { error: 'default_list' as const, message: 'The default list cannot be deleted' },
        409,
      );
    }
    return c.body(null, 204);
  });

  app.openapi(putItemRoute, async (c) => {
    if (!deps.lists) return c.json(unavailable, 503);
    const { id, articleId } = c.req.valid('param');
    const { note } = c.req.valid('json');
    // A blank note is no note.
    const result = await deps.lists.putItem(userId(c), id, articleId, note === '' ? null : note);
    if (result === 'no_list') return c.json(notFoundBody(), 404);
    if (result === 'no_article') return c.json(notFoundBody('No article has this id'), 404);
    return c.body(null, result === 'created' ? 201 : 204);
  });

  app.openapi(deleteItemRoute, async (c) => {
    if (!deps.lists) return c.json(unavailable, 503);
    const { id, articleId } = c.req.valid('param');
    const removed = await deps.lists.removeItem(userId(c), id, articleId);
    return removed
      ? c.body(null, 204)
      : c.json(notFoundBody('The article is not on this list'), 404);
  });

  app.openapi(shareRoute, async (c) => {
    if (!deps.lists) return c.json(unavailable, 503);
    const token = await deps.lists.share(userId(c), c.req.valid('param').id);
    return token ? c.json({ token }, 200) : c.json(notFoundBody(), 404);
  });

  app.openapi(unshareRoute, async (c) => {
    if (!deps.lists) return c.json(unavailable, 503);
    const revoked = await deps.lists.unshare(userId(c), c.req.valid('param').id);
    return revoked ? c.body(null, 204) : c.json(notFoundBody(), 404);
  });

  app.openapi(sharedListRoute, async (c) => {
    // Never cached, so a revoked link stops working at once.
    c.header('Cache-Control', 'no-store');
    if (!deps.lists) return c.json(unavailable, 503);
    const list = await deps.lists.getShared(c.req.valid('param').token);
    return list
      ? c.json(list, 200)
      : c.json(notFoundBody('No list is shared under this link'), 404);
  });
}
