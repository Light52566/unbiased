// Feedback routes without a database. The SQL is covered in feedback.db.test.ts.
import { describe, expect, it } from 'vitest';
// Load the app first: it extends zod with `.openapi()` before the shared schemas are built.
import { createApp, type AppDeps } from '../src/app.js';
import type { AdminStore } from '../src/admin-store.js';
import type { FeedbackStore } from '../src/feedback/store.js';
import { FEEDBACK_MAX_BYTES } from '../src/feedback/routes.js';
import { FEEDBACK_MAX_LENGTH, type Feedback, type FeedbackInput } from '@unbiased/shared';
import { bearerAuth } from './lists-fixtures.js';

const TOKEN = 'test-admin-token-0123456789abcdef';

function fakeStore() {
  const rows: Feedback[] = [];
  const store: FeedbackStore = {
    async add(input, userId) {
      rows.push({
        ...input,
        id: crypto.randomUUID(),
        userId,
        createdAt: new Date(Date.now() + rows.length).toISOString(),
      });
    },
    async list(limit) {
      return [...rows].reverse().slice(0, limit);
    },
  };
  return { store, rows };
}

const make = (feedback?: FeedbackStore, overrides: Partial<AppDeps> = {}) =>
  createApp({
    version: 't',
    checkDb: async () => 'ok',
    auth: bearerAuth(),
    feedback,
    admin: {
      token: TOKEN,
      store: {} as AdminStore, // The feedback route never touches it.
      envBudgetUsd: null,
      geminiBudgetShare: 0.5,
      providers: { anthropic: false, gemini: false },
    },
    ...overrides,
  });

const valid: FeedbackInput = {
  text: 'Kaydırınca uygulama donuyor',
  appVersion: '0.9.0 (12)',
  platform: 'android',
  language: 'tr',
};

const send = (app: ReturnType<typeof make>, body: unknown, headers: Record<string, string> = {}) =>
  app.request('/feedback', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

describe('POST /feedback', () => {
  it('stores feedback with version, platform and language without an account', async () => {
    const { store, rows } = fakeStore();
    const res = await send(make(store), { ...valid, text: `  ${valid.text}  ` });
    expect(res.status).toBe(204);
    expect(rows).toEqual([expect.objectContaining({ ...valid, userId: null })]);
  });

  it("links a signed-in reader's feedback to their account", async () => {
    const { store, rows } = fakeStore();
    const res = await send(make(store), valid, { authorization: 'Bearer ayse' });
    expect(res.status).toBe(204);
    expect(rows[0]!.userId).toBe('ayse');
  });

  it(`accepts ${FEEDBACK_MAX_LENGTH} characters and refuses one more`, async () => {
    const { store, rows } = fakeStore();
    const app = make(store, { feedbackRateLimit: { limit: 100 } });
    const ok = await send(app, { ...valid, text: 'ş'.repeat(FEEDBACK_MAX_LENGTH) });
    expect(ok.status).toBe(204);
    const long = await send(app, { ...valid, text: 'ş'.repeat(FEEDBACK_MAX_LENGTH + 1) });
    expect(long.status).toBe(400);
    expect(rows).toHaveLength(1);
  });

  it('refuses empty text, unknown platforms and missing fields', async () => {
    const { store, rows } = fakeStore();
    const app = make(store, { feedbackRateLimit: { limit: 100 } });
    for (const body of [
      { ...valid, text: '   ' },
      { ...valid, platform: 'windows' },
      { ...valid, language: 'Turkish' },
      { text: valid.text },
    ]) {
      expect((await send(app, body)).status).toBe(400);
    }
    expect(rows).toEqual([]);
  });

  it('stores text that looks like code as typed, without hidden characters', async () => {
    const { store, rows } = fakeStore();
    const app = make(store, { feedbackRateLimit: { limit: 100 } });
    const code = "'); drop table feedback; -- <script>alert(1)</script>";
    expect((await send(app, { ...valid, text: code })).status).toBe(204);
    const hidden = { text: 'Çok\u0000 iyi\u202E\u{E0041}', appVersion: '1.0\u0000' };
    expect((await send(app, { ...valid, ...hidden })).status).toBe(204);
    expect(rows.map((r) => [r.text, r.appVersion])).toEqual([
      [code, valid.appVersion],
      ['Çok iyi', '1.0'],
    ]);
    expect((await send(app, { ...valid, text: '\u200B\u0000' })).status).toBe(400);
  });

  it('refuses a body over the byte limit before reading it', async () => {
    const { store, rows } = fakeStore();
    const padding = 'x'.repeat(FEEDBACK_MAX_BYTES);
    const res = await send(make(store), { ...valid, padding });
    expect(res.status).toBe(413);
    expect(rows).toEqual([]);
  });

  it('rate limits per client address', async () => {
    const { store, rows } = fakeStore();
    const app = make(store, {
      feedbackRateLimit: { limit: 2, clientKey: (c) => c.req.header('x-test-ip') ?? 'none' },
    });
    const from = (ip: string) => send(app, valid, { 'x-test-ip': ip });
    expect((await from('198.51.100.1')).status).toBe(204);
    expect((await from('198.51.100.1')).status).toBe(204);
    const limited = await from('198.51.100.1');
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toMatch(/^\d+$/);
    expect((await from('198.51.100.2')).status).toBe(204);
    expect(rows).toHaveLength(3);
  });

  it('answers 503 without a database', async () => {
    expect((await send(make(undefined), valid)).status).toBe(503);
  });
});

describe('GET /admin/feedback', () => {
  const admin = { authorization: `Bearer ${TOKEN}` };

  it('lists feedback newest first for admins', async () => {
    const { store } = fakeStore();
    const app = make(store, { feedbackRateLimit: { limit: 100 } });
    await send(app, { ...valid, text: 'first' });
    await send(app, { ...valid, text: 'second', platform: 'ios' });
    const res = await app.request('/admin/feedback', { headers: admin });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const { feedback } = (await res.json()) as { feedback: Feedback[] };
    expect(feedback.map((f) => [f.text, f.platform, f.appVersion])).toEqual([
      ['second', 'ios', valid.appVersion],
      ['first', 'android', valid.appVersion],
    ]);
    const one = await app.request('/admin/feedback?limit=1', { headers: admin });
    expect(((await one.json()) as { feedback: Feedback[] }).feedback).toHaveLength(1);
    expect((await app.request('/admin/feedback?limit=0', { headers: admin })).status).toBe(400);
  });

  it('is closed to readers and to anyone without the admin token', async () => {
    const { store } = fakeStore();
    const app = make(store);
    await send(app, valid);
    expect((await app.request('/admin/feedback')).status).toBe(401);
    const reader = await app.request('/admin/feedback', {
      headers: { authorization: 'Bearer ayse' },
    });
    expect(reader.status).toBe(401);
    const off = make(store, {
      admin: {
        envBudgetUsd: null,
        geminiBudgetShare: 0.5,
        providers: { anthropic: false, gemini: false },
      },
    });
    expect((await off.request('/admin/feedback', { headers: admin })).status).toBe(404);
  });

  it('is left out of the public OpenAPI document', async () => {
    const res = await make(undefined).request('/openapi.json');
    const doc = (await res.json()) as { paths: Record<string, unknown> };
    expect(doc.paths['/feedback']).toBeDefined();
    expect(doc.paths['/admin/feedback']).toBeUndefined();
  });
});
