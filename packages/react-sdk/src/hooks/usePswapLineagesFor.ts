import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AccountId, type PswapLineageRecord } from "@miden-sdk/miden-sdk";
import { useMiden } from "../context/MidenProvider";
import { useMidenStore, useSyncStateStore } from "../store/MidenStore";
import { captureClientReadGuard } from "../store/clientReadGuard";
import { useCacheGenerationState } from "../store/useCacheGenerationState";
import type { AccountRef, PswapLineagesResult } from "../types";
import { parseAccountId } from "../utils/accountParsing";

/**
 * Hook to list the partial-swap (PSWAP) lineages created by a specific local
 * account. Refreshes after each successful sync.
 *
 * @param account - Creator account (hex, bech32, `Account`, or `AccountId`).
 *
 * @example
 * ```tsx
 * function MyLineages({ accountId }: { accountId: string }) {
 *   const { lineages, isLoading } = usePswapLineagesFor(accountId);
 *   if (isLoading) return <div>Loading...</div>;
 *   return <div>{lineages.length} open orders</div>;
 * }
 * ```
 */
export function usePswapLineagesFor(
  account: AccountRef | null | undefined
): PswapLineagesResult {
  const { client, isReady } = useMiden();
  const { lastSyncTime } = useSyncStateStore();

  // Generation counter: an in-flight fetch skips setState once a newer fetch
  // or unmount bumps it — stops stale results from overwriting fresh data.
  const fetchGenRef = useRef(0);

  // Normalize to a stable hex key so re-created Account/AccountId instances
  // don't churn `account` identity and refetch every parent render.
  const accountKey = useMemo<string | null>(() => {
    if (account == null) return null;
    try {
      return parseAccountId(account).toString();
    } catch {
      return null;
    }
  }, [account]);

  // Each value is kept with the account it was read for, so one account's
  // lineages, error or pending read are never shown for another account or
  // for no account.
  const [loaded, setLoaded] = useCacheGenerationState<{
    accountKey: string;
    lineages: PswapLineageRecord[];
  } | null>(null);
  const [failed, setFailed] = useCacheGenerationState<{
    accountKey: string;
    error: Error;
  } | null>(null);
  const [loadingAccountKey, setLoadingAccountKey] = useState<string | null>(
    null
  );
  const lineages = useMemo(
    () => (loaded?.accountKey === accountKey ? loaded.lineages : []),
    [loaded, accountKey]
  );
  const error = failed?.accountKey === accountKey ? failed.error : null;
  const isLoading = accountKey !== null && loadingAccountKey === accountKey;

  const refetch = useCallback(async () => {
    if (!client || !isReady || accountKey == null) return;

    const isCurrent = captureClientReadGuard(client);
    if (!isCurrent()) return;

    const { cacheGeneration } = useMidenStore.getState();
    const gen = ++fetchGenRef.current;
    setLoadingAccountKey(accountKey);
    setFailed(null, cacheGeneration);

    try {
      const accountIdObj = AccountId.fromHex(accountKey);
      const fetched = await client.getPswapLineagesFor(accountIdObj);
      if (isCurrent() && gen === fetchGenRef.current)
        setLoaded({ accountKey, lineages: fetched }, cacheGeneration);
    } catch (err) {
      if (isCurrent() && gen === fetchGenRef.current)
        setFailed(
          {
            accountKey,
            error: err instanceof Error ? err : new Error(String(err)),
          },
          cacheGeneration
        );
    } finally {
      if (gen === fetchGenRef.current) setLoadingAccountKey(null);
    }
  }, [client, isReady, accountKey]);

  useEffect(() => {
    if (!isReady) return;
    refetch();
    return () => {
      fetchGenRef.current++;
    };
  }, [isReady, refetch]);

  useEffect(() => {
    if (!isReady || !lastSyncTime) return;
    refetch();
    return () => {
      fetchGenRef.current++;
    };
  }, [isReady, lastSyncTime, refetch]);

  return { lineages, isLoading, error, refetch };
}

export type UsePswapLineagesForResult = PswapLineagesResult;
