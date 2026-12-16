import { randomUUID } from 'node:crypto';

import { DEFAULT_LIST_NAME, NO_AUTH_METHODS, type List, type ListDetail } from '@unbiased/shared';

import { type AuthService, type AuthUser } from '../src/auth.js';
import { newShareToken, type ListStore } from '../src/lists/store.js';

/**
 * Auth whose session is the reader named by `Authorization: Bearer <id>`, signed in
 * `signedInAgoMs` before each request (default: just now).
 */
export function bearerAuth(signedInAgoMs = 0): AuthService {
  return {
    methods: NO_AUTH_METHODS,
    handler: async () => new Response(null, { status: 404 }),
    getSession: async (headers) => {
      const id = headers.get('authorization')?.replace(/^Bearer /, '');
      if (!id) return null;
      const user: AuthUser = { id, email: `${id}@example.org`, name: id, emailVerified: true };
      return {
        user,
        session: {
          id: `s-${id}`,
          userId: id,
          expiresAt: new Date(Date.now() + 1e6),
          createdAt: new Date(Date.now() - signedInAgoMs),
        },
      };
    },
  };
}

/** Request headers for the reader `userId` (see bearerAuth), with a JSON body type. */
export const as = (userId: string) => ({
  authorization: `Bearer ${userId}`,
  'content-type': 'application/json',
});

interface MemList {
  id: string;
  userId: string;
  name: string;
  isDefault: boolean;
  createdAt: string;
  version: number;
  shareToken?: string;
  items: Map<string, { note: string | null; addedAt: string }>;
}

/** In-memory ListStore with the same ownership rules as the Postgres one. */
export function memoryListStore(articleIds: readonly string[]): ListStore {
  const lists: MemList[] = [];
  const now = () => new Date().toISOString();
  const own = (userId: string, id: string) => lists.find((l) => l.id === id && l.userId === userId);
  const out = (l: MemList): List => ({
    id: l.id,
    name: l.name,
    isDefault: l.isDefault,
    itemCount: l.items.size,
    createdAt: l.createdAt,
    updatedAt: l.createdAt,
    version: l.version,
  });
  const detail = (l: MemList): ListDetail => ({
    ...out(l),
    items: [...l.items].map(([id, item]) => ({
      article: {
        id,
        url: `https://example.org/${id}`,
        title: 'Başlık',
        language: 'tr',
        country: 'TR',
        publishedAt: item.addedAt,
        source: { id, name: 'Kaynak' },
      },
      note: item.note,
      addedAt: item.addedAt,
    })),
  });
  const add = (userId: string, name: string, isDefault: boolean) => {
    const list = {
      id: randomUUID(),
      userId,
      name,
      isDefault,
      createdAt: now(),
      version: 1,
      items: new Map(),
    };
    lists.push(list);
    return list;
  };

  return {
    async ensureDefault(userId) {
      if (!lists.some((l) => l.userId === userId && l.isDefault)) {
        add(userId, DEFAULT_LIST_NAME, true);
      }
    },
    async list(userId) {
      return lists
        .filter((l) => l.userId === userId)
        .sort((a, b) => Number(b.isDefault) - Number(a.isDefault))
        .map(out);
    },
    async get(userId, id) {
      const l = own(userId, id);
      return l && detail(l);
    },
    async create(userId, name) {
      return out(add(userId, name, false));
    },
    async rename(userId, id, name) {
      const l = own(userId, id);
      if (!l) return undefined;
      l.name = name;
      l.version += 1;
      return out(l);
    },
    async remove(userId, id) {
      const l = own(userId, id);
      if (!l) return 'not_found';
      if (l.isDefault) return 'default';
      lists.splice(lists.indexOf(l), 1);
      return 'deleted';
    },
    async putItem(userId, id, articleId, note) {
      const l = own(userId, id);
      if (!l) return 'no_list';
      if (!articleIds.includes(articleId)) return 'no_article';
      const existing = l.items.get(articleId);
      l.items.set(articleId, {
        note: note === undefined ? (existing?.note ?? null) : note,
        addedAt: existing?.addedAt ?? now(),
      });
      l.version += 1;
      return existing ? 'updated' : 'created';
    },
    async removeItem(userId, id, articleId) {
      const l = own(userId, id);
      if (!l?.items.delete(articleId)) return false;
      l.version += 1;
      return true;
    },
    async share(userId, id) {
      const l = own(userId, id);
      if (!l) return undefined;
      l.shareToken ??= newShareToken();
      return l.shareToken;
    },
    async unshare(userId, id) {
      const l = own(userId, id);
      if (!l) return false;
      delete l.shareToken;
      return true;
    },
    async getShared(token) {
      const l = lists.find((x) => x.shareToken === token);
      if (!l) return undefined;
      const { name, isDefault, updatedAt, items } = detail(l);
      return { name, isDefault, updatedAt, items: items.map(({ note: _, ...item }) => item) };
    },
  };
}
