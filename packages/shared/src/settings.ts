import { z } from 'zod';

import { CountryCodeSchema, TimestampSchema } from './common.ts';
import { SAVED_FEED_NAME_MAX, SavedFeedSchema } from './savedFeed.ts';
import { SourceSchema } from './source.ts';

/*
 * A signed-in reader's settings, synced across devices (`/me/settings`). Each kind is the
 * same document the app keeps on the device before sign-in, version field included, so the
 * app can upload what it has as is and keep one parser for both.
 */

/** Most saved source lists, saved feeds, added sources and hidden axes one reader may keep. */
export const SETTINGS_LISTS_MAX = 50;
export const SETTINGS_FEEDS_MAX = 100;
export const SETTINGS_CUSTOM_SOURCES_MAX = 200;
/** Most sources one source list may switch on or off. */
export const SETTINGS_SOURCE_IDS_MAX = 2000;

const LocalIdSchema = z.string().min(1).max(64);

/** One saved source list: changes to the region's predefined sources. */
export const SourceListSettingSchema = z.strictObject({
  id: LocalIdSchema,
  /** Absent for the first list, which the app shows under a default name. */
  name: z.string().trim().min(1).max(SAVED_FEED_NAME_MAX).optional(),
  off: z.array(z.uuid()).max(SETTINGS_SOURCE_IDS_MAX),
  on: z.array(z.uuid()).max(SETTINGS_SOURCE_IDS_MAX),
});

/** The reader's source choice and region (the app's `unbiased.sources` file, format 2). */
export const SourceSettingsSchema = z.strictObject({
  version: z.literal(2),
  /** Id of the list in use. */
  active: LocalIdSchema,
  lists: z.array(SourceListSettingSchema).max(SETTINGS_LISTS_MAX),
  /** Sources the reader added by URL. */
  custom: z.array(SourceSchema).max(SETTINGS_CUSTOM_SOURCES_MAX),
  /** The region the reader confirmed; absent until they do. */
  region: CountryCodeSchema.optional(),
});
export type SourceSettings = z.infer<typeof SourceSettingsSchema>;

/**
 * The axes the reader switched off (the app's `unbiased.axes` file). Ids are kept as text,
 * not checked against today's axes, so an older app never drops a newer axis.
 */
export const AxisSettingsSchema = z.strictObject({
  version: z.literal(1),
  hidden: z.array(LocalIdSchema).max(SETTINGS_LISTS_MAX),
  /** How feed cards show bias: a meter per axis, or one line of tags. Absent means meters. */
  display: z.enum(['meters', 'tags']).optional(),
});
export type AxisSettings = z.infer<typeof AxisSettingsSchema>;

/** The reader's saved feeds (the app's `unbiased.saved-feeds` file). */
export const SavedFeedSettingsSchema = z.strictObject({
  version: z.literal(1),
  feeds: z.array(SavedFeedSchema).max(SETTINGS_FEEDS_MAX),
});
export type SavedFeedSettings = z.infer<typeof SavedFeedSettingsSchema>;

export const SETTINGS_KINDS = ['sources', 'axes', 'savedFeeds'] as const;
export type SettingsKind = (typeof SETTINGS_KINDS)[number];

const entry = <T extends z.ZodType>(data: T) =>
  z.object({ data, updatedAt: TimestampSchema }).nullable();

/** `GET /me/settings`: every kind, null where the reader has saved nothing yet. */
export const UserSettingsSchema = z.object({
  sources: entry(SourceSettingsSchema),
  axes: entry(AxisSettingsSchema),
  savedFeeds: entry(SavedFeedSettingsSchema),
});
export type UserSettings = z.infer<typeof UserSettingsSchema>;

/**
 * Body of `PATCH /me/settings` (replaces each kind given) and `POST /me/settings/import`
 * (writes each kind given only if the account has none yet). Kinds left out are untouched.
 */
export const UserSettingsInputSchema = z.strictObject({
  sources: SourceSettingsSchema.optional(),
  axes: AxisSettingsSchema.optional(),
  savedFeeds: SavedFeedSettingsSchema.optional(),
});
export type UserSettingsInput = z.infer<typeof UserSettingsInputSchema>;

/**
 * Optional precondition on `PATCH /me/settings`: for each kind named, the `updatedAt` the
 * device last read, or null when it read none saved. If any kind named has changed since,
 * nothing is written and the API answers 409 with the settings as they are now.
 */
export const SettingsPreconditionSchema = z.strictObject({
  sources: TimestampSchema.nullable().optional(),
  axes: TimestampSchema.nullable().optional(),
  savedFeeds: TimestampSchema.nullable().optional(),
});
export type SettingsPrecondition = z.infer<typeof SettingsPreconditionSchema>;

/**
 * Body of `PATCH /me/settings`: the kinds to replace, and optionally `ifUpdatedAt` to
 * refuse the write when another device changed them first. Without it the write always
 * goes through.
 */
export const UserSettingsPatchSchema = UserSettingsInputSchema.extend({
  ifUpdatedAt: SettingsPreconditionSchema.optional(),
});
export type UserSettingsPatch = z.infer<typeof UserSettingsPatchSchema>;
