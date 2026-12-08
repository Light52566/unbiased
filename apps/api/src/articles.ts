import { z } from '@hono/zod-openapi';
import {
  ArticleDetailSchema as SharedArticleDetailSchema,
  type ArticleDetail,
} from '@unbiased/shared';

import type { Sql } from './db.js';

/** Reads one article with its source; undefined when no article has this id. */
export type GetArticle = (id: string) => Promise<ArticleDetail | undefined>;

export const ArticleParamsSchema = z.object({
  id: z.uuid().openapi({
    param: { name: 'id', in: 'path' },
    example: '7f8e9d0c-1b2a-4c3d-8e4f-5a6b7c8d9e0f',
  }),
});

export const ArticleDetailSchema = SharedArticleDetailSchema.openapi('ArticleDetail');

interface ArticleRow {
  id: string;
  source_id: string;
  url: string;
  title: string;
  summary: string | null;
  language: string;
  country: string;
  published_at: Date;
  source_name: string;
  source_url: string;
}

/** Article lookup backed by Postgres. */
export function makeGetArticle(sql: Sql): GetArticle {
  return async (id) => {
    const [row] = await sql<ArticleRow[]>`
      select a.id, a.source_id, a.url, a.title, a.summary, a.language, a.country, a.published_at,
        s.name as source_name, s.url as source_url
      from articles a
      join sources s on s.id = a.source_id
      where a.id = ${id}::uuid
    `;
    if (!row) return undefined;
    return {
      id: row.id,
      sourceId: row.source_id,
      url: row.url,
      title: row.title,
      summary: row.summary,
      language: row.language,
      country: row.country,
      publishedAt: row.published_at.toISOString(),
      source: { id: row.source_id, name: row.source_name, url: row.source_url },
    };
  };
}
