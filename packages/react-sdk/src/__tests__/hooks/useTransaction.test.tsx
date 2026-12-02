import { describe, it, expect, vi, beforeEach } from "vitest";
import { mutationStateCases } from "./mutationStateCases";
import { renderHook, act, waitFor } from "@testing-library/react";
import { useTransaction } from "../../hooks/useTransaction";
import { useMiden } from "../../context/MidenProvider";
import { useMidenStore } from "../../store/MidenStore";
import {
  NoteType,
  TransactionFilter,
  TransactionId,
} from "@miden-sdk/miden-sdk";
import {
  createMockWebClient,
  createMockTransactionId,
  createMockTransactionRequest,
  createMockTransactionResult,
  createMockNote,
  createMockOutputNote,
  createMockChainAnchor,
} from "../mocks/miden-sdk";

// Mock useMiden
vi.mock("../../context/MidenProvider", () => ({
  useMiden: vi.fn(),
}));

const mockUseMiden = useMiden as ReturnType<typeof vi.fn>;

beforeEach(() => {
  useMidenStore.getState().reset();
  vi.clearAllMocks();
});

describe("useTransaction", () => {
  describe("initial state", () => {
    it("should return initial state", () => {
      mockUseMiden.mockReturnValue({
        client: null,
        isReady: false,
        sync: vi.fn(),
      });

      const { result } = renderHook(() => useTransaction());

      expect(result.current.result).toBeNull();
      expect(result.current.isLoading).toBe(false);
      expect(result.current.stage).toBe("idle");
      expect(result.current.error).toBeNull();
      expect(typeof result.current.execute).toBe("function");
      expect(typeof result.current.reset).toBe("function");
    });
  });

  describe("execute transaction", () => {
    it("should throw error when client is not ready", async () => {
      mockUseMiden.mockReturnValue({
        client: null,
        isReady: false,
        sync: vi.fn(),
      });

      const { result } = renderHook(() => useTransaction());

      await expect(
        result.current.execute({
          accountId: "0xaccount",
          request: createMockTransactionRequest(),
        })
      ).rejects.toThrow("Miden client is not ready");
    });

    it("should execute transaction using 4-step pipeline", async () => {
      const mockTxResult = createMockTransactionResult("0xtx456");
      const mockSync = vi.fn().mockResolvedValue(undefined);
      const mockClient = createMockWebClient({
        executeTransaction: vi.fn().mockResolvedValue(mockTxResult),
        proveTransaction: vi.fn().mockResolvedValue({}),
        submitProvenTransaction: vi.fn().mockResolvedValue(100),
        applyTransaction: vi.fn().mockResolvedValue({}),
      });

      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
        sync: mockSync,
      });

      const { result } = renderHook(() => useTransaction());

      const request = createMockTransactionRequest();
      let txResult;
      await act(async () => {
        txResult = await result.current.execute({
          accountId: "0xaccount",
          request,
        });
      });

      expect(txResult).toEqual({ transactionId: "0xtx456" });
      expect(result.current.result).toEqual({ transactionId: "0xtx456" });
      expect(result.current.stage).toBe("complete");
      expect(mockClient.executeTransaction).toHaveBeenCalled();
      expect(mockClient.proveTransaction).toHaveBeenCalled();
      expect(mockClient.submitProvenTransaction).toHaveBeenCalled();
      expect(mockClient.applyTransaction).toHaveBeenCalled();
      expect(mockClient.submitNewTransaction).not.toHaveBeenCalled();
      expect(mockSync).toHaveBeenCalled();
    });

    it("should execute transaction with request factory", async () => {
      const mockTxResult = createMockTransactionResult("0xtx789");
      const mockClient = createMockWebClient({
        executeTransaction: vi.fn().mockResolvedValue(mockTxResult),
        proveTransaction: vi.fn().mockResolvedValue({}),
        submitProvenTransaction: vi.fn().mockResolvedValue(100),
        applyTransaction: vi.fn().mockResolvedValue({}),
      });
      const requestFactory = vi
        .fn()
        .mockResolvedValue(createMockTransactionRequest());

      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
        sync: vi.fn().mockResolvedValue(undefined),
      });

      const { result } = renderHook(() => useTransaction());

      await act(async () => {
        await result.current.execute({
          accountId: "0xaccount",
          request: requestFactory,
        });
      });

      expect(requestFactory).toHaveBeenCalledWith(mockClient);
      expect(mockClient.executeTransaction).toHaveBeenCalled();
    });
  });

  describe("anchored execution", () => {
    it("pins execution to the anchor when one is supplied", async () => {
      const mockTxResult = createMockTransactionResult("0xtxAnchored");
      const mockClient = createMockWebClient({
        executeTransactionAt: vi.fn().mockResolvedValue(mockTxResult),
      });
      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
        sync: vi.fn(),
      });

      const { result } = renderHook(() => useTransaction());

      const request = createMockTransactionRequest();
      const anchor = createMockChainAnchor(42);
      await act(async () => {
        await result.current.execute({
          accountId: "0xaccount",
          request,
          anchor,
        });
      });

      expect(mockClient.executeTransactionAt).toHaveBeenCalledWith(
        expect.anything(),
        request,
        anchor
      );
      expect(mockClient.executeTransaction).not.toHaveBeenCalled();
      // The rest of the pipeline is unchanged by anchoring.
      expect(mockClient.proveTransaction).toHaveBeenCalled();
      expect(mockClient.submitProvenTransaction).toHaveBeenCalled();
      expect(mockClient.applyTransaction).toHaveBeenCalled();
      expect(result.current.stage).toBe("complete");
    });

    it("keeps the sync-height path when no anchor is supplied", async () => {
      const mockClient = createMockWebClient();
      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
        sync: vi.fn(),
      });

      const { result } = renderHook(() => useTransaction());

      await act(async () => {
        await result.current.execute({
          accountId: "0xaccount",
          request: createMockTransactionRequest(),
        });
      });

      expect(mockClient.executeTransaction).toHaveBeenCalled();
      expect(mockClient.executeTransactionAt).not.toHaveBeenCalled();
    });

    // This hook is the one that submits, so a silently unanchored execution
    // here spends against a different reference block than the one signed for.
    it.each([
      ["null", null],
      ["false", false],
      ["empty string", ""],
    ])("rejects a %s anchor instead of executing at the tip", async (_l, v) => {
      const mockClient = createMockWebClient();
      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
        sync: vi.fn(),
      });

      const { result } = renderHook(() => useTransaction());

      await expect(
        result.current.execute({
          accountId: "0xaccount",
          request: createMockTransactionRequest(),
          anchor: v as never,
        })
      ).rejects.toThrow(/await captureAnchor/);

      expect(mockClient.executeTransaction).not.toHaveBeenCalled();
      expect(mockClient.executeTransactionAt).not.toHaveBeenCalled();
    });

    it("treats an undefined anchor as omitted", async () => {
      const mockClient = createMockWebClient();
      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
        sync: vi.fn(),
      });

      const { result } = renderHook(() => useTransaction());

      await act(async () => {
        await result.current.execute({
          accountId: "0xaccount",
          request: createMockTransactionRequest(),
          anchor: undefined,
        });
      });

      expect(mockClient.executeTransaction).toHaveBeenCalled();
      expect(mockClient.executeTransactionAt).not.toHaveBeenCalled();
    });
  });

  describe("stage transitions", () => {
    it("should transition through stages during execution", async () => {
      let resolveProve: () => void;
      const provePromise = new Promise(
        (resolve) => (resolveProve = () => resolve({}))
      );

      const mockTxResult = createMockTransactionResult();
      const mockClient = createMockWebClient({
        executeTransaction: vi.fn().mockResolvedValue(mockTxResult),
        proveTransaction: vi.fn().mockReturnValue(provePromise),
        submitProvenTransaction: vi.fn().mockResolvedValue(100),
        applyTransaction: vi.fn().mockResolvedValue({}),
      });

      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
        sync: vi.fn().mockResolvedValue(undefined),
      });

      const { result } = renderHook(() => useTransaction());

      let execPromise: Promise<any>;
      act(() => {
        execPromise = result.current.execute({
          accountId: "0x1",
          request: createMockTransactionRequest(),
        });
      });

      await waitFor(() => {
        expect(result.current.stage).toBe("proving");
      });

      await act(async () => {
        resolveProve!();
        await execPromise;
      });

      expect(result.current.stage).toBe("complete");
    });
  });

  describe("error handling", () => {
    it("should handle execution errors", async () => {
      const execError = new Error("Execution failed");
      const mockClient = createMockWebClient({
        executeTransaction: vi.fn().mockRejectedValue(execError),
      });

      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
        sync: vi.fn(),
      });

      const { result } = renderHook(() => useTransaction());

      await act(async () => {
        await expect(
          result.current.execute({
            accountId: "0x1",
            request: createMockTransactionRequest(),
          })
        ).rejects.toThrow("Execution failed");
      });

      await waitFor(() => {
        expect(result.current.error?.message).toBe("Execution failed");
      });
      expect(result.current.stage).toBe("idle");
      expect(result.current.isLoading).toBe(false);
    });
  });

  describe("concurrency guard", () => {
    it("should reject concurrent executions with SEND_BUSY", async () => {
      let resolveProve: () => void;
      const provePromise = new Promise(
        (resolve) => (resolveProve = () => resolve({}))
      );

      const mockTxResult = createMockTransactionResult();
      const mockClient = createMockWebClient({
        executeTransaction: vi.fn().mockResolvedValue(mockTxResult),
        proveTransaction: vi.fn().mockReturnValue(provePromise),
        submitProvenTransaction: vi.fn().mockResolvedValue(100),
        applyTransaction: vi.fn().mockResolvedValue({}),
      });

      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
        sync: vi.fn().mockResolvedValue(undefined),
      });

      const { result } = renderHook(() => useTransaction());

      let firstExec: Promise<any>;
      act(() => {
        firstExec = result.current.execute({
          accountId: "0x1",
          request: createMockTransactionRequest(),
        });
      });

      await expect(
        result.current.execute({
          accountId: "0x1",
          request: createMockTransactionRequest(),
        })
      ).rejects.toThrow("A transaction is already in progress");

      await act(async () => {
        resolveProve!();
        await firstExec;
      });
    });
  });

  describe("auto-sync", () => {
    it("should call sync before execute by default", async () => {
      const mockSync = vi.fn().mockResolvedValue(undefined);
      const mockTxResult = createMockTransactionResult();
      const mockClient = createMockWebClient({
        executeTransaction: vi.fn().mockResolvedValue(mockTxResult),
        proveTransaction: vi.fn().mockResolvedValue({}),
        submitProvenTransaction: vi.fn().mockResolvedValue(100),
        applyTransaction: vi.fn().mockResolvedValue({}),
      });

      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
        sync: mockSync,
      });

      const { result } = renderHook(() => useTransaction());

      await act(async () => {
        await result.current.execute({
          accountId: "0x1",
          request: createMockTransactionRequest(),
        });
      });

      expect(mockSync).toHaveBeenCalled();
    });

    it("should skip pre-sync when skipSync is true", async () => {
      const mockSync = vi.fn().mockResolvedValue(undefined);
      const mockTxResult = createMockTransactionResult();
      const mockClient = createMockWebClient({
        executeTransaction: vi.fn().mockResolvedValue(mockTxResult),
        proveTransaction: vi.fn().mockResolvedValue({}),
        submitProvenTransaction: vi.fn().mockResolvedValue(100),
        applyTransaction: vi.fn().mockResolvedValue({}),
      });

      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
        sync: mockSync,
      });

      const { result } = renderHook(() => useTransaction());

      await act(async () => {
        await result.current.execute({
          accountId: "0x1",
          request: createMockTransactionRequest(),
          skipSync: true,
        });
      });

      // Sync called only once (post-execute), not before
      expect(mockSync).toHaveBeenCalledTimes(1);
    });
  });

  describe("privateNoteTarget (private note delivery)", () => {
    const createMockTxResultWithPrivateNotes = (
      id: string = "0xtx_private"
    ) => {
      const mockNote = createMockNote("0xprivate_note");
      return {
        id: vi.fn(() => createMockTransactionId(id)),
        executedTransaction: vi.fn(() => {
          const outputs = [createMockOutputNote(mockNote)];
          return {
            outputNotes: vi.fn(() => ({ notes: vi.fn(() => outputs) })),
            userOutputNotes: vi.fn(() => outputs),
          };
        }),
        serialize: vi.fn(() => new Uint8Array()),
      };
    };

    it("should deliver private notes when privateNoteTarget is set", async () => {
      const mockTxResult = createMockTxResultWithPrivateNotes("0xtx_4step");
      const mockSync = vi.fn().mockResolvedValue(undefined);
      const record = {
        id: vi.fn(() => ({ toHex: () => "0xtx_4step" })),
        transactionStatus: vi.fn(() => ({
          isPending: vi.fn(() => false),
          isCommitted: vi.fn(() => true),
          isDiscarded: vi.fn(() => false),
        })),
      };
      const mockClient = createMockWebClient({
        executeTransaction: vi.fn().mockResolvedValue(mockTxResult),
        proveTransaction: vi.fn().mockResolvedValue({}),
        submitProvenTransaction: vi.fn().mockResolvedValue(100),
        applyTransaction: vi.fn().mockResolvedValue({}),
        getTransactions: vi.fn().mockResolvedValue([record]),
        sendPrivateOutputNote: vi.fn().mockResolvedValue(undefined),
      });

      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
        sync: mockSync,
      });

      const { result } = renderHook(() => useTransaction());

      let txResult: any;
      await act(async () => {
        txResult = await result.current.execute({
          accountId: "0xaccount",
          request: createMockTransactionRequest(),
          privateNoteTarget: "0xrecipient",
        });
      });

      expect(txResult.transactionId).toBe("0xtx_4step");
      expect(mockClient.executeTransaction).toHaveBeenCalled();
      expect(mockClient.proveTransaction).toHaveBeenCalled();
      expect(mockClient.submitProvenTransaction).toHaveBeenCalled();
      expect(mockClient.applyTransaction).toHaveBeenCalled();
      expect(mockClient.sendPrivateOutputNote).toHaveBeenCalledTimes(1);
      expect(result.current.stage).toBe("complete");
      expect(mockSync).toHaveBeenCalled();
    });

    it("builds a fresh TransactionId from the snapshot hex for every commit poll", async () => {
      const mockTxResult = createMockTxResultWithPrivateNotes("0xtx_twopolls");
      const recordWith = (committed: boolean) => ({
        id: vi.fn(() => ({ toHex: () => "0xtx_twopolls" })),
        transactionStatus: vi.fn(() => ({
          isPending: vi.fn(() => !committed),
          isCommitted: vi.fn(() => committed),
          isDiscarded: vi.fn(() => false),
        })),
      });
      const mockClient = createMockWebClient({
        executeTransaction: vi.fn().mockResolvedValue(mockTxResult),
        submitProvenTransaction: vi.fn().mockResolvedValue(100),
        getTransactions: vi
          .fn()
          .mockResolvedValueOnce([recordWith(false)])
          .mockResolvedValue([recordWith(true)]),
        sendPrivateOutputNote: vi.fn().mockResolvedValue(undefined),
      });
      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
        sync: vi.fn().mockResolvedValue(undefined),
      });

      const { result } = renderHook(() => useTransaction());

      let txResult: any;
      await act(async () => {
        txResult = await result.current.execute({
          accountId: "0xaccount",
          request: createMockTransactionRequest(),
          privateNoteTarget: "0xrecipient",
        });
      });

      expect(txResult.transactionId).toBe("0xtx_twopolls");
      expect(mockClient.getTransactions).toHaveBeenCalledTimes(2);
      expect(vi.mocked(TransactionId.fromHex).mock.calls).toEqual([
        ["0xtx_twopolls"],
        ["0xtx_twopolls"],
      ]);
      const polled = vi
        .mocked(TransactionFilter.ids)
        .mock.calls.map(([ids]) => ids[0]);
      expect(polled).toHaveLength(2);
      expect(polled[0]).not.toBe(polled[1]);
      expect(mockClient.sendPrivateOutputNote).toHaveBeenCalledTimes(1);
    });

    it("relays only the user note when outputNotes() lists the fee note first", async () => {
      const userNote = createMockOutputNote(createMockNote("0xuser"));
      const feeNote = createMockOutputNote(createMockNote("0xfee"));
      const mockTxResult = {
        id: vi.fn(() => createMockTransactionId("0xtx_fee")),
        executedTransaction: vi.fn(() => ({
          outputNotes: vi.fn(() => ({
            notes: vi.fn(() => [feeNote, userNote]),
          })),
          userOutputNotes: vi.fn(() => [userNote]),
        })),
      };
      const mockClient = createMockWebClient({
        executeTransaction: vi.fn().mockResolvedValue(mockTxResult),
        submitProvenTransaction: vi.fn().mockResolvedValue(100),
      });
      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
        sync: vi.fn().mockResolvedValue(undefined),
      });

      const { result } = renderHook(() => useTransaction());
      await act(async () => {
        await result.current.execute({
          accountId: "0xaccount",
          request: createMockTransactionRequest(),
          privateNoteTarget: "0xrecipient",
        });
      });

      const relayed = mockClient.sendPrivateOutputNote.mock.calls.map(
        ([noteId]) => noteId
      );
      expect(relayed).toEqual(["0xuser"]);
    });

    it("should not deliver notes when there are no private output notes", async () => {
      const mockTxResult = {
        id: vi.fn(() => createMockTransactionId("0xtx_noprivate")),
        executedTransaction: vi.fn(() => {
          const outputs = [
            createMockOutputNote(createMockNote(), NoteType.Public),
          ];
          return {
            outputNotes: vi.fn(() => ({ notes: vi.fn(() => outputs) })),
            userOutputNotes: vi.fn(() => outputs),
          };
        }),
        serialize: vi.fn(() => new Uint8Array()),
      };

      const record = {
        id: vi.fn(() => ({ toHex: () => "0xtx_noprivate" })),
        transactionStatus: vi.fn(() => ({
          isPending: vi.fn(() => false),
          isCommitted: vi.fn(() => true),
          isDiscarded: vi.fn(() => false),
        })),
      };
      const mockClient = createMockWebClient({
        executeTransaction: vi.fn().mockResolvedValue(mockTxResult),
        proveTransaction: vi.fn().mockResolvedValue({}),
        submitProvenTransaction: vi.fn().mockResolvedValue(100),
        applyTransaction: vi.fn().mockResolvedValue({}),
        getTransactions: vi.fn().mockResolvedValue([record]),
        sendPrivateOutputNote: vi.fn().mockResolvedValue(undefined),
      });

      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
        sync: vi.fn().mockResolvedValue(undefined),
      });

      const { result } = renderHook(() => useTransaction());

      await act(async () => {
        await result.current.execute({
          accountId: "0xaccount",
          request: createMockTransactionRequest(),
          privateNoteTarget: "0xrecipient",
        });
      });

      expect(mockClient.sendPrivateOutputNote).not.toHaveBeenCalled();
    });

    it("should handle errors in pipeline", async () => {
      const mockClient = createMockWebClient({
        executeTransaction: vi
          .fn()
          .mockRejectedValue(new Error("Execute failed")),
      });

      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
        sync: vi.fn(),
      });

      const { result } = renderHook(() => useTransaction());

      await act(async () => {
        await expect(
          result.current.execute({
            accountId: "0x1",
            request: createMockTransactionRequest(),
            privateNoteTarget: "0xrecipient",
          })
        ).rejects.toThrow("Execute failed");
      });

      await waitFor(() => {
        expect(result.current.error?.message).toBe("Execute failed");
      });
      expect(result.current.stage).toBe("idle");
    });
  });

  describe("non-Error rejection branch", () => {
    it("wraps a string rejection in a new Error", async () => {
      const mockClient = createMockWebClient({
        executeTransaction: vi
          .fn()
          .mockRejectedValue("transaction-string-fail"),
      });
      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
        sync: vi.fn(),
        runExclusive: <T,>(fn: () => Promise<T>) => fn(),
      });

      const { result } = renderHook(() => useTransaction());
      await act(async () => {
        await expect(
          result.current.execute({
            accountId: "0x1",
            request: createMockTransactionRequest(),
          })
        ).rejects.toThrow("transaction-string-fail");
      });
      await waitFor(() => {
        expect(result.current.error).toBeInstanceOf(Error);
        expect(result.current.error?.message).toBe("transaction-string-fail");
      });
    });
  });

  describe("reset", () => {
    it("clears result/loading/stage/error state", async () => {
      const mockClient = createMockWebClient({
        executeTransaction: vi
          .fn()
          .mockRejectedValue(new Error("execute fail")),
      });
      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
        sync: vi.fn(),
        runExclusive: <T,>(fn: () => Promise<T>) => fn(),
      });

      const { result } = renderHook(() => useTransaction());

      await act(async () => {
        await result.current
          .execute({
            accountId: "0x1",
            request: createMockTransactionRequest(),
          })
          .catch(() => {});
      });

      expect(result.current.error).not.toBeNull();
      act(() => {
        result.current.reset();
      });
      expect(result.current.result).toBeNull();
      expect(result.current.isLoading).toBe(false);
      expect(result.current.stage).toBe("idle");
      expect(result.current.error).toBeNull();
    });
  });
});

mutationStateCases({
  useMutation: useTransaction,
  invoke: (hook) =>
    hook.execute({
      accountId: "0xaccount",
      request: createMockTransactionRequest(),
    }),
  configureClient: () => ({
    executeTransaction: vi
      .fn()
      .mockResolvedValue(createMockTransactionResult("0xfirst")),
    proveTransaction: vi.fn().mockResolvedValue({}),
    applyTransaction: vi.fn().mockResolvedValue({}),
  }),
  submission: "submitProvenTransaction",
  success: 100,
  overlap: false,
});
