import { onlineManager } from '@tanstack/react-query';
import { useEffect, useSyncExternalStore } from 'react';
import { AppState } from 'react-native';

import { apiBaseUrl, demoMode } from '@/api/client';
import { authClient } from '@/auth/client';

import { emptyLists, parseLists, type ListsState } from './model';
import { readStoredLists, writeStoredLists } from './storage';
import { flushOutbox, pullLists, type SyncDeps } from './sync';

// One copy for the whole app, so the save buttons and the Saved tab always agree. Every edit
// applies here and on the device at once; the API catches up from the outbox.
let loaded = false;
let state: ListsState = emptyLists();
let loading: Promise<void> | undefined;
let stopWatching: (() => void) | undefined;
const listeners = new Set<() => void>();
let snapshot = { loaded, state };

function set(next: ListsState) {
  state = next;
  snapshot = { loaded, state };
  void writeStoredLists(JSON.stringify(state));
  for (const listener of listeners) listener();
}

let syncing: Promise<void> | undefined;
let again = false;
let pullWanted = false;
/** Set by useListSyncOnSignIn: there is nothing to pull for a reader who is signed out. */
let signedIn = false;

const syncDeps: SyncDeps = {
  baseUrl: apiBaseUrl,
  // Read the global at call time, so test doubles installed later are used.
  fetch: (input, init) => globalThis.fetch(input, init),
  getState: () => state,
  update: (change) => set(change(state)),
};

/**
 * Send unsent changes now and, with `pull` while signed in, then fetch lists made on other
 * devices. A call during a sync runs one more pass after it.
 */
export function syncLists({ pull = false }: { pull?: boolean } = {}): Promise<void> {
  if (demoMode || !loaded) return Promise.resolve();
  pullWanted ||= pull && signedIn;
  if (syncing) {
    again = true;
    return syncing;
  }
  syncing = (async () => {
    do {
      again = false;
      await flushOutbox(syncDeps);
      if (pullWanted) {
        pullWanted = false;
        await pullLists(syncDeps);
      }
    } while (again);
  })().finally(() => {
    syncing = undefined;
  });
  return syncing;
}

/** Sync again when the device comes back online or the app comes back to the foreground. */
function watchReconnect() {
  const offOnline = onlineManager.subscribe((online) => {
    if (online) void syncLists({ pull: true });
  });
  const appState = AppState.addEventListener('change', (next) => {
    if (next === 'active') void syncLists({ pull: true });
  });
  stopWatching = () => {
    offOnline();
    appState.remove();
  };
}

/** Read the lists once per app start, then sync. Later calls return the same promise. */
export function loadLists(): Promise<void> {
  loading ??= readStoredLists().then((text) => {
    loaded = true;
    set(parseLists(text));
    watchReconnect();
    void syncLists({ pull: true });
  });
  return loading;
}

/** Apply an edit, keep it on the device and send it when the API can take it. */
export function updateLists(change: (state: ListsState) => ListsState) {
  if (!loaded) {
    void loadLists().then(() => updateLists(change));
    return;
  }
  set(change(state));
  void syncLists();
}

/** Forget the in-memory copy, as if the app restarted. For tests. */
export function resetListsMemory() {
  stopWatching?.();
  stopWatching = undefined;
  loading = undefined;
  loaded = false;
  again = false;
  pullWanted = false;
  signedIn = false;
  state = emptyLists();
  snapshot = { loaded, state };
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
const getSnapshot = () => snapshot;

/** The reader's lists; `loaded` is false until they have been read from the device. */
export function useLists() {
  const current = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  useEffect(() => {
    void loadLists();
  }, []);
  return current;
}

/** Pull the reader's lists when they sign in (or the app starts signed in). */
export function useListSyncOnSignIn() {
  const userId = authClient.useSession().data?.user.id;
  useEffect(() => {
    // Set `signedIn` before syncing: the startup pull in loadLists may already have run while
    // signed out and skipped the pull, so this effect asks for its own pull once it is set.
    // If that startup sync is still running, syncLists queues one more pass that pulls.
    signedIn = !!userId;
    if (userId) void loadLists().then(() => syncLists({ pull: true }));
  }, [userId]);
}
