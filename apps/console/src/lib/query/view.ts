import type { InfiniteData, UseInfiniteQueryResult, UseQueryResult } from "@tanstack/react-query";

import { errorMessage } from "../api/errors";

/** The slice of a query a page renders: data, a loading flag, and a retry. */
export interface QueryView<T> {
  data: T | null;
  loading: boolean;
  error: string | null;
  reload: () => void;
}

export function queryView<T>(query: UseQueryResult<T>): QueryView<T> {
  return {
    data: query.data ?? null,
    // First fetch only. A background refetch keeps the current rows on screen.
    loading: query.isLoading,
    error: query.isError && !query.isFetching ? errorMessage(query.error) : null,
    reload: () => {
      void query.refetch();
    },
  };
}

/** Same shape for paged audit and request logs, including the "load older" row. */
export interface InfiniteView<TPage> {
  data: InfiniteData<TPage> | null;
  loading: boolean;
  error: string | null;
  olderError: string | null;
  loadingOlder: boolean;
  hasOlder: boolean;
  loadOlder: () => void;
  reload: () => void;
}

export function infiniteView<TPage>(
  query: UseInfiniteQueryResult<InfiniteData<TPage>>,
): InfiniteView<TPage> {
  return {
    data: query.data ?? null,
    loading: query.isLoading,
    error:
      query.isError && !query.isFetching && !query.isFetchNextPageError
        ? errorMessage(query.error)
        : null,
    olderError:
      query.isFetchNextPageError && !query.isFetchingNextPage ? errorMessage(query.error) : null,
    loadingOlder: query.isFetchingNextPage,
    hasOlder: Boolean(query.hasNextPage),
    loadOlder: () => {
      void query.fetchNextPage();
    },
    reload: () => {
      void query.refetch();
    },
  };
}
