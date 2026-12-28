import { USAGE_EVENTS, type UsageEventName, type UsageFunnelWeek } from '@unbiased/shared';

import type { Sql } from '../db.js';

/** Consented usage events (the `usage_events` table in packages/db/src/schema.ts, #320). */
export interface UsageEventStore {
  /** Notes that the install did `event` on UTC `day`. Idempotent: once per install, event and day. */
  record(day: string, event: UsageEventName, installHash: string): Promise<void>;
  /** Per ISO week from the Monday `fromWeek` on: distinct installs per event (weeks with data). */
  funnel(fromWeek: string): Promise<{ week: string; event: UsageEventName; installs: number }[]>;
}

export function createPgUsageEventStore(sql: Sql): UsageEventStore {
  return {
    async record(day, event, installHash) {
      await sql`
        insert into usage_events (day, event, install_hash)
        values (${day}::date, ${event}, ${installHash})
        on conflict do nothing`;
    },

    async funnel(fromWeek) {
      const rows = await sql<{ week: string; event: UsageEventName; n: string }[]>`
        select date_trunc('week', day)::date::text as week, event,
          count(distinct install_hash) as n
        from usage_events where day >= ${fromWeek}::date
        group by 1, 2`;
      return rows.map((r) => ({ week: r.week, event: r.event, installs: Number(r.n) }));
    },
  };
}

const DAY_MS = 86_400_000;

/** The Monday (UTC) of the ISO week `date` falls in, `YYYY-MM-DD`. */
export function weekStart(date: Date): string {
  const day = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
  const sinceMonday = (new Date(day).getUTCDay() + 6) % 7;
  return new Date(day - sinceMonday * DAY_MS).toISOString().slice(0, 10);
}

/**
 * The last `weeks` ISO weeks up to the one `now` falls in, oldest first, with a count for every
 * event (zero when no install did it that week).
 */
export function buildFunnel(
  rows: Awaited<ReturnType<UsageEventStore['funnel']>>,
  weeks: number,
  now: Date,
): UsageFunnelWeek[] {
  const current = Date.parse(weekStart(now));
  const result = Array.from({ length: weeks }, (_, i) => {
    const week = new Date(current - (weeks - 1 - i) * 7 * DAY_MS).toISOString().slice(0, 10);
    const installs = Object.fromEntries(USAGE_EVENTS.map((e) => [e, 0])) as Record<
      UsageEventName,
      number
    >;
    return { week, installs };
  });
  const byWeek = new Map(result.map((w) => [w.week, w]));
  for (const row of rows) {
    const week = byWeek.get(row.week);
    if (week && row.event in week.installs) week.installs[row.event] = row.installs;
  }
  return result;
}
