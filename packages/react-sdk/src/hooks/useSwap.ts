import { useCallback, useState } from "react";
import { useMiden } from "../context/MidenProvider";
import { useLatestInvocation } from "./useLatestInvocation";
import type {
  SwapOptions,
  TransactionStage,
  TransactionResult,
} from "../types";
import { DEFAULTS } from "../types";
import { parseAccountId } from "../utils/accountParsing";
import { runExclusiveDirect } from "../utils/runExclusive";
import { getNoteType } from "../utils/noteFilters";
import { toAmount } from "../utils/amounts";

export interface UseSwapResult {
  /** Create an atomic swap offer */
  swap: (options: SwapOptions) => Promise<TransactionResult>;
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
 * Hook to create atomic swap transactions.
 *
 * @example
 * ```tsx
 * function SwapButton({ accountId }: { accountId: string }) {
 *   const { swap, isLoading, stage, error } = useSwap();
 *
 *   const handleSwap = async () => {
 *     try {
 *       const result = await swap({
 *         accountId,
 *         offeredFaucetId: '0x...', // Token A
 *         offeredAmount: 100n,
 *         requestedFaucetId: '0x...', // Token B
 *         requestedAmount: 50n,
 *       });
 *       console.log('Swap created! TX:', result.transactionId);
 *     } catch (err) {
 *       console.error('Swap failed:', err);
 *     }
 *   };
 *
 *   return (
 *     <button onClick={handleSwap} disabled={isLoading}>
 *       {isLoading ? stage : 'Create Swap'}
 *     </button>
 *   );
 * }
 * ```
 */
export function useSwap(): UseSwapResult {
  const { client, isReady, sync, runExclusive, prover } = useMiden();
  const runExclusiveSafe = runExclusive ?? runExclusiveDirect;

  const [result, setResult] = useState<TransactionResult | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [stage, setStage] = useState<TransactionStage>("idle");
  const [error, setError] = useState<Error | null>(null);
  const { begin, current } = useLatestInvocation();

  const swap = useCallback(
    async (options: SwapOptions): Promise<TransactionResult> => {
      if (!client || !isReady) {
        throw new Error("Miden client is not ready");
      }

      const epoch = begin();
      setIsLoading(true);
      setStage("executing");
      setError(null);
      setResult(null);

      try {
        const noteType = getNoteType(options.noteType ?? DEFAULTS.NOTE_TYPE);
        const paybackNoteType = getNoteType(
          options.paybackNoteType ?? DEFAULTS.NOTE_TYPE
        );

        // Convert string IDs to AccountId objects
        const accountIdObj = parseAccountId(options.accountId);
        const offeredFaucetIdObj = parseAccountId(options.offeredFaucetId);
        const requestedFaucetIdObj = parseAccountId(options.requestedFaucetId);

        setStage("proving");
        const txResult = await runExclusiveSafe(async () => {
          const txRequest = await client.newSwapTransactionRequest(
            accountIdObj,
            offeredFaucetIdObj,
            toAmount(options.offeredAmount, "swap"),
            requestedFaucetIdObj,
            toAmount(options.requestedAmount, "swap"),
            noteType,
            paybackNoteType
          );

          const txId = prover
            ? await client.submitNewTransactionWithProver(
                accountIdObj,
                txRequest,
                prover
              )
            : await client.submitNewTransaction(accountIdObj, txRequest);

          return { transactionId: txId.toHex() };
        });

        if (current(epoch)) setStage("complete");
        if (current(epoch)) setResult(txResult);

        await sync();

        return txResult;
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        if (current(epoch)) setError(error);
        if (current(epoch)) setStage("idle");
        throw error;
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
    swap,
    result,
    isLoading,
    stage,
    error,
    reset,
  };
}
