import { useCallback, useRef, useState } from "react";
import { useMiden } from "../context/MidenProvider";
import {
  FungibleAsset,
  Note,
  NoteAssets,
  NoteType,
  NoteArray,
} from "@miden-sdk/miden-sdk";
import type {
  MultiSendOptions,
  TransactionStage,
  TransactionResult,
} from "../types";
import { DEFAULTS } from "../types";
import { parseAccountId } from "../utils/accountParsing";
import { createNoteAttachment, emptyAttachment } from "../utils/noteAttachment";
import { MidenError, assertSignerConnected } from "../utils/errors";
import { useLatestInvocation } from "./useLatestInvocation";
import { getNoteType } from "../utils/noteFilters";
import {
  readOwedPrivateNotes,
  recipientRef,
  settlePrivateNotes,
} from "../utils/privateNoteDelivery";
import { proveWithFallback } from "../utils/prover";
import { useMidenStore } from "../store/MidenStore";
import { runExclusiveDirect } from "../utils/runExclusive";
import { toAmount } from "../utils/amounts";

export interface UseMultiSendResult {
  /** Create multiple P2ID output notes in one transaction */
  sendMany: (options: MultiSendOptions) => Promise<TransactionResult>;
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
 * Hook to create a multi-send transaction (multiple P2ID notes).
 *
 * Private notes are relayed to their recipients once the transaction commits,
 * each one attempted whatever happened to the others. If any is not delivered
 * after the transaction was submitted, the call rejects with a
 * `PrivateNoteDeliveryError` carrying the transaction id and the delivered and
 * undelivered notes; pass the undelivered ones to `useResendPrivateNotes`.
 *
 * @example
 * ```tsx
 * function MultiSendButton() {
 *   const { sendMany, isLoading, stage } = useMultiSend();
 *
 *   const handleSend = async () => {
 *     await sendMany({
 *       from: "mtst1...",
 *       assetId: "0x...",
 *       recipients: [
 *         { to: "mtst1...", amount: 100n },
 *         { to: "0x...", amount: 250n },
 *       ],
 *       noteType: "public",
 *     });
 *   };
 *
 *   return (
 *     <button onClick={handleSend} disabled={isLoading}>
 *       {isLoading ? stage : "Multi-send"}
 *     </button>
 *   );
 * }
 * ```
 */
export function useMultiSend(): UseMultiSendResult {
  const { client, isReady, sync, prover, signerConnected } = useMiden();
  const isBusyRef = useRef(false);

  const [result, setResult] = useState<TransactionResult | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [stage, setStage] = useState<TransactionStage>("idle");
  const [error, setError] = useState<Error | null>(null);
  const { begin, current } = useLatestInvocation();

  const sendMany = useCallback(
    async (options: MultiSendOptions): Promise<TransactionResult> => {
      if (!client || !isReady) {
        throw new Error("Miden client is not ready");
      }

      assertSignerConnected(signerConnected);

      if (options.recipients.length === 0) {
        throw new Error("No recipients provided");
      }

      if (isBusyRef.current) {
        throw new MidenError(
          "A send is already in progress. Await the previous send before starting another.",
          { code: "SEND_BUSY" }
        );
      }

      isBusyRef.current = true;
      const epoch = begin();
      setIsLoading(true);
      setStage("executing");
      setError(null);
      setResult(null);

      try {
        // Auto-sync before send unless opted out
        if (!options.skipSync) {
          await sync();
        }

        const noteType = getNoteType(options.noteType ?? DEFAULTS.NOTE_TYPE);

        const outputs = options.recipients.map(
          ({ to, amount, attachment, noteType: recipientNoteType }) => {
            // Create fresh WASM objects per iteration to avoid use-after-consume
            const iterSenderId = parseAccountId(options.from);
            const iterAssetId = parseAccountId(options.assetId);
            const receiverId = parseAccountId(to);
            const assets = new NoteAssets([
              new FungibleAsset(iterAssetId, toAmount(amount, "sendMany")),
            ]);
            const resolvedNoteType = recipientNoteType
              ? getNoteType(recipientNoteType)
              : noteType;
            const noteAttachment =
              attachment !== undefined && attachment !== null
                ? createNoteAttachment(attachment)
                : emptyAttachment();
            const note = Note.createP2IDNote(
              iterSenderId,
              receiverId,
              assets,
              resolvedNoteType,
              noteAttachment
            );
            return {
              note,
              to: recipientRef(to),
              noteType: resolvedNoteType,
            };
          }
        );

        // NoteArray constructor consumes its elements via Vec<Note>; use
        // push(&note) so each output.note handle stays valid for reading the
        // owed note ids below.
        const ownOutputs = new NoteArray();
        for (const o of outputs) {
          ownOutputs.push(o.note);
        }
        // The sender executes this transaction, so its auth procedure is what
        // pays the fee; a bare builder would abort with
        // ERR_FEE_CONVERSION_INFO_MISSING wherever the chain charges.
        //
        // These two run serialized only by the proxy's own per-call lock:
        // `feeAwareTransactionRequestBuilder` is a WRITE_METHOD and
        // `executeTransaction` is an explicitly serialized wrapper, so neither is
        // raw-bound and neither can alias the client. That rules out the aliasing
        // panic, not a state change between them — and the AsyncLock the other
        // send hooks hold would not close that gap either, since the provider
        // drives auto-sync outside it. The window is real but narrow: the builder
        // reads the verification base fee at the store's current sync height
        // while execution resolves fee parameters from the reference block, so a
        // sync that moves the base fee across zero in between leaves the request
        // carrying info the execution no longer wants, or wanting info it does
        // not carry.
        const txSenderId = parseAccountId(options.from);
        const builder =
          await client.feeAwareTransactionRequestBuilder(txSenderId);
        const txRequest = builder.withOwnOutputNotes(ownOutputs).build();

        const txResult = await client.executeTransaction(txSenderId, txRequest);

        if (current(epoch)) setStage("proving");
        const proverConfig = useMidenStore.getState().config;
        const provenTransaction = await proveWithFallback(
          (resolvedProver) =>
            runExclusiveDirect(() =>
              client.proveTransaction(txResult, resolvedProver)
            ),
          proverConfig
        );

        if (current(epoch)) setStage("submitting");
        const submissionHeight = await client.submitProvenTransaction(
          provenTransaction,
          txResult
        );

        // Read once the transaction is submitted, so a failure from here on
        // still reports which transaction it was.
        const txIdHex = txResult.id().toHex();

        const apply = () => client.applyTransaction(txResult, submissionHeight);
        const privateOutputs = outputs.filter(
          (o) => o.noteType === NoteType.Private
        );
        if (privateOutputs.length > 0) {
          await settlePrivateNotes({
            client,
            runExclusiveSafe: runExclusiveDirect,
            transactionId: txIdHex,
            owed: readOwedPrivateNotes(() =>
              privateOutputs.map((o) => ({
                noteId: o.note.id().toString(),
                to: o.to,
              }))
            ),
            apply,
          });
        } else {
          await apply();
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
    [client, isReady, prover, signerConnected, sync, begin, current]
  );

  const reset = useCallback(() => {
    begin();
    setResult(null);
    setIsLoading(false);
    setStage("idle");
    setError(null);
  }, [begin]);

  return {
    sendMany,
    result,
    isLoading,
    stage,
    error,
    reset,
  };
}
