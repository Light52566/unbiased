import { useMutation, useQuery } from '@tanstack/react-query';
import { sourcesQueryKey, type AddSourceRequest } from '@unbiased/shared';

import { api } from '@/api/client';

import { addCustomSource } from './prefs';
import { updateSourcePrefs } from './useSourcePrefs';

/** Every source the API knows (GET /sources); the picker keeps the curated ones. */
export function useSources() {
  return useQuery({
    queryKey: sourcesQueryKey(),
    queryFn: ({ signal }) => api.getSources({}, { signal }),
  });
}

/** POST /sources, then remember the source on this device and switch it on. */
export function useAddSource() {
  return useMutation({
    mutationFn: (request: AddSourceRequest) => api.addSource(request),
    onSuccess: (source) => updateSourcePrefs((prefs) => addCustomSource(prefs, source)),
  });
}
