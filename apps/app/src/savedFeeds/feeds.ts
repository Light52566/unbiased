import {
  SavedFeedNameSchema,
  SavedFeedSchema,
  savedFeedOrder,
  type AxisId,
  type FeedOrder,
  type Filter,
  type SavedFeed,
} from '@unbiased/shared';
import { z } from 'zod';

import { filterToParams, orderToParams } from '@/feed/urlFilter';

const StoredSchema = z.object({ version: z.literal(1), feeds: z.array(z.unknown()) });

/** Stored text back into saved feeds. Damaged entries are dropped; damaged data gives none. */
export function parseSavedFeeds(text: string | null): SavedFeed[] {
  if (!text) return [];
  try {
    const stored = StoredSchema.safeParse(JSON.parse(text));
    if (!stored.success) return [];
    return stored.data.feeds.flatMap((raw) => {
      const feed = SavedFeedSchema.safeParse(raw);
      return feed.success ? [feed.data] : [];
    });
  } catch {
    return [];
  }
}

export function serializeSavedFeeds(feeds: readonly SavedFeed[]): string {
  return JSON.stringify({ version: 1, feeds });
}

/** An id unique on this device; feeds never leave it until accounts exist. */
export const newFeedId = () =>
  `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

/** A saved feed for the feed's current filter and order, or undefined for a blank name. */
export function makeSavedFeed(
  name: string,
  filter: Filter,
  order: FeedOrder,
  id = newFeedId(),
): SavedFeed | undefined {
  const sort = order.sort ?? 'newest';
  const { balance, axisBalance } = order;
  const parsed = SavedFeedSchema.safeParse({ id, name, filter, sort, balance, axisBalance });
  return parsed.success ? parsed.data : undefined;
}

/** `feeds` with `id` renamed; a blank name leaves the list as it was. */
export function renameSavedFeed(feeds: readonly SavedFeed[], id: string, name: string) {
  const parsed = SavedFeedNameSchema.safeParse(name);
  if (!parsed.success) return [...feeds];
  return feeds.map((feed) => (feed.id === id ? { ...feed, name: parsed.data } : feed));
}

/**
 * `feeds` with the balance target of `axis` in feed `id` set to `weights`, or cleared (the
 * axis then follows the feed's own target) when `weights` is undefined. Only balanced feeds
 * take per-axis targets; any other change, or invalid weights, leaves the list as it was.
 */
export function setSavedFeedAxisBalance(
  feeds: readonly SavedFeed[],
  id: string,
  axis: AxisId,
  weights: readonly number[] | undefined,
): SavedFeed[] {
  return feeds.map((feed) => {
    if (feed.id !== id || feed.sort !== 'balanced') return feed;
    const axisBalance = { ...feed.axisBalance };
    if (weights) axisBalance[axis] = [...weights];
    else delete axisBalance[axis];
    const next: SavedFeed = { ...feed };
    delete next.axisBalance;
    if (Object.keys(axisBalance).length > 0) next.axisBalance = axisBalance;
    const parsed = SavedFeedSchema.safeParse(next);
    return parsed.success ? parsed.data : feed;
  });
}

export const removeSavedFeed = (feeds: readonly SavedFeed[], id: string) =>
  feeds.filter((feed) => feed.id !== id);

/**
 * True for a feed saved under "all sources": it stores no `sourceIds`, so opening it
 * uses whatever the reader's source choice is at that point, not a fixed list.
 */
export const followsSourceChoice = (feed: SavedFeed) => !feed.filter.sourceIds;

/** The feed screen's route params for a saved feed: its filter and order, nothing else. */
export const savedFeedParams = (feed: SavedFeed): Record<string, string> => ({
  ...filterToParams(feed.filter),
  ...orderToParams(savedFeedOrder(feed)),
});
