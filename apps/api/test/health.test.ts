import { afterAll, describe, expect, it } from 'vitest';
import {
  buildOpenApiDocument,
  createApp,
  HealthSchema,
  ReadySchema,
  WorkerHealthSchema,
  type DbStatus,
  type WorkerStatus,
} from '../src/app.js';
import { connect, makeDbCheck, makeWorkerCheck } from '../src/db.js';
import { resolveVersion } from '../src/version.js';

const appWith = (db: DbStatus) => createApp({ version: '1.2.3', checkDb: async () => db });

describe('GET /health', () => {
  it('returns 200 with version and db ok', async () => {
    const res = await appWith('ok').request('/health');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/application\/json/);
    const body = HealthSchema.parse(await res.json());
    expect(body).toEqual({ status: 'ok', version: '1.2.3', db: 'ok' });
  });

  it('still returns 200 but reports degraded when the db is down', async () => {
    const res = await appWith('down').request('/health');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'degraded', version: '1.2.3', db: 'down' });
  });

  it('reports unconfigured when DATABASE_URL is missing', async () => {
    const app = createApp({ version: 'x', checkDb: makeDbCheck(connect('')) });
    const res = await app.request('/health');
    expect(await res.json()).toMatchObject({ db: 'unconfigured', status: 'degraded' });
  });
});

describe('GET /health/ready', () => {
  it('answers 200 when the database answers, never cached', async () => {
    const res = await appWith('ok').request('/health/ready');
    expect(res.status).toBe(200);
    expect(ReadySchema.parse(await res.json())).toEqual({ status: 'ok' });
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it.each(['down', 'unconfigured'] as const)(
    'answers 503 when the db is %s while /health still answers 200',
    async (db) => {
      const app = appWith(db);
      const ready = await app.request('/health/ready');
      expect(ready.status).toBe(503);
      expect(ready.headers.get('cache-control')).toBe('no-store');
      // Nothing about why: no hostnames or error text.
      expect(await ready.json()).toEqual({ status: 'unavailable' });
      expect((await app.request('/health')).status).toBe(200);
    },
  );

  it('answers 503 against a database that cannot be reached', async () => {
    const sql = connect('postgres://nobody:nothing@127.0.0.1:1/none');
    try {
      const app = createApp({ version: 'x', checkDb: makeDbCheck(sql, 1000) });
      const res = await app.request('/health/ready');
      expect(res.status).toBe(503);
      expect(await res.text()).not.toMatch(/127\.0\.0\.1|ECONNREFUSED|nobody/);
    } finally {
      await sql?.end({ timeout: 0 });
    }
  });
});

describe('GET /health/worker', () => {
  const appWithWorker = (status: WorkerStatus) =>
    createApp({ version: 'x', checkDb: async () => 'ok', checkWorker: async () => status });

  it('answers 200 after a recent run, never cached', async () => {
    const res = await appWithWorker('ok').request('/health/worker');
    expect(res.status).toBe(200);
    expect(WorkerHealthSchema.parse(await res.json())).toEqual({ status: 'ok' });
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it.each(['stale', 'never_run', 'unknown'] as const)('answers 503 when %s', async (status) => {
    const res = await appWithWorker(status).request('/health/worker');
    expect(res.status).toBe(503);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ status });
  });

  it('answers 503 unknown when no worker check is wired', async () => {
    const res = await appWith('ok').request('/health/worker');
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ status: 'unknown' });
  });

  it('reports unknown without a database or when it cannot be reached', async () => {
    expect(await makeWorkerCheck(undefined)()).toBe('unknown');
    const sql = connect('postgres://nobody:nothing@127.0.0.1:1/none');
    try {
      expect(await makeWorkerCheck(sql, 60_000, 1000)()).toBe('unknown');
    } finally {
      await sql?.end({ timeout: 0 });
    }
  });
});

describe('makeDbCheck', () => {
  it('reports down when the database cannot be reached', async () => {
    const sql = connect('postgres://nobody:nothing@127.0.0.1:1/none');
    try {
      expect(await makeDbCheck(sql, 1000)()).toBe('down');
    } finally {
      await sql?.end({ timeout: 0 });
    }
  });

  // CI's node job provides a real Postgres via DATABASE_URL.
  const url = process.env.DATABASE_URL;
  const sql = url ? connect(url) : undefined;
  afterAll(async () => {
    await sql?.end({ timeout: 1 });
  });
  it.skipIf(!url)('reports ok against a real Postgres', async () => {
    expect(await makeDbCheck(sql)()).toBe('ok');
  });
});

describe('version', () => {
  it('prefers APP_VERSION, falls back to package.json', () => {
    expect(resolveVersion({ APP_VERSION: 'abc123' })).toBe('abc123');
    expect(resolveVersion({})).toMatch(/^\d+\.\d+\.\d+/);
  });
});

describe('OpenAPI', () => {
  it('serves /openapi.json describing /health', async () => {
    const res = await appWith('ok').request('/openapi.json');
    expect(res.status).toBe(200);
    const doc = (await res.json()) as ReturnType<typeof buildOpenApiDocument>;
    expect(doc.openapi).toBe('3.1.0');
    expect(doc.paths?.['/health']?.get?.responses?.['200']).toBeDefined();
    expect(doc.components?.schemas?.Health).toBeDefined();
  });

  it('build-time document matches the served one', async () => {
    const served = await (await appWith('ok').request('/openapi.json')).json();
    expect(buildOpenApiDocument()).toEqual(served);
  });
});
