import { QueryObserver, type QueryClient, type QueryKey, type QueryObserverOptions, type QueryObserverResult } from '@tanstack/react-query';
import type { Live } from './context';

/**
 * A query's result as a Live value, for following it with `watch` outside
 * React. While followed, the query is fetched, polled and kept as a mounted
 * useQuery with the same options would. A fetch starts as the first listener
 * subscribes, and `watch` subscribes before it reads, so the result it first
 * reads is loading (not idle) before the first fetch, as useQuery's is.
 */
export function liveQuery<TQueryFnData, TError, TData, TQueryKey extends QueryKey>(
  queryClient: QueryClient,
  options: QueryObserverOptions<TQueryFnData, TError, TData, TQueryFnData, TQueryKey>,
): Live<QueryObserverResult<TData, TError>> {
  const observer = new QueryObserver(queryClient, options);
  return {
    get: () => observer.getCurrentResult(),
    subscribe: (listener) => observer.subscribe(() => listener()),
  };
}
