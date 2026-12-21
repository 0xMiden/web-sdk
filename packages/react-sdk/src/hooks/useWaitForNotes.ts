import { useCallback } from "react";
import { useMiden } from "../context/MidenProvider";
import {
  AccountId,
  isConsumableNow,
  isStandardPayment,
} from "@miden-sdk/miden-sdk";
import type { ConsumableNoteRecord } from "@miden-sdk/miden-sdk";
import type { WaitForNotesOptions } from "../types";
import { parseAccountId } from "../utils/accountParsing";
import { runExclusiveDirect } from "../utils/runExclusive";

export interface UseWaitForNotesResult {
  /** Wait until an account has payments (P2ID or P2IDE notes) it can consume now */
  waitForConsumableNotes: (
    options: WaitForNotesOptions
  ) => Promise<ConsumableNoteRecord[]>;
}

type ClientWithNotes = {
  syncState: () => Promise<unknown>;
  getConsumableNotes: (accountId?: unknown) => Promise<ConsumableNoteRecord[]>;
};

export function useWaitForNotes(): UseWaitForNotesResult {
  const { client, isReady, runExclusive } = useMiden();
  const runExclusiveSafe = runExclusive ?? runExclusiveDirect;

  const waitForConsumableNotes = useCallback(
    async (options: WaitForNotesOptions): Promise<ConsumableNoteRecord[]> => {
      if (!client || !isReady) {
        throw new Error("Miden client is not ready");
      }

      const timeoutMs = Math.max(0, options.timeoutMs ?? 10_000);
      // A NaN interval would make every sleep a zero-length timer.
      const flooredInterval = Math.max(1, options.intervalMs ?? 1_000);
      const intervalMs = Number.isNaN(flooredInterval)
        ? 1_000
        : flooredInterval;
      const minCount = Math.max(1, options.minCount ?? 1);
      const deadline = Date.now() + timeoutMs;
      // Read once: an AccountId passed in is the caller's handle, and is only
      // read here, never handed to the binding or freed. Free temporary handles
      // returned for strings, Account, or AccountHeader values.
      const parsedAccountId = parseAccountId(options.accountId);
      let accountIdHex: string;
      try {
        accountIdHex = parsedAccountId.toString();
      } finally {
        if (parsedAccountId !== options.accountId) {
          (parsedAccountId as { free?: () => void }).free?.();
        }
      }

      while (Date.now() < deadline) {
        await runExclusiveSafe(() =>
          (client as unknown as ClientWithNotes).syncState()
        );
        // getConsumableNotes takes the AccountId by value and frees it, so each
        // poll hands it a copy of its own: passing the caller's AccountId would
        // free their handle, and the next poll would read a freed one.
        const accountId = AccountId.fromHex(accountIdHex);
        const consumable = (
          await runExclusiveSafe(() =>
            (client as unknown as ClientWithNotes).getConsumableNotes(accountId)
          )
        ).filter(
          (record) =>
            isConsumableNow(record, accountIdHex) && isStandardPayment(record)
        );
        // A block-locked note is not something to stop waiting for: it cannot
        // be consumed yet, and the caller asked for notes it can use.
        if (consumable.length >= minCount) {
          return consumable;
        }

        await new Promise((resolve) =>
          setTimeout(
            resolve,
            Math.max(0, Math.min(intervalMs, deadline - Date.now()))
          )
        );
      }

      throw new Error("Timeout waiting for consumable notes");
    },
    [client, isReady, runExclusiveSafe]
  );

  return { waitForConsumableNotes };
}
