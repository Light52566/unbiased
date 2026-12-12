import { randomBytes } from 'node:crypto';

import {
  DEFAULT_LIST_NAME,
  type List,
  type ListDetail,
  type ListItem,
  type SharedList,
} from '@unbiased/shared';
import type { Sql } from '../db.js';

/**
 * Storage for readers' lists. Every method takes the reader's id and only ever touches that
 * reader's lists: someone else's list reads as missing (undefined / false), never as forbidden,
 * so ids of other readers' lists leak nothing.
 */
export interface ListStore {
  /** Makes the reader's default "Saved" list unless they have one. Safe to call repeatedly. */
  ensureDefault(userId: string): Promise<void>;
  /** The reader's lists, the default first, then oldest first. */
  list(userId: string): Promise<List[]>;
  get(userId: string, listId: string): Promise<ListDetail | undefined>;
  create(userId: string, name: string): Promise<List>;
  rename(userId: string, listId: string, name: string): Promise<List | undefined>;
  /** `default` when the list is the reader's default list, which stays. */
  remove(userId: string, listId: string): Promise<'deleted' | 'not_found' | 'default'>;
  /** Saves the article to the list, or updates its note. `note: undefined` keeps the note. */
  putItem(
    userId: string,
    listId: string,
    articleId: string,
    note: string | null | undefined,
  ): Promise<'created' | 'updated' | 'no_list' | 'no_article'>;
  removeItem(userId: string, listId: string, articleId: string): Promise<boolean>;
  /**
   * The token of the list's public link: the current one, or a new one when the list is not
   * shared. Undefined when the reader has no such list.
   */
  share(userId: string, listId: string): Promise<string | undefined>;
  /** Revokes the list's link. False when the reader has no such list. */
  unshare(userId: string, listId: string): Promise<boolean>;
  /** The list a link token names, for anyone; undefined for revoked or unknown tokens. */
  getShared(token: string): Promise<SharedList | undefined>;
}

/** A new share token: 192 random bits, base64url (SHARE_TOKEN_LENGTH characters). */
export const newShareToken = () => randomBytes(24).toString('base64url');

interface ListRow {
  id: string;
  name: string;
  is_default: boolean;
  item_count: number;
  created_at: Date;
  updated_at: Date;
  version: number;
}

interface ItemRow {
  article_id: string;
  url: string;
  title: string;
  language: string;
  country: string;
  published_at: Date;
  source_id: string;
  source_name: string;
  note: string | null;
  added_at: Date;
}

const toList = (r: ListRow): List => ({
  id: r.id,
  name: r.name,
  isDefault: r.is_default,
  itemCount: r.item_count,
  createdAt: r.created_at.toISOString(),
  updatedAt: r.updated_at.toISOString(),
  version: r.version,
});

const toItem = (r: ItemRow): ListItem => ({
  article: {
    id: r.article_id,
    url: r.url,
    title: r.title,
    language: r.language,
    country: r.country,
    publishedAt: r.published_at.toISOString(),
    source: { id: r.source_id, name: r.source_name },
  },
  note: r.note,
  addedAt: r.added_at.toISOString(),
});

