import { onlineManager } from '@tanstack/react-query';
import { useEffect, useSyncExternalStore } from 'react';
import { AppState } from 'react-native';

import { apiBaseUrl, demoMode } from '@/api/client';

import { emptyLists, parseLists, type ListsState } from './model';
import { readStoredLists, writeStoredLists } from './storage';
import { flushOutbox } from './sync';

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

/** Send unsent changes now. A call during a sync runs one more pass after it. */
export function syncLists(): Promise<void> {
  if (demoMode || !loaded) return Promise.resolve();
  if (syncing) {
    again = true;
    return syncing;
  }
  syncing = (async () => {
    do {
      again = false;
      await flushOutbox({
        baseUrl: apiBaseUrl,
        // Read the global at call time, so test doubles installed later are used.
        fetch: (input, init) => globalThis.fetch(input, init),
        getState: () => state,
        update: (change) => set(change(state)),
      });
    } while (again);
  })().finally(() => {
    syncing = undefined;
  });
  return syncing;
}

/** Retry when the device comes back online or the app comes back to the foreground. */
function watchReconnect() {
  const offOnline = onlineManager.subscribe((online) => {
    if (online) void syncLists();
  });
  const appState = AppState.addEventListener('change', (next) => {
    if (next === 'active') void syncLists();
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
    void syncLists();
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
