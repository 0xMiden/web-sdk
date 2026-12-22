import { useCallback, useState } from "react";
import { useMiden } from "../context/MidenProvider";
import { useLatestInvocation } from "./useLatestInvocation";
import { NoteFilter, NoteFilterTypes, NoteId } from "@miden-sdk/miden-sdk";
import type { Note, InputNoteRecord } from "@miden-sdk/miden-sdk";
import type {
  ConsumeOptions,
  TransactionStage,
  TransactionResult,
} from "../types";
import { freeLive, parseAccountId } from "../utils/accountParsing";
import { copyNote } from "../utils/notes";
import { runExclusiveDirect } from "../utils/runExclusive";

export interface UseConsumeResult {
  /** Consume one or more notes */
  consume: (options: ConsumeOptions) => Promise<TransactionResult>;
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
 * Hook to consume notes with an account.
 *
 * Consuming runs each note's script. A P2ID or P2IDE payment moves its assets
 * into the account; a note running another script can also move assets out.
 * Check `isStandardPayment(record)` first when the note's origin is unknown.
 *
 * @example
 * ```tsx
 * function ConsumeNotesButton({ accountId, notes }: Props) {
 *   const { consume, isLoading, stage, error } = useConsume();
 *
 *   const handleConsume = async () => {
 *     try {
 *       const result = await consume({
 *         accountId,
 *         notes,
 *       });
 *       console.log('Consumed! TX:', result.transactionId);
 *     } catch (err) {
 *       console.error('Consume failed:', err);
 *     }
 *   };
 *
 *   return (
 *     <button onClick={handleConsume} disabled={isLoading}>
 *       {isLoading ? stage : 'Claim Notes'}
 *     </button>
 *   );
 * }
 * ```
 */
export function useConsume(): UseConsumeResult {
  const { client, isReady, sync, runExclusive, prover } = useMiden();
  const runExclusiveSafe = runExclusive ?? runExclusiveDirect;

  const [result, setResult] = useState<TransactionResult | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [stage, setStage] = useState<TransactionStage>("idle");
  const [error, setError] = useState<Error | null>(null);
  const { begin, current } = useLatestInvocation();

  const consume = useCallback(
    async (options: ConsumeOptions): Promise<TransactionResult> => {
      if (!client || !isReady) {
        throw new Error("Miden client is not ready");
      }

      if (options.notes.length === 0) {
        throw new Error("No notes provided");
      }

      const epoch = begin();
      setIsLoading(true);
      setStage("executing");
      setError(null);
      setResult(null);

      try {
        // Convert account ID string to AccountId object
        const accountIdObj = parseAccountId(options.accountId);

        setStage("proving");
        const txResult = await runExclusiveSafe(async () => {
          // Resolve each input to a Note object, preserving original order:
          // - InputNoteRecord (has .toNote()) → unwrap via .toNote()
          // - Note (has .id() but not .toNote()) → copy
          // - string → look up from store by hex ID
          // - NoteId → copy, then look up from store
          //
          // NoteFilter and newConsumeTransactionRequest take their NoteIds and
          // Notes by value and free them, so a Note or NoteId the caller
          // passed is copied to stay usable, for example to retry.
          const resolved: Note[] = new Array(options.notes.length);
          const lookupIndices: number[] = [];
          const lookupIds: NoteId[] = [];
          let lookupIdsMoved = false;
          let filter: NoteFilter | undefined;
          let filterMoved = false;
          let notesMoved = false;

          let txRequest;
          try {
            for (let i = 0; i < options.notes.length; i++) {
              const item = options.notes[i];
              if (typeof item === "string") {
                lookupIndices.push(i);
                lookupIds.push(NoteId.fromHex(item));
              } else if (
                item !== null &&
                typeof item === "object" &&
                typeof (item as InputNoteRecord).toNote === "function"
              ) {
                resolved[i] = (item as InputNoteRecord).toNote();
              } else if (
                item !== null &&
                typeof item === "object" &&
                typeof (item as Note).id === "function"
              ) {
                resolved[i] = copyNote(item as Note);
              } else {
                lookupIndices.push(i);
                lookupIds.push(NoteId.fromHex((item as NoteId).toString()));
              }
            }

            if (lookupIds.length > 0) {
              // Snapshot id strings before handing the array to NoteFilter
              const lookupIdStrings = lookupIds.map((id) => id.toString());
              filter = new NoteFilter(NoteFilterTypes.List, lookupIds);
              lookupIdsMoved = true;
              const noteRecords = await client.getInputNotes(filter);
              filterMoved = true;

              if (noteRecords.length !== lookupIdStrings.length) {
                throw new Error(
                  "Some notes could not be found for provided IDs"
                );
              }

              // Match returned records back to their original positions by ID.
              // `InputNoteRecord.id()` is now `NoteId | undefined` on the 0.15
              // surface (partial / metadata-less notes have no id); records
              // returned from a list-by-id lookup always carry one, so a
              // missing id here is a degenerate Store invariant violation.
              const recordById = new Map(
                noteRecords.map((r) => {
                  const id = r.id();
                  if (!id) {
                    throw new Error(
                      "getInputNotes returned a record without a note id"
                    );
                  }
                  return [id.toString(), r];
                })
              );
              for (let j = 0; j < lookupIndices.length; j++) {
                const record = recordById.get(lookupIdStrings[j]);
                if (!record) {
                  throw new Error(
                    "Some notes could not be found for provided IDs"
                  );
                }
                resolved[lookupIndices[j]] = record.toNote();
              }
            }

            const notes = resolved;

            // Naming the consuming account lets the request omit fee conversion
            // info for auth components that cannot read it.
            txRequest = await client.newConsumeTransactionRequest(
              notes,
              accountIdObj
            );
            notesMoved = true;
          } finally {
            if (!lookupIdsMoved) {
              for (const id of lookupIds) freeLive(id);
            }
            if (filter && !filterMoved) {
              freeLive(filter);
            }
            if (!notesMoved) {
              for (const note of resolved) freeLive(note);
            }
          }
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
    consume,
    result,
    isLoading,
    stage,
    error,
    reset,
  };
}
