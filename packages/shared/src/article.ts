import { z } from 'zod';

import type { FeedFilter } from './feed.ts';
import { CountryCodeSchema, LanguageTagSchema, TimestampSchema } from './common.ts';
import { ArticleAxisScoreSchema } from './score.ts';
import { SourceSchema } from './source.ts';

export const ArticleSchema = z.object({
  id: z.uuid(),
  sourceId: z.uuid(),
  url: z.url(),
  title: z.string().min(1),
  summary: z.string().nullable(),
  /** Language the article is written in (may differ from its source's main language). */
  language: LanguageTagSchema,
  /** Country the article is published for. */
  country: CountryCodeSchema,
  publishedAt: TimestampSchema,
  /**
   * Set (e.g. `sports`) when stories on this topic are kept but never scored, so the app says
   * so instead of "not scored yet" (#846). Null or absent: scored as usual.
   */
  unscoredTopic: z.string().min(1).nullable().optional(),
});
export type Article = z.infer<typeof ArticleSchema>;

/** One article as `GET /articles/{id}` returns it: the article, its source and its scores. */
export const ArticleDetailSchema = ArticleSchema.extend({
  source: SourceSchema.pick({ id: true, name: true, url: true }),
  /** One entry per axis, in the order of AXIS_IDS (the API always sends every axis). */
  scores: z.array(ArticleAxisScoreSchema),
});
export type ArticleDetail = z.infer<typeof ArticleDetailSchema>;

/**
 * TanStack Query key for one article. With a feed filter the API also returns the
 * "vs. your feed" figures, so the filter is part of the key.
 */
export const articleQueryKey = (id: string, filter?: FeedFilter) =>
  filter ? (['article', id, filter] as const) : (['article', id] as const);
