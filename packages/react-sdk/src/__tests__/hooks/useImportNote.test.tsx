import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook, act, waitFor } from "@testing-library/react";
import { useImportNote } from "../../hooks/useImportNote";
import { useMiden } from "../../context/MidenProvider";
import { NoteFile } from "@miden-sdk/miden-sdk";
import { createMockWebClient } from "../mocks/miden-sdk";

vi.mock("../../context/MidenProvider", () => ({
  useMiden: vi.fn(),
}));

const mockUseMiden = useMiden as ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.clearAllMocks();
});

describe("useImportNote", () => {
  describe("initial state", () => {
    it("should return initial state", () => {
      mockUseMiden.mockReturnValue({
        client: null,
        isReady: false,
        runExclusive: vi.fn(),
        sync: vi.fn(),
      });

      const { result } = renderHook(() => useImportNote());

      expect(result.current.isImporting).toBe(false);
      expect(result.current.error).toBeNull();
      expect(typeof result.current.importNote).toBe("function");
      expect(typeof result.current.reset).toBe("function");
    });
  });

  describe("importNote", () => {
    it("should throw when client is not ready", async () => {
      mockUseMiden.mockReturnValue({
        client: null,
        isReady: false,
        runExclusive: vi.fn(),
        sync: vi.fn(),
      });

      const { result } = renderHook(() => useImportNote());

      await expect(
        result.current.importNote(new Uint8Array([1, 2, 3]))
      ).rejects.toThrow("Miden client is not ready");
    });

    it("should import note and return noteId", async () => {
      const mockNoteId = { toString: () => "0xnote_abc" };
      const mockSync = vi.fn().mockResolvedValue(undefined);
      const mockClient = createMockWebClient({
        importNoteFile: vi.fn().mockResolvedValue(mockNoteId),
      });
      const runExclusive = vi.fn((fn: () => unknown) => fn());

      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
        runExclusive,
        sync: mockSync,
      });

      const { result } = renderHook(() => useImportNote());
      const noteBytes = new Uint8Array([1, 2, 3]);

      let noteId: string;
      await act(async () => {
        noteId = await result.current.importNote(noteBytes);
      });

      expect(noteId!).toBe("0xnote_abc");
      expect(
        (NoteFile as unknown as { deserialize: ReturnType<typeof vi.fn> })
          .deserialize
      ).toHaveBeenCalledWith(noteBytes);
      expect(mockClient.importNoteFile).toHaveBeenCalled();
      expect(result.current.isImporting).toBe(false);
    });

    it("should call sync after successful import", async () => {
      const mockSync = vi.fn().mockResolvedValue(undefined);
      const mockClient = createMockWebClient({
        importNoteFile: vi.fn().mockResolvedValue({ toString: () => "0xnote" }),
      });
      const runExclusive = vi.fn((fn: () => unknown) => fn());

      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
        runExclusive,
        sync: mockSync,
      });

      const { result } = renderHook(() => useImportNote());

      await act(async () => {
        await result.current.importNote(new Uint8Array([1]));
      });

      expect(mockSync).toHaveBeenCalled();
    });

    it("should set error on failure", async () => {
      const mockClient = createMockWebClient({
        importNoteFile: vi
          .fn()
          .mockRejectedValue(new Error("Invalid note bytes")),
      });
      const runExclusive = vi.fn((fn: () => unknown) => fn());

      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
        runExclusive,
        sync: vi.fn(),
      });

      const { result } = renderHook(() => useImportNote());

      await act(async () => {
        await expect(
          result.current.importNote(new Uint8Array([0xff]))
        ).rejects.toThrow("Invalid note bytes");
      });

      await waitFor(() => {
        expect(result.current.error?.message).toBe("Invalid note bytes");
      });
      expect(result.current.isImporting).toBe(false);
    });
  });

  describe("reset", () => {
    it("should reset error state", async () => {
      const mockClient = createMockWebClient({
        importNoteFile: vi.fn().mockRejectedValue(new Error("fail")),
      });
      const runExclusive = vi.fn((fn: () => unknown) => fn());

      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
        runExclusive,
        sync: vi.fn(),
      });

      const { result } = renderHook(() => useImportNote());

      await act(async () => {
        await result.current.importNote(new Uint8Array([])).catch(() => {});
      });

      expect(result.current.error).not.toBeNull();

      act(() => {
        result.current.reset();
      });

      expect(result.current.error).toBeNull();
      expect(result.current.isImporting).toBe(false);
    });
  });

  // A newer call or reset() invalidates the state an earlier call writes.
  describe("latest call", () => {
    const deferred = <T,>() => {
      let resolve: (value: T) => void = () => {};
      let reject: (error: Error) => void = () => {};
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    };

    const setup = (gates: { promise: Promise<unknown> }[]) => {
      const importNoteFile = vi.fn();
      for (const gate of gates)
        importNoteFile.mockReturnValueOnce(gate.promise);
      mockUseMiden.mockReturnValue({
        client: createMockWebClient({ importNoteFile }),
        isReady: true,
        runExclusive: vi.fn((fn: () => unknown) => fn()),
        sync: vi.fn().mockResolvedValue(undefined),
      });
      return renderHook(() => useImportNote());
    };

    it.each(["resolves", "rejects"] as const)(
      "keeps the state cleared when a call running at reset %s",
      async (outcome) => {
        const gate = deferred<{ toString: () => string }>();
        const { result } = setup([gate]);

        let pending: Promise<unknown> = Promise.resolve();
        act(() => {
          pending = result.current.importNote(new Uint8Array([1]));
        });
        act(() => {
          result.current.reset();
        });

        let rejected = false;
        await act(async () => {
          if (outcome === "resolves")
            gate.resolve({ toString: () => "0xnote" });
          else gate.reject(new Error("stale failure"));
          await pending.catch(() => {
            rejected = true;
          });
        });

        // The call's own promise still settles with its outcome.
        expect(rejected).toBe(outcome === "rejects");
        expect(result.current.error).toBeNull();
        expect(result.current.isImporting).toBe(false);
      }
    );

    it("keeps isImporting set until the latest call settles", async () => {
      const first = deferred<{ toString: () => string }>();
      const second = deferred<{ toString: () => string }>();
      const { result } = setup([first, second]);

      let firstCall: Promise<unknown> = Promise.resolve();
      let secondCall: Promise<unknown> = Promise.resolve();
      act(() => {
        firstCall = result.current.importNote(new Uint8Array([1]));
      });
      act(() => {
        secondCall = result.current.importNote(new Uint8Array([1]));
      });

      await act(async () => {
        first.resolve({ toString: () => "0xnote" });
        await firstCall;
      });
      expect(result.current.isImporting).toBe(true);

      await act(async () => {
        second.resolve({ toString: () => "0xnote" });
        await secondCall;
      });
      expect(result.current.isImporting).toBe(false);
    });

    it("does not show an earlier call's error after the latest call succeeds", async () => {
      const first = deferred<{ toString: () => string }>();
      const second = deferred<{ toString: () => string }>();
      const { result } = setup([first, second]);

      let firstCall: Promise<unknown> = Promise.resolve();
      let secondCall: Promise<unknown> = Promise.resolve();
      act(() => {
        firstCall = result.current.importNote(new Uint8Array([1]));
      });
      act(() => {
        secondCall = result.current.importNote(new Uint8Array([1]));
      });

      await act(async () => {
        second.resolve({ toString: () => "0xnote" });
        await secondCall;
      });
      await act(async () => {
        first.reject(new Error("earlier failure"));
        await firstCall.catch(() => {});
      });

      expect(result.current.error).toBeNull();
      expect(result.current.isImporting).toBe(false);
    });
  });
});
