// GET /axes request handling without a database. The SQL is covered against Postgres in
// axes.db.test.ts.
import type { Axis } from '@unbiased/shared';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { AXES_CACHE_CONTROL, AxisListSchema } from '../src/axes.js';

const axes: Axis[] = [
  {
    id: 'economic',
    name: { en: 'Economic', tr: 'Ekonomik' },
    description: {
      en: 'Attitude to markets, redistribution and the role of the state in the economy.',
      tr: 'Piyasalara, yeniden dağıtıma ve devletin ekonomideki rolüne bakış.',
    },
    negativePole: { en: 'Left', tr: 'Sol' },
    positivePole: { en: 'Right', tr: 'Sağ' },
  },
  {
    id: 'government_alignment',
    name: { en: 'Government alignment', tr: 'Hükümete yakınlık' },
    description: {
      en: 'How closely coverage follows the line of the government in power.',
      tr: 'Haberin iktidardaki hükümetin çizgisini ne kadar izlediği.',
    },
    negativePole: { en: 'Opposition', tr: 'Muhalif' },
    positivePole: { en: 'Government-aligned', tr: 'Hükümet yanlısı' },
  },
];

const app = createApp({ version: 'test', checkDb: async () => 'ok', listAxes: async () => axes });

describe('GET /axes', () => {
  it('returns every axis with English and Turkish labels', async () => {
    const res = await app.request('/axes');
    expect(res.status).toBe(200);
    const body = AxisListSchema.parse(await res.json());
    expect(body).toEqual({ axes });
    const gov = body.axes.find((a) => a.id === 'government_alignment');
    expect(gov?.negativePole.tr).toBe('Muhalif');
    expect(gov?.positivePole.tr).toBe('Hükümet yanlısı');
  });

  it('lets clients and shared caches reuse a 200 briefly', async () => {
    const res = await app.request('/axes');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe(AXES_CACHE_CONTROL);
    expect(AXES_CACHE_CONTROL).toMatch(/^public, max-age=\d+, stale-while-revalidate=\d+$/);
  });

  it('answers 503 when no database is configured', async () => {
    const bare = createApp({ version: 'test', checkDb: async () => 'unconfigured' });
    const res = await bare.request('/axes');
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: 'unavailable' });
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('is described in the OpenAPI document', async () => {
    const doc = (await (await app.request('/openapi.json')).json()) as {
      paths: Record<string, { get?: { responses?: Record<string, unknown> } }>;
      components: { schemas: Record<string, unknown> };
    };
    const responses = Object.keys(doc.paths['/axes']?.get?.responses ?? {});
    expect(responses.sort()).toEqual(['200', '503']);
    expect(doc.components.schemas.Axis).toBeDefined();
    expect(doc.components.schemas.AxisList).toBeDefined();
    const ok = doc.paths['/axes']?.get?.responses?.['200'] as
      { headers?: Record<string, unknown> } | undefined;
    expect(ok?.headers?.['Cache-Control']).toBeDefined();
  });
});
