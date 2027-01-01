import { z } from 'zod';

import { TimestampSchema } from './common.ts';

/** The plans, cheapest first. A reader with no entitlement (or no account) is on `free`. */
export const PLAN_IDS = ['free', 'gold', 'diamond'] as const;
export const PlanIdSchema = z.enum(PLAN_IDS);
export type PlanId = z.infer<typeof PlanIdSchema>;

export const PlanLimitsSchema = z.object({
  /** Words a reader may have scored per calendar month (UTC). */
  snippetWordsPerMonth: z.number().int().min(0).max(1_000_000),
  /** Own news sources a reader may add. */
  customSources: z.number().int().min(0).max(1000),
  /** Every curated outlet; false = only the outlets on the free list. */
  allSources: z.boolean(),
});
export type PlanLimits = z.infer<typeof PlanLimitsSchema>;

export const PlanSchema = PlanLimitsSchema.extend({ id: PlanIdSchema });
export type Plan = z.infer<typeof PlanSchema>;

/** Answer of GET and POST /admin/plans: every plan, in PLAN_IDS order. */
export const PlanListSchema = z.object({ plans: z.array(PlanSchema) });

/** Body of POST /admin/plans: omitted limits keep their value. */
export const PlanUpdateSchema = PlanLimitsSchema.partial().extend({ id: PlanIdSchema }).strict();
export type PlanUpdate = z.infer<typeof PlanUpdateSchema>;

/** Body of POST /admin/sources/free-plan: put these outlets on the free list or take them off. */
export const SourceFreePlanUpdateSchema = z
  .object({ ids: z.array(z.uuid()).min(1).max(1000), inFreePlan: z.boolean() })
  .strict();

/**
 * Who gave a reader a plan: `admin` by hand on the dashboard, `revenuecat` for a purchase.
 * A reader can hold one of each; the higher plan wins.
 */
export const PLAN_GRANTORS = ['admin', 'revenuecat'] as const;
export const PlanGrantorSchema = z.enum(PLAN_GRANTORS);
export type PlanGrantor = z.infer<typeof PlanGrantorSchema>;

/** One paid plan a reader holds, as the admin dashboard lists them (one row per grantor). */
export const PlanReaderSchema = z.object({
  email: z.string(),
  plan: PlanIdSchema,
  grantedBy: PlanGrantorSchema,
  /** Null = until changed. */
  endsAt: TimestampSchema.nullable(),
});
export type PlanReader = z.infer<typeof PlanReaderSchema>;

/** Answer of GET and POST /admin/plan-readers. */
export const PlanReaderListSchema = z.object({ readers: z.array(PlanReaderSchema) });

/** Body of POST /admin/plan-readers. `free` ends the reader's paid plan. */
export const PlanGrantSchema = z
  .object({
    email: z.email().trim().max(320),
    plan: PlanIdSchema,
    endsAt: TimestampSchema.nullable().default(null),
  })
  .strict();
export type PlanGrant = z.input<typeof PlanGrantSchema>;

const CustomSourcesSchema = z.object({
  used: z.number().int().nonnegative(),
  limit: z.number().int().nonnegative(),
});

/** Answer of GET /me/usage: the reader's plan and what they have used of it. */
export const PlanUsageSchema = z.object({
  plan: PlanSchema,
  snippetWords: z.object({
    used: z.number().int().nonnegative(),
    limit: z.number().int().nonnegative(),
    /** Start of the next month (UTC), when `used` goes back to 0. */
    resetsAt: TimestampSchema,
  }),
  /** Sources the reader added; `used` can be over `limit` after a change to a smaller plan. */
  customSources: CustomSourcesSchema,
  /**
   * Whether the reader has a paid plan from an app store purchase that has not ended. Deleting
   * the account does not cancel it, so the app warns before deleting. Older servers leave it out.
   */
  storeSubscription: z.boolean().default(false),
});
export type PlanUsage = z.infer<typeof PlanUsageSchema>;

/** At least one word per this many characters, for scripts written without spaces. */
const MAX_CHARS_PER_WORD = 20;

/**
 * Words a snippet uses of the monthly allowance, in any language. The app shows this count
 * and the API charges it, so both must use this function.
 */
export function countSnippetWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  const words = trimmed.match(/[\p{L}\p{M}\p{N}_]+/gu)?.length ?? 0;
  return Math.max(words, Math.ceil(trimmed.length / MAX_CHARS_PER_WORD));
}
