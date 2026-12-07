import { z } from 'zod';

import { CountryCodeSchema, LanguageTagSchema, TimestampSchema } from './common.ts';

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
