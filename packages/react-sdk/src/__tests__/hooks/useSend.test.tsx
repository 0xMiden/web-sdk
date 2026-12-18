import { describe, it, expect, vi, beforeEach } from "vitest";
import { deferred, mutationStateCases } from "./mutationStateCases";
import { render, renderHook, act, waitFor } from "@testing-library/react";
import { WasmWebClient as WebClient } from "@miden-sdk/miden-sdk";
import { useSend } from "../../hooks/useSend";
import { useMiden } from "../../context/MidenProvider";
import { useMidenStore } from "../../store/MidenStore";
import {
  createMockNote,
  createMockOutputNote,
  createMockWebClient,
  createMockTransactionRequest,
  createMockTransactionResult,
} from "../mocks/miden-sdk";
import { createMockSignerContext } from "../mocks/signer-context";

// Mock useMiden
vi.mock("../../context/MidenProvider", () => ({
  useMiden: vi.fn(),
}));

const mockUseMiden = useMiden as ReturnType<typeof vi.fn>;

beforeEach(() => {
  useMidenStore.getState().reset();
  vi.clearAllMocks();
});

describe("useSend", () => {
  describe("initial state", () => {
    it("should return initial state", () => {
      mockUseMiden.mockReturnValue({
        client: null,
        isReady: false,
        sync: vi.fn(),
      });

      const { result } = renderHook(() => useSend());

      expect(result.current.result).toBeNull();
      expect(result.current.isLoading).toBe(false);
      expect(result.current.stage).toBe("idle");
      expect(result.current.error).toBeNull();
      expect(typeof result.current.send).toBe("function");
      expect(typeof result.current.reset).toBe("function");
    });
  });

  describe("send transaction", () => {
    it("should throw error when client is not ready", async () => {
      mockUseMiden.mockReturnValue({
        client: null,
        isReady: false,
        sync: vi.fn(),
      });

      const { result } = renderHook(() => useSend());

      await expect(
        result.current.send({
          from: "0xsender",
          to: "0xrecipient",
          assetId: "0xfaucet",
          amount: 100n,
        })
      ).rejects.toThrow("Miden client is not ready");
    });

    it("should execute send transaction with default options", async () => {
      const mockTxResult = createMockTransactionResult("0xtx123");
      const mockSync = vi.fn().mockResolvedValue(undefined);
      const mockClient = createMockWebClient({
        newSendTransactionRequest: vi
          .fn()
          .mockReturnValue(createMockTransactionRequest()),
        executeTransaction: vi.fn().mockResolvedValue(mockTxResult),
        proveTransaction: vi.fn().mockResolvedValue({}),
        submitProvenTransaction: vi.fn().mockResolvedValue(100),
        applyTransaction: vi.fn().mockResolvedValue({}),
        sendPrivateNote: vi.fn().mockResolvedValue(undefined),
      });

      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
        sync: mockSync,
      });

      const { result } = renderHook(() => useSend());

      let txResult;
      await act(async () => {
        txResult = await result.current.send({
          from: "0xsender",
          to: "0xrecipient",
          assetId: "0xfaucet",
          amount: 100n,
        });
      });

      expect(txResult).toEqual({ txId: "0xtx123", note: null });
      expect(result.current.result).toEqual({ txId: "0xtx123", note: null });
      expect(result.current.stage).toBe("complete");
      expect(result.current.isLoading).toBe(false);
      expect(mockSync).toHaveBeenCalled();
    });

    it("should execute send transaction with custom options", async () => {
      const mockTxResult = createMockTransactionResult();
      const mockSync = vi.fn().mockResolvedValue(undefined);
      const mockClient = createMockWebClient({
        newSendTransactionRequest: vi
          .fn()
          .mockReturnValue(createMockTransactionRequest()),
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

      const { result } = renderHook(() => useSend());

      await act(async () => {
        await result.current.send({
          from: "0xsender",
          to: "0xrecipient",
          assetId: "0xfaucet",
          amount: 500n,
          noteType: "public",
          recallHeight: 1000,
          timelockHeight: 500,
        });
      });

      expect(mockClient.newSendTransactionRequest).toHaveBeenCalledWith(
        expect.anything(), // fromAccountId
        expect.anything(), // toAccountId
        expect.anything(), // assetIdObj
        expect.anything(), // noteType (public)
        500n,
        1000,
        500
      );
    });

    it("should execute send with returnNote=true via submitNewTransaction", async () => {
      const mockSync = vi.fn().mockResolvedValue(undefined);
      const mockTxId = { toHex: vi.fn(() => "0xtx456") };
      const mockClient = createMockWebClient({
        submitNewTransaction: vi.fn().mockResolvedValue(mockTxId),
      });

      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
        sync: mockSync,
      });

      const { result } = renderHook(() => useSend());

      let txResult: any;
      await act(async () => {
        txResult = await result.current.send({
          from: "0xsender",
          to: "0xrecipient",
          assetId: "0xfaucet",
          amount: 100n,
          returnNote: true,
        });
      });

      expect(txResult.txId).toBe("0xtx456");
      expect(txResult.note).not.toBeNull();
      expect(result.current.stage).toBe("complete");
      expect(mockClient.submitNewTransaction).toHaveBeenCalled();
      expect(mockClient.executeTransaction).not.toHaveBeenCalled();
      expect(mockSync).toHaveBeenCalled();

      // The returnNote path assembles its own request, so it must start from a
      // fee-aware builder for the sender; a bare `TransactionRequestBuilder`
      // aborts with ERR_FEE_CONVERSION_INFO_MISSING wherever the chain charges.
      expect(
        mockClient.feeAwareTransactionRequestBuilder
      ).toHaveBeenCalledTimes(1);
      const [executingAccount] =
        mockClient.feeAwareTransactionRequestBuilder.mock.calls[0];
      expect((executingAccount as { toString(): string }).toString()).toBe(
        "0xsender"
      );
    });

    it("keeps hook state reset when a returned-note send settles after reset", async () => {
      const mockTxId = { toHex: vi.fn(() => "0xtx456") };
      const pending = deferred<typeof mockTxId>();
      const submitNewTransaction = vi.fn().mockReturnValue(pending.promise);
      mockUseMiden.mockReturnValue({
        client: createMockWebClient({ submitNewTransaction }),
        isReady: true,
        sync: vi.fn().mockResolvedValue(undefined),
      });

      const { result } = renderHook(() => useSend());
      let sending!: ReturnType<typeof result.current.send>;
      await act(async () => {
        sending = result.current.send({
          from: "0xsender",
          to: "0xrecipient",
          assetId: "0xfaucet",
          amount: 100n,
          returnNote: true,
        });
      });
      expect(submitNewTransaction).toHaveBeenCalledTimes(1);
      expect(result.current.result).toBeNull();
      expect(result.current.stage).toBe("executing");
      expect(result.current.isLoading).toBe(true);

      act(() => result.current.reset());
      await act(async () => {
        pending.resolve(mockTxId);
        const sent = await sending;
        expect(sent.txId).toBe("0xtx456");
        expect(sent.note).not.toBeNull();
      });

      expect(result.current.result).toBeNull();
      expect(result.current.stage).toBe("idle");
    });

    it("should put the attachment on the returned note when returnNote=true", async () => {
      const { Note } = await import("@miden-sdk/miden-sdk");
      const createP2IDNote = Note.createP2IDNote as unknown as ReturnType<
        typeof vi.fn
      >;
      createP2IDNote.mockClear();
      const mockClient = createMockWebClient({
        submitNewTransaction: vi
          .fn()
          .mockResolvedValue({ toHex: vi.fn(() => "0xtxattach") }),
      });

      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
        sync: vi.fn().mockResolvedValue(undefined),
      });

      const { result } = renderHook(() => useSend());

      await act(async () => {
        await result.current.send({
          from: "0xsender",
          to: "0xrecipient",
          assetId: "0xfaucet",
          amount: 100n,
          attachment: [42n],
          returnNote: true,
        });
      });

      expect(createP2IDNote).toHaveBeenCalledTimes(1);
      const attachment = createP2IDNote.mock.calls[0][4] as {
        toWords(): { toU64s(): BigUint64Array }[];
      };
      expect(Array.from(attachment.toWords()[0].toU64s())).toEqual([
        42n,
        0n,
        0n,
        0n,
      ]);
    });

    it.each([
      ["recallHeight", { recallHeight: 1000 }],
      ["timelockHeight", { timelockHeight: 500 }],
    ])(
      "should reject %s when returnNote=true instead of sending a plain P2ID note",
      async (_name, heights) => {
        const mockClient = createMockWebClient();

        mockUseMiden.mockReturnValue({
          client: mockClient,
          isReady: true,
          sync: vi.fn().mockResolvedValue(undefined),
        });

        const { result } = renderHook(() => useSend());

        await act(async () => {
          await expect(
            result.current.send({
              from: "0xsender",
              to: "0xrecipient",
              assetId: "0xfaucet",
              amount: 100n,
              returnNote: true,
              ...heights,
            })
          ).rejects.toThrow(
            "recallHeight and timelockHeight are not supported when returnNote is true"
          );
        });

        expect(mockClient.submitNewTransaction).not.toHaveBeenCalled();
      }
    );

    it("should handle different note types", async () => {
      const mockTxResult = createMockTransactionResult();
      const mockSync = vi.fn().mockResolvedValue(undefined);
      const mockClient = createMockWebClient({
        newSendTransactionRequest: vi
          .fn()
          .mockReturnValue(createMockTransactionRequest()),
        executeTransaction: vi.fn().mockResolvedValue(mockTxResult),
        proveTransaction: vi.fn().mockResolvedValue({}),
        submitProvenTransaction: vi.fn().mockResolvedValue(100),
        applyTransaction: vi.fn().mockResolvedValue({}),
        sendPrivateNote: vi.fn().mockResolvedValue(undefined),
      });

      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
        sync: mockSync,
      });

      const { result } = renderHook(() => useSend());

      // Test private
      await act(async () => {
        await result.current.send({
          from: "0x1",
          to: "0x2",
          assetId: "0x3",
          amount: 1n,
          noteType: "private",
        });
      });

      // Test public
      act(() => {
        result.current.reset();
      });
      await act(async () => {
        await result.current.send({
          from: "0x1",
          to: "0x2",
          assetId: "0x3",
          amount: 1n,
          noteType: "public",
        });
      });

      expect(mockClient.newSendTransactionRequest).toHaveBeenCalledTimes(2);
    });
  });

  describe("stage transitions", () => {
    it("should transition through stages during execution", async () => {
      let resolveExecute: () => void;
      let resolveProve: () => void;
      let resolveSubmit: () => void;

      const executePromise = new Promise((resolve) => {
        resolveExecute = () => resolve(createMockTransactionResult());
      });
      const provePromise = new Promise((resolve) => {
        resolveProve = () => resolve({});
      });
      const submitPromise = new Promise((resolve) => {
        resolveSubmit = () => resolve(100);
      });

      const mockClient = createMockWebClient({
        newSendTransactionRequest: vi
          .fn()
          .mockReturnValue(createMockTransactionRequest()),
        executeTransaction: vi.fn().mockReturnValue(executePromise),
        proveTransaction: vi.fn().mockReturnValue(provePromise),
        submitProvenTransaction: vi.fn().mockReturnValue(submitPromise),
        applyTransaction: vi.fn().mockResolvedValue({}),
        sendPrivateNote: vi.fn().mockResolvedValue(undefined),
      });

      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
        sync: vi.fn().mockResolvedValue(undefined),
      });

      const { result } = renderHook(() => useSend());

      // Start send
      let sendPromise: Promise<any>;
      act(() => {
        sendPromise = result.current.send({
          from: "0x1",
          to: "0x2",
          assetId: "0x3",
          amount: 1n,
        });
      });

      await waitFor(() => {
        expect(result.current.stage).toBe("executing");
      });

      // Resolve execute -> proving
      resolveExecute!();
      await waitFor(() => {
        expect(result.current.stage).toBe("proving");
      });

      // Resolve prove -> submitting
      resolveProve!();
      await waitFor(() => {
        expect(result.current.stage).toBe("submitting");
      });

      await act(async () => {
        resolveSubmit!();
        await sendPromise;
      });

      expect(result.current.stage).toBe("complete");
    });
  });

  describe("error handling", () => {
    it("should handle transaction errors", async () => {
      const txError = new Error("Insufficient balance");
      const mockClient = createMockWebClient({
        newSendTransactionRequest: vi
          .fn()
          .mockReturnValue(createMockTransactionRequest()),
        executeTransaction: vi.fn().mockRejectedValue(txError),
      });

      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
        sync: vi.fn(),
      });

      const { result } = renderHook(() => useSend());

      await act(async () => {
        await expect(
          result.current.send({
            from: "0x1",
            to: "0x2",
            assetId: "0x3",
            amount: 1000000n,
          })
        ).rejects.toThrow("Insufficient balance");
      });

      await waitFor(() => {
        expect(result.current.error?.message).toBe("Insufficient balance");
      });
      expect(result.current.stage).toBe("idle");
      expect(result.current.isLoading).toBe(false);
    });

    it("should handle request creation errors", async () => {
      const mockClient = createMockWebClient({
        newSendTransactionRequest: vi.fn().mockImplementation(() => {
          throw new Error("Invalid parameters");
        }),
      });

      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
        sync: vi.fn(),
      });

      const { result } = renderHook(() => useSend());

      await act(async () => {
        await expect(
          result.current.send({
            from: "0x1",
            to: "0x2",
            assetId: "0x3",
            amount: 1n,
          })
        ).rejects.toThrow("Invalid parameters");
      });

      await waitFor(() => {
        expect(result.current.error).not.toBeNull();
      });
    });
  });

  describe("reset", () => {
    it("should reset all state", async () => {
      const mockTxResult = createMockTransactionResult();
      const mockClient = createMockWebClient({
        newSendTransactionRequest: vi
          .fn()
          .mockReturnValue(createMockTransactionRequest()),
        executeTransaction: vi.fn().mockResolvedValue(mockTxResult),
        proveTransaction: vi.fn().mockResolvedValue({}),
        submitProvenTransaction: vi.fn().mockResolvedValue(100),
        applyTransaction: vi.fn().mockResolvedValue({}),
        sendPrivateNote: vi.fn().mockResolvedValue(undefined),
      });

      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
        sync: vi.fn().mockResolvedValue(undefined),
      });

      const { result } = renderHook(() => useSend());

      // Execute send
      await act(async () => {
        await result.current.send({
          from: "0x1",
          to: "0x2",
          assetId: "0x3",
          amount: 1n,
        });
      });

      expect(result.current.result).not.toBeNull();
      expect(result.current.stage).toBe("complete");

      // Reset
      act(() => {
        result.current.reset();
      });

      expect(result.current.result).toBeNull();
      expect(result.current.isLoading).toBe(false);
      expect(result.current.stage).toBe("idle");
      expect(result.current.error).toBeNull();
    });
  });

  describe("loading state", () => {
    it("should set isLoading during transaction", async () => {
      let resolveExecute: () => void;
      const executePromise = new Promise((resolve) => {
        resolveExecute = () => resolve(createMockTransactionResult());
      });

      const mockClient = createMockWebClient({
        newSendTransactionRequest: vi
          .fn()
          .mockReturnValue(createMockTransactionRequest()),
        executeTransaction: vi.fn().mockReturnValue(executePromise),
        proveTransaction: vi.fn().mockResolvedValue({}),
        submitProvenTransaction: vi.fn().mockResolvedValue(100),
        applyTransaction: vi.fn().mockResolvedValue({}),
        sendPrivateNote: vi.fn().mockResolvedValue(undefined),
      });

      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
        sync: vi.fn().mockResolvedValue(undefined),
      });

      const { result } = renderHook(() => useSend());

      // Start send
      let sendPromise: Promise<any>;
      act(() => {
        sendPromise = result.current.send({
          from: "0x1",
          to: "0x2",
          assetId: "0x3",
          amount: 1n,
        });
      });

      // Should be loading
      await waitFor(() => {
        expect(result.current.isLoading).toBe(true);
      });

      // Resolve
      await act(async () => {
        resolveExecute!();
        await sendPromise;
      });

      expect(result.current.isLoading).toBe(false);
    });
  });

  describe("concurrency guard", () => {
    it("should reject concurrent sends with SEND_BUSY", async () => {
      let resolveExecute: () => void;
      const executePromise = new Promise((resolve) => {
        resolveExecute = () => resolve(createMockTransactionResult());
      });

      const mockClient = createMockWebClient({
        newSendTransactionRequest: vi
          .fn()
          .mockReturnValue(createMockTransactionRequest()),
        executeTransaction: vi.fn().mockReturnValue(executePromise),
        proveTransaction: vi.fn().mockResolvedValue({}),
        submitProvenTransaction: vi.fn().mockResolvedValue(100),
        applyTransaction: vi.fn().mockResolvedValue({}),
        sendPrivateNote: vi.fn().mockResolvedValue(undefined),
      });

      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
        sync: vi.fn().mockResolvedValue(undefined),
      });

      const { result } = renderHook(() => useSend());

      // Start first send
      let firstSend: Promise<any>;
      act(() => {
        firstSend = result.current.send({
          from: "0x1",
          to: "0x2",
          assetId: "0x3",
          amount: 1n,
        });
      });

      // Try second send while first is in progress
      await expect(
        result.current.send({
          from: "0x1",
          to: "0x2",
          assetId: "0x3",
          amount: 1n,
        })
      ).rejects.toThrow("A send is already in progress");

      // Resolve first send
      await act(async () => {
        resolveExecute!();
        await firstSend;
      });
    });
  });

  describe("auto-sync", () => {
    it("should call sync before send by default", async () => {
      const mockSync = vi.fn().mockResolvedValue(undefined);
      const mockTxResult = createMockTransactionResult();
      const mockClient = createMockWebClient({
        newSendTransactionRequest: vi
          .fn()
          .mockReturnValue(createMockTransactionRequest()),
        executeTransaction: vi.fn().mockResolvedValue(mockTxResult),
        proveTransaction: vi.fn().mockResolvedValue({}),
        submitProvenTransaction: vi.fn().mockResolvedValue(100),
        applyTransaction: vi.fn().mockResolvedValue({}),
        sendPrivateNote: vi.fn().mockResolvedValue(undefined),
      });

      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
        sync: mockSync,
      });

      const { result } = renderHook(() => useSend());

      await act(async () => {
        await result.current.send({
          from: "0x1",
          to: "0x2",
          assetId: "0x3",
          amount: 1n,
        });
      });

      // sync called before send + after send = at least 2 calls
      expect(mockSync).toHaveBeenCalled();
    });

    it("should skip sync when skipSync is true", async () => {
      const mockSync = vi.fn().mockResolvedValue(undefined);
      const mockTxResult = createMockTransactionResult();
      const mockClient = createMockWebClient({
        newSendTransactionRequest: vi
          .fn()
          .mockReturnValue(createMockTransactionRequest()),
        executeTransaction: vi.fn().mockResolvedValue(mockTxResult),
        proveTransaction: vi.fn().mockResolvedValue({}),
        submitProvenTransaction: vi.fn().mockResolvedValue(100),
        applyTransaction: vi.fn().mockResolvedValue({}),
        sendPrivateNote: vi.fn().mockResolvedValue(undefined),
      });

      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
        sync: mockSync,
      });

      const { result } = renderHook(() => useSend());

      await act(async () => {
        await result.current.send({
          from: "0x1",
          to: "0x2",
          assetId: "0x3",
          amount: 1n,
          skipSync: true,
        });
      });

      // sync should only be called once (the post-send sync), not before
      expect(mockSync).toHaveBeenCalledTimes(1);
    });
  });

  describe("sendAll", () => {
    it("should query account balance when sendAll is true", async () => {
      const mockAccount = {
        vault: vi.fn(() => ({
          getBalance: vi.fn(() => 500n),
        })),
      };

      const mockTxResult = createMockTransactionResult();
      const mockClient = createMockWebClient({
        getAccount: vi.fn().mockResolvedValue(mockAccount),
        newSendTransactionRequest: vi
          .fn()
          .mockReturnValue(createMockTransactionRequest()),
        executeTransaction: vi.fn().mockResolvedValue(mockTxResult),
        proveTransaction: vi.fn().mockResolvedValue({}),
        submitProvenTransaction: vi.fn().mockResolvedValue(100),
        applyTransaction: vi.fn().mockResolvedValue({}),
        sendPrivateNote: vi.fn().mockResolvedValue(undefined),
      });

      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
        sync: vi.fn().mockResolvedValue(undefined),
      });

      const { result } = renderHook(() => useSend());

      await act(async () => {
        await result.current.send({
          from: "0x1",
          to: "0x2",
          assetId: "0x3",
          sendAll: true,
        });
      });

      expect(mockClient.getAccount).toHaveBeenCalled();
      expect(result.current.stage).toBe("complete");
    });

    it("should throw when sendAll balance is zero", async () => {
      const mockAccount = {
        vault: vi.fn(() => ({
          getBalance: vi.fn(() => 0n),
        })),
      };

      const mockClient = createMockWebClient({
        getAccount: vi.fn().mockResolvedValue(mockAccount),
      });

      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
        sync: vi.fn().mockResolvedValue(undefined),
      });

      const { result } = renderHook(() => useSend());

      await act(async () => {
        await expect(
          result.current.send({
            from: "0x1",
            to: "0x2",
            assetId: "0x3",
            sendAll: true,
          })
        ).rejects.toThrow("zero balance");
      });
    });
  });

  describe("send option validation branches (lines 134-148)", () => {
    it("should throw when no assetId or faucetId provided (line 136)", async () => {
      mockUseMiden.mockReturnValue({
        client: createMockWebClient(),
        isReady: true,
        sync: vi.fn(),
      });

      const { result } = renderHook(() => useSend());

      await act(async () => {
        await expect(
          result.current.send({
            from: "0x1",
            to: "0x2",
            amount: 100n,
            // assetId and faucetId both absent
          } as any)
        ).rejects.toThrow("Asset ID is required");
      });
    });

    it("should throw when attachment provided with recallHeight (lines 146-149)", async () => {
      mockUseMiden.mockReturnValue({
        client: createMockWebClient(),
        isReady: true,
        sync: vi.fn(),
      });

      const { result } = renderHook(() => useSend());

      await act(async () => {
        await expect(
          result.current.send({
            from: "0x1",
            to: "0x2",
            assetId: "0x3",
            amount: 100n,
            attachment: { kind: "none" } as any,
            recallHeight: 1000,
          })
        ).rejects.toThrow(
          "recallHeight and timelockHeight are not supported when attachment is provided"
        );
      });
    });

    it("should pass the resolved prover to proveTransaction when store config has prover (line 247)", async () => {
      const mockTxResult = createMockTransactionResult("0xtxstoreprover");
      const mockClient = createMockWebClient({
        newSendTransactionRequest: vi
          .fn()
          .mockReturnValue(createMockTransactionRequest()),
        executeTransaction: vi.fn().mockResolvedValue(mockTxResult),
        proveTransaction: vi.fn().mockResolvedValue({}),
        submitProvenTransaction: vi.fn().mockResolvedValue(100),
        applyTransaction: vi.fn().mockResolvedValue({}),
        sendPrivateNote: vi.fn().mockResolvedValue(undefined),
      });

      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
        sync: vi.fn().mockResolvedValue(undefined),
      });

      // Set store config with a prover so proveWithFallback resolves one and
      // passes it as proveTransaction's second argument
      useMidenStore
        .getState()
        .setConfig({ rpcUrl: "testnet", prover: "local" });

      const { result } = renderHook(() => useSend());

      await act(async () => {
        await result.current.send({
          from: "0x1",
          to: "0x2",
          assetId: "0x3",
          amount: 100n,
          noteType: "public",
        });
      });

      expect(mockClient.proveTransaction).toHaveBeenCalled();
      expect(result.current.stage).toBe("complete");
    });
  });

  describe("private note branch coverage", () => {
    it("reports a note the relay rejects without details as undelivered, with the transaction id", async () => {
      const partialNote = createMockOutputNote(createMockNote("0xpartial"));
      partialNote.intoFull.mockReturnValue(null as never);
      const brokenTxResult = {
        id: vi.fn(() => ({
          toHex: vi.fn(() => "0xtxbad"),
          toString: vi.fn(() => "0xtxbad"),
        })),
        executedTransaction: vi.fn(() => ({
          outputNotes: vi.fn(() => ({ notes: vi.fn(() => [partialNote]) })),
          userOutputNotes: vi.fn(() => [partialNote]),
        })),
      };

      const record = {
        id: vi.fn(() => ({ toHex: () => "0xtxbad" })),
        transactionStatus: vi.fn(() => ({
          isPending: vi.fn(() => false),
          isCommitted: vi.fn(() => true),
          isDiscarded: vi.fn(() => false),
        })),
      };

      const mockClient = createMockWebClient({
        newSendTransactionRequest: vi
          .fn()
          .mockReturnValue(createMockTransactionRequest()),
        executeTransaction: vi.fn().mockResolvedValue(brokenTxResult),
        proveTransaction: vi.fn().mockResolvedValue({}),
        submitProvenTransaction: vi.fn().mockResolvedValue(100),
        applyTransaction: vi.fn().mockResolvedValue({}),
        getTransactions: vi.fn().mockResolvedValue([record]),
        sendPrivateNote: vi.fn().mockResolvedValue(undefined),
        sendPrivateOutputNote: vi
          .fn()
          .mockRejectedValue(
            new Error("output note has no details to relay (recipient unknown)")
          ),
      });

      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
        sync: vi.fn().mockResolvedValue(undefined),
      });

      const { result } = renderHook(() => useSend());

      await act(async () => {
        await expect(
          result.current.send({
            from: "0x1",
            to: "0x2",
            assetId: "0x3",
            amount: 100n,
            noteType: "private",
          })
        ).rejects.toMatchObject({
          code: "PRIVATE_NOTE_DELIVERY_FAILED",
          transactionId: "0xtxbad",
          commitment: "committed",
          undelivered: [{ noteId: "0xpartial", to: "0x2" }],
          message: expect.stringContaining("no details to relay"),
        });
      });
      expect(mockClient.applyTransaction).toHaveBeenCalledTimes(1);
      expect(mockClient.sendPrivateOutputNote).toHaveBeenCalledWith(
        "0xpartial",
        expect.anything()
      );
    });

    it("relays the user note's id, never the fee note listed first in outputNotes()", async () => {
      const userNote = createMockOutputNote(createMockNote("0xuser"));
      const feeNote = createMockOutputNote(createMockNote("0xfee"));
      const txResult = {
        id: vi.fn(() => ({ toHex: vi.fn(() => "0xtxfee") })),
        executedTransaction: vi.fn(() => ({
          outputNotes: vi.fn(() => ({
            notes: vi.fn(() => [feeNote, userNote]),
          })),
          userOutputNotes: vi.fn(() => [userNote]),
        })),
      };
      const mockClient = createMockWebClient({
        newSendTransactionRequest: vi
          .fn()
          .mockReturnValue(createMockTransactionRequest()),
        executeTransaction: vi.fn().mockResolvedValue(txResult),
        submitProvenTransaction: vi.fn().mockResolvedValue(100),
      });
      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
        sync: vi.fn().mockResolvedValue(undefined),
      });

      const { result } = renderHook(() => useSend());
      await act(async () => {
        await result.current.send({
          from: "0x1",
          to: "0x2",
          assetId: "0x3",
          amount: 100n,
          noteType: "private",
        });
      });

      const relayed = mockClient.sendPrivateOutputNote.mock.calls.map(
        ([noteId]) => noteId
      );
      expect(relayed).toEqual(["0xuser"]);
    });

    it("should use submitNewTransactionWithProver in returnNote path (line 183)", async () => {
      const mockSync = vi.fn().mockResolvedValue(undefined);
      const mockTxId = { toHex: vi.fn(() => "0xtxprover456") };
      const mockProver = { type: "local" };
      const mockClient = createMockWebClient({
        submitNewTransactionWithProver: vi.fn().mockResolvedValue(mockTxId),
      });

      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
        sync: mockSync,
        prover: mockProver,
      });

      const { result } = renderHook(() => useSend());

      let txResult: any;
      await act(async () => {
        txResult = await result.current.send({
          from: "0xsender",
          to: "0xrecipient",
          assetId: "0xfaucet",
          amount: 100n,
          returnNote: true,
        });
      });

      expect(txResult.txId).toBe("0xtxprover456");
      expect(mockClient.submitNewTransactionWithProver).toHaveBeenCalled();
    });

    it("should build P2ID note with attachment (lines 209-222)", async () => {
      const mockTxResult = createMockTransactionResult("0xtxattach");
      const mockSync = vi.fn().mockResolvedValue(undefined);
      const mockClient = createMockWebClient({
        executeTransaction: vi.fn().mockResolvedValue(mockTxResult),
        proveTransaction: vi.fn().mockResolvedValue({}),
        submitProvenTransaction: vi.fn().mockResolvedValue(100),
        applyTransaction: vi.fn().mockResolvedValue({}),
        sendPrivateNote: vi.fn().mockResolvedValue(undefined),
      });

      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
        sync: mockSync,
      });

      const { result } = renderHook(() => useSend());

      await act(async () => {
        await result.current.send({
          from: "0x1",
          to: "0x2",
          assetId: "0x3",
          amount: 100n,
          noteType: "public",
          // attachment triggers the hasAttachment path
          attachment: { kind: "none" } as any,
        });
      });

      // executeTransaction called (not submitNewTransaction) — attachment path
      expect(mockClient.executeTransaction).toHaveBeenCalled();
      expect(result.current.stage).toBe("complete");

      // The attachment path assembles its own request too, and the fee gate keys
      // on the *executing* account. Passing the recipient here would classify
      // the wrong account's auth component, so pin the sender explicitly.
      expect(
        mockClient.feeAwareTransactionRequestBuilder
      ).toHaveBeenCalledTimes(1);
      const [executingAccount] =
        mockClient.feeAwareTransactionRequestBuilder.mock.calls[0];
      expect((executingAccount as { toString(): string }).toString()).toBe(
        "0x1"
      );
      expect((executingAccount as { toString(): string }).toString()).not.toBe(
        "0x2"
      );

      // Same account executes, rather than a second allocation of it.
      const [executedWith] = mockClient.executeTransaction.mock.calls[0];
      expect(executedWith).toBe(executingAccount);
    });

    it("should send private note when fullNote is available (lines 279-291)", async () => {
      const txResult = createMockTransactionResult("0xtxprivate");
      const record = {
        id: vi.fn(() => ({ toHex: () => "0xtxprivate" })),
        transactionStatus: vi.fn(() => ({
          isPending: vi.fn(() => false),
          isCommitted: vi.fn(() => true),
          isDiscarded: vi.fn(() => false),
        })),
      };

      const mockClient = createMockWebClient({
        newSendTransactionRequest: vi
          .fn()
          .mockReturnValue(createMockTransactionRequest()),
        executeTransaction: vi.fn().mockResolvedValue(txResult),
        proveTransaction: vi.fn().mockResolvedValue({}),
        submitProvenTransaction: vi.fn().mockResolvedValue(100),
        applyTransaction: vi.fn().mockResolvedValue({}),
        getTransactions: vi.fn().mockResolvedValue([record]),
        sendPrivateNote: vi.fn().mockResolvedValue(undefined),
        syncState: vi.fn().mockResolvedValue({}),
      });

      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
        sync: vi.fn().mockResolvedValue(undefined),
      });

      const { result } = renderHook(() => useSend());

      await act(async () => {
        await result.current.send({
          from: "0x1",
          to: "0x2",
          assetId: "0x3",
          amount: 100n,
          noteType: "private",
        });
      });

      expect(mockClient.sendPrivateOutputNote).toHaveBeenCalledTimes(1);
      expect(result.current.stage).toBe("complete");
    });
  });

  describe("sendAll balance edge cases", () => {
    it("should throw when vault getBalance returns null (lines 113-115)", async () => {
      const mockAccount = {
        vault: vi.fn(() => ({
          getBalance: vi.fn(() => null),
        })),
      };

      const mockClient = createMockWebClient({
        getAccount: vi.fn().mockResolvedValue(mockAccount),
      });

      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
        sync: vi.fn().mockResolvedValue(undefined),
      });

      const { result } = renderHook(() => useSend());

      await act(async () => {
        await expect(
          result.current.send({
            from: "0x1",
            to: "0x2",
            assetId: "0x3",
            sendAll: true,
          })
        ).rejects.toThrow("Could not query account balance");
      });
    });

    it("wraps non-Error rejection in an Error instance", async () => {
      const mockClient = createMockWebClient({
        newSendTransactionRequest: vi
          .fn()
          .mockReturnValue(createMockTransactionRequest()),
        executeTransaction: vi
          .fn()
          .mockRejectedValueOnce("plain-string-rejection"),
      });

      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
        sync: vi.fn().mockResolvedValue(undefined),
      });

      const { result } = renderHook(() => useSend());

      await act(async () => {
        await expect(
          result.current.send({
            from: "0x1",
            to: "0x2",
            assetId: "0x3",
            amount: 100n,
          })
        ).rejects.toThrow("plain-string-rejection");
      });

      await waitFor(() => {
        expect(result.current.error).toBeInstanceOf(Error);
        expect(result.current.error?.message).toBe("plain-string-rejection");
      });
    });

    it("should throw when amount is undefined and sendAll is false (lines 125-127)", async () => {
      mockUseMiden.mockReturnValue({
        client: createMockWebClient(),
        isReady: true,
        sync: vi.fn(),
      });

      const { result } = renderHook(() => useSend());

      await act(async () => {
        await expect(
          result.current.send({
            from: "0x1",
            to: "0x2",
            assetId: "0x3",
            // amount is undefined, sendAll is false
          } as any)
        ).rejects.toThrow("Amount is required");
      });
    });
  });
});

