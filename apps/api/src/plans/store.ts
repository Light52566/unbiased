import {
  PLAN_IDS,
  type Plan,
  type PlanGrant,
  type PlanGrantor,
  type PlanId,
  type PlanReader,
  type PlanUpdate,
  type PlanUsage,
} from '@unbiased/shared';

import type { Queryable, Sql } from '../db.js';
import type { OutletAccess } from './outlets.js';

/** Most paid readers the dashboard lists, newest grant first. */
export const MAX_PLAN_READERS = 200;

export interface PlanStore {
  /** Every plan, in PLAN_IDS order. */
  list(): Promise<Plan[]>;
  /** Changes the limits given; the others keep their value. */
  update(update: PlanUpdate): Promise<void>;
  /** The plan the reader is on now: Free without an entitlement, or once it has ended. */
  forUser(userId: string | null): Promise<Plan>;
  /** The reader's plan and the words scored in the month of `now` (UTC). */
  usage(userId: string, now?: Date): Promise<PlanUsage>;
  /**
   * Takes `words` off the month's allowance if that many are left. Atomic, so requests at the
   * same time cannot go over together. Returns a function that gives the words back (for a
   * scoring that failed), or null when too few are left.
   */
  reserveWords(userId: string, words: number, now?: Date): Promise<(() => Promise<void>) | null>;
  /** The outlets a reader may see; null is a signed-out reader (Free). */
  outlets(userId: string | null): Promise<OutletAccess>;
  /** How many sources the reader added, and how many their plan allows. */
  ownSources(userId: string): Promise<PlanUsage['customSources']>;
  /**
   * Makes a source one of the reader's own if their plan has a place left (true too when it
   * already is one). Atomic per reader. A source nobody had is fetched again,
   * unless an admin switched it off.
   */
  claimSource(userId: string, sourceId: string): Promise<boolean>;
  /** Takes a source off the reader's own ones; one nobody has any more is no longer fetched. */
  releaseSource(userId: string, sourceId: string): Promise<void>;
  /** Readers with a paid plan that has not ended, newest grant first. */
  readers(): Promise<PlanReader[]>;
  /**
   * Gives the account with this email a plan by hand; false when there is no such account.
   * Free ends only the admin's grant, never a plan the reader bought.
   */
  grant(grant: PlanGrant): Promise<boolean>;
  /**
   * Stores the plan the reader bought (RevenueCat), replacing the one stored before; null ends
   * it. Leaves an admin grant alone. False when there is no such reader (nothing is written).
   */
  setPurchase(userId: string, purchase: Purchase | null): Promise<boolean>;
  /**
   * Runs `read` (the reader's state at RevenueCat) and stores what it returns as setPurchase
   * does, one call at a time per reader, so two at once cannot store the older read last.
   * Calls for different readers do not wait on each other. When `read` throws, nothing is
   * written and the error is thrown on.
   */
  syncPurchase(userId: string, read: () => Promise<Purchase | null>): Promise<boolean>;
  /** Whether an account has this id. */
  hasReader(userId: string): Promise<boolean>;
  /** Puts the sources on the free list or takes them off; returns how many exist. */
  setInFreePlan(ids: string[], inFreePlan: boolean): Promise<number>;
}

/** A paid plan bought through the stores or the web, and when it ends (null = no end). */
export interface Purchase {
  plan: Exclude<PlanId, 'free'>;
  endsAt: Date | null;
}

interface PlanRow {
  id: Plan['id'];
  snippet_words_per_month: number;
  custom_sources: number;
  all_sources: boolean;
}

const toPlan = (r: PlanRow): Plan => ({
  id: r.id,
  snippetWordsPerMonth: r.snippet_words_per_month,
  customSources: r.custom_sources,
  allSources: r.all_sources,
});

/** Start of the UTC month `offset` months after `now`'s. */
const monthStart = (now: Date, offset = 0) =>
  new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1));
const day = (date: Date) => date.toISOString().slice(0, 10);

/**
 * Locks sources until the transaction ends, in one order for everyone. Take it before changing
 * who has them, so a reader adding a source and another removing it wait for each other.
 */
export const lockSources = (sql: Queryable, ids: readonly string[]) =>
  sql`select 1 from sources where id = any(${ids}::uuid[]) order by id for no key update`;

