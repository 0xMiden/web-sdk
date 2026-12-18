import { useCallback, useRef, useState } from "react";
import { useMiden } from "../context/MidenProvider";
import type {
  TransactionStage,
  TransactionResult,
  ExecuteTransactionOptions,
} from "../types";
import { parseAccountId, parseAddress } from "../utils/accountParsing";
import { runExclusiveDirect } from "../utils/runExclusive";
import { MidenError } from "../utils/errors";
import { useLatestInvocation } from "./useLatestInvocation";
import { proveWithFallback } from "../utils/prover";
import { useMidenStore } from "../store/MidenStore";
import {
  assertAnchorValueUsable,
  resolveTransactionRequest,
} from "../utils/transactions";
import {
  privateOutputNotesOwed,
  readOwedPrivateNotes,
  recipientRef,
  settlePrivateNotes,
} from "../utils/privateNoteDelivery";

export interface UseTransactionResult {
  /** Execute a transaction request end-to-end */
  execute: (options: ExecuteTransactionOptions) => Promise<TransactionResult>;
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
 * Hook to execute arbitrary transaction requests.
 *
 * Always uses the 4-step pipeline (execute → prove → submit → apply)
 * with prover fallback support. When `privateNoteTarget` is set,
 * additionally waits for commit and delivers private output notes.
 *
 * `privateNoteTarget` is checked before anything executes. Once the
 * transaction is submitted, a private note that is not delivered rejects the
 * call with a `PrivateNoteDeliveryError` carrying the transaction id and the
 * delivered and undelivered notes; every note is attempted. The SDK keeps no
 * queue: pass the undelivered notes to `useResendPrivateNotes` to try again.
 *
 * Pass `anchor` to execute against a pinned reference block instead of the
 * current sync height, so a summary signed at that block reproduces exactly.
 * Capture one with `useChainAnchor`. Leave it out for a multisig request from
 * `feeAwareTransactionRequestBuilder`, which declares its bound block and
 * executes at the tip once the client has synced to it. A `withFeeAwareAuth`
 * copy takes no anchor either, but declares no bound block: sync before
 * executing it. An anchor captured for that copy does not track the bound
 * block.
 *
 * Fees: the request is yours to build, so paying the verification fee is yours
 * too. A request assembled from `new TransactionRequestBuilder()` aborts with
 * `ERR_FEE_CONVERSION_INFO_MISSING` on a chain that charges one. The factory
 * form of `request` receives the client, which is where you get a builder that
 * already carries the chain's fee conversion info:
 *
 * ```tsx
 * await execute({
 *   accountId,
 *   request: async (client) =>
 *     (
 *       await client.feeAwareTransactionRequestBuilder(
 *         AccountId.fromHex(accountId)
 *       )
 *     )
 *       .withCustomScript(script)
 *       .build(),
 * });
 * ```
 *
 * The `new*TransactionRequest` constructors attach it themselves, so a factory
 * that delegates to one of those — like the example below — needs nothing extra.
 *
 * @example
 * ```tsx
 * function CustomTransactionButton({ accountId }: { accountId: string }) {
 *   const { execute, isLoading, stage } = useTransaction();
 *
 *   const handleClick = async () => {
 *     await execute({
 *       accountId,
 *       request: (client) =>
 *         client.newSwapTransactionRequest(
 *           AccountId.fromHex(accountId),
 *           AccountId.fromHex("0x..."),
 *           10n,
 *           AccountId.fromHex("0x..."),
 *           5n,
 *           NoteType.Private,
 *           NoteType.Private
 *         ),
 *       privateNoteTarget: "0xrecipient...",
 *     });
 *   };
 *
 *   return (
 *     <button onClick={handleClick} disabled={isLoading}>
 *       {isLoading ? stage : "Run Transaction"}
 *     </button>
 *   );
 * }
 * ```
 */
export function useTransaction(): UseTransactionResult {
  const { client, isReady, sync, runExclusive } = useMiden();
  const runExclusiveSafe = runExclusive ?? runExclusiveDirect;
  const isBusyRef = useRef(false);

  const [result, setResult] = useState<TransactionResult | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [stage, setStage] = useState<TransactionStage>("idle");
  const [error, setError] = useState<Error | null>(null);
  const { begin, current } = useLatestInvocation();

  const execute = useCallback(
    async (options: ExecuteTransactionOptions): Promise<TransactionResult> => {
      if (!client || !isReady) {
        throw new Error("Miden client is not ready");
      }

      if (isBusyRef.current) {
        throw new MidenError(
          "A transaction is already in progress. Await the previous transaction before starting another.",
          { code: "SEND_BUSY" }
        );
      }

      assertAnchorValueUsable(options);

      isBusyRef.current = true;
      const epoch = begin();
      setIsLoading(true);
      setStage("executing");
      setError(null);
      setResult(null);

      try {
        // Rejecting a malformed target here keeps it from failing only after
        // the transaction is submitted.
        const noteTarget =
          options.privateNoteTarget != null
            ? recipientRef(options.privateNoteTarget)
            : null;
        if (noteTarget !== null) parseAddress(noteTarget);

        // Auto-sync before transaction unless opted out
        if (!options.skipSync) {
          await sync();
        }

        // Resolve request outside runExclusiveSafe so the "executing" stage
        // is observable before transitioning to "proving"
        const txRequest = await resolveTransactionRequest(
          options.request,
          client
        );

        // Step 1: Execute
        const txResult = await runExclusiveSafe(() => {
          const accountIdObj = parseAccountId(options.accountId);
          return options.anchor
            ? client.executeTransactionAt(
                accountIdObj,
                txRequest,
                options.anchor
              )
            : client.executeTransaction(accountIdObj, txRequest);
        });

        // Step 2: Prove (with fallback)
        if (current(epoch)) setStage("proving");
        const proverConfig = useMidenStore.getState().config;
        const provenTransaction = await proveWithFallback(
          (resolvedProver) =>
            runExclusiveSafe(() =>
              client.proveTransaction(txResult, resolvedProver)
            ),
          proverConfig
        );

        // Step 3: Submit
        if (current(epoch)) setStage("submitting");
        const submissionHeight = await runExclusiveSafe(() =>
          client.submitProvenTransaction(provenTransaction, txResult)
        );
        const txIdHex = txResult.id().toHex();

        // Step 4: Apply, then deliver private notes if requested. A relay reads
        // the inclusion proof sync stores once the note commits, so it follows
        // the commit wait.
        const apply = () =>
          runExclusiveSafe(() =>
            client.applyTransaction(txResult, submissionHeight)
          );
        if (noteTarget === null) {
          await apply();
        } else {
          await settlePrivateNotes({
            client,
            runExclusiveSafe,
            transactionId: txIdHex,
            owed: readOwedPrivateNotes(() =>
              privateOutputNotesOwed(txResult, noteTarget)
            ),
            apply,
          });
        }

        const txSummary = { transactionId: txIdHex };
        if (current(epoch)) setStage("complete");
        if (current(epoch)) setResult(txSummary);
        await sync();
        return txSummary;
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        if (current(epoch)) setError(error);
        if (current(epoch)) setStage("idle");
        throw error;
      } finally {
        if (current(epoch)) setIsLoading(false);
        isBusyRef.current = false;
      }
    },
    [client, isReady, runExclusive, sync, begin, current]
  );

  const reset = useCallback(() => {
    begin();
    setResult(null);
    setIsLoading(false);
    setStage("idle");
    setError(null);
  }, [begin]);

  return {
    execute,
    result,
    isLoading,
    stage,
    error,
    reset,
  };
}
