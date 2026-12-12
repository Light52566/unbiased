import {
  SETTINGS_KINDS,
  type SettingsKind,
  type SettingsPrecondition,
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
   *
   * With `ifUpdatedAt`, every kind it names must still have that `updatedAt` (null: none
   * saved); otherwise nothing is written and it throws SettingsConflictError.
   */
  put(
    userId: string,
    input: UserSettingsInput,
    mode: 'replace' | 'ifAbsent',
    ifUpdatedAt?: SettingsPrecondition,
  ): Promise<UserSettings>;
}

/** A conditional write lost to another device's; `current` is what the account holds now. */
export class SettingsConflictError extends Error {
  constructor(readonly current: UserSettings) {
    super('Settings changed since they were read');
    this.name = 'SettingsConflictError';
  }
}

/**
 * Kinds whose stored `updatedAt` (null: none saved) differs from the one `ifUpdatedAt`
 * expects. Times are compared as instants, so `Z` and `+00:00` forms match.
 */
export function staleKinds(
  stored: Partial<Record<SettingsKind, string | null>>,
  ifUpdatedAt: SettingsPrecondition | undefined,
): SettingsKind[] {
  if (!ifUpdatedAt) return [];
  return SETTINGS_KINDS.filter((kind) => {
    const expected = ifUpdatedAt[kind];
    if (expected === undefined) return false;
    const actual = stored[kind] ?? null;
    if (expected === null || actual === null) return expected !== actual;
    return Date.parse(expected) !== Date.parse(actual);
  });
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

    async put(userId, input, mode, ifUpdatedAt) {
      const written = await sql
        .begin(async (tx) => {
          if (ifUpdatedAt) {
            // Lock the reader's rows so no other write lands between the check and ours.
            const rows = await tx<Pick<Row, 'kind' | 'updated_at'>[]>`
            select kind, updated_at from user_settings where user_id = ${userId} for update`;
            const stored = Object.fromEntries(
              rows.map((row) => [row.kind, row.updated_at.toISOString()]),
            );
            if (staleKinds(stored, ifUpdatedAt).length > 0) return null;
          }
          for (const kind of givenKinds(input)) {
            const data = tx.json(input[kind] as Parameters<Queryable['json']>[0]);
            if (mode === 'replace' && ifUpdatedAt?.[kind] === null) {
              // Expected none saved, so there was no row to lock: one another device inserted
              // since the check must not be overwritten. Throwing rolls back this request.
              const inserted = await tx`
              insert into user_settings (user_id, kind, data) values (${userId}, ${kind}, ${data})
              on conflict (user_id, kind) do nothing returning kind`;
              if (inserted.length === 0) throw new SettingsConflictError(EMPTY_SETTINGS);
            } else if (mode === 'replace') {
              // `updatedAt` reaches readers in whole milliseconds; move it on by at least one so
              // a write in the same millisecond as the last still reads as a change.
              await tx`
              insert into user_settings (user_id, kind, data) values (${userId}, ${kind}, ${data})
              on conflict (user_id, kind) do update set data = excluded.data,
                updated_at = greatest(now(), user_settings.updated_at + interval '1 millisecond')`;
            } else {
              await tx`
              insert into user_settings (user_id, kind, data) values (${userId}, ${kind}, ${data})
              on conflict (user_id, kind) do nothing`;
            }
          }
          return read(tx, userId);
        })
        .catch((error: unknown) => {
          if (error instanceof SettingsConflictError) return null;
          throw error;
        });
      // Read after the rollback, so the reader gets what the other device saved.
      if (!written) throw new SettingsConflictError(await read(sql, userId));
      return written;
    },
  };
}
