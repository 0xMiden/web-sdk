import { act, renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { useMiden } from "../../context/MidenProvider";
import { AsyncLock } from "../../utils/asyncLock";
import {
  createMockTransactionId,
  createMockWebClient,
} from "../mocks/miden-sdk";

interface MutationState {
  result: unknown;
  error: Error | null;
  isLoading: boolean;
  stage?: string;
  reset: () => void;
}

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

export function mutationStateCases<Hook extends MutationState>({
  useMutation,
  invoke,
  configureClient,
  invalid = [],
  submission = "submitNewTransaction",
  success = createMockTransactionId("0xfirst"),
  overlap = true,
}: {
  useMutation: () => Hook;
  invoke: (hook: Hook) => Promise<unknown>;
  configureClient?: () => Parameters<typeof createMockWebClient>[0];
  invalid?: Array<[(hook: Hook) => Promise<unknown>, string]>;
  submission?:
    | "submitNewTransaction"
    | "submitNewTransactionBatch"
    | "submitProvenTransaction"
    | "executeProgram";
  success?: unknown;
  overlap?: boolean;
}) {
  function setup() {
    const submit = vi.fn();
    const client = createMockWebClient({
      ...configureClient?.(),
      [submission]: submit,
    });
    const sync = vi.fn().mockResolvedValue(undefined);
    const lock = new AsyncLock();
    (useMiden as ReturnType<typeof vi.fn>).mockReturnValue({
      client,
      isReady: true,
      signerConnected: true,
      sync,
      runExclusive: lock.runExclusive.bind(lock),
    });
    return { submit, sync, ...renderHook(useMutation) };
  }

  it("clears the previous result when the next accepted call fails", async () => {
    const { result, submit } = setup();
    const failure = new Error("second action failed");
    submit.mockResolvedValueOnce(success).mockRejectedValueOnce(failure);

    await act(async () => {
      await invoke(result.current);
    });
    const previous = result.current.result;
    expect(previous).not.toBeNull();

    for (const [rejectBeforeStart, message] of invalid) {
      await act(async () => {
        await expect(rejectBeforeStart(result.current)).rejects.toThrow(
          message
        );
      });
      expect(result.current.result).toBe(previous);
    }

    await act(async () => {
      await expect(invoke(result.current)).rejects.toBe(failure);
    });
    expect(result.current.error).toBe(failure);
    expect(result.current.result).toBeNull();
  });

  // A single call and a reset, so it applies to hooks that refuse overlapping calls too.
  it.each(["success", "failure"] as const)(
    "keeps state reset when an already submitted call ends in %s",
    async (outcome) => {
      const { result, submit } = setup();
      const pending = deferred<unknown>();
      submit.mockReturnValueOnce(pending.promise);
      let action!: Promise<unknown>;

      await act(async () => {
        action = invoke(result.current);
      });
      act(() => result.current.reset());
      const resetStage = result.current.stage;
      await act(async () => {
        if (outcome === "success") {
          pending.resolve(success);
          await expect(action).resolves.not.toBeNull();
        } else {
          const failure = new Error("submitted action failed");
          const rejection = expect(action).rejects.toBe(failure);
          pending.reject(failure);
          await rejection;
        }
      });

      expect(result.current.result).toBeNull();
      expect(result.current.error).toBeNull();
      expect(result.current.isLoading).toBe(false);
      expect(result.current.stage).toBe(resetStage);
    }
  );

  if (!overlap) return;

  it.each(["success", "failure"] as const)(
    "keeps the newer pending state after an older %s",
    async (olderOutcome) => {
      const { result, submit, sync } = setup();
      const first = deferred<unknown>();
      const second = deferred<unknown>();
      submit
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(second.promise);
      let older!: Promise<unknown>;
      let newer!: Promise<unknown>;

      await act(async () => {
        older = invoke(result.current);
        newer = invoke(result.current);
      });
      const pendingStage = result.current.stage;

      await act(async () => {
        if (olderOutcome === "success") {
          first.resolve(success);
          await expect(older).resolves.not.toBeNull();
        } else {
          const failure = new Error("older action failed");
          const rejection = expect(older).rejects.toBe(failure);
          first.reject(failure);
          await rejection;
        }
      });
      const pendingState = result.current;
      const syncCalls = sync.mock.calls.length;

      await act(async () => {
        const failure = new Error("newer action failed");
        const rejection = expect(newer).rejects.toBe(failure);
        second.reject(failure);
        await rejection;
      });
      expect(pendingState.result).toBeNull();
      expect(pendingState.error).toBeNull();
      expect(pendingState.isLoading).toBe(true);
      expect(pendingState.stage).toBe(pendingStage);
      expect(syncCalls).toBe(olderOutcome === "success" ? 1 : 0);
      expect(result.current.result).toBeNull();
      expect(result.current.isLoading).toBe(false);
    }
  );
}