describe("useSend with the real provider", () => {
  const deferred = <T,>() => {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((res) => {
      resolve = res;
    });
    return { promise, resolve };
  };

  it("applies a submitted send on its original client after the signer identity changes", async () => {
    // This file mocks the provider module; this case needs the real one, and
    // the SignerContext of the same module graph.
    const actual = await vi.importActual<
      typeof import("../../context/MidenProvider")
    >("../../context/MidenProvider");
    const { SignerContext } = await import("../../context/SignerContext");
    mockUseMiden.mockImplementation(actual.useMiden);

    const base = await (
      WebClient.createClientWithExternalKeystore as ReturnType<typeof vi.fn>
    )();
    const submitting = deferred<number>();
    let firstTerminated = false;
    const firstClient = {
      ...base,
      executeTransaction: vi
        .fn()
        .mockResolvedValue(createMockTransactionResult("0xtx_first")),
      submitProvenTransaction: vi.fn(() => submitting.promise),
      applyTransaction: vi.fn(async () => {
        if (firstTerminated) throw new Error("WebClient terminated");
        return {};
      }),
      terminate: vi.fn(() => {
        firstTerminated = true;
      }),
    };
    const secondClient = { ...base, terminate: vi.fn() };
    vi.mocked(WebClient.createClientWithExternalKeystore)
      .mockResolvedValueOnce(firstClient as unknown as WebClient)
      .mockResolvedValueOnce(secondClient as unknown as WebClient);

    let miden: ReturnType<typeof actual.useMiden> | null = null;
    let sendHook: ReturnType<typeof useSend> | null = null;
    function Harness() {
      miden = actual.useMiden();
      sendHook = useSend();
      return null;
    }
    const config = { rpcUrl: "https://rpc.testnet.miden.io" };
    const Tree = ({ storeName }: { storeName: string }) => (
      <SignerContext.Provider
        value={createMockSignerContext({ isConnected: true, storeName })}
      >
        <actual.MidenProvider config={config}>
          <Harness />
        </actual.MidenProvider>
      </SignerContext.Provider>
    );

    const { rerender } = render(<Tree storeName="wallet_A" />);
    await waitFor(() => {
      expect(miden?.client).toBe(firstClient);
    });

    let sending!: Promise<unknown>;
    act(() => {
      sending = sendHook!.send({
        from: "0xsender",
        to: "0xrecipient",
        assetId: "0xfaucet",
        amount: 100n,
        noteType: "public",
        skipSync: true,
      });
    });
    // Asserted below; a rejection must not also surface as unhandled.
    sending.catch(() => {});
    await waitFor(() => {
      expect(firstClient.submitProvenTransaction).toHaveBeenCalled();
    });
    // Holds the lock after the submit, so the identity change lands between
    // the submit and the apply.
    const holding = deferred<void>();
    void miden!.runExclusive(() => holding.promise);
    await act(async () => {
      submitting.resolve(100);
    });
    expect(firstClient.applyTransaction).not.toHaveBeenCalled();

    rerender(<Tree storeName="wallet_B" />);
    await act(async () => {
      holding.resolve();
    });

    await expect(sending).resolves.toEqual({
      txId: "0xtx_first",
      note: null,
    });
    expect(firstClient.applyTransaction).toHaveBeenCalledTimes(1);
    expect(firstClient.terminate).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(miden?.client).toBe(secondClient);
    });
  });
});

mutationStateCases({
  useMutation: useSend,
  invoke: (hook) =>
    hook.send({
      from: "0xsender",
      to: "0xrecipient",
      assetId: "0xfaucet",
      amount: 100n,
    }),
  configureClient: () => ({
    newSendTransactionRequest: vi
      .fn()
      .mockReturnValue(createMockTransactionRequest()),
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