/** ListStore backed by the `lists` and `list_items` tables (packages/db/src/schema.ts). */
export function createPgListStore(sql: Sql): ListStore {
  const listRows = (userId: string, listId: string | null) => sql<ListRow[]>`
    select l.id, l.name, l.is_default, l.created_at, l.updated_at, l.version,
      (select count(*)::int from list_items i where i.list_id = l.id) as item_count
    from lists l
    where l.user_id = ${userId} and (${listId}::uuid is null or l.id = ${listId}::uuid)
    order by l.is_default desc, l.created_at, l.id`;

  const itemRows = (listId: string) => sql<ItemRow[]>`
    select a.id as article_id, a.url, a.title, a.language, a.country, a.published_at,
      s.id as source_id, s.name as source_name, i.note, i.created_at as added_at
    from list_items i
    join articles a on a.id = i.article_id
    join sources s on s.id = a.source_id
    where i.list_id = ${listId}
    order by i.created_at desc, a.id`;

  return {
    async ensureDefault(userId) {
      await sql`
        insert into lists (user_id, name, is_default)
        values (${userId}, ${DEFAULT_LIST_NAME}, true)
        on conflict (user_id) where is_default do nothing`;
    },

    async list(userId) {
      return (await listRows(userId, null)).map(toList);
    },

    async get(userId, listId) {
      const [row] = await listRows(userId, listId);
      if (!row) return undefined;
      const items = await itemRows(listId);
      return { ...toList(row), items: items.map(toItem) };
    },

    async create(userId, name) {
      const [row] = await sql<ListRow[]>`
        insert into lists (user_id, name) values (${userId}, ${name})
        returning id, name, is_default, created_at, updated_at, version, 0 as item_count`;
      return toList(row!);
    },

    async rename(userId, listId, name) {
      const [row] = await sql<{ id: string }[]>`
        update lists set name = ${name}, updated_at = now(), version = version + 1
        where id = ${listId} and user_id = ${userId}
        returning id`;
      if (!row) return undefined;
      const [list] = await listRows(userId, listId);
      return list && toList(list);
    },

    async remove(userId, listId) {
      const [row] = await sql<{ is_default: boolean; deleted: boolean }[]>`
        with target as (select id, is_default from lists where id = ${listId} and user_id = ${userId}),
        gone as (delete from lists where id in (select id from target where not is_default) returning id)
        select t.is_default, exists (select 1 from gone) as deleted from target t`;
      if (!row) return 'not_found';
      return row.deleted ? 'deleted' : 'default';
    },

    async putItem(userId, listId, articleId, note) {
      return sql.begin(async (tx) => {
        // Locks the reader's list so a concurrent delete cannot slip between check and write.
        const [list] = await tx`
          select 1 from lists where id = ${listId} and user_id = ${userId} for update`;
        if (!list) return 'no_list' as const;
        const [article] = await tx`select 1 from articles where id = ${articleId}`;
        if (!article) return 'no_article' as const;
        const [row] = await tx<{ inserted: boolean }[]>`
          insert into list_items (list_id, article_id, note)
          values (${listId}, ${articleId}, ${note ?? null})
          on conflict (list_id, article_id) do update
            set note = case when ${note === undefined}::boolean then list_items.note else excluded.note end
          returning (xmax = 0) as inserted`;
        await tx`update lists set updated_at = now(), version = version + 1 where id = ${listId}`;
        return row!.inserted ? ('created' as const) : ('updated' as const);
      });
    },

    async removeItem(userId, listId, articleId) {
      const rows = await sql`
        delete from list_items i using lists l
        where i.list_id = l.id and l.id = ${listId} and l.user_id = ${userId}
          and i.article_id = ${articleId}
        returning i.article_id`;
      if (rows.length === 0) return false;
      await sql`update lists set updated_at = now(), version = version + 1 where id = ${listId}`;
      return true;
    },

    async share(userId, listId) {
      // Keeps the current token, so sharing twice gives the same link.
      const [row] = await sql<{ share_token: string }[]>`
        update lists set share_token = coalesce(share_token, ${newShareToken()})
        where id = ${listId} and user_id = ${userId}
        returning share_token`;
      return row?.share_token;
    },

    async unshare(userId, listId) {
      const rows = await sql`
        update lists set share_token = null
        where id = ${listId} and user_id = ${userId}
        returning id`;
      return rows.length > 0;
    },

    async getShared(token) {
      const [row] = await sql<
        { id: string; name: string; is_default: boolean; updated_at: Date }[]
      >`
        select id, name, is_default, updated_at from lists where share_token = ${token}`;
      if (!row) return undefined;
      const items = await itemRows(row.id);
      return {
        name: row.name,
        isDefault: row.is_default,
        updatedAt: row.updated_at.toISOString(),
        // The owner's notes stay private.
        items: items.map((r) => {
          const { article, addedAt } = toItem(r);
          return { article, addedAt };
        }),
      };
    },
  };
}
