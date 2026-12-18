import { useCallback, useState } from "react";
import { useMiden } from "../context/MidenProvider";
import { useLatestInvocation } from "./useLatestInvocation";
import type {
  PswapCreateOptions,
  TransactionStage,
  TransactionResult,
} from "../types";
import { DEFAULTS } from "../types";
import { parseAccountId } from "../utils/accountParsing";
import { runExclusiveDirect } from "../utils/runExclusive";
import { getNoteType } from "../utils/noteFilters";
import { toAmount } from "../utils/amounts";

export interface UsePswapCreateResult {
  /** Create a partial-swap (PSWAP) note */
  pswapCreate: (options: PswapCreateOptions) => Promise<TransactionResult>;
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
 * Hook to create a partial-swap (PSWAP) note. The note can be filled by
 * multiple consumers; partial fills emit a remainder PSWAP note.
 *
 * @example
 * ```tsx
 * function CreatePswapButton({ accountId }: { accountId: string }) {
 *   const { pswapCreate, isLoading, stage, error } = usePswapCreate();
 *
 *   const handleCreate = async () => {
 *     const result = await pswapCreate({
 *       accountId,
 *       offeredFaucetId: '0x...',
 *       offeredAmount: 100n,
 *       requestedFaucetId: '0x...',
 *       requestedAmount: 50n,
 *     });
 *     console.log('PSWAP created! TX:', result.transactionId);
 *   };
 *
 *   return (
 *     <button onClick={handleCreate} disabled={isLoading}>
 *       {isLoading ? stage : 'Create PSWAP'}
 *     </button>
 *   );
 * }
 * ```
 */
export function usePswapCreate(): UsePswapCreateResult {
  const { client, isReady, sync, runExclusive, prover } = useMiden();
  const runExclusiveSafe = runExclusive ?? runExclusiveDirect;

  const [result, setResult] = useState<TransactionResult | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [stage, setStage] = useState<TransactionStage>("idle");
  const [error, setError] = useState<Error | null>(null);
  const { begin, current } = useLatestInvocation();

  const pswapCreate = useCallback(
    async (options: PswapCreateOptions): Promise<TransactionResult> => {
      if (!client || !isReady) {
        throw new Error("Miden client is not ready");
      }

      const offeredAmount = toAmount(options.offeredAmount, "pswapCreate");
      const requestedAmount = toAmount(options.requestedAmount, "pswapCreate");
      if (offeredAmount <= 0n) {
        throw new Error("offeredAmount must be greater than 0");
      }
      if (requestedAmount <= 0n) {
        throw new Error("requestedAmount must be greater than 0");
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

        const accountIdObj = parseAccountId(options.accountId);
        const offeredFaucetIdObj = parseAccountId(options.offeredFaucetId);
        const requestedFaucetIdObj = parseAccountId(options.requestedFaucetId);

        setStage("proving");
        const txResult = await runExclusiveSafe(async () => {
          const txRequest = await client.newPswapCreateTransactionRequest(
            accountIdObj,
            offeredFaucetIdObj,
            offeredAmount,
            requestedFaucetIdObj,
            requestedAmount,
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
    pswapCreate,
    result,
    isLoading,
    stage,
    error,
    reset,
  };
}
