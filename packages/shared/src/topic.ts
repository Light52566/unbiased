import { z } from 'zod';

import { LocalizedTextSchema } from './common.ts';

/**
 * A topic id: a language-neutral, lower-case ASCII slug such as `economy` or
 * `climate-energy`. Readers see the topic's localized `name`, never the id, so an article
 * in any language links to the same id. See docs/decisions/0002-topics.md.
 */
export const TopicIdSchema = z
  .string()
  .max(64)
  .regex(
    /^[a-z0-9]+(-[a-z0-9]+)*$/,
    'Expected a topic id: lower-case ASCII words joined by "-", e.g. "economy"',
  );
export type TopicId = z.infer<typeof TopicIdSchema>;

/** A topic with its name in each UI locale (English required). */
export const TopicSchema = z.object({
  id: TopicIdSchema,
  name: LocalizedTextSchema,
});
export type Topic = z.infer<typeof TopicSchema>;

/**
 * The categories readers filter the feed by, in display order. Seeded into `topics`; the
 * worker assigns them from the section names in data/topics/categories.yaml (same ids).
 */
export const CATEGORIES: readonly Topic[] = [
  { id: 'politics', name: { en: 'Politics', tr: 'Siyaset' } },
  { id: 'world', name: { en: 'World', tr: 'Dünya' } },
  { id: 'economy', name: { en: 'Economy', tr: 'Ekonomi' } },
  { id: 'science-tech', name: { en: 'Science & Tech', tr: 'Bilim ve Teknoloji' } },
  { id: 'health', name: { en: 'Health', tr: 'Sağlık' } },
  { id: 'environment', name: { en: 'Environment', tr: 'Çevre' } },
  { id: 'sports', name: { en: 'Sports', tr: 'Spor' } },
  { id: 'arts-culture', name: { en: 'Arts & Culture', tr: 'Kültür ve Sanat' } },
  { id: 'crime-justice', name: { en: 'Crime & Justice', tr: 'Suç ve Adalet' } },
  { id: 'society', name: { en: 'Society', tr: 'Toplum' } },
];
