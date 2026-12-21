import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { AccountId } from "@miden-sdk/miden-sdk";
import { useWaitForNotes } from "../../hooks/useWaitForNotes";
import { useMiden } from "../../context/MidenProvider";
import { useMidenStore } from "../../store/MidenStore";
import {
  createMockConsumableNoteRecord,
  createMockWebClient,
  MOCK_PSWAP_SCRIPT_ROOT,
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

describe("useWaitForNotes", () => {
  it("should throw when client is not ready", async () => {
    mockUseMiden.mockReturnValue({
      client: null,
      isReady: false,
    });

    const { result } = renderHook(() => useWaitForNotes());

    await expect(
      result.current.waitForConsumableNotes({
        accountId: "0xaccount",
      })
    ).rejects.toThrow("Miden client is not ready");
  });

  it("keeps waiting while the only note is block-locked", async () => {
    // The caller asked for notes it can use; a note that unlocks later is not
    // one, so waiting is the right answer rather than returning it.
    const locked = createMockConsumableNoteRecord(
      "0xlocked",
      "0xaccount",
      false
    );
    const mockClient = createMockWebClient({
      syncState: vi.fn().mockResolvedValue({}),
      getConsumableNotes: vi.fn().mockResolvedValue([locked]),
    });

    mockUseMiden.mockReturnValue({
      client: mockClient,
      isReady: true,
    });

    const { result } = renderHook(() => useWaitForNotes());

    // The timeout message specifically: any other error (e.g. reading an
    // AccountId the binding already consumed) would also satisfy a bare throw.
    await expect(
      result.current.waitForConsumableNotes({
        accountId: "0xaccount",
        timeoutMs: 100,
        intervalMs: 1,
      })
    ).rejects.toThrow("Timeout waiting for consumable notes");
    // One AccountId per poll, since getConsumableNotes takes it by value.
    const calls = (mockClient.getConsumableNotes as ReturnType<typeof vi.fn>)
      .mock.calls;
    expect(calls.length).toBeGreaterThan(1);
    expect(calls[0]?.[0]).not.toBe(calls[1]?.[0]);
  });

  // The browser binding of getConsumableNotes takes its AccountId by value and
  // frees it; any later read of that handle throws.
  const createFreeableAccountId = (hex: string) => {
    const id = {
      freed: false,
      toString: vi.fn(() => {
        if (id.freed) throw new Error("null pointer passed to rust");
        return hex;
      }),
      free: vi.fn(() => {
        id.freed = true;
      }),
    };
    return id;
  };
  const freeingGetConsumableNotes = (results: unknown[][]) =>
    vi.fn(async (accountId: { freed?: boolean; toString(): string }) => {
      if (accountId.freed) throw new Error("null pointer passed to rust");
      accountId.toString();
      accountId.freed = true;
      return results.shift() ?? [];
    });

  it("keeps polling for an AccountId the caller passes in", async () => {
    const payment = createMockConsumableNoteRecord("0xpayment", "0xaccount");
    const getConsumableNotes = freeingGetConsumableNotes([[], [payment]]);
    const mockClient = createMockWebClient({
      syncState: vi.fn().mockResolvedValue({}),
      getConsumableNotes,
    });

    mockUseMiden.mockReturnValue({
      client: mockClient,
      isReady: true,
    });

    const { result } = renderHook(() => useWaitForNotes());
    const accountId = createFreeableAccountId("0xaccount");

    const notes = await result.current.waitForConsumableNotes({
      accountId: accountId as never,
      timeoutMs: 1000,
      intervalMs: 1,
    });

    expect(notes).toEqual([payment]);
    expect(getConsumableNotes).toHaveBeenCalledTimes(2);
    expect(getConsumableNotes.mock.calls[0]?.[0]).not.toBe(
      getConsumableNotes.mock.calls[1]?.[0]
    );
    expect(accountId.freed).toBe(false);
    expect(accountId.free).not.toHaveBeenCalled();
  });

  it("leaves the caller's AccountId usable", async () => {
    const payment = createMockConsumableNoteRecord("0xpayment", "0xaccount");
    const getConsumableNotes = freeingGetConsumableNotes([[payment]]);
    const mockClient = createMockWebClient({
      syncState: vi.fn().mockResolvedValue({}),
      getConsumableNotes,
    });

    mockUseMiden.mockReturnValue({
      client: mockClient,
      isReady: true,
    });

    const { result } = renderHook(() => useWaitForNotes());
    const accountId = createFreeableAccountId("0xaccount");

    await result.current.waitForConsumableNotes({
      accountId: accountId as never,
      timeoutMs: 1000,
      intervalMs: 1,
    });

    expect(getConsumableNotes.mock.calls[0]?.[0]).not.toBe(accountId);
    expect(accountId.freed).toBe(false);
    expect(accountId.free).not.toHaveBeenCalled();
    expect(accountId.toString()).toBe("0xaccount");
  });

  it("frees temporary AccountId handles for string and Account inputs", async () => {
    const payment = createMockConsumableNoteRecord("0xpayment", "0xaccount");
    const getConsumableNotes = freeingGetConsumableNotes([
      [payment],
      [payment],
    ]);
    const mockClient = createMockWebClient({
      syncState: vi.fn().mockResolvedValue({}),
      getConsumableNotes,
    });

    mockUseMiden.mockReturnValue({
      client: mockClient,
      isReady: true,
    });

    const fromHexSpy = vi.mocked(AccountId.fromHex);
    fromHexSpy.mockClear();
    const { result } = renderHook(() => useWaitForNotes());

    await result.current.waitForConsumableNotes({
      accountId: "0xaccount",
      timeoutMs: 1000,
      intervalMs: 1,
    });

    const parsedFromString = fromHexSpy.mock.results[0]?.value as {
      free: ReturnType<typeof vi.fn>;
    };
    const polledForString = getConsumableNotes.mock.calls[0]?.[0];
    expect(parsedFromString).not.toBe(polledForString);
    expect(parsedFromString.free).toHaveBeenCalledTimes(1);

    const tempId = createFreeableAccountId("0xaccount");
    const accountLike = { id: vi.fn(() => tempId) };

    await result.current.waitForConsumableNotes({
      accountId: accountLike as never,
      timeoutMs: 1000,
      intervalMs: 1,
    });

    expect(tempId.free).toHaveBeenCalledTimes(1);
    expect(getConsumableNotes.mock.calls[1]?.[0]).not.toBe(tempId);
  });

  it("frees a temporary AccountId handle even when toString throws", async () => {
    const mockClient = createMockWebClient({
      syncState: vi.fn().mockResolvedValue({}),
      getConsumableNotes: vi.fn().mockResolvedValue([]),
    });

    mockUseMiden.mockReturnValue({
      client: mockClient,
      isReady: true,
    });

    const tempId = {
      toString: vi.fn(() => {
        throw new Error("boom");
      }),
      free: vi.fn(),
    };
    const { result } = renderHook(() => useWaitForNotes());

    await expect(
      result.current.waitForConsumableNotes({
        accountId: { id: vi.fn(() => tempId) } as never,
        timeoutMs: 1000,
        intervalMs: 1,
      })
    ).rejects.toThrow("boom");

    expect(tempId.free).toHaveBeenCalledTimes(1);
  });

  it("gives up at the timeout, not a full interval later", async () => {
    const mockClient = createMockWebClient({
      syncState: vi.fn().mockResolvedValue({}),
      getConsumableNotes: vi.fn().mockResolvedValue([]),
    });

    mockUseMiden.mockReturnValue({
      client: mockClient,
      isReady: true,
    });

    const { result } = renderHook(() => useWaitForNotes());

    const start = Date.now();
    await expect(
      result.current.waitForConsumableNotes({
        accountId: "0xaccount",
        timeoutMs: 50,
        intervalMs: 5000,
      })
    ).rejects.toThrow("Timeout waiting for consumable notes");
    expect(Date.now() - start).toBeLessThan(1000);
  }, 10000);

  it("treats a NaN intervalMs as the default instead of polling back to back", async () => {
    const syncState = vi.fn().mockResolvedValue({});
    const mockClient = createMockWebClient({
      syncState,
      getConsumableNotes: vi.fn().mockResolvedValue([]),
    });

    mockUseMiden.mockReturnValue({
      client: mockClient,
      isReady: true,
    });

    const { result } = renderHook(() => useWaitForNotes());

    await expect(
      result.current.waitForConsumableNotes({
        accountId: "0xaccount",
        timeoutMs: 50,
        intervalMs: Number.NaN,
      })
    ).rejects.toThrow("Timeout waiting for consumable notes");
    expect(syncState.mock.calls.length).toBeLessThanOrEqual(2);
  }, 10000);

  it("counts time spent syncing toward timeoutMs", async () => {
    const mockClient = createMockWebClient({
      syncState: vi
        .fn()
        .mockImplementation(
          () => new Promise((resolve) => setTimeout(resolve, 40))
        ),
      getConsumableNotes: vi.fn().mockResolvedValue([]),
    });

    mockUseMiden.mockReturnValue({
      client: mockClient,
      isReady: true,
    });

    const { result } = renderHook(() => useWaitForNotes());

    const start = Date.now();
    await expect(
      result.current.waitForConsumableNotes({
        accountId: "0xaccount",
        timeoutMs: 50,
        intervalMs: 5,
      })
    ).rejects.toThrow("Timeout waiting for consumable notes");
    expect(Date.now() - start).toBeLessThan(300);
  }, 10000);

  it("does not count another trader's PSWAP order as a note to consume", async () => {
    // A public PSWAP order is listed for any account holding the asset it
    // requests. It is not a payment, so the wait returns only the P2ID note.
    const order = createMockConsumableNoteRecord(
      "0xorder",
      "0xaccount",
      true,
      MOCK_PSWAP_SCRIPT_ROOT
    );
    const payment = createMockConsumableNoteRecord("0xpayment", "0xaccount");
    const mockClient = createMockWebClient({
      syncState: vi.fn().mockResolvedValue({}),
      getConsumableNotes: vi
        .fn()
        .mockResolvedValueOnce([order])
        .mockResolvedValueOnce([order, payment]),
    });

    mockUseMiden.mockReturnValue({
      client: mockClient,
      isReady: true,
    });

    const { result } = renderHook(() => useWaitForNotes());

    vi.useFakeTimers();
    try {
      const pending = result.current.waitForConsumableNotes({
        accountId: "0xaccount",
        timeoutMs: 20,
        intervalMs: 1,
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      const notes = await pending;

      expect(mockClient.getConsumableNotes).toHaveBeenCalledTimes(2);
      expect(notes).toEqual([payment]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("should resolve when consumable notes are available", async () => {
    const note = createMockConsumableNoteRecord("0xnote1", "0xaccount");
    const mockClient = createMockWebClient({
      syncState: vi.fn().mockResolvedValue({}),
      getConsumableNotes: vi
        .fn()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([note]),
    });

    mockUseMiden.mockReturnValue({
      client: mockClient,
      isReady: true,
    });

    const { result } = renderHook(() => useWaitForNotes());

    const notes = await result.current.waitForConsumableNotes({
      accountId: "0xaccount",
      timeoutMs: 200,
      intervalMs: 1,
    });

    expect(notes).toHaveLength(1);
  });
});
