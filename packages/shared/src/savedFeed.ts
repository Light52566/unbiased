import { z } from 'zod';

import { AxisBalanceSchema, BalanceWeightsSchema, FeedSortSchema, type FeedOrder } from './feed.ts';
import { FilterSchema } from './filter.ts';

/** Longest name a saved feed may have, after trimming. */
export const SAVED_FEED_NAME_MAX = 80;

/** A saved feed's name: trimmed, never blank. */
export const SavedFeedNameSchema = z.string().trim().min(1).max(SAVED_FEED_NAME_MAX);

/**
 * A named feed: the filter, sort and balance targets of a `GET /feed` query, so switching to
 * it asks for the same stories in the same order. `balance` and `axisBalance` only apply with
 * `sort: 'balanced'`. `axisBalance` is optional, so feeds saved before it existed still parse.
 */
export const SavedFeedSchema = z
  .strictObject({
    id: z.string().min(1).max(64),
    name: SavedFeedNameSchema,
    filter: FilterSchema,
    sort: FeedSortSchema,
    balance: BalanceWeightsSchema.optional(),
    axisBalance: AxisBalanceSchema.optional(),
  })
  .refine((feed) => feed.balance === undefined || feed.sort === 'balanced', {
    message: '"balance" needs sort "balanced"',
    path: ['balance'],
  })
  .refine((feed) => feed.axisBalance === undefined || feed.sort === 'balanced', {
    message: '"axisBalance" needs sort "balanced"',
    path: ['axisBalance'],
  });
export type SavedFeed = z.infer<typeof SavedFeedSchema>;

/** The feed order a saved feed asks for; `newest` is the default order and writes nothing. */
export function savedFeedOrder({
  sort,
  balance,
  axisBalance,
}: Pick<SavedFeed, 'sort' | 'balance' | 'axisBalance'>): FeedOrder {
  if (sort === 'newest') return {};
  const order: FeedOrder = { sort };
  if (balance) order.balance = balance;
  if (axisBalance && Object.keys(axisBalance).length > 0) order.axisBalance = axisBalance;
  return order;
}
