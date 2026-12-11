import {
  SETTINGS_KINDS,
  type SettingsKind,
  type UserSettings,
  type UserSettingsInput,
} from '@unbiased/shared';
import type { Queryable, Sql } from '../db.js';

/**
 * Storage for readers' synced settings. Every method takes the reader's id and only ever
 * reads or writes that reader's rows.
 */
export interface SettingsStore {
  get(userId: string): Promise<UserSettings>;
  /**
   * Writes each kind in `input`. `replace` overwrites what the account has; `ifAbsent`
   * (first sign-in on a device) only fills kinds the account has none of yet, so a second
   * device never overwrites the first one's settings. Gives the settings afterwards.
   */
  put(
    userId: string,
    input: UserSettingsInput,
    mode: 'replace' | 'ifAbsent',
  ): Promise<UserSettings>;
}

export const EMPTY_SETTINGS: UserSettings = { sources: null, axes: null, savedFeeds: null };

/** The kinds `input` carries, in a fixed order. */
export const givenKinds = (input: UserSettingsInput): SettingsKind[] =>
  SETTINGS_KINDS.filter((kind) => input[kind] !== undefined);

interface Row {
  kind: SettingsKind;
  data: unknown;
  updated_at: Date;
}

/** SettingsStore backed by the `user_settings` table (packages/db/src/schema.ts). */
export function createPgSettingsStore(sql: Sql): SettingsStore {
  const read = async (q: Queryable, userId: string) => {
    const rows = await q<Row[]>`
      select kind, data, updated_at from user_settings where user_id = ${userId}`;
    const settings: UserSettings = { ...EMPTY_SETTINGS };
    for (const row of rows) {
      // Written only after validation against the same schemas, so the shape holds.
      (settings as Record<SettingsKind, unknown>)[row.kind] = {
        data: row.data,
        updatedAt: row.updated_at.toISOString(),
      };
    }
    return settings;
  };

  return {
    get: (userId) => read(sql, userId),

    async put(userId, input, mode) {
      return sql.begin(async (tx) => {
        for (const kind of givenKinds(input)) {
          const data = tx.json(input[kind] as Parameters<Queryable['json']>[0]);
          if (mode === 'replace') {
            await tx`
              insert into user_settings (user_id, kind, data) values (${userId}, ${kind}, ${data})
              on conflict (user_id, kind) do update set data = excluded.data, updated_at = now()`;
          } else {
            await tx`
              insert into user_settings (user_id, kind, data) values (${userId}, ${kind}, ${data})
              on conflict (user_id, kind) do nothing`;
          }
        }
        return read(tx, userId);
      });
    },
  };
}
