import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ApiError, sourcesQueryKey, type AddSourceRequest } from '@unbiased/shared';
import { getLocales } from 'expo-localization';
import { useEffect } from 'react';

import { usageQueryKey } from '@/account/usePlanUsage';
import { readerApi } from '@/api/reader';
import { accountApi } from '@/settings/api';

import {
  addCustomSource,
  fromLegacy,
  pickerSources,
  pruneChoice,
  removeCustomSource,
  type SourcePrefs,
} from './prefs';
import { defaultSourceIds, detectRegion } from './region';
import { updateSourcePrefs, useSourcePrefs } from './useSourcePrefs';

/** Every source the API knows (GET /sources); the picker keeps the curated ones. */
export function useSources() {
  return useQuery({
    queryKey: sourcesQueryKey(),
    queryFn: ({ signal }) => readerApi.getSources({}, { signal }),
  });
}

/**
 * The saved choice plus the region in use: the one the reader confirmed, else the one
 * the device locale suggests (`chosen` is false until the reader confirms it).
 */
export function useRegion() {
  const { loaded, prefs } = useSourcePrefs();
  const region = prefs.region ?? detectRegion(getLocales());
  return { loaded, prefs, region, chosen: prefs.region !== undefined };
}

/**
 * `useRegion` plus the region's predefined list from GET /sources (`defaults`, see
 * `defaultSourceIds`) and every source the picker lists (`known`, null until loaded).
 * `ready` is false until the choice is read and the sources have loaded (the choice is
 * kept as changes to the predefined list); if they fail, every source stands in and
 * `defaultsFailed` is true so the feed can say so and offer `sources.refetch()`. It stays
 * true while that retry runs (a refetch with no data puts the query back to pending), so
 * the notice can show the retry as pending instead of vanishing. A choice saved in the
 * first format is used as is until the sources load, then converted (`fromLegacy`).
 */
export function useDefaultSources() {
  const current = useRegion();
  const sources = useSources();
  const { prefs, region, loaded } = current;
  const defaults = sources.data ? defaultSourceIds(sources.data, prefs.custom, region) : null;
  const known = sources.data ? pickerSources(sources.data, prefs).map((s) => s.id) : null;
  const legacy = prefs.legacySelectedIds !== undefined;
  const ready = loaded && (legacy || !sources.isPending);
  const retrying = sources.isFetching && sources.errorUpdatedAt > 0;
  const defaultsFailed = loaded && !legacy && (sources.isError || retrying) && !sources.data;

  const data = sources.data;
  useEffect(() => {
    if (!legacy || !data) return;
    updateSourcePrefs((p) =>
      fromLegacy(
        p,
        defaultSourceIds(data, p.custom, region),
        pickerSources(data, p).map((s) => s.id),
      ),
    );
  }, [legacy, data, region]);

  // After a region change (or a change to the curated list), drop `on`/`off` entries
  // that no longer change anything, so the saved choice stays minimal.
  useEffect(() => {
    if (!loaded || legacy || !data) return;
    const prune = (p: SourcePrefs) =>
      pruneChoice(p, defaultSourceIds(data, p.custom, p.region ?? region));
    if (prune(prefs) !== prefs) updateSourcePrefs(prune);
  }, [loaded, legacy, data, region, prefs]);

  return { ...current, sources, defaults, known, ready, defaultsFailed };
}

/**
 * POST /sources, then remember the source on this device and switch it on. A refusal for a
 * full plan reloads the usage, which may have changed on another device.
 */
export function useAddSource() {
  const refresh = useRefreshSources();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (request: AddSourceRequest) => readerApi.addSource(request),
    onSuccess: (source) => {
      updateSourcePrefs((prefs) => addCustomSource(prefs, source));
      refresh();
    },
    onError: (error) => {
      if (error instanceof ApiError && error.code === 'plan_limit_reached') {
        void queryClient.invalidateQueries({ queryKey: usageQueryKey() });
      }
    },
  });
}

/**
 * Forget a source the reader added, on this device and, with `account`, in their account,
 * where that frees its place in the plan.
 */
export function useRemoveSource({ account }: { account: boolean }) {
  const refresh = useRefreshSources();
  return useMutation({
    mutationFn: async (id: string) => void (account && (await accountApi.removeSource(id))),
    onSuccess: (_, id) => {
      updateSourcePrefs((prefs) => removeCustomSource(prefs, id));
      refresh();
    },
  });
}

/** After a change to the reader's own sources: the list, and the places left. */
function useRefreshSources() {
  const queryClient = useQueryClient();
  return () => {
    void queryClient.invalidateQueries({ queryKey: sourcesQueryKey() });
    void queryClient.invalidateQueries({ queryKey: usageQueryKey() });
  };
}
