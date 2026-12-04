import { QueryObserver, type QueryClient, type QueryKey, type QueryObserverOptions, type QueryObserverResult } from '@tanstack/react-query';
import type { Live } from './context';

/**
 * A query's result as a Live value, for following it with `watch` outside
 * React. While followed, the query is fetched, polled and kept as a mounted
 * useQuery with the same options would; the result reads as useQuery's does
 * (loading, not idle, before the first fetch starts).
 */
export function liveQuery<TQueryFnData, TError, TData, TQueryKey extends QueryKey>(
  queryClient: QueryClient,
  options: QueryObserverOptions<TQueryFnData, TError, TData, TQueryFnData, TQueryKey>,
): Live<QueryObserverResult<TData, TError>> {
  // As useQuery sets it: a fetch about to start on subscribing reads as under way.
  const observer = new QueryObserver(queryClient, { ...options, _optimisticResults: 'optimistic' });
  return {
    get: () => observer.getCurrentResult(),
    subscribe: (listener) => observer.subscribe(() => listener()),
  };
}