/** Marks those of `ids` that no reader has any more, so the worker stops fetching them. */
export const markOrphanSources = (sql: Queryable, ids: readonly string[]) => sql`
  update sources s set orphaned = true
  where s.id = any(${ids}::uuid[])
    and not exists (select 1 from user_sources u where u.source_id = s.id)`;

/** First key of the advisory lock syncPurchase takes; the second is a hash of the reader id. */
export const PURCHASE_LOCK_KEY = 976;

/** Stores a purchase (null ends it); false when there is no such reader. */
async function writePurchase(sql: Queryable, userId: string, purchase: Purchase | null) {
  if (!purchase) {
    await sql`
      delete from entitlements where user_id = ${userId} and granted_by = 'revenuecat'`;
    const rows = await sql`select 1 from "user" where id = ${userId}`;
    return rows.length > 0;
  }
  // From "user", so an id that is no account writes nothing instead of failing.
  const rows = await sql`
    insert into entitlements (user_id, plan_id, granted_by, ends_at)
    select id, ${purchase.plan}, 'revenuecat', ${purchase.endsAt}::timestamptz
    from "user" where id = ${userId}
    on conflict (user_id, granted_by) do update set plan_id = excluded.plan_id,
      ends_at = excluded.ends_at, updated_at = now()
    returning 1`;
  return rows.length > 0;
}

