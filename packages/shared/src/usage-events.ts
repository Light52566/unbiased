import { z } from 'zod';

import { InstallIdSchema } from './admin.ts';

/**
 * The only usage events the app may send (POST /usage-events), in funnel order. Sent only
 * after the reader agrees to usage analytics (#920). Paywall and purchase events come later.
 */
export const USAGE_EVENTS = ['sign_up', 'feed_open', 'snippet_scored', 'limit_reached'] as const;
export const UsageEventNameSchema = z.enum(USAGE_EVENTS);
export type UsageEventName = z.infer<typeof UsageEventNameSchema>;

/**
 * What the app sends: the event and a random install id made only for usage events (not the
 * `x-unbiased-client` id, so each can be turned off on its own). Strict: any other field is refused, so no free text, article
 * id or account id can be stored by mistake.
 */
export const UsageEventInputSchema = z.strictObject({
  event: UsageEventNameSchema,
  installId: InstallIdSchema,
});
export type UsageEventInput = z.infer<typeof UsageEventInputSchema>;

/** Default and largest number of weeks GET /admin/usage-funnel returns. */
export const USAGE_FUNNEL_DEFAULT_WEEKS = 12;
export const USAGE_FUNNEL_MAX_WEEKS = 60;

/** One ISO week (Monday, UTC): how many installs did each step at least once that week. */
export const UsageFunnelWeekSchema = z.object({
  /** The Monday the week starts on, `YYYY-MM-DD`. */
  week: z.iso.date(),
  installs: z.record(UsageEventNameSchema, z.number().int().nonnegative()),
});
export type UsageFunnelWeek = z.infer<typeof UsageFunnelWeekSchema>;

/** GET /admin/usage-funnel: oldest week first, weeks without events included as zeros. */
export const UsageFunnelSchema = z.object({ weeks: z.array(UsageFunnelWeekSchema) });
export type UsageFunnel = z.infer<typeof UsageFunnelSchema>;
