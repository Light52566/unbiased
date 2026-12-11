import { ListSchema } from '@unbiased/shared';
import { z } from 'zod';

import { DEFAULT_LIST_ID, type ListsState, type Op } from './model';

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
    deps.update((state) => ({ ...state, outbox: state.outbox.filter((o) => o !== op) }));
  }
}

async function send(op: Op, deps: SyncDeps): Promise<Outcome> {
  const call = (method: string, path: string, body?: unknown) =>
    deps.fetch(`${deps.baseUrl}${path}`, {
      method,
      credentials: 'include',
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const result = (res: Response): Outcome =>
    res.ok ? 'done' : retryable(res.status) ? 'stop' : 'drop';
  const setServerId = (listId: string, serverId: string) =>
    deps.update((state) => ({
      ...state,
      lists: state.lists.map((l) => (l.id === listId ? { ...l, serverId } : l)),
    }));

  const list = deps.getState().lists.find((l) => l.id === op.listId);
  if (!list) return 'drop';
  let serverId = list.serverId;

  if (!serverId && op.kind === 'createList') {
    const res = await call('POST', '/lists', { name: op.name });
    if (!res.ok) return result(res);
    setServerId(list.id, ListSchema.parse(await res.json()).id);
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
