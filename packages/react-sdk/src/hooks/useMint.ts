import { useCallback, useState } from "react";
import { useMiden } from "../context/MidenProvider";
import { useLatestInvocation } from "./useLatestInvocation";
import type {
  MintOptions,
  TransactionStage,
  TransactionResult,
} from "../types";
import { DEFAULTS } from "../types";
import { parseAccountId } from "../utils/accountParsing";
import { runExclusiveDirect } from "../utils/runExclusive";
import { getNoteType } from "../utils/noteFilters";
import { toAmount } from "../utils/amounts";

export interface UseMintResult {
  /** Mint tokens from a faucet to a target account */
  mint: (options: MintOptions) => Promise<TransactionResult>;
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
 * Hook to mint tokens from a faucet.
 *
 * @example
 * ```tsx
 * function MintButton({ faucetId, targetAccountId }: Props) {
 *   const { mint, isLoading, stage, error } = useMint();
 *
 *   const handleMint = async () => {
 *     try {
 *       const result = await mint({
 *         faucetId,
 *         targetAccountId,
 *         amount: 1000n,
 *       });
 *       console.log('Minted! TX:', result.transactionId);
 *     } catch (err) {
 *       console.error('Mint failed:', err);
 *     }
 *   };
 *
 *   return (
 *     <button onClick={handleMint} disabled={isLoading}>
 *       {isLoading ? stage : 'Mint Tokens'}
 *     </button>
 *   );
 * }
 * ```
 */
export function useMint(): UseMintResult {
  const { client, isReady, sync, runExclusive, prover } = useMiden();
  const runExclusiveSafe = runExclusive ?? runExclusiveDirect;

  const [result, setResult] = useState<TransactionResult | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [stage, setStage] = useState<TransactionStage>("idle");
  const [error, setError] = useState<Error | null>(null);
  const { begin, current } = useLatestInvocation();

  const mint = useCallback(
    async (options: MintOptions): Promise<TransactionResult> => {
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

        // Convert string IDs to AccountId objects
        const targetAccountIdObj = parseAccountId(options.targetAccountId);
        const faucetIdObj = parseAccountId(options.faucetId);

        setStage("proving");
        const txResult = await runExclusiveSafe(async () => {
          const txRequest = await client.newMintTransactionRequest(
            targetAccountIdObj,
            faucetIdObj,
            noteType,
            toAmount(options.amount, "mint")
          );

          const txId = prover
            ? await client.submitNewTransactionWithProver(
                faucetIdObj,
                txRequest,
                prover
              )
            : await client.submitNewTransaction(faucetIdObj, txRequest);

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
    mint,
    result,
    isLoading,
    stage,
    error,
    reset,
  };
}
