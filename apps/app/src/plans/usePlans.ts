import { useQuery } from '@tanstack/react-query';

import { api } from '@/api/client';

/** Query key of GET /plans. */
export const plansQueryKey = () => ['plans'] as const;

/**
 * Every plan's limits (GET /plans), cheapest first. An admin can change them, so they are
 * fetched again each time the screen opens (the cached ones show meanwhile); the API's
 * Cache-Control keeps that cheap.
 */
export function usePlans() {
  return useQuery({
    queryKey: plansQueryKey(),
    queryFn: ({ signal }) => api.getPlans({ signal }),
    staleTime: 0,
  });
}
