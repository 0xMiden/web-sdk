import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mutationStateCases } from "./mutationStateCases";
import { renderHook, act, waitFor } from "@testing-library/react";
import { NoteArray, NoteFilter, NoteId } from "@miden-sdk/miden-sdk";
import type { Note } from "@miden-sdk/miden-sdk";
import { useConsume } from "../../hooks/useConsume";
import { useMiden } from "../../context/MidenProvider";
import { useMidenStore } from "../../store/MidenStore";
import {
  createMockInputNoteRecord,
  createMockWebClient,
  createMockTransactionId,
  createMockTransactionRequest,
} from "../mocks/miden-sdk";

// Mock useMiden
vi.mock("../../context/MidenProvider", () => ({
  useMiden: vi.fn(),
}));

const mockUseMiden = useMiden as ReturnType<typeof vi.fn>;

type NoteLike = { id: () => { toString: () => string } };

const createNoteRecords = (notes: string[]) =>
  notes.map((noteId) => createMockInputNoteRecord(noteId));

const extractNoteIds = (notes: NoteLike[]) =>
  notes.map((note) => note.id().toString());

beforeEach(() => {
  useMidenStore.getState().reset();
  vi.clearAllMocks();
});

describe("useConsume", () => {
  describe("initial state", () => {
    it("should return initial state", () => {
      mockUseMiden.mockReturnValue({
        client: null,
        isReady: false,
        sync: vi.fn(),
      });

      const { result } = renderHook(() => useConsume());

      expect(result.current.result).toBeNull();
      expect(result.current.isLoading).toBe(false);
      expect(result.current.stage).toBe("idle");
      expect(result.current.error).toBeNull();
      expect(typeof result.current.consume).toBe("function");
      expect(typeof result.current.reset).toBe("function");
    });
  });

  describe("consume transaction", () => {
    it("should throw error when client is not ready", async () => {
      mockUseMiden.mockReturnValue({
        client: null,
        isReady: false,
        sync: vi.fn(),
      });

      const { result } = renderHook(() => useConsume());

      await expect(
        result.current.consume({
          accountId: "0xaccount",
          notes: ["0xnote1", "0xnote2"],
        })
      ).rejects.toThrow("Miden client is not ready");
    });

    it("should throw error when no notes provided", async () => {
      const mockClient = createMockWebClient();

      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
        sync: vi.fn(),
      });

      const { result } = renderHook(() => useConsume());

      await expect(
        result.current.consume({
          accountId: "0xaccount",
          notes: [],
        })
      ).rejects.toThrow("No notes provided");
    });

    it("should execute consume transaction", async () => {
      const mockTxId = createMockTransactionId("0xtx789");
      const mockSync = vi.fn().mockResolvedValue(undefined);
      const inputIds = ["0xnote1", "0xnote2"];
      const noteRecords = createNoteRecords(inputIds);
      const request = createMockTransactionRequest();
      const mockClient = createMockWebClient({
        getInputNotes: vi.fn().mockResolvedValue(noteRecords),
        newConsumeTransactionRequest: vi.fn().mockResolvedValue(request),
        submitNewTransaction: vi.fn().mockResolvedValue(mockTxId),
      });

      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
        sync: mockSync,
      });

      const { result } = renderHook(() => useConsume());

      let txResult;
      await act(async () => {
        txResult = await result.current.consume({
          accountId: "0xaccount",
          notes: inputIds,
        });
      });

      expect(txResult).toEqual({ transactionId: "0xtx789" });
      expect(result.current.result).toEqual({ transactionId: "0xtx789" });
      expect(result.current.stage).toBe("complete");
      expect(mockSync).toHaveBeenCalled();

      // Verify notes were passed
      const passedNotes = mockClient.newConsumeTransactionRequest.mock
        .calls[0][0] as NoteLike[] | undefined;
      expect(extractNoteIds(passedNotes ?? [])).toEqual(inputIds);

      // The consuming account is the second, required argument: it decides
      // whether fee conversion info is attached, so leaving it off makes the
      // transaction abort on a fee-charging chain.
      const consumingAccount = mockClient.newConsumeTransactionRequest.mock
        .calls[0][1] as { toString(): string } | undefined;
      expect(consumingAccount?.toString()).toBe("0xaccount");

      // The constructor is async, so submit must receive the *resolved* request
      // and not the promise. Asserting on identity is what catches a dropped
      // `await`: a permissive submit mock accepts a thenable without complaint.
      expect(mockClient.submitNewTransaction).toHaveBeenCalledWith(
        expect.anything(),
        request
      );
    });

    it("should consume single note", async () => {
      const mockTxId = createMockTransactionId();
      const inputIds = ["0xsinglenote"];
      const noteRecords = createNoteRecords(inputIds);
      const mockClient = createMockWebClient({
        getInputNotes: vi.fn().mockResolvedValue(noteRecords),
        newConsumeTransactionRequest: vi
          .fn()
          .mockReturnValue(createMockTransactionRequest()),
        submitNewTransaction: vi.fn().mockResolvedValue(mockTxId),
      });

      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
        sync: vi.fn().mockResolvedValue(undefined),
      });

      const { result } = renderHook(() => useConsume());

      await act(async () => {
        await result.current.consume({
          accountId: "0xaccount",
          notes: inputIds,
        });
      });

      const passedNotes = mockClient.newConsumeTransactionRequest.mock
        .calls[0][0] as NoteLike[] | undefined;
      expect(extractNoteIds(passedNotes ?? [])).toEqual(inputIds);
    });

    it("should consume multiple notes in one transaction", async () => {
      const mockTxId = createMockTransactionId();
      const inputIds = ["0xnote1", "0xnote2", "0xnote3", "0xnote4", "0xnote5"];
      const noteRecords = createNoteRecords(inputIds);
      const mockClient = createMockWebClient({
        getInputNotes: vi.fn().mockResolvedValue(noteRecords),
        newConsumeTransactionRequest: vi
          .fn()
          .mockReturnValue(createMockTransactionRequest()),
        submitNewTransaction: vi.fn().mockResolvedValue(mockTxId),
      });

      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
        sync: vi.fn().mockResolvedValue(undefined),
      });

      const { result } = renderHook(() => useConsume());

      await act(async () => {
        await result.current.consume({
          accountId: "0xaccount",
          notes: inputIds,
        });
      });

      const passedNotes = mockClient.newConsumeTransactionRequest.mock
        .calls[0][0] as NoteLike[] | undefined;
      expect(extractNoteIds(passedNotes ?? [])).toEqual(inputIds);
    });
  });

  // The browser bindings take these handles by value and free them: any later
  // read of a freed handle throws.
  describe("caller-owned handles", () => {
    type Handle = { _live: boolean };

    const createNoteId = (hex: string) =>
      NoteId.fromHex(hex) as unknown as NoteId & Handle;

    const createNote = (hex: string) =>
      ({
        _live: true,
        id(this: Handle) {
          if (!this._live) throw new Error("null pointer passed to rust");
          return { toString: () => hex };
        },
      }) as unknown as Note & Handle;

    const setupClient = () => {
      const passedNoteIds: string[][] = [];
      const newConsumeTransactionRequest = vi.fn(async (notes: Note[]) => {
        passedNoteIds.push(notes.map((note) => note.id().toString()));
        for (const note of notes) (note as unknown as Handle)._live = false;
        return createMockTransactionRequest();
      });
      const mockClient = createMockWebClient({
        getInputNotes: vi.fn().mockResolvedValue([
          {
            id: () => ({ toString: () => "0xstored" }),
            toNote: () => createNote("0xstored"),
          },
        ]),
        newConsumeTransactionRequest,
        submitNewTransaction: vi
          .fn()
          .mockRejectedValueOnce(new Error("Network error"))
          .mockResolvedValue(createMockTransactionId("0xretry")),
      });
      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
        sync: vi.fn().mockResolvedValue(undefined),
      });
      return { newConsumeTransactionRequest, passedNoteIds };
    };

    it("should retry with the same Note after a failure", async () => {
      const { newConsumeTransactionRequest, passedNoteIds } = setupClient();
      const note = createNote("0xnote");
      const { result } = renderHook(() => useConsume());
      const options = { accountId: "0xaccount", notes: [note] };

      await act(async () => {
        await expect(result.current.consume(options)).rejects.toThrow(
          "Network error"
        );
      });
      await act(async () => {
        await expect(result.current.consume(options)).resolves.toEqual({
          transactionId: "0xretry",
        });
      });

      expect(passedNoteIds).toEqual([["0xnote"], ["0xnote"]]);
      for (const [notes] of newConsumeTransactionRequest.mock.calls) {
        expect(notes[0]).not.toBe(note);
      }
      expect(note._live).toBe(true);
    });

    it("should retry with the same NoteId after a failure", async () => {
      const { passedNoteIds } = setupClient();
      const noteId = createNoteId("0xstored");
      const { result } = renderHook(() => useConsume());
      const options = { accountId: "0xaccount", notes: [noteId] };

      await act(async () => {
        await expect(result.current.consume(options)).rejects.toThrow(
          "Network error"
        );
      });
      await act(async () => {
        await expect(result.current.consume(options)).resolves.toEqual({
          transactionId: "0xretry",
        });
      });

      expect(passedNoteIds).toEqual([["0xstored"], ["0xstored"]]);
      expect(noteId._live).toBe(true);
      expect(noteId.toString()).toBe("0xstored");
    });

    it("should keep the order of mixed inputs", async () => {
      const { passedNoteIds } = setupClient();
      const { result } = renderHook(() => useConsume());

      await act(async () => {
        await expect(
          result.current.consume({
            accountId: "0xaccount",
            notes: [
              createNote("0xfirst"),
              createNoteId("0xstored"),
              createNote("0xlast"),
            ],
          })
        ).rejects.toThrow("Network error");
      });

      expect(passedNoteIds).toEqual([["0xfirst", "0xstored", "0xlast"]]);
    });
  });

  /* eslint-disable camelcase */
  describe("error-path handle cleanup", () => {
    const defaultFromHex = vi.mocked(NoteId.fromHex).getMockImplementation();
    const defaultNoteFilter = vi.mocked(NoteFilter).getMockImplementation();

    afterEach(() => {
      const fromHexMock = vi.mocked(NoteId.fromHex);
      fromHexMock.mockReset();
      if (defaultFromHex) fromHexMock.mockImplementation(defaultFromHex);
      const filterMock = vi.mocked(NoteFilter);
      filterMock.mockReset();
      if (defaultNoteFilter) filterMock.mockImplementation(defaultNoteFilter);
    });

    const createTrackedNote = (hex: string) => {
      const free = vi.fn(function (this: {
        __wbg_ptr: number;
        _live: boolean;
      }) {
        this.__wbg_ptr = 0;
        this._live = false;
      });
      return {
        _live: true,
        __wbg_ptr: 1,
        free,
        id(this: { _live: boolean }) {
          if (!this._live) throw new Error("null pointer passed to rust");
          return { toString: () => hex };
        },
      } as unknown as Note & {
        _live: boolean;
        __wbg_ptr: number;
        free: ReturnType<typeof vi.fn>;
      };
    };

    const createTrackedNoteId = (hex: string) => {
      const free = vi.fn(function (this: {
        __wbg_ptr: number;
        _live: boolean;
      }) {
        this.__wbg_ptr = 0;
        this._live = false;
      });
      return {
        _hex: hex,
        _live: true,
        __wbg_ptr: 1,
        free,
        toString(this: { _live: boolean; _hex: string }) {
          if (!this._live) throw new Error("invalid NoteId handle");
          return this._hex;
        },
      } as unknown as NoteId & {
        _live: boolean;
        __wbg_ptr: number;
        free: ReturnType<typeof vi.fn>;
      };
    };

    it("frees copied Note and NoteId handles when the resolution loop throws", async () => {
      const callerNote = createTrackedNote("0xcaller-note");
      const callerNoteId = createTrackedNoteId("0xcaller-id");
      const allocatedIds: Array<ReturnType<typeof createTrackedNoteId>> = [];
      const fromHexMock = vi.mocked(NoteId.fromHex);
      fromHexMock
        .mockImplementationOnce((hex: string) => {
          const handle = createTrackedNoteId(hex);
          allocatedIds.push(handle);
          return handle;
        })
        .mockImplementationOnce((hex: string) => {
          const handle = createTrackedNoteId(hex);
          allocatedIds.push(handle);
          return handle;
        })
        .mockImplementationOnce(() => {
          throw new Error("bad hex");
        });

      const noteFree = vi.fn();
      const record = {
        id: () => ({ toString: () => "0xrec" }),
        toNote: () => ({
          _live: true,
          __wbg_ptr: 1,
          free: noteFree,
          id: () => ({ toString: () => "0xrec" }),
        }),
      };

      const mockClient = createMockWebClient();
      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
        sync: vi.fn().mockResolvedValue(undefined),
      });

      const getSpy = vi.spyOn(NoteArray.prototype, "get");
      try {
        const { result } = renderHook(() => useConsume());
        await act(async () => {
          await expect(
            result.current.consume({
              accountId: "0xaccount",
              notes: [
                record as never,
                callerNote,
                callerNoteId,
                "0xfirst",
                "not-hex",
              ],
            })
          ).rejects.toThrow("bad hex");
        });

        expect(noteFree).toHaveBeenCalledTimes(1);
        expect(getSpy).toHaveBeenCalledTimes(1);
        const clonedNote = getSpy.mock.results[0].value as ReturnType<
          typeof createTrackedNote
        >;
        expect(clonedNote).not.toBe(callerNote);
        expect(clonedNote._live).toBe(false);
        expect(clonedNote.__wbg_ptr).toBe(0);
        expect(callerNote.free).not.toHaveBeenCalled();
        expect(callerNote._live).toBe(true);
        expect(callerNote.__wbg_ptr).toBe(1);
        expect(allocatedIds).toHaveLength(2);
        expect(allocatedIds[0].free).toHaveBeenCalledTimes(1);
        expect(allocatedIds[0]._live).toBe(false);
        expect(allocatedIds[0].__wbg_ptr).toBe(0);
        expect(allocatedIds[1].free).toHaveBeenCalledTimes(1);
        expect(allocatedIds[1]._live).toBe(false);
        expect(allocatedIds[1].__wbg_ptr).toBe(0);
        expect(callerNoteId.free).not.toHaveBeenCalled();
        expect(callerNoteId._live).toBe(true);
        expect(callerNoteId.__wbg_ptr).toBe(1);
      } finally {
        getSpy.mockRestore();
      }
    });

    it("frees only unmoved NoteIds and resolved Notes when NoteFilter throws", async () => {
      const allocatedIds: Array<ReturnType<typeof createTrackedNoteId>> = [];
      const fromHexMock = vi.mocked(NoteId.fromHex);
      fromHexMock
        .mockImplementationOnce((hex: string) => {
          const handle = createTrackedNoteId(hex);
          allocatedIds.push(handle);
          return handle;
        })
        .mockImplementationOnce((hex: string) => {
          const handle = createTrackedNoteId(hex);
          allocatedIds.push(handle);
          return handle;
        });

      const filterMock = vi.mocked(NoteFilter);
      filterMock.mockImplementationOnce((_type: unknown, ids?: unknown) => {
        const first = (ids as Array<{ __wbg_ptr: number; _live: boolean }>)[0];
        first.__wbg_ptr = 0;
        first._live = false;
        throw new Error("invalid NoteId");
      });

      const noteFree = vi.fn();
      const record = {
        id: () => ({ toString: () => "0xrec" }),
        toNote: () => ({
          _live: true,
          __wbg_ptr: 1,
          free: noteFree,
          id: () => ({ toString: () => "0xrec" }),
        }),
      };

      const mockClient = createMockWebClient();
      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
        sync: vi.fn().mockResolvedValue(undefined),
      });

      const { result } = renderHook(() => useConsume());
      await act(async () => {
        await expect(
          result.current.consume({
            accountId: "0xaccount",
            notes: [record as never, "0xid1", "0xid2"],
          })
        ).rejects.toThrow("invalid NoteId");
      });

      expect(allocatedIds[0].free).not.toHaveBeenCalled();
      expect(allocatedIds[1].free).toHaveBeenCalledTimes(1);
      expect(noteFree).toHaveBeenCalledTimes(1);
    });

    it("frees filter and resolved Notes when getInputNotes rejects before WASM", async () => {
      const filterFree = vi.fn();
      const filterMock = vi.mocked(NoteFilter);
      filterMock.mockImplementationOnce((_type: unknown, ids?: unknown) => {
        for (const id of (ids as Array<{ _live: boolean }>) ?? []) {
          id._live = false;
        }
        return { __wbg_ptr: 1, free: filterFree } as never;
      });

      const noteFree = vi.fn();
      const record = {
        id: () => ({ toString: () => "0xrec" }),
        toNote: () => ({
          _live: true,
          __wbg_ptr: 1,
          free: noteFree,
          id: () => ({ toString: () => "0xrec" }),
        }),
      };

      const mockClient = createMockWebClient({
        getInputNotes: vi
          .fn()
          .mockRejectedValue(new Error("WebClient terminated")),
      });
      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
        sync: vi.fn().mockResolvedValue(undefined),
      });

      const { result } = renderHook(() => useConsume());
      await act(async () => {
        await expect(
          result.current.consume({
            accountId: "0xaccount",
            notes: [record as never, "0xid1"],
          })
        ).rejects.toThrow("WebClient terminated");
      });

      expect(filterFree).toHaveBeenCalledTimes(1);
      expect(noteFree).toHaveBeenCalledTimes(1);
    });

    it("frees resolved Notes on missing-record, missing-id, and record.toNote errors without re-freeing moved ids", async () => {
      const fromHexMock = vi.mocked(NoteId.fromHex);
      const idFree = vi.fn();
      fromHexMock.mockImplementationOnce((hex: string) => {
        const handle = createTrackedNoteId(hex);
        handle.free = idFree;
        return handle;
      });

      const firstRecordNoteFree = vi.fn();
      const filterFree = vi.fn();
      vi.mocked(NoteFilter).mockImplementationOnce(
        (_type: unknown, ids?: unknown) => {
          for (const id of (ids as Array<{
            __wbg_ptr: number;
            _live: boolean;
          }>) ?? []) {
            id.__wbg_ptr = 0;
            id._live = false;
          }
          return { __wbg_ptr: 0, free: filterFree } as never;
        }
      );

      const mockClient = createMockWebClient({
        getInputNotes: vi.fn().mockResolvedValue([]),
      });
      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
        sync: vi.fn().mockResolvedValue(undefined),
      });

      const { result } = renderHook(() => useConsume());
      await act(async () => {
        await expect(
          result.current.consume({
            accountId: "0xaccount",
            notes: [
              {
                id: () => ({ toString: () => "0xrec" }),
                toNote: () => ({
                  _live: true,
                  __wbg_ptr: 1,
                  free: firstRecordNoteFree,
                  id: () => ({ toString: () => "0xrec" }),
                }),
              } as never,
              "0xmissing",
            ],
          })
        ).rejects.toThrow("Some notes could not be found for provided IDs");
      });

      expect(firstRecordNoteFree).toHaveBeenCalledTimes(1);
      expect(idFree).not.toHaveBeenCalled();
      expect(filterFree).not.toHaveBeenCalled();

      const secondNoteFree = vi.fn();
      mockClient.getInputNotes.mockResolvedValueOnce([
        {
          id: () => undefined,
          toNote: vi.fn(),
        },
      ]);
      await act(async () => {
        await expect(
          result.current.consume({
            accountId: "0xaccount",
            notes: [
              {
                id: () => ({ toString: () => "0xrec2" }),
                toNote: () => ({
                  _live: true,
                  __wbg_ptr: 1,
                  free: secondNoteFree,
                  id: () => ({ toString: () => "0xrec2" }),
                }),
              } as never,
              "0xnoid",
            ],
          })
        ).rejects.toThrow("getInputNotes returned a record without a note id");
      });
      expect(secondNoteFree).toHaveBeenCalledTimes(1);

      const unwrappedFree = vi.fn();
      mockClient.getInputNotes.mockResolvedValueOnce([
        {
          id: () => ({ toString: () => "0xok" }),
          toNote: () => ({
            _live: true,
            __wbg_ptr: 1,
            free: unwrappedFree,
            id: () => ({ toString: () => "0xok" }),
          }),
        },
        {
          id: () => ({ toString: () => "0xbomb" }),
          toNote: () => {
            throw new Error("toNote failed");
          },
        },
      ]);
      await act(async () => {
        await expect(
          result.current.consume({
            accountId: "0xaccount",
            notes: ["0xok", "0xbomb"],
          })
        ).rejects.toThrow("toNote failed");
      });
      expect(unwrappedFree).toHaveBeenCalledTimes(1);
    });

    it("frees live resolved Notes on pre-WASM newConsumeTransactionRequest rejection and skips already-moved Notes", async () => {
      const liveNote = createTrackedNote("0xlive");
      const movedNote = createTrackedNote("0xmoved");

      const mockClient = createMockWebClient({
        getInputNotes: vi.fn().mockResolvedValue([
          { id: () => ({ toString: () => "0xlive" }), toNote: () => liveNote },
          {
            id: () => ({ toString: () => "0xmoved" }),
            toNote: () => movedNote,
          },
        ]),
        newConsumeTransactionRequest: vi
          .fn()
          .mockImplementationOnce(async () => {
            movedNote.__wbg_ptr = 0;
            movedNote._live = false;
            throw new Error("WebClient terminated");
          }),
      });
      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
        sync: vi.fn().mockResolvedValue(undefined),
      });

      const { result } = renderHook(() => useConsume());
      await act(async () => {
        await expect(
          result.current.consume({
            accountId: "0xaccount",
            notes: ["0xlive", "0xmoved"],
          })
        ).rejects.toThrow("WebClient terminated");
      });

      expect(liveNote.free).toHaveBeenCalledTimes(1);
      expect(movedNote.free).not.toHaveBeenCalled();
    });

    it("does not call free on transferred handles when consume succeeds", async () => {
      const allocatedId = createTrackedNoteId("0xok");
      vi.mocked(NoteId.fromHex).mockImplementationOnce(() => allocatedId);
      const filterFree = vi.fn();
      vi.mocked(NoteFilter).mockImplementationOnce(
        (_type: unknown, ids?: unknown) => {
          for (const id of (ids as Array<{ _live: boolean }>) ?? []) {
            id._live = false;
          }
          return { free: filterFree } as never;
        }
      );
      const resolvedNote = createTrackedNote("0xok");
      const mockClient = createMockWebClient({
        getInputNotes: vi.fn().mockResolvedValue([
          {
            id: () => ({ toString: () => "0xok" }),
            toNote: () => resolvedNote,
          },
        ]),
        newConsumeTransactionRequest: vi
          .fn()
          .mockResolvedValue(createMockTransactionRequest()),
        submitNewTransaction: vi
          .fn()
          .mockResolvedValue(createMockTransactionId("0xtx")),
      });
      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
        sync: vi.fn().mockResolvedValue(undefined),
      });

      const { result } = renderHook(() => useConsume());
      await act(async () => {
        await expect(
          result.current.consume({
            accountId: "0xaccount",
            notes: ["0xok"],
          })
        ).resolves.toEqual({ transactionId: "0xtx" });
      });

      expect(allocatedId.free).not.toHaveBeenCalled();
      expect(filterFree).not.toHaveBeenCalled();
      expect(resolvedNote.free).not.toHaveBeenCalled();
    });
  });
  /* eslint-enable camelcase */

  describe("stage transitions", () => {
    it("should transition through stages during execution", async () => {
      let resolveSubmit: () => void;
      const submitPromise = new Promise<
        ReturnType<typeof createMockTransactionId>
      >((resolve) => {
        resolveSubmit = () => resolve(createMockTransactionId());
      });

      const noteRecords = createNoteRecords(["0xnote1"]);
      const mockClient = createMockWebClient({
        getInputNotes: vi.fn().mockResolvedValue(noteRecords),
        newConsumeTransactionRequest: vi
          .fn()
          .mockReturnValue(createMockTransactionRequest()),
        submitNewTransaction: vi.fn().mockReturnValue(submitPromise),
      });

      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
        sync: vi.fn().mockResolvedValue(undefined),
      });

      const { result } = renderHook(() => useConsume());

      // Start consume
      let consumePromise: Promise<any>;
      act(() => {
        consumePromise = result.current.consume({
          accountId: "0x1",
          notes: ["0xnote1"],
        });
      });

      // Should be in proving stage
      await waitFor(() => {
        expect(result.current.stage).toBe("proving");
      });

      // Resolve submit
      await act(async () => {
        resolveSubmit!();
        await consumePromise;
      });

      expect(result.current.stage).toBe("complete");
    });
  });

  describe("error handling", () => {
    it("should handle consume transaction errors", async () => {
      const consumeError = new Error("Note already consumed");
      const noteRecords = createNoteRecords(["0xconsumed"]);
      const mockClient = createMockWebClient({
        getInputNotes: vi.fn().mockResolvedValue(noteRecords),
        newConsumeTransactionRequest: vi
          .fn()
          .mockReturnValue(createMockTransactionRequest()),
        submitNewTransaction: vi.fn().mockRejectedValue(consumeError),
      });

      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
        sync: vi.fn(),
      });

      const { result } = renderHook(() => useConsume());

      await act(async () => {
        await expect(
          result.current.consume({
            accountId: "0x1",
            notes: ["0xconsumed"],
          })
        ).rejects.toThrow("Note already consumed");
      });

      await waitFor(() => {
        expect(result.current.error?.message).toBe("Note already consumed");
      });
      expect(result.current.stage).toBe("idle");
      expect(result.current.isLoading).toBe(false);
    });

    it("should handle request creation errors", async () => {
      const noteRecords = createNoteRecords(["invalid-format"]);
      const mockClient = createMockWebClient({
        getInputNotes: vi.fn().mockResolvedValue(noteRecords),
        newConsumeTransactionRequest: vi.fn().mockImplementation(() => {
          throw new Error("Invalid note ID format");
        }),
      });

      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
        sync: vi.fn(),
      });

      const { result } = renderHook(() => useConsume());

      await act(async () => {
        await expect(
          result.current.consume({
            accountId: "0x1",
            notes: ["invalid-format"],
          })
        ).rejects.toThrow("Invalid note ID format");
      });
    });

    it("should handle account not found errors", async () => {
      const noteRecords = createNoteRecords(["0xnote1"]);
      const mockClient = createMockWebClient({
        getInputNotes: vi.fn().mockResolvedValue(noteRecords),
        newConsumeTransactionRequest: vi
          .fn()
          .mockReturnValue(createMockTransactionRequest()),
        submitNewTransaction: vi
          .fn()
          .mockRejectedValue(new Error("Account not found")),
      });

      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
        sync: vi.fn(),
      });

      const { result } = renderHook(() => useConsume());

      await act(async () => {
        await expect(
          result.current.consume({
            accountId: "0xnonexistent",
            notes: ["0xnote1"],
          })
        ).rejects.toThrow("Account not found");
      });
    });
  });

  describe("stale result", () => {
    it("should clear the previous result when the next call fails", async () => {
      const mockClient = createMockWebClient({
        getInputNotes: vi
          .fn()
          .mockResolvedValue([createMockInputNoteRecord("0xnote1")]),
        newConsumeTransactionRequest: vi
          .fn()
          .mockResolvedValue(createMockTransactionRequest()),
        submitNewTransaction: vi
          .fn()
          .mockResolvedValueOnce(createMockTransactionId("0xfirst"))
          .mockRejectedValueOnce(new Error("second tx rejected")),
      });

      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
        sync: vi.fn().mockResolvedValue(undefined),
      });

      const { result } = renderHook(() => useConsume());

      await act(async () => {
        await result.current.consume({
          accountId: "0xacc",
          notes: ["0xnote1"],
        });
      });
      expect(result.current.result?.transactionId).toBe("0xfirst");

      await act(async () => {
        await expect(
          result.current.consume({ accountId: "0xacc", notes: ["0xnote1"] })
        ).rejects.toThrow("second tx rejected");
      });

      expect(result.current.error?.message).toBe("second tx rejected");
      expect(result.current.result).toBeNull();
    });
  });

  describe("reset", () => {
    it("should reset all state", async () => {
      const mockTxId = createMockTransactionId();
      const noteRecords = createNoteRecords(["0xnote1"]);
      const mockClient = createMockWebClient({
        getInputNotes: vi.fn().mockResolvedValue(noteRecords),
        newConsumeTransactionRequest: vi
          .fn()
          .mockReturnValue(createMockTransactionRequest()),
        submitNewTransaction: vi.fn().mockResolvedValue(mockTxId),
      });

      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
        sync: vi.fn().mockResolvedValue(undefined),
      });

      const { result } = renderHook(() => useConsume());

      // Execute consume
      await act(async () => {
        await result.current.consume({
          accountId: "0x1",
          notes: ["0xnote1"],
        });
      });

      expect(result.current.result).not.toBeNull();

      // Reset
      act(() => {
        result.current.reset();
      });

      expect(result.current.result).toBeNull();
      expect(result.current.isLoading).toBe(false);
      expect(result.current.stage).toBe("idle");
      expect(result.current.error).toBeNull();
    });

    it("should allow consuming new notes after reset", async () => {
      const mockTxId1 = createMockTransactionId("0xtx1");
      const mockTxId2 = createMockTransactionId("0xtx2");
      const noteRecordsFirst = createNoteRecords(["0xnote1"]);
      const noteRecordsSecond = createNoteRecords(["0xnote2"]);
      const mockClient = createMockWebClient({
        getInputNotes: vi
          .fn()
          .mockResolvedValueOnce(noteRecordsFirst)
          .mockResolvedValueOnce(noteRecordsSecond),
        newConsumeTransactionRequest: vi
          .fn()
          .mockReturnValue(createMockTransactionRequest()),
        submitNewTransaction: vi
          .fn()
          .mockResolvedValueOnce(mockTxId1)
          .mockResolvedValueOnce(mockTxId2),
      });

      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
        sync: vi.fn().mockResolvedValue(undefined),
      });

      const { result } = renderHook(() => useConsume());

      // First consume
      await act(async () => {
        await result.current.consume({
          accountId: "0x1",
          notes: ["0xnote1"],
        });
      });

      expect(result.current.result?.transactionId).toBe("0xtx1");

      // Reset
      act(() => {
        result.current.reset();
      });

      // Second consume
      await act(async () => {
        await result.current.consume({
          accountId: "0x1",
          notes: ["0xnote2"],
        });
      });

      expect(result.current.result?.transactionId).toBe("0xtx2");
    });
  });

  describe("sync after consume", () => {
    it("should trigger sync after successful consume", async () => {
      const mockTxId = createMockTransactionId();
      const mockSync = vi.fn().mockResolvedValue(undefined);
      const noteRecords = createNoteRecords(["0xnote1"]);
      const mockClient = createMockWebClient({
        getInputNotes: vi.fn().mockResolvedValue(noteRecords),
        newConsumeTransactionRequest: vi
          .fn()
          .mockReturnValue(createMockTransactionRequest()),
        submitNewTransaction: vi.fn().mockResolvedValue(mockTxId),
      });

      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
        sync: mockSync,
      });

      const { result } = renderHook(() => useConsume());

      await act(async () => {
        await result.current.consume({
          accountId: "0x1",
          notes: ["0xnote1"],
        });
      });

      expect(mockSync).toHaveBeenCalledTimes(1);
    });
  });
});

mutationStateCases({
  useMutation: useConsume,
  invoke: (hook) => hook.consume({ accountId: "0xacc", notes: ["0xnote1"] }),
  configureClient: () => ({
    getInputNotes: vi
      .fn()
      .mockResolvedValue([createMockInputNoteRecord("0xnote1")]),
  }),
  invalid: [
    [
      (hook) => hook.consume({ accountId: "0xacc", notes: [] }),
      "No notes provided",
    ],
  ],
});
