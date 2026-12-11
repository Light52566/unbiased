// The app's local prefs as the documents `/me/settings` stores, and back. The synced
// documents are the device files' own formats, so each direction reuses the file's
// serializer and parser.
import {
  AxisSettingsSchema,
  SavedFeedSettingsSchema,
  SourceSettingsSchema,
  type AxisSettings,
  type SavedFeed,
  type SavedFeedSettings,
  type SourceSettings,
} from '@unbiased/shared';
import type { z } from 'zod';

import { parseAxisPrefs, serializeAxisPrefs, type AxisPrefs } from '@/axes/prefs';
import { parseSavedFeeds, serializeSavedFeeds } from '@/savedFeeds/feeds';
import { parsePrefs, serializePrefs, type SourcePrefs } from '@/sources/prefs';

/** The text as the schema's document, or undefined when it does not fit (e.g. over a limit). */
function toDocument<T>(schema: z.ZodType<T>, text: string): T | undefined {
  const parsed = schema.safeParse(JSON.parse(text));
  return parsed.success ? parsed.data : undefined;
}

/**
 * The source choice to sync. Undefined while it is still a v1 allow list: that is converted
 * (`fromLegacy`) once the sources load, and only the converted form is uploaded.
 */
export function sourceDocument(prefs: SourcePrefs): SourceSettings | undefined {
  if (prefs.legacySelectedIds) return undefined;
  return toDocument(SourceSettingsSchema, serializePrefs(prefs));
}

export function axisDocument(prefs: AxisPrefs): AxisSettings | undefined {
  return toDocument(AxisSettingsSchema, serializeAxisPrefs(prefs));
}

export function savedFeedsDocument(feeds: readonly SavedFeed[]): SavedFeedSettings | undefined {
  return toDocument(SavedFeedSettingsSchema, serializeSavedFeeds(feeds));
}

export const sourcePrefsFrom = (doc: SourceSettings) => parsePrefs(JSON.stringify(doc));
export const axisPrefsFrom = (doc: AxisSettings) => parseAxisPrefs(JSON.stringify(doc));
export const savedFeedsFrom = (doc: SavedFeedSettings) => parseSavedFeeds(JSON.stringify(doc));
