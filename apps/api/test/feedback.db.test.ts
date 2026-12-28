// Feedback storage against a real Postgres (CI service, or the compose database), migrated by
// @unbiased/db. Skipped when DATABASE_URL is not set.
import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
// Load the app first: it extends zod with `.openapi()` before the shared schemas are built.
import { createApp } from '../src/app.js';
import type { AdminStore } from '../src/admin-store.js';
import { connect, type Sql } from '../src/db.js';
import { createPgFeedbackStore } from '../src/feedback/store.js';
import { FeedbackSchema, type Feedback } from '@unbiased/shared';
import { bearerAuth } from './lists-fixtures.js';

const url = process.env.DATABASE_URL;
const TOKEN = 'test-admin-token-0123456789abcdef';

describe.skipIf(!url)('feedback on Postgres', () => {
  let sql: Sql;
  let app: ReturnType<typeof createApp>;
  const run = randomUUID();
  const reader = `reader-${run}`;

  beforeAll(async () => {
    sql = connect(url)!;
    await sql`insert into "user" (id, name, email, email_verified)
      values (${reader}, 'Zeynep', ${`${reader}@example.org`}, true)`;
    app = createApp({
      version: 'test',
      checkDb: async () => 'ok',
      auth: bearerAuth(),
      feedback: createPgFeedbackStore(sql),
      feedbackRateLimit: { limit: 100 },
      admin: {
        token: TOKEN,
        store: {} as AdminStore,
        envBudgetUsd: null,
        geminiBudgetShare: 0.5,
        providers: { anthropic: false, gemini: false },
      },
    });
  });

  afterAll(async () => {
    await sql`delete from feedback where text like ${`%${run}%`}`;
    await sql`delete from "user" where id = ${reader}`;
    await sql?.end({ timeout: 1 });
  });

  const send = (text: string, headers: Record<string, string> = {}) =>
    app.request('/feedback', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ text, appVersion: '0.9.0 (12)', platform: 'web', language: 'tr' }),
    });

  it('stores feedback with and without an account and lists it newest first', async () => {
    expect((await send(`İlk mesaj ${run}`)).status).toBe(204);
    expect((await send(`İkinci mesaj ${run}`, { authorization: `Bearer ${reader}` })).status).toBe(
      204,
    );
    const res = await app.request('/admin/feedback', {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(res.status).toBe(200);
    const { feedback } = (await res.json()) as { feedback: Feedback[] };
    const ours = feedback.filter((f) => f.text.includes(run)).map((f) => FeedbackSchema.parse(f));
    expect(ours.map((f) => [f.text, f.userId])).toEqual([
      [`İkinci mesaj ${run}`, reader],
      [`İlk mesaj ${run}`, null],
    ]);
    expect(ours[0]).toMatchObject({ appVersion: '0.9.0 (12)', platform: 'web', language: 'tr' });
  });

  it('stores SQL as plain text and survives a NUL character', async () => {
    const sqlText = `'); drop table feedback; -- ${run}`;
    expect((await send(sqlText)).status).toBe(204);
    expect((await send(`Boş\u0000 karakter ${run}`)).status).toBe(204);
    const rows = await sql<{ text: string }[]>`
      select text from feedback where text in (${sqlText}, ${`Boş karakter ${run}`})`;
    expect(rows).toHaveLength(2);
  });

  it('refuses over-long text in the table too', async () => {
    await expect(
      sql`insert into feedback (text, app_version, platform, language)
        values (${'a'.repeat(2001)}, '1', 'ios', 'en')`,
    ).rejects.toThrow(/feedback_text_check/);
  });
});
