import type { Feedback, FeedbackInput } from '@unbiased/shared';
import type { Sql } from '../db.js';

/** Beta testers' in-app feedback (the `feedback` table in packages/db/src/schema.ts). */
export interface FeedbackStore {
  /** Stores one message; `userId` is the signed-in reader, or null without an account. */
  add(input: FeedbackInput, userId: string | null): Promise<void>;
  /** The newest `limit` messages, newest first. */
  list(limit: number): Promise<Feedback[]>;
}

interface Row {
  id: string;
  user_id: string | null;
  text: string;
  app_version: string;
  platform: Feedback['platform'];
  language: string;
  created_at: Date;
}

export function createPgFeedbackStore(sql: Sql): FeedbackStore {
  return {
    async add(input, userId) {
      await sql`
        insert into feedback (user_id, text, app_version, platform, language)
        values (${userId}, ${input.text}, ${input.appVersion}, ${input.platform}, ${input.language})`;
    },

    async list(limit) {
      const rows = await sql<Row[]>`
        select id, user_id, text, app_version, platform, language, created_at from feedback
        order by created_at desc, id desc limit ${limit}`;
      return rows.map((r) => ({
        id: r.id,
        userId: r.user_id,
        text: r.text,
        appVersion: r.app_version,
        platform: r.platform,
        language: r.language,
        createdAt: r.created_at.toISOString(),
      }));
    },
  };
}
