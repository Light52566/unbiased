import { z } from 'zod';

import { CountryCodeSchema, LanguageTagSchema, TimestampSchema } from './common.ts';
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
});
export type Article = z.infer<typeof ArticleSchema>;

/** One article as `GET /articles/{id}` returns it: the article plus its source's name. */
export const ArticleDetailSchema = ArticleSchema.extend({
  source: SourceSchema.pick({ id: true, name: true, url: true }),
});
export type ArticleDetail = z.infer<typeof ArticleDetailSchema>;

/** TanStack Query key for one article. */
export const articleQueryKey = (id: string) => ['article', id] as const;
