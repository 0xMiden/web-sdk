import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { TransactionFilter, TransactionId } from "@miden-sdk/miden-sdk";
import type { TransactionRecord } from "@miden-sdk/miden-sdk";
import { useMiden } from "../context/MidenProvider";
import { useMidenStore, useSyncStateStore } from "../store/MidenStore";
import { captureClientReadGuard } from "../store/clientReadGuard";
import { useCacheGenerationState } from "../store/useCacheGenerationState";
import type {
  TransactionHistoryOptions,
  TransactionHistoryResult,
  TransactionStatus,
} from "../types";

/**
 * Hook to query transaction history and track transaction state.
 *
 * @param options - Optional filter options
 *
 * @example
 * ```tsx
 * function HistoryList() {
 *   const { records, isLoading } = useTransactionHistory();
 *   if (isLoading) return <div>Loading...</div>;
 *   return (
 *     <ul>
 *       {records.map((record) => (
 *         <li key={record.id().toHex()}>{record.id().toHex()}</li>
 *       ))}
 *     </ul>
 *   );
 * }
 * ```
 */
export function useTransactionHistory(
  options: TransactionHistoryOptions = {}
): TransactionHistoryResult {
  const { client, isReady } = useMiden();
  const { lastSyncTime } = useSyncStateStore();

  const [records, setRecords] = useCacheGenerationState<TransactionRecord[]>(
    []
  );
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useCacheGenerationState<Error | null>(null);
  const latestRequestRef = useRef(0);

  const rawIds = useMemo(() => {
    if (options.id) return [options.id];
    if (options.ids && options.ids.length > 0) return options.ids;
    return null;
  }, [options.id, options.ids]);

  const allTransactionIds = useMemo(
    () => rawIds !== null && rawIds.every((id) => typeof id !== "string"),
    [rawIds]
  );

  const idsKey = useMemo(() => {
    if (!rawIds) return null;
    return JSON.stringify(
      rawIds.map((id) => normalizeHex(typeof id === "string" ? id : id.toHex()))
    );
  }, [rawIds]);

  // Keyed by the ids' hex, not by `options.ids`: an array literal is a new
  // value on every render, and a refetch keyed by it would refetch after the
  // render each fetch causes, without end.
  const idsHex = useMemo(
    () => (idsKey === null ? null : (JSON.parse(idsKey) as string[])),
    [idsKey]
  );

  const filter = options.filter;
  const refreshOnSync = options.refreshOnSync !== false;

  const refetch = useCallback(async () => {
    if (!client || !isReady) return;

    const isCurrent = captureClientReadGuard(client);
    if (!isCurrent()) return;

    const { cacheGeneration } = useMidenStore.getState();
    const request = ++latestRequestRef.current;
    setIsLoading(true);
    setError(null, cacheGeneration);

    try {
      const { filter: resolvedFilter, localFilterHexes } = buildFilter(
        filter,
        allTransactionIds,
        idsHex
      );
      const fetched = await client.getTransactions(resolvedFilter);
      if (!isCurrent() || latestRequestRef.current !== request) return;
      const filtered = localFilterHexes
        ? fetched.filter((record) =>
            localFilterHexes.includes(normalizeHex(record.id().toHex()))
          )
        : fetched;
      setRecords(filtered, cacheGeneration);
    } catch (err) {
      if (!isCurrent() || latestRequestRef.current !== request) return;
      setError(
        err instanceof Error ? err : new Error(String(err)),
        cacheGeneration
      );
    } finally {
      if (latestRequestRef.current === request) setIsLoading(false);
    }
  }, [client, isReady, filter, allTransactionIds, idsHex]);

  // MidenProvider stores `lastSyncTime` before it sets the client, so the hook
  // becomes ready on a commit that already carries a stamp. One effect keeps
  // that commit to one fetch: a caller's `TransactionFilter` instance is
  // consumed by the first `getTransactions` call.
  const startedRef = useRef<{ stamp: number | null; refetch: unknown } | null>(
    null
  );
  useEffect(() => {
    if (!isReady) {
      startedRef.current = null;
      return;
    }
    const started = startedRef.current;
    const stamp =
      refreshOnSync && lastSyncTime ? lastSyncTime : (started?.stamp ?? null);
    if (started && started.stamp === stamp && started.refetch === refetch) {
      return;
    }
    startedRef.current = { stamp, refetch };
    refetch();
  }, [isReady, lastSyncTime, refreshOnSync, refetch]);

  const record = useMemo(() => {
    if (!idsHex || idsHex.length !== 1) return null;
    return (
      records.find((item) => normalizeHex(item.id().toHex()) === idsHex[0]) ??
      null
    );
  }, [records, idsHex]);

  const status = useMemo<TransactionStatus | null>(() => {
    if (!record) return null;
    const current = record.transactionStatus();
    if (current.isCommitted()) return "committed";
    if (current.isDiscarded()) return "discarded";
    if (current.isPending()) return "pending";
    return null;
  }, [record]);

  return {
    records,
    record,
    status,
    isLoading,
    error,
    refetch,
  };
}

export type UseTransactionHistoryResult = TransactionHistoryResult;

type FilterBuildResult = {
  filter: TransactionFilter;
  localFilterHexes?: string[];
};

function buildFilter(
  filter: TransactionHistoryOptions["filter"],
  allTransactionIds: boolean,
  idsHex: string[] | null
): FilterBuildResult {
  if (filter) {
    // A factory runs per fetch; a caller's instance would be consumed by the
    // first `getTransactions` call.
    return { filter: typeof filter === "function" ? filter() : filter };
  }

  if (!idsHex) {
    return { filter: TransactionFilter.all() };
  }

  // `TransactionFilter.ids` takes its handles by value, so every refetch builds
  // fresh ones from the hex snapshot rather than handing on the caller's.
  if (allTransactionIds) {
    return {
      filter: TransactionFilter.ids(
        idsHex.map((hex) => TransactionId.fromHex(hex))
      ),
    };
  }

  return {
    filter: TransactionFilter.all(),
    localFilterHexes: idsHex,
  };
}

function normalizeHex(value: string): string {
  const trimmed = value.trim();
  const normalized =
    trimmed.startsWith("0x") || trimmed.startsWith("0X")
      ? trimmed
      : `0x${trimmed}`;
  return normalized.toLowerCase();
}
