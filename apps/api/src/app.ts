import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import { apiError, registerSourceRoutes } from './sources/routes.js';
import { createSafeFetcher, type PageFetcher } from './sources/safe-fetch.js';
import type { SourceStore } from './sources/store.js';

/** Result of probing the database. `unconfigured` means DATABASE_URL is not set. */
export type DbStatus = 'ok' | 'down' | 'unconfigured';

export interface AppDeps {
  /** Version reported by /health (image tag, git sha or package version). */
  version: string;
  /** Probes the database. Must not throw; report failures as `down`. */
  checkDb: () => Promise<DbStatus>;
  /** Source storage; omit when there is no database (source routes then answer 503). */
  sources?: SourceStore;
  /** Fetcher for user-submitted URLs. Defaults to the SSRF-guarded fetcher. */
  fetchPage?: PageFetcher;
}

export const HealthSchema = z
  .object({
    status: z.enum(['ok', 'degraded']).openapi({
      description: '`ok` when every dependency is up, `degraded` otherwise',
    }),
    version: z.string().openapi({ example: '0.0.0' }),
    db: z.enum(['ok', 'down', 'unconfigured']).openapi({
      description: 'Postgres reachability',
    }),
  })
  .openapi('Health');

const healthRoute = createRoute({
  method: 'get',
  path: '/health',
  tags: ['meta'],
  summary: 'Liveness and dependency status',
  description:
    'Always answers 200 while the process is up, so the deploy health check passes; read `db` for the database state.',
  responses: {
    200: {
      description: 'API is running',
      content: { 'application/json': { schema: HealthSchema } },
    },
  },
});

export const OPENAPI_CONFIG = {
  openapi: '3.1.0',
  info: {
    title: 'Unbiased API',
    version: '0.1.0',
    description: 'REST API for the Unbiased news app.',
  },
} as const;

export function createApp(deps: AppDeps) {
  const app = new OpenAPIHono({
    // Validation failures share the API's error shape: { error: { code, message } }.
    defaultHook: (result, c) => {
      if (!result.success) {
        const message = result.error.issues[0]?.message ?? 'Invalid request';
        return c.json(apiError('invalid_request', message), 400);
      }
    },
  });

  app.openapi(healthRoute, async (c) => {
    const db = await deps.checkDb();
    return c.json(
      {
        status: db === 'ok' ? ('ok' as const) : ('degraded' as const),
        version: deps.version,
        db,
      },
      200,
    );
  });

  registerSourceRoutes(app, {
    sources: deps.sources,
    fetchPage: deps.fetchPage ?? createSafeFetcher(),
  });

  app.doc31('/openapi.json', OPENAPI_CONFIG);

  return app;
}

/** The OpenAPI document for every registered route, without starting a server. */
export function buildOpenApiDocument() {
  const app = createApp({ version: '0.0.0', checkDb: async () => 'unconfigured' });
  return app.getOpenAPI31Document(OPENAPI_CONFIG);
}
