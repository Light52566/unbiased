import { afterAll, describe, expect, it } from 'vitest';
import { buildOpenApiDocument, createApp, HealthSchema, type DbStatus } from '../src/app.js';
import { connect, makeDbCheck } from '../src/db.js';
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
