import { QueryClient } from '@tanstack/react-query';

/** One cache for the whole app. Feed data counts as fresh for a minute. */
export function makeQueryClient() {
  return new QueryClient({
    defaultOptions: { queries: { staleTime: 60_000, retry: 1 } },
  });
}
