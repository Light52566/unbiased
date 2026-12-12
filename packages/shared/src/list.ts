import { z } from 'zod';

import { ArticleSchema } from './article.ts';
import { TimestampSchema } from './common.ts';
import { SourceSchema } from './source.ts';

/** Longest list name, after trimming (matches lists_name_check in @unbiased/db). */
export const LIST_NAME_MAX = 100;
/** Longest note on a list item (matches list_items_note_check in @unbiased/db). */
export const LIST_NOTE_MAX = 1000;
/** Name the default list gets on sign-up; the app shows a localized name instead. */
export const DEFAULT_LIST_NAME = 'Saved';

/** A list's name: trimmed, never blank. */
export const ListNameSchema = z.string().trim().min(1).max(LIST_NAME_MAX);

/** A reader's list of saved articles. Lists are private to their owner. */
export const ListSchema = z.object({
  id: z.uuid(),
  name: z.string().min(1),
  /** The reader's "Saved" list, made on sign-up. It cannot be deleted. */
  isDefault: z.boolean(),
  itemCount: z.number().int().nonnegative(),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
  /**
   * Goes up by one on every write to the list or its items. Unlike `updatedAt` (whole
   * milliseconds), two writes always give different values: compare this to tell whether a
   * list changed.
   */
  version: z.number().int().positive(),
});
export type List = z.infer<typeof ListSchema>;

/** An article saved to a list. */
export const ListItemSchema = z.object({
  article: ArticleSchema.pick({
    id: true,
    url: true,
    title: true,
    language: true,
    country: true,
    publishedAt: true,
  }).extend({ source: SourceSchema.pick({ id: true, name: true }) }),
  note: z.string().nullable(),
  addedAt: TimestampSchema,
});
export type ListItem = z.infer<typeof ListItemSchema>;

/** One list with its items, most recently added first (`GET /lists/{id}`). */
export const ListDetailSchema = ListSchema.extend({ items: z.array(ListItemSchema) });
export type ListDetail = z.infer<typeof ListDetailSchema>;

/** Body of `POST /lists` and `PATCH /lists/{id}`. */
export const ListInputSchema = z.strictObject({ name: ListNameSchema });
export type ListInput = z.infer<typeof ListInputSchema>;

/** Body of `PUT /lists/{id}/items/{articleId}`: an optional note (null clears it). */
export const ListItemInputSchema = z.strictObject({
  note: z.string().trim().max(LIST_NOTE_MAX).nullable().optional(),
});
export type ListItemInput = z.infer<typeof ListItemInputSchema>;

/** Length of a share token: 32 base64url characters, 192 random bits. */
export const SHARE_TOKEN_LENGTH = 32;
/** The secret in a list's public link (`/shared/<token>`). */
export const ShareTokenSchema = z
  .string()
  .length(SHARE_TOKEN_LENGTH)
  .regex(/^[A-Za-z0-9_-]+$/);

/** Answer of `PUT /lists/{id}/share`: the token of the list's public read-only link. */
export const ListShareSchema = z.object({ token: ShareTokenSchema });
export type ListShare = z.infer<typeof ListShareSchema>;

/**
 * A shared list as anyone with its link sees it (`GET /shared/lists/{token}`): the name and
 * the articles, without the owner, ids or the owner's private notes.
 */
export const SharedListSchema = z.object({
  name: z.string().min(1),
  /** The owner's default list; the page shows it under its localized name. */
  isDefault: z.boolean(),
  updatedAt: TimestampSchema,
  items: z.array(ListItemSchema.pick({ article: true, addedAt: true })),
});
export type SharedList = z.infer<typeof SharedListSchema>;
