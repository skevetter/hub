import {
  keepPreviousData,
  useQuery,
  type QueryFunctionContext,
  type QueryKey,
  type QueryObserverResult,
} from "@tanstack/react-query";
import { useCallback, useState } from "react";
import type { Result } from "../contract/respond.js";

/** A read has content, is awaiting its first answer, or could not obtain an answer. */
export type Snapshot<T> =
  | { status: "pending"; data: undefined; error: null }
  | { status: "error"; data: undefined; error: string | null }
  | { status: "success"; data: T; error: null };

class SnapshotFailure extends Error {}

const defaultRetry = (failureCount: number): boolean => failureCount < 2;

/** Wraps a read so server Result failures reach the query's error channel; refusals are remembered. */
export function recordRefusals<T>(
  queryFn: (context: QueryFunctionContext) => Promise<Result<T>>,
  remember?: (refusal: string | null) => void,
): (context: QueryFunctionContext) => Promise<T> {
  return async (context) => {
    const result = await queryFn(context);
    // A cancelled read still settles, but the query discards it, so it must not move the lock.
    const record = remember === undefined || context.signal.aborted ? undefined : remember;
    if (result.status === "error") {
      if (result.refused === true) record?.(result.error.message);
      throw new SnapshotFailure(result.error.message);
    }
    record?.(null);
    return result.data;
  };
}

type Answer<T> = Pick<
  QueryObserverResult<T>,
  "data" | "error" | "isPending" | "isRefetchError" | "isFetching"
>;

/**
 * What a screen shows for the query's state. Given the refusal behind the latest answer (null
 * for none), content that a refusal followed is withheld until a fresh answer arrives, so a later
 * failed retry cannot bring it back. Undefined turns the lock off.
 */
export function snapshotOf<T>(
  query: Answer<T>,
  refusal?: string | null,
): Snapshot<T> & {
  isFetching: boolean;
  refreshFailure: { message: string | null } | null;
} {
  const { isFetching } = query;
  const failure = query.error instanceof SnapshotFailure ? query.error.message : null;
  if (query.data !== undefined && refusal == null) {
    return {
      status: "success",
      data: query.data,
      error: null,
      isFetching,
      refreshFailure: query.isRefetchError ? { message: failure } : null,
    };
  }
  if (query.isPending) {
    return { status: "pending", data: undefined, error: null, isFetching, refreshFailure: null };
  }
  return {
    status: "error",
    data: undefined,
    error: refusal ?? failure,
    isFetching,
    refreshFailure: null,
  };
}

/**
 * Server Result failures belong to the query's error channel, never its data cache. React Query
 * retains the last successful value and retries a failed read twice. A background failure does
 * not take existing content away; an initial failure keeps the server's message and reference.
 * Query keys still own identity: another organization or resource starts with its own snapshot.
 */
export function useSnapshotQuery<T>(options: {
  queryKey: QueryKey;
  queryFn: (context: QueryFunctionContext) => Promise<Result<T>>;
  enabled?: boolean;
  refetchInterval?: number;
  /**
   * Keep showing the last answer while a new key is first read, as when a filter changes. Only
   * for a caller which remounts when the key's owner changes, or one owner would see another's.
   */
  keepPrevious?: boolean;
  /** How long an unobserved answer stays cached; 0 makes every new reader ask again. */
  gcTime?: number;
  /** Whether to ask again after a failure. `message` is the server's, null when none arrived. */
  retry?: (failureCount: number, message: string | null) => boolean;
  /** Withhold content once the server refuses a later read, until a fresh answer arrives. */
  withholdAfterRefusal?: boolean;
}): Snapshot<T> & {
  refetch: (options?: { cancelRefetch?: boolean }) => void;
  /** Withholds content until a fresh answer arrives, for a refusal learned outside this read. */
  refuse: (message: string) => void;
  /** Whether the server's refusal is why content is withheld. Always false without the lock. */
  refused: boolean;
  isFetching: boolean;
  /** Set when a background refresh failed and the data shown is the last good answer. */
  refreshFailure: { message: string | null } | null;
} {
  const {
    retry = defaultRetry,
    withholdAfterRefusal = false,
    keepPrevious = false,
    ...queryOptions
  } = options;
  const [refusal, setRefusal] = useState<string | null>(null);
  const query = useQuery({
    ...queryOptions,
    ...(keepPrevious ? { placeholderData: keepPreviousData } : {}),
    queryFn: recordRefusals(options.queryFn, withholdAfterRefusal ? setRefusal : undefined),
    retry: (failureCount, error) =>
      retry(failureCount, error instanceof SnapshotFailure ? error.message : null),
  });
  const reload = query.refetch;
  const refetch = useCallback(
    (refetchOptions?: { cancelRefetch?: boolean }) => {
      void reload(refetchOptions);
    },
    [reload],
  );
  return {
    ...snapshotOf(query, withholdAfterRefusal ? refusal : undefined),
    refetch,
    refuse: setRefusal,
    refused: withholdAfterRefusal && refusal !== null,
  };
}
