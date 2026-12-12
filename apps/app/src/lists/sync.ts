import { ListDetailSchema, ListSchema, type ListDetail } from '@unbiased/shared';
import { z } from 'zod';

import {
  DEFAULT_LIST_ID,
  enqueue,
  mergeRemote,
  type ListsState,
  type LocalList,
  type Op,
} from './model';

export interface SyncDeps {
  baseUrl: string;
  fetch: typeof fetch;
  getState: () => ListsState;
  update: (change: (state: ListsState) => ListsState) => void;
}

/** done: the API has it; drop: the API will never take it; stop: try again later. */
type Outcome = 'done' | 'drop' | 'stop';

const ListPageSchema = z.object({ lists: z.array(ListSchema) });

/** Not signed in, rate limited, server or network trouble: worth retrying later. */
const retryable = (status: number) =>
  status === 401 || status === 403 || status === 408 || status === 429 || status >= 500;

const caller =
  (deps: SyncDeps) =>
  (method: string, path: string, body?: unknown): Promise<Response> =>
    deps.fetch(`${deps.baseUrl}${path}`, {
      method,
      credentials: 'include',
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

/**
 * Send queued list changes to the API, oldest first, until the outbox is empty or a change
 * has to wait (offline, signed out, server down). Changes made meanwhile are kept: each one
 * is removed only once it has been sent.
 */
export async function flushOutbox(deps: SyncDeps): Promise<void> {
  for (;;) {
    const op = deps.getState().outbox[0];
    if (!op) return;
    let outcome: Outcome;
    try {
      outcome = await send(op, deps);
    } catch {
      outcome = 'stop'; // Offline or the request failed: keep it for the next try.
    }
    if (outcome === 'stop') return;
    deps.update((state) => ({
      ...state,
      // A refused change leaves the device copy unlike the server's: fetch it on the next pull.
      lists:
        outcome === 'drop'
          ? state.lists.map((l) => (l.id === op.listId ? { ...l, pulledVersion: undefined } : l))
          : state.lists,
      outbox: state.outbox.filter((o) => o !== op),
    }));
  }
}

/**
 * Fetch the reader's lists and their items from the API and merge them into the device's
 * copy, so lists made on another device show here. Changes still queued are kept (see
 * `mergeRemote`). If the list of lists can't be fetched (signed out, offline), the device's
 * copy stays as it was; a list whose items can't be fetched keeps its device copy while the
 * others are merged, and is tried again on the next pull. A list whose `version` is the
 * one seen on the last pull hasn't changed, so its items aren't fetched again.
 */
export async function pullLists(deps: SyncDeps): Promise<void> {
  const call = caller(deps);
  try {
    const res = await call('GET', '/lists');
    if (!res.ok) return;
    const { lists } = ListPageSchema.parse(await res.json());
    const local = deps.getState().lists;
    const details = await Promise.all(
      lists.map(async (list): Promise<ListDetail | null> => {
        // Unchanged since the last pull: the device copy is up to date.
        if (local.some((l) => l.serverId === list.id && l.pulledVersion === list.version)) {
          return null;
        }
        if (list.itemCount === 0) return { ...list, items: [] };
        try {
          const detail = await call('GET', `/lists/${list.id}`);
          if (!detail.ok) return null;
          return ListDetailSchema.parse(await detail.json());
        } catch {
          return null;
        }
      }),
    );
    const fetched = details.filter((d): d is ListDetail => d !== null);
    const unfetched = new Set(lists.filter((_, i) => details[i] === null).map((l) => l.id));
    // Kept device copies go in the server's order too; lists not yet sent stay last.
    const order = new Map(lists.map((l, i) => [l.id, i]));
    const rank = (l: LocalList) =>
      l.id === DEFAULT_LIST_ID ? -1 : (order.get(l.serverId ?? '') ?? lists.length);
    // Merged against the state at this moment, so edits made during the fetch are kept.
    deps.update((state) => {
      const merged = mergeRemote(state, fetched, unfetched);
      return { ...merged, lists: [...merged.lists].sort((a, b) => rank(a) - rank(b)) };
    });
  } catch {
    // Try again on the next start, sign-in, reconnect or foreground.
  }
}

async function send(op: Op, deps: SyncDeps): Promise<Outcome> {
  const call = caller(deps);
  const result = (res: Response): Outcome =>
    res.ok ? 'done' : retryable(res.status) ? 'stop' : 'drop';
  const setServerId = (listId: string, serverId: string) =>
    deps.update((state) => ({
      ...state,
      lists: state.lists.map((l) => (l.id === listId ? { ...l, serverId } : l)),
    }));

  if (op.kind === 'deleteList') {
    // Already gone (deleted on another device) counts as done.
    const res = await call('DELETE', `/lists/${op.serverId}`);
    return res.status === 404 ? 'done' : result(res);
  }

  const list = deps.getState().lists.find((l) => l.id === op.listId);
  if (!list) return 'drop';
  let serverId = list.serverId;

  if (!serverId && op.kind === 'createList') {
    const res = await call('POST', '/lists', { name: op.name });
    if (!res.ok) return result(res);
    const created = ListSchema.parse(await res.json()).id;
    if (deps.getState().lists.some((l) => l.id === list.id)) {
      setServerId(list.id, created);
    } else {
      // Deleted while its creation was in flight: delete it on the server too.
      deps.update((state) => ({
        ...state,
        outbox: enqueue(state.outbox, { kind: 'deleteList', listId: list.id, serverId: created }),
      }));
    }
    return 'done';
  }
  if (!serverId && list.id === DEFAULT_LIST_ID) {
    // The reader's Saved list was made on sign-up; find its id.
    const res = await call('GET', '/lists');
    if (!res.ok) return result(res);
    const remote = ListPageSchema.parse(await res.json()).lists.find((l) => l.isDefault);
    if (!remote) return 'stop';
    serverId = remote.id;
    setServerId(list.id, serverId);
  }
  // A list whose creation was refused: its later changes can't be sent either.
  if (!serverId) return 'drop';

  const base = `/lists/${serverId}`;
  switch (op.kind) {
    case 'createList': // Renamed while its creation was in flight.
    case 'renameList':
      return result(await call('PATCH', base, { name: op.name }));
    case 'putItem':
      return result(await call('PUT', `${base}/items/${op.articleId}`, { note: op.note }));
    case 'removeItem': {
      const res = await call('DELETE', `${base}/items/${op.articleId}`);
      return res.status === 404 ? 'done' : result(res);
    }
  }
}
