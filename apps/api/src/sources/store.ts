import type { Source } from '@unbiased/shared';
import type { Sql } from '../db.js';
import { outletCondition, type OutletAccess } from '../plans/outlets.js';

export interface SourceQuery {
  country?: string;
  language?: string;
  /**
   * What the reader may see: other curated outlets are marked `locked`, and sources that other
   * readers added are left out.
   */
  outlets?: OutletAccess;
}

export interface NewUserSource {
  name: string;
  url: string;
  feedUrl: string;
  country: string;
  language: string;
}

export interface SourceStore {
  list(query: SourceQuery): Promise<Source[]>;
  /** Source whose site URL or feed URL matches, if any. */
  findByUrl(url: string, feedUrl: string): Promise<Source | undefined>;
  /** Insert a user-added (non-curated) source. Returns `created: false` if the site or feed URL already exists. */
  addUserSource(source: NewUserSource): Promise<{ source: Source; created: boolean }>;
}

interface SourceRow {
  id: string;
  name: string;
  url: string;
  country: string;
  language: string;
  ownership: string | null;
  is_curated: boolean;
}

const toSource = (r: SourceRow): Source => ({
  id: r.id,
  name: r.name,
  url: r.url,
  country: r.country,
  language: r.language,
  ownership: r.ownership,
  isCurated: r.is_curated,
});

/** SourceStore backed by the `sources` table (see packages/db/src/schema.ts). */
export function createPgSourceStore(sql: Sql): SourceStore {
  return {
    async list({ country, language, outlets }) {
      const rows = await sql<(SourceRow & { allowed: boolean })[]>`
        select id, name, url, country, language, ownership, is_curated,
          ${outletCondition(sql, outlets)} as allowed
        from sources s
        where (${country ?? null}::text is null or country = ${country ?? null})
          and (${language ?? null}::text is null or language = ${language ?? null})
          and (is_curated or ${outletCondition(sql, outlets)}
            or id = any(${outlets?.overLimitIds ?? []}::uuid[]))
        order by is_curated desc, name asc`;
      return rows.map((r) => ({ ...toSource(r), locked: !r.allowed }));
    },

    async findByUrl(url, feedUrl) {
      const [row] = await sql<SourceRow[]>`
        select id, name, url, country, language, ownership, is_curated
        from sources
        where url = ${url} or feed_url = ${feedUrl}
        order by is_curated desc
        limit 1`;
      return row ? toSource(row) : undefined;
    },

    async addUserSource(s) {
      // No conflict target: a clash on either sources_url_key or sources_feed_url_key
      // (e.g. a concurrent POST for the same feed under another site URL) is skipped.
      const [row] = await sql<SourceRow[]>`
        insert into sources (name, url, feed_url, country, language, is_curated)
        values (${s.name}, ${s.url}, ${s.feedUrl}, ${s.country}, ${s.language}, false)
        on conflict do nothing
        returning id, name, url, country, language, ownership, is_curated`;
      if (row) return { source: toSource(row), created: true };
      const existing = await this.findByUrl(s.url, s.feedUrl);
      if (!existing) throw new Error('source conflicted on url or feed_url but was not found');
      return { source: existing, created: false };
    },
  };
}
