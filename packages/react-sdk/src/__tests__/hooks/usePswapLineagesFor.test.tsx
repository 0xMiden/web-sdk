import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook, act, waitFor } from "@testing-library/react";
import { usePswapLineagesFor } from "../../hooks/usePswapLineagesFor";
import { useMiden } from "../../context/MidenProvider";
import { useMidenStore } from "../../store/MidenStore";
import {
  createMockWebClient,
  createMockPswapLineageRecord,
} from "../mocks/miden-sdk";

vi.mock("../../context/MidenProvider", () => ({
  useMiden: vi.fn(),
}));

const mockUseMiden = useMiden as ReturnType<typeof vi.fn>;

beforeEach(() => {
  useMidenStore.getState().reset();
  vi.clearAllMocks();
});

describe("usePswapLineagesFor", () => {
  describe.each(["replace", "reset", "reset and replace"] as const)(
    "%s before a retained refetch",
    (change) => {
      it("ignores a retained refetch after the current client's read lands", async () => {
        const previousRecord = createMockPswapLineageRecord("42");
        const currentRecord = createMockPswapLineageRecord("42");
        const previousClient = createMockWebClient({
          getPswapLineagesFor: vi.fn().mockResolvedValue([previousRecord]),
        });
        const currentClient = createMockWebClient({
          getPswapLineagesFor: vi.fn().mockResolvedValue([currentRecord]),
        });
        useMidenStore.getState().setClient(previousClient as any);
        mockUseMiden.mockReturnValue({ client: previousClient, isReady: true });
        const { result, rerender } = renderHook(() =>
          usePswapLineagesFor("0xcreator")
        );

        await waitFor(() =>
          expect(result.current.lineages).toEqual([previousRecord])
        );
        const retainedRefetch = result.current.refetch;

        act(() => {
          if (change === "reset and replace") {
            useMidenStore.getState().resetInMemoryState();
          }
          useMidenStore.getState().setClient(currentClient as any);
          if (change === "reset") {
            useMidenStore.getState().resetInMemoryState();
          }
          mockUseMiden.mockReturnValue({
            client: currentClient,
            isReady: true,
          });
          rerender();
        });
        await waitFor(() =>
          expect(result.current.lineages).toEqual([currentRecord])
        );
        expect(result.current.isLoading).toBe(false);

        await act(async () => {
          await retainedRefetch();
        });

        expect(result.current.lineages).toEqual([currentRecord]);
        expect(result.current.error).toBeNull();
        expect(result.current.isLoading).toBe(false);
        expect(previousClient.getPswapLineagesFor).toHaveBeenCalledTimes(1);
        expect(currentClient.getPswapLineagesFor).toHaveBeenCalledTimes(1);
      });
    }
  );

  it("ignores a retained refetch while the current client's read is pending", async () => {
    const previousRecord = createMockPswapLineageRecord("42");
    const currentRecord = createMockPswapLineageRecord("42");
    let resolveCurrent!: (value: (typeof currentRecord)[]) => void;
    const currentRead = new Promise<(typeof currentRecord)[]>((resolve) => {
      resolveCurrent = resolve;
    });
    const previousClient = createMockWebClient({
      getPswapLineagesFor: vi.fn().mockResolvedValue([previousRecord]),
    });
    const currentClient = createMockWebClient({
      getPswapLineagesFor: vi.fn().mockReturnValue(currentRead),
    });
    useMidenStore.getState().setClient(previousClient as any);
    mockUseMiden.mockReturnValue({ client: previousClient, isReady: true });
    const { result, rerender } = renderHook(() =>
      usePswapLineagesFor("0xcreator")
    );

    await waitFor(() =>
      expect(result.current.lineages).toEqual([previousRecord])
    );
    const retainedRefetch = result.current.refetch;

    act(() => {
      useMidenStore.getState().resetInMemoryState();
      useMidenStore.getState().setClient(currentClient as any);
      mockUseMiden.mockReturnValue({ client: currentClient, isReady: true });
      rerender();
    });
    expect(currentClient.getPswapLineagesFor).toHaveBeenCalledTimes(1);
    expect(result.current.isLoading).toBe(true);

    await act(async () => {
      await retainedRefetch();
    });
    expect(result.current.isLoading).toBe(true);

    await act(async () => {
      resolveCurrent([currentRecord]);
      await currentRead;
    });

    expect(result.current.lineages).toEqual([currentRecord]);
    expect(result.current.error).toBeNull();
    expect(result.current.isLoading).toBe(false);
    expect(previousClient.getPswapLineagesFor).toHaveBeenCalledTimes(1);
    expect(currentClient.getPswapLineagesFor).toHaveBeenCalledTimes(1);
  });

  it("hides loaded lineages and errors on the first render after a cache reset", async () => {
    const record = createMockPswapLineageRecord("3");
    const readError = new Error("Account lineages read failed");
    const mockClient = createMockWebClient({
      getPswapLineagesFor: vi
        .fn()
        .mockResolvedValueOnce([record])
        .mockRejectedValueOnce(readError),
    });
    useMidenStore.getState().setClient(mockClient as any);
    mockUseMiden.mockReturnValue({ client: mockClient, isReady: true });
    const renders: ReturnType<typeof usePswapLineagesFor>[] = [];
    const { result } = renderHook(() => {
      const lineages = usePswapLineagesFor("0xcreator");
      renders.push(lineages);
      return lineages;
    });

    await waitFor(() => expect(result.current.lineages).toEqual([record]));

    await act(async () => {
      await result.current.refetch();
    });
    expect(result.current.lineages).toEqual([record]);
    expect(result.current.error).toBe(readError);

    const firstResetRender = renders.length;
    act(() => {
      useMidenStore.getState().resetInMemoryState();
    });

    expect(renders[firstResetRender]?.lineages).toEqual([]);
    expect(renders[firstResetRender]?.error).toBeNull();
    expect(result.current.lineages).toEqual([]);
    expect(result.current.error).toBeNull();
  });

  it("returns the empty initial state", () => {
    mockUseMiden.mockReturnValue({ client: null, isReady: false });

    const { result } = renderHook(() => usePswapLineagesFor("0xaccount"));

    expect(result.current.lineages).toEqual([]);
    expect(result.current.isLoading).toBe(false);
    expect(result.current.error).toBeNull();
  });

  it("does not fetch when no account is supplied", async () => {
    const getPswapLineagesFor = vi.fn().mockResolvedValue([]);
    mockUseMiden.mockReturnValue({
      client: createMockWebClient({ getPswapLineagesFor }),
      isReady: true,
    });

    renderHook(() => usePswapLineagesFor(null));

    await act(async () => {});
    expect(getPswapLineagesFor).not.toHaveBeenCalled();
  });

  it("fetches lineages for the given account", async () => {
    const record = createMockPswapLineageRecord("3");
    const mockClient = createMockWebClient({
      getPswapLineagesFor: vi.fn().mockResolvedValue([record]),
    });
    useMidenStore.getState().setClient(mockClient as any);
    mockUseMiden.mockReturnValue({ client: mockClient, isReady: true });

    const { result } = renderHook(() => usePswapLineagesFor("0xcreator"));

    await waitFor(() => expect(result.current.lineages).toHaveLength(1));
    expect(mockClient.getPswapLineagesFor).toHaveBeenCalledTimes(1);
    expect(result.current.lineages[0]?.orderId()).toBe("3");
  });

  it("refreshes after a successful sync", async () => {
    const getPswapLineagesFor = vi.fn().mockResolvedValue([]);
    const mockClient = createMockWebClient({ getPswapLineagesFor });
    useMidenStore.getState().setClient(mockClient as any);
    mockUseMiden.mockReturnValue({ client: mockClient, isReady: true });

    renderHook(() => usePswapLineagesFor("0xcreator"));

    await waitFor(() => expect(getPswapLineagesFor).toHaveBeenCalledTimes(1));

    act(() => {
      useMidenStore.getState().setSyncState({ lastSyncTime: Date.now() });
    });

    await waitFor(() => expect(getPswapLineagesFor).toHaveBeenCalledTimes(2));
  });

  it("surfaces a thrown Error", async () => {
    const mockClient = createMockWebClient({
      getPswapLineagesFor: vi.fn().mockRejectedValue(new Error("bad account")),
    });
    useMidenStore.getState().setClient(mockClient as any);
    mockUseMiden.mockReturnValue({ client: mockClient, isReady: true });

    const { result } = renderHook(() => usePswapLineagesFor("0xcreator"));

    await waitFor(() =>
      expect(result.current.error?.message).toBe("bad account")
    );
  });

  it("wraps a non-Error throw", async () => {
    const mockClient = createMockWebClient({
      getPswapLineagesFor: vi.fn().mockRejectedValue("nope"),
    });
    useMidenStore.getState().setClient(mockClient as any);
    mockUseMiden.mockReturnValue({ client: mockClient, isReady: true });

    const { result } = renderHook(() => usePswapLineagesFor("0xcreator"));

    await waitFor(() => expect(result.current.error?.message).toBe("nope"));
  });

  it("refetches on demand", async () => {
    const getPswapLineagesFor = vi.fn().mockResolvedValue([]);
    const mockClient = createMockWebClient({ getPswapLineagesFor });
    useMidenStore.getState().setClient(mockClient as any);
    mockUseMiden.mockReturnValue({ client: mockClient, isReady: true });

    const { result } = renderHook(() => usePswapLineagesFor("0xcreator"));

    await waitFor(() => expect(getPswapLineagesFor).toHaveBeenCalledTimes(1));

    await act(async () => {
      await result.current.refetch();
    });

    expect(getPswapLineagesFor).toHaveBeenCalledTimes(2);
  });

  // The result belongs to the account it was read for.
  const lineagesA = [createMockPswapLineageRecord("3")];

  describe("when the account changes", () => {
    const setup = (read: ReturnType<typeof vi.fn>) => {
      const mockClient = createMockWebClient({ getPswapLineagesFor: read });
      useMidenStore.getState().setClient(mockClient as any);
      mockUseMiden.mockReturnValue({ client: mockClient, isReady: true });
      return renderHook(({ key }) => usePswapLineagesFor(key), {
        initialProps: { key: "0xaaa" as string | null },
      });
    };

    it("does not keep the previous result once the account is cleared", async () => {
      const read = vi.fn().mockResolvedValue(lineagesA);
      const { result, rerender } = setup(read);
      await waitFor(() => expect(result.current.lineages).toEqual(lineagesA));

      rerender({ key: null });

      expect(result.current.lineages).toEqual([]);
      expect(result.current.isLoading).toBe(false);
      expect(result.current.error).toBeNull();
    });

    it("does not show the previous result while the next one loads or next to its error", async () => {
      let rejectNext: (error: Error) => void = () => {};
      const read = vi
        .fn()
        .mockResolvedValueOnce(lineagesA)
        .mockImplementationOnce(
          () =>
            new Promise((_, reject) => {
              rejectNext = reject;
            })
        );
      const { result, rerender } = setup(read);
      await waitFor(() => expect(result.current.lineages).toEqual(lineagesA));

      rerender({ key: "0xbbb" });
      expect(result.current.lineages).toEqual([]);
      await waitFor(() => expect(result.current.isLoading).toBe(true));

      await act(async () => {
        rejectNext(new Error("next read failed"));
      });
      expect(result.current.error?.message).toBe("next read failed");
      expect(result.current.lineages).toEqual([]);
    });

    it("does not show the previous error for the next account", async () => {
      const read = vi
        .fn()
        .mockRejectedValueOnce(new Error("first read failed"))
        .mockImplementationOnce(() => new Promise(() => {}));
      const { result, rerender } = setup(read);
      await waitFor(() =>
        expect(result.current.error?.message).toBe("first read failed")
      );

      rerender({ key: "0xbbb" });

      expect(result.current.error).toBeNull();
    });

    it("does not keep the previous error once the account is cleared", async () => {
      const read = vi
        .fn()
        .mockRejectedValueOnce(new Error("first read failed"));
      const { result, rerender } = setup(read);
      await waitFor(() =>
        expect(result.current.error?.message).toBe("first read failed")
      );

      rerender({ key: null });

      expect(result.current.error).toBeNull();
      expect(result.current.lineages).toEqual([]);
      expect(result.current.isLoading).toBe(false);
      expect(read).toHaveBeenCalledTimes(1);
    });

    it("clears isLoading when the account is cleared during a read", async () => {
      const read = vi.fn().mockImplementationOnce(() => new Promise(() => {}));
      const { result, rerender } = setup(read);
      await waitFor(() => expect(result.current.isLoading).toBe(true));

      rerender({ key: null });

      expect(result.current.isLoading).toBe(false);
    });
  });
});
