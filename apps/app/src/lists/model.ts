import { LIST_NOTE_MAX, ListNameSchema, type Article, type Source } from '@unbiased/shared';
import { z } from 'zod';

import { randomId } from '@/api/clientId';

/** What a saved item shows offline: enough of the article to list and open it. */
export const SavedArticleSchema = z.object({
  id: z.string(),
  url: z.string(),
  title: z.string(),
  language: z.string(),
  country: z.string(),
  publishedAt: z.string(),
  sourceName: z.string(),
});
export type SavedArticle = z.infer<typeof SavedArticleSchema>;

const ItemSchema = z.object({
  article: SavedArticleSchema,
  note: z.string().nullable(),
  addedAt: z.string(),
});
export type LocalItem = z.infer<typeof ItemSchema>;

const LocalListSchema = z.object({
  /** Local id; `DEFAULT_LIST_ID` for the reader's Saved list. */
  id: z.string(),
  /** The API's id, once the list exists there. */
  serverId: z.uuid().optional(),
  /** Null for the default list until it is renamed: the app shows a localized name. */
  name: z.string().nullable(),
  items: z.array(ItemSchema),
});
export type LocalList = z.infer<typeof LocalListSchema>;

/** A change still to be sent to the API, in the order it was made. */
const OpSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('createList'), listId: z.string(), name: z.string() }),
  z.object({ kind: z.literal('renameList'), listId: z.string(), name: z.string() }),
  z.object({
    kind: z.literal('putItem'),
    listId: z.string(),
    articleId: z.string(),
    note: z.string().nullable(),
  }),
  z.object({ kind: z.literal('removeItem'), listId: z.string(), articleId: z.string() }),
]);
export type Op = z.infer<typeof OpSchema>;

const StateSchema = z.object({
  version: z.literal(1),
  lists: z.array(LocalListSchema),
  outbox: z.array(OpSchema),
});
export type ListsState = z.infer<typeof StateSchema>;

export const DEFAULT_LIST_ID = 'default';
export const emptyLists = (): ListsState => ({
  version: 1,
  lists: [{ id: DEFAULT_LIST_ID, name: null, items: [] }],
  outbox: [],
});

/** Stored text back into lists; damaged or missing data gives just an empty Saved list. */
export function parseLists(text: string | null): ListsState {
  if (!text) return emptyLists();
  try {
    const parsed = StateSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : emptyLists();
  } catch {
    return emptyLists();
  }
}

/** The fields a saved item keeps, from a feed item or a story. */
export const toSavedArticle = (
  a: Pick<Article, 'id' | 'url' | 'title' | 'language' | 'country' | 'publishedAt'> & {
    source: Pick<Source, 'name'>;
  },
): SavedArticle => ({
  id: a.id,
  url: a.url,
  title: a.title,
  language: a.language,
  country: a.country,
  publishedAt: a.publishedAt,
  sourceName: a.source.name,
});

export const isSaved = (list: LocalList | undefined, articleId: string) =>
  !!list?.items.some((item) => item.article.id === articleId);

const mapList = (state: ListsState, listId: string, change: (list: LocalList) => LocalList) => ({
  ...state,
  lists: state.lists.map((list) => (list.id === listId ? change(list) : list)),
});

/** Queue `op`, dropping earlier queued changes it makes pointless. */
export function enqueue(outbox: readonly Op[], op: Op): Op[] {
  if (op.kind === 'renameList') {
    // A list not yet created takes the new name at creation.
    const create = outbox.find((o) => o.kind === 'createList' && o.listId === op.listId);
    if (create) return outbox.map((o) => (o === create ? { ...create, name: op.name } : o));
    return [...outbox.filter((o) => !(o.kind === 'renameList' && o.listId === op.listId)), op];
  }
  if (op.kind === 'putItem' || op.kind === 'removeItem') {
    const same = (o: Op) =>
      (o.kind === 'putItem' || o.kind === 'removeItem') &&
      o.listId === op.listId &&
      o.articleId === op.articleId;
    return [...outbox.filter((o) => !same(o)), op];
  }
  return [...outbox, op];
}

/** Add a list; a blank name changes nothing. */
export function createList(state: ListsState, name: string, id = randomId()): ListsState {
  const parsed = ListNameSchema.safeParse(name);
  if (!parsed.success) return state;
  return {
    ...state,
    lists: [...state.lists, { id, name: parsed.data, items: [] }],
    outbox: enqueue(state.outbox, { kind: 'createList', listId: id, name: parsed.data }),
  };
}

/** Rename a list; a blank name changes nothing. */
export function renameList(state: ListsState, listId: string, name: string): ListsState {
  const parsed = ListNameSchema.safeParse(name);
  if (!parsed.success || !state.lists.some((l) => l.id === listId)) return state;
  return {
    ...mapList(state, listId, (list) => ({ ...list, name: parsed.data })),
    outbox: enqueue(state.outbox, { kind: 'renameList', listId, name: parsed.data }),
  };
}

/** Save the article to the list, or remove it if it is there already. */
export function toggleSaved(
  state: ListsState,
  listId: string,
  article: SavedArticle,
  now = new Date().toISOString(),
): ListsState {
  const list = state.lists.find((l) => l.id === listId);
  if (!list) return state;
  if (isSaved(list, article.id)) {
    return {
      ...mapList(state, listId, (l) => ({
        ...l,
        items: l.items.filter((item) => item.article.id !== article.id),
      })),
      outbox: enqueue(state.outbox, { kind: 'removeItem', listId, articleId: article.id }),
    };
  }
  return {
    ...mapList(state, listId, (l) => ({
      ...l,
      items: [{ article, note: null, addedAt: now }, ...l.items],
    })),
    outbox: enqueue(state.outbox, { kind: 'putItem', listId, articleId: article.id, note: null }),
  };
}

/** Set or clear (blank) the note on a saved item. */
export function setNote(
  state: ListsState,
  listId: string,
  articleId: string,
  note: string,
): ListsState {
  const list = state.lists.find((l) => l.id === listId);
  if (!isSaved(list, articleId)) return state;
  const trimmed = note.trim().slice(0, LIST_NOTE_MAX);
  const value = trimmed === '' ? null : trimmed;
  return {
    ...mapList(state, listId, (l) => ({
      ...l,
      items: l.items.map((item) =>
        item.article.id === articleId ? { ...item, note: value } : item,
      ),
    })),
    outbox: enqueue(state.outbox, { kind: 'putItem', listId, articleId, note: value }),
  };
}
