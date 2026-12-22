import { useCallback, useEffect, useRef, useState } from "react";
import { useMiden } from "../context/MidenProvider";
import type { TransactionSummary, PreviewTransactionOptions } from "../types";
import { parseAccountId } from "../utils/accountParsing";
import { runExclusiveDirect } from "../utils/runExclusive";
import { MidenError } from "../utils/errors";
import type { CodedError } from "../utils/errors";
import { resolveTransactionRequest } from "../utils/transactions";

export interface UsePreviewResult {
  /** Derive the transaction summary awaiting authorization */
  preview: (options: PreviewTransactionOptions) => Promise<TransactionSummary>;
  /** The most recently derived summary */
  summary: TransactionSummary | null;
  /** Whether a preview is in progress */
  isPreviewing: boolean;
  /** Error if the preview failed. Carries `code` for the cases documented below. */
  error: CodedError | null;
  /** Clear the derived summary and error. Does not cancel a running preview. */
  reset: () => void;
}

/**
 * Hook to dry-run a transaction and obtain the {@link TransactionSummary} the
 * account is being asked to authorize, without submitting anything.
 *
 * The summary only exists while authorization is pending — it is produced when
 * the account's auth procedure aborts with the unauthorized event, e.g. a
 * multisig below its signing threshold. A transaction that is already fully
 * authorized produces no summary, and this rejects with an error whose `code`
 * is `"TRANSACTION_ALREADY_AUTHORIZED"`; use `useTransaction` to submit it.
 * That code comes from the client rather than this package, so on Node it
 * prefixes the message instead of appearing as a property.
 *
 * Also rejects with `code: "OPERATION_BUSY"` if a preview is already running,
 * and `code: "STALE_CLIENT"` if the client is swapped mid-call. Both originate
 * here and are always properties.
 *
 * The request is yours, so paying protocol 0.16's verification fee is too.
 * miden-client settles it in the chain's native fee asset at rate 1/1 and
 * commits that itself, so an ordinary account needs nothing; a multisig reuses
 * the fee conversion salt as its summary's replay guard, so miden-client will
 * not invent one and the request rejects with `FeeConversionInfoRequired`.
 * Build those from `client.feeAwareTransactionRequestBuilder(account)` rather
 * than `new TransactionRequestBuilder()`, or add the auth args to a finished
 * request you did not build with `client.withFeeAwareAuth(request, account)`.
 *
 * Preview the request you will submit, not a rebuild of it. That salt is drawn
 * fresh on every build, and the multisig auth procedure uses the auth argument
 * derived from it as the summary's replay guard — so a summary taken over one
 * build does not authorize another.
 *
 * Runs the transaction in the VM on the main thread — unlike
 * `useTransaction().execute`, this is not offloaded to the worker (matching the
 * client's `executeForSummary`), so it blocks the UI for the duration and
 * queues other client calls behind it.
 *
 * A returned summary proves the request and summary agree; it does not prove
 * intent. Its commitment covers the layout version, metadata (block number and
 * expiration delta), user params, account delta, note commitments, code-patch
 * commitment, reference block (the bound block, for a multisig), and logs
 * commitment - not the transaction script or advice inputs. Note that
 * `expirationDelta()` returns 0 to mean no expiration was set, not that it has
 * already expired.
 *
 * The summary is derived at the local sync height. A summary that binds the
 * reference block commitment therefore reproduces on another client only while
 * both clients are at the same sync height.
 *
 * A multisig request built by `feeAwareTransactionRequestBuilder` is the
 * exception. Its summary binds the block its auth args name, which miden-client
 * tracks when it executes the request, so it reproduces at the local tip once
 * this client has synced to at least that block (the largest of
 * `request.blockNumbers()`); below it the preview fails with "requested block N
 * is after transaction reference block M". A request from `withFeeAwareAuth`
 * does not declare that block, so sync before previewing or executing it.
 * This hook does not sync first. Call `sync()` from `useMiden()` before
 * previewing a received proposal, then confirm `client.getSyncHeight()` is at
 * least that block: the provider's sync returns early while another sync runs.
 *
 * @example
 * ```tsx
 * function VerifyProposal({ accountId, request, expected }: Props) {
 *   const { preview, isPreviewing } = usePreview();
 *
 *   const verify = async () => {
 *     const summary = await preview({ accountId, request });
 *     const matches =
 *       summary.toCommitment().toHex() === expected.toCommitment().toHex();
 *     if (matches) await sign(summary);
 *   };
 *
 *   return <button onClick={verify} disabled={isPreviewing}>Verify</button>;
 * }
 * ```
 */
export function usePreview(): UsePreviewResult {
  const { client, isReady, runExclusive } = useMiden();
  const runExclusiveSafe = runExclusive ?? runExclusiveDirect;
  const isBusyRef = useRef(false);
  const clientRef = useRef(client);

  const [summary, setSummary] = useState<TransactionSummary | null>(null);
  const [isPreviewing, setIsPreviewing] = useState(false);
  const [error, setError] = useState<CodedError | null>(null);

  const preview = useCallback(
    async (options: PreviewTransactionOptions): Promise<TransactionSummary> => {
      if (!client || !isReady) {
        throw new Error("Miden client is not ready");
      }

      if (isBusyRef.current) {
        throw new MidenError(
          "A preview is already in progress. Await the previous preview before starting another.",
          { code: "OPERATION_BUSY" }
        );
      }

      isBusyRef.current = true;
      setIsPreviewing(true);
      setError(null);

      try {
        const txRequest = await resolveTransactionRequest(
          options.request,
          client
        );
        const derived = await runExclusiveSafe(() => {
          const accountIdObj = parseAccountId(options.accountId);
          return client.executeForSummary(accountIdObj, txRequest);
        });
        if (clientRef.current !== client) {
          throw new MidenError(
            "The client changed while the summary was being derived; re-derive it on the new chain.",
            { code: "STALE_CLIENT" }
          );
        }
        setSummary(derived);
        return derived;
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        // Anything the client we left produced — including a plain failure —
        // is an artifact of that chain, so it belongs in the rejection but not
        // in the state the swap just cleared.
        if (clientRef.current === client) {
          setError(error);
        }
        throw error;
      } finally {
        setIsPreviewing(false);
        isBusyRef.current = false;
      }
    },
    [client, isReady, runExclusiveSafe]
  );

  // Deliberately leaves `isPreviewing` alone: reset clears results, it does not
  // cancel a running preview. Forcing the flag to false would re-enable a
  // button that the busy guard still rejects.
  const reset = useCallback(() => {
    setSummary(null);
    setError(null);
  }, []);

  // A summary binds the reference block commitment, so it does not carry over
  // to another chain.
  useEffect(() => {
    clientRef.current = client;
    setSummary(null);
    setError(null);
  }, [client]);

  return {
    preview,
    summary,
    isPreviewing,
    error,
    reset,
  };
}