export function createPgPlanStore(sql: Sql): PlanStore {
  /** The last syncPurchase queued per reader in this process; removed once it settles. */
  const queued = new Map<string, Promise<unknown>>();
  return {
    async list() {
      const rows = await sql<PlanRow[]>`select * from plans`;
      return rows.map(toPlan).sort((a, b) => PLAN_IDS.indexOf(a.id) - PLAN_IDS.indexOf(b.id));
    },

    async update({ id, snippetWordsPerMonth, customSources, allSources }) {
      await sql`
        update plans set
          snippet_words_per_month =
            coalesce(${snippetWordsPerMonth ?? null}::int, snippet_words_per_month),
          custom_sources = coalesce(${customSources ?? null}::int, custom_sources),
          all_sources = coalesce(${allSources ?? null}::boolean, all_sources),
          updated_at = now()
        where id = ${id}`;
    },

    async forUser(userId) {
      // The highest of the reader's plans that have not ended (an admin gift, a purchase).
      const [row] = await sql<PlanRow[]>`
        select p.* from plans p
        where p.id = coalesce(
          (select plan_id from entitlements
            where user_id = ${userId} and (ends_at is null or ends_at > now())
            order by array_position(${[...PLAN_IDS]}::text[], plan_id) desc
            limit 1),
          'free')`;
      if (!row) throw new Error('the plans table has no row for this plan; run the migrations');
      return toPlan(row);
    },

    async usage(userId, now = new Date()) {
      const plan = await this.forUser(userId);
      const [row] = await sql<{ words: number }[]>`
        select words from snippet_usage
        where user_id = ${userId} and month = ${day(monthStart(now))}::date`;
      const [store] = await sql<{ n: number }[]>`
        select count(*)::int as n from entitlements
        where user_id = ${userId} and granted_by = 'revenuecat'
          and (ends_at is null or ends_at > now())`;
      return {
        plan,
        customSources: await this.ownSources(userId),
        storeSubscription: (store?.n ?? 0) > 0,
        snippetWords: {
          used: row?.words ?? 0,
          limit: plan.snippetWordsPerMonth,
          resetsAt: monthStart(now, 1).toISOString(),
        },
      };
    },

    async reserveWords(userId, words, now = new Date()) {
      const limit = (await this.forUser(userId)).snippetWordsPerMonth;
      if (words > limit) return null;
      const month = day(monthStart(now));
      const taken = await sql`
        insert into snippet_usage as u (user_id, month, words)
        values (${userId}, ${month}::date, ${words})
        on conflict (user_id, month) do update
          set words = u.words + excluded.words, updated_at = now()
          where u.words + excluded.words <= ${limit}
        returning 1`;
      if (taken.length === 0) return null;
      return async () => {
        await sql`
          update snippet_usage set words = greatest(words - ${words}, 0), updated_at = now()
          where user_id = ${userId} and month = ${month}::date`;
      };
    },

    async outlets(userId) {
      const plan = await this.forUser(userId);
      const own = userId
        ? await sql<{ source_id: string }[]>`
            select source_id from user_sources where user_id = ${userId}
            order by created_at, source_id`
        : [];
      const ids = own.map((row) => row.source_id);
      return {
        allCurated: plan.allSources,
        ownIds: ids.slice(0, plan.customSources),
        overLimitIds: ids.slice(plan.customSources),
      };
    },

    async ownSources(userId) {
      const { customSources: limit } = await this.forUser(userId);
      const [row] = await sql<{ used: number }[]>`
        select count(*)::int as used from user_sources where user_id = ${userId}`;
      return { used: row!.used, limit };
    },

    async claimSource(userId, sourceId) {
      const { customSources: limit } = await this.forUser(userId);
      return sql.begin(async (tx) => {
        // One claim at a time per reader, so two together cannot take one place.
        await tx`select 1 from "user" where id = ${userId} for update`;
        const own = await tx<{ source_id: string }[]>`
          select source_id from user_sources where user_id = ${userId}`;
        if (own.some((row) => row.source_id === sourceId)) return true;
        if (own.length >= limit) return false;
        await lockSources(tx, [sourceId]);
        await tx`update sources set orphaned = false where id = ${sourceId} and orphaned`;
        await tx`insert into user_sources (user_id, source_id) values (${userId}, ${sourceId})`;
        return true;
      });
    },

    async releaseSource(userId, sourceId) {
      await sql.begin(async (tx) => {
        await lockSources(tx, [sourceId]);
        await tx`
          delete from user_sources where user_id = ${userId} and source_id = ${sourceId}`;
        await markOrphanSources(tx, [sourceId]);
      });
    },

    async readers() {
      const rows = await sql<
        { email: string; plan_id: Plan['id']; granted_by: PlanGrantor; ends_at: Date | null }[]
      >`
        select u.email, e.plan_id, e.granted_by, e.ends_at
        from entitlements e join "user" u on u.id = e.user_id
        where e.ends_at is null or e.ends_at > now()
        order by e.updated_at desc, u.email, e.granted_by
        limit ${MAX_PLAN_READERS}`;
      return rows.map((r) => ({
        email: r.email,
        plan: r.plan_id,
        grantedBy: r.granted_by,
        endsAt: r.ends_at?.toISOString() ?? null,
      }));
    },

    async grant({ email, plan, endsAt }) {
      const [reader] = await sql<{ id: string }[]>`
        select id from "user" where lower(email) = lower(${email})`;
      if (!reader) return false;
      // Only the admin's own row: a plan the reader bought stays.
      if (plan === 'free') {
        await sql`
          delete from entitlements where user_id = ${reader.id} and granted_by = 'admin'`;
        return true;
      }
      await sql`
        insert into entitlements (user_id, plan_id, granted_by, ends_at)
        values (${reader.id}, ${plan}, 'admin', ${endsAt ?? null}::timestamptz)
        on conflict (user_id, granted_by) do update set plan_id = excluded.plan_id,
          ends_at = excluded.ends_at, updated_at = now()`;
      return true;
    },

    async setPurchase(userId, purchase) {
      return writePurchase(sql, userId, purchase);
    },

    async syncPurchase(userId, read) {
      // In this process, calls for one reader queue here, so a waiting call holds no pooled
      // connection. Across processes, the advisory lock (until the transaction ends) does it.
      const before = queued.get(userId) ?? Promise.resolve();
      const run = before
        .catch(() => undefined)
        .then(() =>
          sql.begin(async (tx) => {
            await tx`select pg_advisory_xact_lock(${PURCHASE_LOCK_KEY}::int, hashtext(${userId}::text))`;
            return writePurchase(tx, userId, await read());
          }),
        );
      queued.set(userId, run);
      try {
        return await run;
      } finally {
        if (queued.get(userId) === run) queued.delete(userId);
      }
    },

    async hasReader(userId) {
      const rows = await sql`select 1 from "user" where id = ${userId}`;
      return rows.length > 0;
    },

    async setInFreePlan(ids, inFreePlan) {
      const rows = await sql`
        update sources set in_free_plan = ${inFreePlan}
        where id = any(${ids}::uuid[]) returning id`;
      return rows.length;
    },
  };
}
