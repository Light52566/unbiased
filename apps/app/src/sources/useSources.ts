import { useMutation, useQuery } from '@tanstack/react-query';
import { sourcesQueryKey, type AddSourceRequest } from '@unbiased/shared';
import { getLocales } from 'expo-localization';

import { api } from '@/api/client';

import { addCustomSource } from './prefs';
import { defaultSourceIds, detectRegion } from './region';
import { updateSourcePrefs, useSourcePrefs } from './useSourcePrefs';

/** Every source the API knows (GET /sources); the picker keeps the curated ones. */
export function useSources() {
  return useQuery({
    queryKey: sourcesQueryKey(),
    queryFn: ({ signal }) => api.getSources({}, { signal }),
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
 * `defaultSourceIds`). `ready` is false until the choice is read and, when the predefined
 * list is in use, the sources have loaded; if they fail, every source stands in and
 * `defaultsFailed` is true so the feed can say so and offer `sources.refetch()`.
 */
export function useDefaultSources() {
  const current = useRegion();
  const sources = useSources();
  const defaults = sources.data
    ? defaultSourceIds(sources.data, current.prefs.custom, current.region)
    : null;
  const ready = current.loaded && (current.prefs.selectedIds !== null || !sources.isPending);
  const defaultsFailed =
    current.loaded && current.prefs.selectedIds === null && sources.isError && !sources.data;
  return { ...current, sources, defaults, ready, defaultsFailed };
}

/** POST /sources, then remember the source on this device and switch it on. */
export function useAddSource() {
  return useMutation({
    mutationFn: (request: AddSourceRequest) => api.addSource(request),
    onSuccess: (source) => updateSourcePrefs((prefs) => addCustomSource(prefs, source)),
  });
}
