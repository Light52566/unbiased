// One-off backfill (#250): rewrites sources.url of user-added rows to
// normaliseHomepage(url), the spelling POST /sources looks up since #240.
//   node src/backfill-source-urls.ts            apply and print a report
//   node src/backfill-source-urls.ts --dry-run  print the report only
// Safe to run repeatedly: a second run changes nothing.
import { and, eq, sql } from 'drizzle-orm';
import { InvalidUrlError, normaliseHomepage } from '@unbiased/shared';

import { createDb } from './client.ts';
import { isMain } from './is-main.ts';
import { sources } from './schema.ts';

export interface BackfillRow {
  id: string;
  url: string;
  /** Curated rows are never rewritten. */
  isCurated: boolean;
  createdAt: Date;
}

export interface UrlUpdate {
  id: string;
  from: string;
  to: string;
}

/** Rows whose normalised URL is already taken by `keptId`; left unchanged. */
export interface UrlCollision {
  url: string;
  keptId: string;
  rows: { id: string; url: string }[];
}

export interface BackfillPlan {
  updates: UrlUpdate[];
  collisions: UrlCollision[];
  /** User-added rows whose URL does not parse; left unchanged. */
  invalid: { id: string; url: string }[];
}

/**
 * Works out which user-added rows to rewrite. Curated rows are never rewritten (the
 * seed already normalises them) but still count as holders of their URL.
 *
 * sources.url is unique, so rows that normalise to the same URL cannot all have it.
 * The row already at that URL keeps it; otherwise the oldest row gets it. The rest
 * are reported as collisions and left as they are, never deleted.
 */
export function planSourceUrlBackfill(rows: readonly BackfillRow[]): BackfillPlan {
  const invalid: BackfillPlan['invalid'] = [];
  const groups = new Map<string, BackfillRow[]>();
  for (const row of rows) {
    let target = row.url;
    if (!row.isCurated) {
      try {
        target = normaliseHomepage(row.url);
      } catch (err) {
        if (!(err instanceof InvalidUrlError)) throw err;
        invalid.push({ id: row.id, url: row.url });
        continue;
      }
    }
    const group = groups.get(target);
    if (group) group.push(row);
    else groups.set(target, [row]);
  }

  const updates: UrlUpdate[] = [];
  const collisions: UrlCollision[] = [];
  for (const [url, group] of groups) {
    const byAge = [...group].sort(
      (a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id),
    );
    const kept = byAge.find((r) => r.url === url) ?? byAge[0]!;
    if (kept.url !== url) updates.push({ id: kept.id, from: kept.url, to: url });
    const rest = byAge.filter((r) => r !== kept);
    if (rest.length) {
      collisions.push({ url, keptId: kept.id, rows: rest.map((r) => ({ id: r.id, url: r.url })) });
    }
  }
  return { updates, collisions, invalid };
}

/** Plans and (unless dryRun) applies the backfill in one transaction. */
export async function backfillSourceUrls(
  url?: string,
  options: {
    dryRun?: boolean;
    /** Rewrite only these rows; all others still count as holders of their URL. */
    onlyIds?: readonly string[];
  } = {},
): Promise<BackfillPlan> {
  const only = options.onlyIds && new Set(options.onlyIds);
  const { db, close } = createDb(url, { max: 1 });
  try {
    return await db.transaction(async (tx) => {
      // Block concurrent POST /sources inserts so the plan stays valid while it is applied.
      await tx.execute(sql`lock table sources in share row exclusive mode`);
      const rows = await tx
        .select({
          id: sources.id,
          url: sources.url,
          isCurated: sources.isCurated,
          createdAt: sources.createdAt,
        })
        .from(sources);
      const plan = planSourceUrlBackfill(
        only ? rows.map((r) => (only.has(r.id) ? r : { ...r, isCurated: true })) : rows,
      );
      if (!options.dryRun) {
        for (const u of plan.updates) {
          await tx
            .update(sources)
            .set({ url: u.to })
            .where(and(eq(sources.id, u.id), eq(sources.url, u.from)));
        }
      }
      return plan;
    });
  } finally {
    await close();
  }
}

/** Human-readable report of a plan, one line per row. */
export function formatBackfillReport(plan: BackfillPlan, dryRun = false): string {
  const lines = [
    `${dryRun ? 'would rewrite' : 'rewrote'} ${plan.updates.length} source URL(s)`,
    ...plan.updates.map((u) => `  ${u.id}: ${u.from} -> ${u.to}`),
  ];
  if (plan.collisions.length) {
    lines.push(`${plan.collisions.length} collision(s), left unchanged:`);
    for (const c of plan.collisions) {
      for (const r of c.rows)
        lines.push(`  ${r.id}: ${r.url} collides with ${c.keptId} at ${c.url}`);
    }
  }
  if (plan.invalid.length) {
    lines.push(`${plan.invalid.length} invalid URL(s), left unchanged:`);
    lines.push(...plan.invalid.map((r) => `  ${r.id}: ${JSON.stringify(r.url)}`));
  }
  return lines.join('\n') + '\n';
}

if (isMain(import.meta.url)) {
  const dryRun = process.argv.includes('--dry-run');
  const plan = await backfillSourceUrls(undefined, { dryRun });
  process.stdout.write(formatBackfillReport(plan, dryRun));
}
