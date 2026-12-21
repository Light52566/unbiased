import type { Queryable } from '../db.js';

/** Which outlets a reader may see, from their plan (`PlanStore.outlets`). */
export interface OutletAccess {
  /** Every curated outlet, or else only those with `sources.in_free_plan`. */
  allCurated: boolean;
  /** The reader's own sources, as many as their plan allows. */
  ownIds: string[];
  /** Own sources beyond that (after a change to a smaller plan): listed as locked. */
  overLimitIds: string[];
}

/**
 * True for a source (alias `s`) the reader may see; without `access` (no sign-in on this
 * server) for every source. Never null, so it can be selected and negated.
 */
export function outletCondition(sql: Queryable, access: OutletAccess | undefined) {
  if (!access) return sql`true`;
  return sql`(s.in_free_plan is true or (${access.allCurated}::boolean and s.is_curated)
    or s.id = any(${access.ownIds}::uuid[]))`;
}
