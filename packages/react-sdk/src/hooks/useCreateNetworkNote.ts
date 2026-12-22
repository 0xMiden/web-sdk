import { useCallback, useState } from "react";
import { useMiden } from "../context/MidenProvider";
import { useLatestInvocation } from "./useLatestInvocation";
import {
  AccountStorageRequirements,
  Felt,
  FeltArray,
  ForeignAccount,
  ForeignAccountArray,
  FungibleAsset,
  Note,
  NoteArray,
  NoteAssets,
  NoteMetadata,
  NoteStorage,
  NoteRecipient,
  NoteTag,
  NoteType,
  NetworkAccountTarget,
} from "@miden-sdk/miden-sdk";
import type {
  CreateNetworkNoteOptions,
  NetworkNoteResult,
  TransactionStage,
} from "../types";
import { parseAccountId } from "../utils/accountParsing";
import { runExclusiveDirect } from "../utils/runExclusive";
import { createNoteAttachment } from "../utils/noteAttachment";
import { toAmount } from "../utils/amounts";

export interface UseCreateNetworkNoteResult {
  /** Build + submit a Public custom-script network note. */
  createNetworkNote: (
    options: CreateNetworkNoteOptions
  ) => Promise<NetworkNoteResult>;
  result: NetworkNoteResult | null;
  isLoading: boolean;
  stage: TransactionStage;
  error: Error | null;
  reset: () => void;
}

/**
 * Hook that builds a Public custom-script note carrying a `NetworkAccountTarget`
 * attachment and submits it as an own output note, so a public network account
 * auto-consumes it. Provide exactly one of `recipient` or `script`.
 */
export function useCreateNetworkNote(): UseCreateNetworkNoteResult {
  const { client, isReady, sync, runExclusive, prover } = useMiden();
  const runExclusiveSafe = runExclusive ?? runExclusiveDirect;

  const [result, setResult] = useState<NetworkNoteResult | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [stage, setStage] = useState<TransactionStage>("idle");
  const [error, setError] = useState<Error | null>(null);
  const { begin, current } = useLatestInvocation();

  const createNetworkNote = useCallback(
    async (options: CreateNetworkNoteOptions): Promise<NetworkNoteResult> => {
      if (!client || !isReady) {
        throw new Error("Miden client is not ready");
      }
      if (options.recipient && options.script) {
        throw new Error(
          "createNetworkNote requires exactly one of `recipient` or `script`, not both."
        );
      }
      if (!options.recipient && !options.script) {
        throw new Error(
          "createNetworkNote requires either `recipient` or `script`."
        );
      }

      const epoch = begin();
      setIsLoading(true);
      setStage("executing");
      setError(null);
      setResult(null);

      try {
        const built = await runExclusiveSafe(async () => {
          const senderId = parseAccountId(options.accountId);
          const targetId = parseAccountId(options.target);
          // The constructor takes the hint by value; pass a copy so the
          // caller's hint stays usable for the next note.
          const target = new NetworkAccountTarget(
            targetId,
            options.executionHint?.clone()
          );

          const noteAssets =
            options.assetId != null
              ? new NoteAssets([
                  new FungibleAsset(
                    parseAccountId(options.assetId),
                    toAmount(options.amount ?? 0, "createNetworkNote")
                  ),
                ])
              : new NoteAssets();

          const metadata = new NoteMetadata(
            senderId,
            NoteType.Public,
            NoteTag.withAccountTarget(target.targetId())
          );

          const recipient =
            options.recipient ??
            NoteRecipient.fromScript(
              options.script!,
              new NoteStorage(
                new FeltArray(
                  (options.inputs ?? []).map((value) => new Felt(value))
                )
              )
            );

          const attachments = [target.toAttachment()];
          if (options.attachment) {
            attachments.push(createNoteAttachment(options.attachment));
          }

          const note = Note.withAttachments(
            noteAssets,
            metadata,
            recipient,
            attachments
          );

          const ownOutputs = new NoteArray();
          ownOutputs.push(note); // push keeps `note` valid to return
          // The sender executes this transaction, so its auth procedure is what
          // pays the fee; a bare builder would abort with
          // ERR_FEE_CONVERSION_INFO_MISSING wherever the chain charges.
          // Since 0.17 the kernel prices a NetworkAccountTarget note by calling
          // `estimate_note_fee` on the target, so declare it as a foreign
          // account rather than relying on the client resolving it lazily.
          // That pricing call also caps this transaction at 20 blocks from its
          // reference block; on an expiry rejection the caller must sync before
          // retrying, since neither this hook nor the resource syncs first.
          // `client.transactions.createNetworkNote` does the same; this hook
          // builds its request itself, so it owns the declaration.
          const targetAccounts = new ForeignAccountArray();
          targetAccounts.push(
            ForeignAccount.public(
              target.targetId(),
              new AccountStorageRequirements()
            )
          );

          const builder =
            await client.feeAwareTransactionRequestBuilder(senderId);
          const txRequest = builder
            .withOwnOutputNotes(ownOutputs)
            .withForeignAccounts(targetAccounts)
            .build();

          // Reuse `senderId` (NoteMetadata only borrows it) rather than
          // re-parsing the same account id for submission.
          const txId = prover
            ? await client.submitNewTransactionWithProver(
                senderId,
                txRequest,
                prover
              )
            : await client.submitNewTransaction(senderId, txRequest);

          return { txId: txId.toHex(), note } as NetworkNoteResult;
        });

        if (current(epoch)) setStage("complete");
        if (current(epoch)) setResult(built);
        await sync();
        return built;
      } catch (err) {
        const e = err instanceof Error ? err : new Error(String(err));
        if (current(epoch)) setError(e);
        if (current(epoch)) setStage("idle");
        throw e;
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

  return { createNetworkNote, result, isLoading, stage, error, reset };
}
