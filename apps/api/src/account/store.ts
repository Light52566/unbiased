import type { Sql } from '../db.js';
import { lockSources, markOrphanSources } from '../plans/store.js';

/** Everything the service holds about one reader (GDPR art. 15 and 20, KVKK art. 11). */
export interface AccountExport {
  exportedAt: string;
  user: { id: string; name: string; email: string; emailVerified: boolean; createdAt: string };
  /** Linked sign-in methods. Tokens are left out: they are secrets, not the reader's data. */
  signInMethods: { providerId: string; createdAt: string }[];
  /** Signed-in devices, as Better Auth recorded them. */
  sessions: {
    createdAt: string;
    expiresAt: string;
    ipAddress: string | null;
    userAgent: string | null;
  }[];
  lists: {
    name: string;
    isDefault: boolean;
    shared: boolean;
    createdAt: string;
    items: {
      articleId: string;
      url: string | null;
      title: string | null;
      note: string | null;
      addedAt: string;
    }[];
  }[];
  settings: { kind: string; data: unknown; updatedAt: string }[];
  /** The paid plan on record, ended or not; null when there never was one. */
  plan: { plan: string; grantedBy: string; since: string; endsAt: string | null } | null;
  /** Words scored per month. */
  snippetUsage: { month: string; words: number }[];
  /** Sources the reader added. */
  ownSources: { name: string; url: string; addedAt: string }[];
  /** Feedback the reader sent while signed in. */
  feedback: {
    text: string;
    appVersion: string;
    platform: string;
    language: string;
    sentAt: string;
  }[];
}

/**
 * Personal data of signed-in readers: export and erase. Every method only touches the
 * reader named by `userId`.
 */
export interface AccountStore {
  /** The reader's data, or null when there is no such account. */
  export(userId: string): Promise<AccountExport | null>;
  /**
   * Erases the account and everything tied to it (sessions, sign-in methods, lists and their
   * items, settings, pending sign-in links) and adds a row to `account_erasures` holding only
   * the time. Returns false when there was no such account.
   */
  delete(userId: string): Promise<boolean>;
}

const iso = (d: Date | string) => new Date(d).toISOString();

export function createPgAccountStore(sql: Sql): AccountStore {
  return {
    async export(userId) {
      const [u] = await sql<
        { id: string; name: string; email: string; email_verified: boolean; created_at: Date }[]
      >`select id, name, email, email_verified, created_at from "user" where id = ${userId}`;
      if (!u) return null;
      const [accounts, sessions, lists, items, settings, [entitlement], usage, own, feedback] =
        await Promise.all([
          sql<{ provider_id: string; created_at: Date }[]>`
          select provider_id, created_at from account where user_id = ${userId}
          order by created_at`,
          sql<
            {
              created_at: Date;
              expires_at: Date;
              ip_address: string | null;
              user_agent: string | null;
            }[]
          >`
          select created_at, expires_at, ip_address, user_agent from session
          where user_id = ${userId} order by created_at`,
          sql<
            {
              id: string;
              name: string;
              is_default: boolean;
              share_token: string | null;
              created_at: Date;
            }[]
          >`
          select id, name, is_default, share_token, created_at from lists
          where user_id = ${userId} order by created_at`,
          sql<
            {
              list_id: string;
              article_id: string;
              url: string | null;
              title: string | null;
              note: string | null;
              added_at: Date;
            }[]
          >`
          select i.list_id, i.article_id, a.url, a.title, i.note, i.created_at as added_at
          from list_items i join lists l on l.id = i.list_id
          left join articles a on a.id = i.article_id
          where l.user_id = ${userId} order by i.created_at`,
          sql<{ kind: string; data: unknown; updated_at: Date }[]>`
          select kind, data, updated_at from user_settings where user_id = ${userId}
          order by kind`,
          sql<{ plan_id: string; granted_by: string; created_at: Date; ends_at: Date | null }[]>`
          select plan_id, granted_by, created_at, ends_at from entitlements
          where user_id = ${userId}`,
          sql<{ month: string; words: number }[]>`
          select to_char(month, 'YYYY-MM') as month, words from snippet_usage
          where user_id = ${userId} order by month`,
          sql<{ name: string; url: string; created_at: Date }[]>`
          select s.name, s.url, u.created_at from user_sources u
          join sources s on s.id = u.source_id
          where u.user_id = ${userId} order by u.created_at`,
          sql<
            {
              text: string;
              app_version: string;
              platform: string;
              language: string;
              created_at: Date;
            }[]
          >`
          select text, app_version, platform, language, created_at from feedback
          where user_id = ${userId} order by created_at`,
        ]);
      return {
        exportedAt: new Date().toISOString(),
        user: {
          id: u.id,
          name: u.name,
          email: u.email,
          emailVerified: u.email_verified,
          createdAt: iso(u.created_at),
        },
        signInMethods: accounts.map((a) => ({
          providerId: a.provider_id,
          createdAt: iso(a.created_at),
        })),
        sessions: sessions.map((s) => ({
          createdAt: iso(s.created_at),
          expiresAt: iso(s.expires_at),
          ipAddress: s.ip_address,
          userAgent: s.user_agent,
        })),
        lists: lists.map((l) => ({
          name: l.name,
          isDefault: l.is_default,
          shared: l.share_token !== null,
          createdAt: iso(l.created_at),
          items: items
            .filter((i) => i.list_id === l.id)
            .map((i) => ({
              articleId: i.article_id,
              url: i.url,
              title: i.title,
              note: i.note,
              addedAt: iso(i.added_at),
            })),
        })),
        settings: settings.map((s) => ({
          kind: s.kind,
          data: s.data,
          updatedAt: iso(s.updated_at),
        })),
        plan: entitlement
          ? {
              plan: entitlement.plan_id,
              grantedBy: entitlement.granted_by,
              since: iso(entitlement.created_at),
              endsAt: entitlement.ends_at && iso(entitlement.ends_at),
            }
          : null,
        snippetUsage: usage.map(({ month, words }) => ({ month, words })),
        ownSources: own.map((s) => ({ name: s.name, url: s.url, addedAt: iso(s.created_at) })),
        feedback: feedback.map((f) => ({
          text: f.text,
          appVersion: f.app_version,
          platform: f.platform,
          language: f.language,
          sentAt: iso(f.created_at),
        })),
      };
    },

    async delete(userId) {
      return sql.begin(async (tx) => {
        // The same order of locks as PlanStore.claimSource: the reader, then their sources.
        await tx`select 1 from "user" where id = ${userId} for update`;
        const own = await tx<{ source_id: string }[]>`
          select source_id from user_sources where user_id = ${userId}`;
        const ownIds = own.map((row) => row.source_id);
        await lockSources(tx, ownIds);
        const [u] = await tx<{ email: string }[]>`
          delete from "user" where id = ${userId} returning email`;
        if (!u) return false;
        await markOrphanSources(tx, ownIds);
        // Sessions, sign-in methods, lists (with their items), settings and feedback go with the user
        // (on delete cascade). Pending sign-in links name the email, not the user id: as the
        // identifier, or inside the JSON value (magic links).
        await tx`delete from verification
          where identifier = ${u.email}
             or position(lower(${`"email":"${u.email}"`}) in lower(value)) > 0`;
        // Record that an erasure happened, and when, but nothing that names the reader.
        await tx`insert into account_erasures default values`;
        return true;
      });
    },
  };
}
