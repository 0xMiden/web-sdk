import { useCallback, useState } from "react";
import { useMiden } from "../context/MidenProvider";
import { useLatestInvocation } from "./useLatestInvocation";
import type {
  PswapCancelByOrderOptions,
  TransactionStage,
  TransactionResult,
} from "../types";
import { runExclusiveDirect } from "../utils/runExclusive";

export interface UsePswapCancelByOrderResult {
  /** Cancel a PSWAP lineage by its stable order id, reclaiming the unfilled offered asset. */
  pswapCancelByOrder: (
    options: PswapCancelByOrderOptions
  ) => Promise<TransactionResult>;
  /** The transaction result */
  result: TransactionResult | null;
  /** Whether the transaction is in progress */
  isLoading: boolean;
  /** Current stage of the transaction */
  stage: TransactionStage;
  /** Error if transaction failed */
  error: Error | null;
  /** Reset the hook state */
  reset: () => void;
}

/**
 * Hook to cancel a PSWAP lineage by its stable order id and reclaim the
 * unfilled offered asset on the lineage's current tip. Unlike
 * {@link usePswapCancel}, the creator account and tip note are resolved from
 * the locally tracked lineage, so only the order id is required.
 *
 * The request is resolved and built inside miden-client, so the SDK never
 * attaches fee conversion info to it. On a chain that charges a verification
 * fee the outcome depends on the creator's auth component: a single-sig creator
 * is rescued by miden-client, which injects native 1:1 conversion info when the
 * auth argument is empty, and pays normally; a multisig or guarded-multisig
 * creator fails with `FeeConversionInfoRequired`. Cancel by note with
 * {@link usePswapCancel} there instead — it commits conversion info against the
 * creator before submitting.
 *
 * @example
 * ```tsx
 * function CancelOrderButton({ orderId }: { orderId: string }) {
 *   const { pswapCancelByOrder, isLoading, stage } = usePswapCancelByOrder();
 *   return (
 *     <button onClick={() => pswapCancelByOrder({ orderId })} disabled={isLoading}>
 *       {isLoading ? stage : "Cancel order"}
 *     </button>
 *   );
 * }
 * ```
 */
export function usePswapCancelByOrder(): UsePswapCancelByOrderResult {
  const { client, isReady, sync, runExclusive, prover } = useMiden();
  const runExclusiveSafe = runExclusive ?? runExclusiveDirect;

  const [result, setResult] = useState<TransactionResult | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [stage, setStage] = useState<TransactionStage>("idle");
  const [error, setError] = useState<Error | null>(null);
  const { begin, current } = useLatestInvocation();

  const pswapCancelByOrder = useCallback(
    async (options: PswapCancelByOrderOptions): Promise<TransactionResult> => {
      if (!client || !isReady) {
        throw new Error("Miden client is not ready");
      }

      const epoch = begin();
      setIsLoading(true);
      setStage("executing");
      setError(null);
      setResult(null);

      try {
        const orderId = String(options.orderId);

        setStage("proving");
        const txResult = await runExclusiveSafe(async () => {
          const lineage = await client.getPswapLineage(orderId);
          if (!lineage) {
            throw new Error(`No PSWAP lineage tracked for order ${orderId}`);
          }
          const accountIdObj = lineage.creatorAccountId();

          // Terminal-state guard lives in the WASM `buildPswapCancelByOrder`
          // binding (the shared layer), so it can't be bypassed here; it
          // throws before any tx is submitted.
          const txRequest = await client.buildPswapCancelByOrder(orderId);

          const txId = prover
            ? await client.submitNewTransactionWithProver(
                accountIdObj,
                txRequest,
                prover
              )
            : await client.submitNewTransaction(accountIdObj, txRequest);

          return { transactionId: txId.toHex() };
        });

        if (current(epoch)) setResult(txResult);

        // Stage flips to "complete" AFTER `sync()` so consumers don't briefly
        // observe stage === "complete" while the tracked lineage still reads
        // Active — `usePswapLineage*` only refetch when sync bumps
        // `lastSyncTime`, so we wait for that signal to land first.
        await sync();
        if (current(epoch)) setStage("complete");

        return txResult;
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        if (current(epoch)) setError(error);
        if (current(epoch)) setStage("idle");
        throw error;
        /* v8 ignore next 1 — V8 counts } finally { as a branch for the exception-entry path */
      } finally {
        if (current(epoch)) setIsLoading(false);
      }
    },
    [client, isReady, prover, runExclusive, sync, begin, current]
  );

  const reset = useCallback(() => {
    begin();
    setResult(null);
    setIsLoading(false);
    setStage("idle");
    setError(null);
  }, [begin]);

  return {
    pswapCancelByOrder,
    result,
    isLoading,
    stage,
    error,
    reset,
  };
}
