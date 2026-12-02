import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook, act, waitFor } from "@testing-library/react";
import { useNotes } from "../../hooks/useNotes";
import { useNoteStream } from "../../hooks/useNoteStream";
import { useMiden } from "../../context/MidenProvider";
import { useMidenStore } from "../../store/MidenStore";
import { Address, type InputNoteRecord } from "@miden-sdk/miden-sdk";
import {
  createMockWebClient,
  createMockInputNoteRecord,
  createMockConsumableNoteRecord,
  createMockAccountHeader,
  MOCK_P2IDE_SCRIPT_ROOT,
  MOCK_PSWAP_SCRIPT_ROOT,
} from "../mocks/miden-sdk";

// Mock useMiden
vi.mock("../../context/MidenProvider", () => ({
  useMiden: vi.fn(),
}));

// Network-aware stand-in for the bech32 helper: no prefix until the store has a
// client, as the real helper behaves, so a test can cross that boundary.
vi.mock("../../utils/accountBech32", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../utils/accountBech32")>()),
  toBech32AccountId: vi.fn((id: string) => {
    const hex = id.startsWith("mdev1") ? `0x${id.slice(5)}` : id;
    return useMidenStore.getState().client ? `mdev1${hex.slice(2)}` : hex;
  }),
}));

const mockUseMiden = useMiden as ReturnType<typeof vi.fn>;

beforeEach(() => {
  useMidenStore.getState().reset();
  vi.clearAllMocks();
});

describe("consumed order publish", () => {
  it.each([
    {
      name: "keeps a newer consumed order when an older useNotes read finishes last",
      seedOrder: false,
      newerFails: false,
    },
    {
      name: "keeps a consumed order when a newer same-order read finishes and an older reorder finishes last",
      seedOrder: true,
      newerFails: false,
    },
    {
      name: "publishes an older consumed read when the newer read fails",
      seedOrder: false,
      newerFails: true,
    },
  ])("$name", async ({ seedOrder, newerFails }) => {
    const first = createMockInputNoteRecord("0xA", true);
    const second = createMockInputNoteRecord("0xB", true);
    const olderOrder = [first, second];
    const expectedOrder = newerFails ? ["0xA", "0xB"] : ["0xB", "0xA"];
    const newerError = new Error("newer read failed");

    let finishConsumable!: (notes: []) => void;
    const pendingConsumable = new Promise<[]>((resolve) => {
      finishConsumable = resolve;
    });
    const getInputNotes = vi.fn().mockResolvedValueOnce(olderOrder);
    if (newerFails) {
      getInputNotes.mockRejectedValueOnce(newerError);
    } else {
      getInputNotes.mockResolvedValueOnce([
        createMockInputNoteRecord("0xB", true),
        createMockInputNoteRecord("0xA", true),
      ]);
    }
    const client = createMockWebClient({
      getInputNotes,
      getConsumableNotes: vi.fn().mockReturnValue(pendingConsumable),
    });
    mockUseMiden.mockReturnValue({ client, isReady: true });
    useMidenStore.getState().setClient(client as never);

    const seededNotes = [second, first] as unknown as InputNoteRecord[];
    if (seedOrder) {
      const now = vi.spyOn(Date, "now").mockReturnValue(1000);
      try {
        useMidenStore.getState().setNotes(seededNotes, "consumed");
      } finally {
        now.mockRestore();
      }
    }

    const notes = renderHook(() => useNotes({ status: "consumed" }));
    await waitFor(() =>
      expect(client.getConsumableNotes).toHaveBeenCalledOnce()
    );

    const stream = renderHook(() => useNoteStream({ status: "consumed" }));
    await waitFor(() => expect(stream.result.current.isLoading).toBe(false));
    expect(getInputNotes).toHaveBeenCalledTimes(2);
    if (newerFails) expect(stream.result.current.error).toBe(newerError);

    const published = useMidenStore.getState().notesByFilter.get("consumed");
    if (seedOrder) expect(published).toBe(seededNotes);
    if (!newerFails) {
      expect(published?.map((note) => note.id()?.toString())).toEqual(
        expectedOrder
      );
    }

    await act(async () => finishConsumable([]));

    const store = useMidenStore.getState();
    expect(
      notes.result.current.notes.map((note) => note.id()?.toString())
    ).toEqual(expectedOrder);
    if (!newerFails)
      expect(store.notesByFilter.get("consumed")).toBe(published);
    if (seedOrder) {
      expect(store.noteFirstSeen.get("0xA")).toBe(1000);
      expect(store.noteFirstSeen.get("0xB")).toBe(1000);
    }
    expect(store.consumableNotesByAccount.get("default")).toEqual([]);
    expect(notes.result.current.error).toBeNull();
  });
});

describe("useNotes shared loading ownership", () => {
  it("keeps a remounted instance loading when the old instance settles", async () => {
    let finishA!: (value: never[]) => void;
    let finishB!: (value: never[]) => void;
    const pendingA = new Promise<never[]>((resolve) => {
      finishA = resolve;
    });
    const pendingB = new Promise<never[]>((resolve) => {
      finishB = resolve;
    });
    const client = createMockWebClient({
      getInputNotes: vi
        .fn()
        .mockReturnValueOnce(pendingA)
        .mockReturnValue(pendingB),
    });
    mockUseMiden.mockReturnValue({ client, isReady: true });
    useMidenStore.getState().setClient(client as never);
    const first = renderHook(() => useNotes());
    first.unmount();
    const { result } = renderHook(() => useNotes());
    expect(client.getInputNotes).toHaveBeenCalledTimes(2);
    await act(async () => {
      finishA([]);
      await pendingA;
    });
    expect(result.current.isLoading).toBe(true);
    await act(async () => {
      finishB([]);
      await pendingB;
    });
    expect(result.current.isLoading).toBe(false);
  });

  it("clears loading after replacement without a newer fetch", async () => {
    let finish!: (value: never[]) => void;
    const pending = new Promise<never[]>((resolve) => {
      finish = resolve;
    });
    const client = createMockWebClient({
      getInputNotes: vi.fn().mockReturnValue(pending),
    });
    mockUseMiden.mockReturnValue({ client, isReady: true });
    useMidenStore.getState().setClient(client as never);
    const { result } = renderHook(() => useNotes());
    act(() => {
      useMidenStore.getState().setClient(createMockWebClient() as never);
    });
    await act(async () => {
      finish([]);
      await pending;
    });
    expect(result.current.isLoading).toBe(false);
    expect(useMidenStore.getState().isLoadingNotes).toBe(false);
  });
});

describe("useNotes", () => {
  describe.each(["reset", "replace", "reset and replace"] as const)(
    "%s during a read",
    (change) => {
      it("discards stale notes without clearing the current read's loading flag", async () => {
        const staleNotes = [createMockInputNoteRecord("0xstale")];
        const staleConsumable = [createMockConsumableNoteRecord("0xstale")];
        const retainedNotes = [createMockInputNoteRecord("0xretained")];
        const retainedConsumable = [
          createMockConsumableNoteRecord("0xretained"),
        ];
        const currentNotes = [createMockInputNoteRecord("0xcurrent")];
        const currentConsumable = [createMockConsumableNoteRecord("0xcurrent")];
        let resolvePrevious!: (notes: typeof staleNotes) => void;
        let resolveCurrent!: (notes: typeof currentNotes) => void;
        const previousRead = new Promise<typeof staleNotes>((resolve) => {
          resolvePrevious = resolve;
        });
        const currentRead = new Promise<typeof currentNotes>((resolve) => {
          resolveCurrent = resolve;
        });
        const previousClient = createMockWebClient({
          getInputNotes: vi
            .fn()
            .mockReturnValueOnce(previousRead)
            .mockReturnValue(currentRead),
          getConsumableNotes: vi.fn().mockResolvedValue(staleConsumable),
        });
        const currentClient =
          change === "reset"
            ? previousClient
            : createMockWebClient({
                getInputNotes: vi.fn().mockReturnValue(currentRead),
                getConsumableNotes: vi
                  .fn()
                  .mockResolvedValue(currentConsumable),
              });
        useMidenStore.getState().setClient(previousClient as any);
        mockUseMiden.mockReturnValue({ client: previousClient, isReady: true });
        const { result, rerender } = renderHook(() => useNotes());
        expect(previousClient.getInputNotes).toHaveBeenCalledTimes(1);

        act(() => {
          if (change !== "replace") {
            useMidenStore.getState().resetInMemoryState();
          }
          useMidenStore.getState().setClient(currentClient as any);
          useMidenStore.getState().setNotes(retainedNotes as any, "all");
          useMidenStore
            .getState()
            .setConsumableNotes(retainedConsumable as any, "default");
          useMidenStore.getState().setSyncState({ lastSyncTime: 1 });
          mockUseMiden.mockReturnValue({
            client: currentClient,
            isReady: true,
          });
          rerender();
        });
        expect(currentClient.getInputNotes).toHaveBeenCalledTimes(
          change === "reset" ? 2 : 1
        );
        expect(result.current.isLoading).toBe(true);
        const retainedState = useMidenStore.getState();

        await act(async () => {
          resolvePrevious(staleNotes);
          await previousRead;
        });

        expect(useMidenStore.getState().notesByFilter.get("all")).toBe(
          retainedNotes
        );
        expect(
          useMidenStore.getState().consumableNotesByAccount.get("default")
        ).toBe(retainedConsumable);
        expect(useMidenStore.getState().isLoadingNotes).toBe(true);
        expect(useMidenStore.getState()).toBe(retainedState);
        expect(result.current.error).toBeNull();

        currentClient.getConsumableNotes.mockResolvedValue(currentConsumable);
        await act(async () => {
          resolveCurrent(currentNotes);
          await currentRead;
        });

        expect(useMidenStore.getState().notesByFilter.get("all")).toBe(
          currentNotes
        );
        expect(
          useMidenStore.getState().consumableNotesByAccount.get("default")
        ).toEqual(currentConsumable);
        expect(result.current.isLoading).toBe(false);
        expect(result.current.error).toBeNull();
      });

      it("discards a stale error and still publishes a current read", async () => {
        const retainedNotes = [createMockInputNoteRecord("0xretained")];
        const currentNotes = [createMockInputNoteRecord("0xcurrent")];
        let rejectPrevious!: (error: Error) => void;
        let resolveCurrent!: (notes: typeof currentNotes) => void;
        const previousRead = new Promise<typeof currentNotes>((_, reject) => {
          rejectPrevious = reject;
        });
        const currentRead = new Promise<typeof currentNotes>((resolve) => {
          resolveCurrent = resolve;
        });
        const previousClient = createMockWebClient({
          getInputNotes: vi
            .fn()
            .mockReturnValueOnce(previousRead)
            .mockReturnValue(currentRead),
        });
        const currentClient =
          change === "reset"
            ? previousClient
            : createMockWebClient({
                getInputNotes: vi.fn().mockReturnValue(currentRead),
              });
        useMidenStore.getState().setClient(previousClient as any);
        mockUseMiden.mockReturnValue({ client: previousClient, isReady: true });
        const { result, rerender } = renderHook(() => useNotes());
        expect(previousClient.getInputNotes).toHaveBeenCalledTimes(1);

        act(() => {
          if (change !== "replace") {
            useMidenStore.getState().resetInMemoryState();
          }
          useMidenStore.getState().setClient(currentClient as any);
          useMidenStore.getState().setNotes(retainedNotes as any, "all");
          useMidenStore.getState().setConsumableNotes([], "default");
          useMidenStore.getState().setSyncState({ lastSyncTime: 1 });
          mockUseMiden.mockReturnValue({
            client: currentClient,
            isReady: true,
          });
          rerender();
        });
        expect(currentClient.getInputNotes).toHaveBeenCalledTimes(
          change === "reset" ? 2 : 1
        );
        expect(result.current.isLoading).toBe(true);
        const retainedState = useMidenStore.getState();

        await act(async () => {
          rejectPrevious(new Error("Stale note read failed"));
          await previousRead.catch(() => {});
        });

        expect(result.current.error).toBeNull();
        expect(useMidenStore.getState().isLoadingNotes).toBe(true);
        expect(useMidenStore.getState()).toBe(retainedState);

        await act(async () => {
          resolveCurrent(currentNotes);
          await currentRead;
        });

        expect(useMidenStore.getState().notesByFilter.get("all")).toBe(
          currentNotes
        );
        expect(result.current.isLoading).toBe(false);
        expect(result.current.error).toBeNull();
      });
    }
  );

  describe("sender filter", () => {
    const withSender = (id: string, senderHex: string) => {
      const record = createMockInputNoteRecord(id);
      record.metadata = vi.fn(() => ({
        sender: () => ({ toString: () => senderHex }),
      }));
      return record;
    };

    it("keeps matching a sender given before the provider has a client", async () => {
      const fromBech32 = vi.mocked(Address.fromBech32);
      const original = fromBech32.getMockImplementation();
      fromBech32.mockImplementation(
        (bech32: string) =>
          ({
            accountId: () => ({
              toString: () => `0x${bech32.slice(5)}`,
              free: vi.fn(),
            }),
            toString: () => bech32,
          }) as never
      );
      try {
        mockUseMiden.mockReturnValue({ client: null, isReady: false });
        const { result, rerender } = renderHook(() =>
          useNotes({ sender: "0xaaa" })
        );

        const mockClient = createMockWebClient({
          getInputNotes: vi
            .fn()
            .mockResolvedValue([
              withSender("0xnote1", "0xaaa"),
              withSender("0xnote2", "0xbbb"),
            ]),
          getConsumableNotes: vi.fn().mockResolvedValue([]),
        });
        act(() => {
          useMidenStore.getState().setClient(mockClient as any);
        });
        mockUseMiden.mockReturnValue({ client: mockClient, isReady: true });
        rerender();

        await waitFor(() => {
          expect(result.current.notes.length).toBe(2);
        });
        expect(result.current.noteSummaries.map((s) => s.id)).toEqual([
          "0xnote1",
        ]);
        expect(result.current.noteSummaries[0].sender).toBe("mdev1aaa");
      } finally {
        fromBech32.mockImplementation(original!);
      }
    });
  });

  it("ignores a saved refetch without clearing the previous error or changing loading", async () => {
    const error = new Error("previous fetch failed");
    const clientA = createMockWebClient({
      getInputNotes: vi.fn().mockRejectedValue(error),
    });
    mockUseMiden.mockReturnValue({ client: clientA, isReady: true });
    useMidenStore.getState().setClient(clientA as never);
    const { result } = renderHook(() => useNotes());
    await waitFor(() => {
      expect(result.current.error).toBe(error);
    });
    const refetchA = result.current.refetch;
    clientA.getInputNotes.mockClear();
    act(() => {
      useMidenStore.getState().resetInMemoryState();
      useMidenStore.getState().setClient(createMockWebClient() as never);
      useMidenStore.getState().setNotes([], "all");
      useMidenStore.getState().setConsumableNotes([], "default");
    });

    let fetching!: Promise<void>;
    act(() => {
      fetching = refetchA();
    });
    expect(result.current.isLoading).toBe(false);
    expect(result.current.error).toBe(error);
    await act(async () => {
      await fetching;
    });
    expect(clientA.getInputNotes).not.toHaveBeenCalled();
    expect(clientA.getConsumableNotes).not.toHaveBeenCalled();
  });

  it.each([undefined, "0xaccount123"])(
    "does not read consumable notes for %s after the input-note client's replacement",
    async (accountId) => {
      let finish!: (notes: unknown[]) => void;
      const pending = new Promise<unknown[]>((resolve) => {
        finish = resolve;
      });
      const clientA = createMockWebClient({
        getInputNotes: vi.fn().mockReturnValue(pending),
      });
      mockUseMiden.mockReturnValue({ client: clientA, isReady: true });
      useMidenStore.getState().setClient(clientA as never);
      const { result } = renderHook(() => useNotes({ accountId }));
      expect(clientA.getInputNotes).toHaveBeenCalledTimes(1);
      act(() => {
        useMidenStore.getState().setClient(createMockWebClient() as never);
      });
      await act(async () => {
        finish([]);
        await pending;
      });
      expect(clientA.getConsumableNotes).not.toHaveBeenCalled();
      expect(useMidenStore.getState().notesByFilter.has("all")).toBe(false);
      expect(result.current.error).toBeNull();
      expect(result.current.isLoading).toBe(false);
    }
  );

  describe("initial state", () => {
    it("should return empty arrays when client is not ready", () => {
      mockUseMiden.mockReturnValue({
        client: null,
        isReady: false,
      });

      const { result } = renderHook(() => useNotes());

      expect(result.current.notes).toEqual([]);
      expect(result.current.consumableNotes).toEqual([]);
      expect(result.current.isLoading).toBe(false);
      expect(result.current.error).toBeNull();
    });
  });

  describe("fetching notes", () => {
    it("should fetch notes on mount when client is ready", async () => {
      const mockNotes = [
        createMockInputNoteRecord("0xnote1"),
        createMockInputNoteRecord("0xnote2"),
      ];
      const mockConsumable = [createMockConsumableNoteRecord("0xnote1")];

      const mockClient = createMockWebClient({
        getInputNotes: vi.fn().mockResolvedValue(mockNotes),
        getConsumableNotes: vi.fn().mockResolvedValue(mockConsumable),
      });

      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
      });

      act(() => {
        useMidenStore.getState().setClient(mockClient as any);
      });

      const { result } = renderHook(() => useNotes());

      await waitFor(() => {
        expect(result.current.notes.length).toBeGreaterThan(0);
      });

      expect(mockClient.getInputNotes).toHaveBeenCalled();
      expect(mockClient.getConsumableNotes).toHaveBeenCalled();
    });

    it("excludes block-locked notes from consumableNotes", async () => {
      // The screener returns notes that unlock at a later block; they are not
      // consumable now, so the hook must not report them as such.
      const mockConsumable = [
        createMockConsumableNoteRecord("0xready", "0xaccount123"),
        createMockConsumableNoteRecord("0xlocked", "0xaccount123", false),
      ];

      const mockClient = createMockWebClient({
        getInputNotes: vi.fn().mockResolvedValue([]),
        getConsumableNotes: vi.fn().mockResolvedValue(mockConsumable),
      });

      mockUseMiden.mockReturnValue({ client: mockClient, isReady: true });
      act(() => {
        useMidenStore.getState().setClient(mockClient as any);
      });

      const { result } = renderHook(() =>
        useNotes({ accountId: "0xaccount123" })
      );

      await waitFor(() => {
        expect(result.current.consumableNotes.length).toBe(1);
      });
      const ids = result.current.consumableNotes.map((n) =>
        n.inputNoteRecord().id()?.toString()
      );
      expect(ids).toEqual(["0xready"]);
    });

    it("keeps only P2ID and P2IDE payments in consumableNotes", async () => {
      // The screener lists another trader's public PSWAP order for any account
      // holding the asset it requests; consuming it would fill the order from
      // this account's vault, so it is not offered as a note to claim.
      const mockConsumable = [
        createMockConsumableNoteRecord("0xp2id", "0xaccount123"),
        createMockConsumableNoteRecord(
          "0xp2ide",
          "0xaccount123",
          true,
          MOCK_P2IDE_SCRIPT_ROOT
        ),
        createMockConsumableNoteRecord(
          "0xorder",
          "0xaccount123",
          true,
          MOCK_PSWAP_SCRIPT_ROOT
        ),
      ];
      const mockClient = createMockWebClient({
        getInputNotes: vi.fn().mockResolvedValue([]),
        getConsumableNotes: vi.fn().mockResolvedValue(mockConsumable),
      });

      mockUseMiden.mockReturnValue({ client: mockClient, isReady: true });
      act(() => {
        useMidenStore.getState().setClient(mockClient as any);
      });

      const { result } = renderHook(() =>
        useNotes({ accountId: "0xaccount123" })
      );

      await waitFor(() => {
        expect(result.current.consumableNotes.length).toBe(2);
      });
      const ids = result.current.consumableNotes.map((n) =>
        n.inputNoteRecord().id()?.toString()
      );
      expect(ids).toEqual(["0xp2id", "0xp2ide"]);
      expect(
        result.current.consumableNoteSummaries.map((summary) => summary.id)
      ).toEqual(["0xp2id", "0xp2ide"]);
    });

    it("keeps only payments when listing for every account", async () => {
      const mockClient = createMockWebClient({
        getInputNotes: vi.fn().mockResolvedValue([]),
        getConsumableNotes: vi
          .fn()
          .mockResolvedValue([
            createMockConsumableNoteRecord("0xp2id"),
            createMockConsumableNoteRecord(
              "0xorder",
              undefined,
              true,
              MOCK_PSWAP_SCRIPT_ROOT
            ),
          ]),
      });

      mockUseMiden.mockReturnValue({ client: mockClient, isReady: true });
      act(() => {
        useMidenStore.getState().setClient(mockClient as any);
      });

      const { result } = renderHook(() => useNotes());

      await waitFor(() => {
        expect(result.current.consumableNotes.length).toBe(1);
      });
      expect(
        result.current.consumableNotes[0].inputNoteRecord().id()?.toString()
      ).toBe("0xp2id");
    });

    it("should refetch notes after sync updates", async () => {
      const mockNotes = [createMockInputNoteRecord("0xnote1")];
      const mockConsumable = [createMockConsumableNoteRecord("0xnote1")];

      const mockClient = createMockWebClient({
        getInputNotes: vi.fn().mockResolvedValue(mockNotes),
        getConsumableNotes: vi.fn().mockResolvedValue(mockConsumable),
      });

      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
      });

      act(() => {
        useMidenStore.getState().setClient(mockClient as any);
      });

      const { result } = renderHook(() => useNotes());

      await waitFor(() => {
        expect(result.current.notes.length).toBeGreaterThan(0);
      });

      expect(mockClient.getInputNotes).toHaveBeenCalledTimes(1);

      act(() => {
        useMidenStore.getState().setSyncState({ lastSyncTime: Date.now() });
      });

      await waitFor(() => {
        expect(mockClient.getInputNotes).toHaveBeenCalledTimes(2);
      });
    });

    it("should use cached notes on subsequent renders", async () => {
      const mockNotes = [createMockInputNoteRecord("0xnote1")];

      const mockClient = createMockWebClient({
        getInputNotes: vi.fn().mockResolvedValue(mockNotes),
        getConsumableNotes: vi.fn().mockResolvedValue([]),
      });

      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
      });

      act(() => {
        useMidenStore.getState().setClient(mockClient as any);
        useMidenStore.getState().setNotes(mockNotes as any, "all");
        useMidenStore.getState().setConsumableNotes([], "default");
      });

      const { result, rerender } = renderHook(() => useNotes());

      // Should already have notes from store
      expect(result.current.notes.length).toBe(1);

      // Rerender
      rerender();

      // Should not fetch again because notes already exist
      expect(mockClient.getInputNotes).not.toHaveBeenCalled();
    });
  });

  describe("store resets and new buckets", () => {
    it("records empty results as fetched and fetches again after a reset", async () => {
      const mockClient = createMockWebClient({
        getInputNotes: vi.fn().mockResolvedValue([]),
        getConsumableNotes: vi.fn().mockResolvedValue([]),
      });
      mockUseMiden.mockReturnValue({ client: mockClient, isReady: true });
      act(() => {
        useMidenStore.getState().setClient(mockClient as any);
      });

      renderHook(() => useNotes());
      await waitFor(() => {
        const state = useMidenStore.getState();
        expect(state.notesByFilter.has("all")).toBe(true);
        expect(state.consumableNotesByAccount.has("default")).toBe(true);
      });
      expect(mockClient.getInputNotes).toHaveBeenCalledTimes(1);

      act(() => {
        useMidenStore.getState().resetInMemoryState();
      });

      await waitFor(() => {
        expect(mockClient.getInputNotes).toHaveBeenCalledTimes(2);
      });
    });

    it("fetches again when the store is reset under a mounted hook", async () => {
      const mockClient = createMockWebClient({
        getInputNotes: vi
          .fn()
          .mockResolvedValue([createMockInputNoteRecord("0xnote1")]),
        getConsumableNotes: vi.fn().mockResolvedValue([]),
      });
      mockUseMiden.mockReturnValue({ client: mockClient, isReady: true });
      act(() => {
        useMidenStore.getState().setClient(mockClient as any);
      });

      const { result } = renderHook(() => useNotes());
      await waitFor(() => {
        expect(result.current.notes.length).toBe(1);
      });
      expect(mockClient.getInputNotes).toHaveBeenCalledTimes(1);

      act(() => {
        useMidenStore.getState().resetInMemoryState();
      });

      await waitFor(() => {
        expect(mockClient.getInputNotes).toHaveBeenCalledTimes(2);
      });
    });

    it("fetches an account's consumable notes when another hook filled the status bucket", async () => {
      const mockClient = createMockWebClient({
        getInputNotes: vi
          .fn()
          .mockResolvedValue([createMockInputNoteRecord("0xnote1")]),
        getConsumableNotes: vi.fn().mockResolvedValue([]),
      });
      mockUseMiden.mockReturnValue({ client: mockClient, isReady: true });
      act(() => {
        useMidenStore.getState().setClient(mockClient as any);
      });

      const first = renderHook(() => useNotes());
      await waitFor(() => {
        expect(first.result.current.notes.length).toBe(1);
      });
      expect(useMidenStore.getState().notesByFilter.get("all")?.length).toBe(1);
      expect(mockClient.getConsumableNotes).toHaveBeenCalledTimes(1);

      renderHook(() => useNotes({ accountId: "0xaccount123" }));

      await waitFor(() => {
        expect(mockClient.getConsumableNotes).toHaveBeenCalledTimes(2);
      });
      expect(mockClient.getConsumableNotes.mock.calls[1][0]).toBeDefined();
    });
  });

  describe("fetches that outlive a store reset", () => {
    const deferred = <T,>() => {
      let resolve!: (value: T) => void;
      let reject!: (reason: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    };

    it("keeps isLoading on while the post-reset fetch runs", async () => {
      const pendingA = deferred<unknown[]>();
      const pendingB = deferred<unknown[]>();
      const clientA = createMockWebClient({
        getInputNotes: vi.fn().mockReturnValue(pendingA.promise),
        getConsumableNotes: vi.fn().mockResolvedValue([]),
      });
      const clientB = createMockWebClient({
        getInputNotes: vi.fn().mockReturnValue(pendingB.promise),
        getConsumableNotes: vi.fn().mockResolvedValue([]),
      });
      mockUseMiden.mockReturnValue({ client: clientA, isReady: true });
      act(() => {
        useMidenStore.getState().setClient(clientA as never);
      });

      const { result, rerender } = renderHook(() => useNotes());
      await waitFor(() => {
        expect(clientA.getInputNotes).toHaveBeenCalledTimes(1);
      });

      act(() => {
        useMidenStore.getState().resetInMemoryState();
      });
      mockUseMiden.mockReturnValue({ client: clientB, isReady: true });
      act(() => {
        useMidenStore.getState().setClient(clientB as never);
      });
      rerender();
      await waitFor(() => {
        expect(clientB.getInputNotes).toHaveBeenCalledTimes(1);
      });

      await act(async () => {
        pendingA.resolve([createMockInputNoteRecord("0xnoteA")]);
        await pendingA.promise;
      });
      expect(result.current.isLoading).toBe(true);

      await act(async () => {
        pendingB.resolve([createMockInputNoteRecord("0xnoteB")]);
        await pendingB.promise;
      });
      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });
    });

    it("drops a fetch result that lands after the store was reset", async () => {
      const pendingA = deferred<unknown[]>();
      const clientA = createMockWebClient({
        getInputNotes: vi.fn().mockReturnValue(pendingA.promise),
        getConsumableNotes: vi.fn().mockResolvedValue([]),
      });
      const clientB = createMockWebClient({
        getInputNotes: vi
          .fn()
          .mockResolvedValue([createMockInputNoteRecord("0xnoteB")]),
        getConsumableNotes: vi.fn().mockResolvedValue([]),
      });
      mockUseMiden.mockReturnValue({ client: clientA, isReady: true });
      act(() => {
        useMidenStore.getState().setClient(clientA as never);
      });

      const { result, rerender } = renderHook(() => useNotes());
      await waitFor(() => {
        expect(clientA.getInputNotes).toHaveBeenCalledTimes(1);
      });

      act(() => {
        useMidenStore.getState().resetInMemoryState();
      });
      mockUseMiden.mockReturnValue({ client: clientB, isReady: true });
      act(() => {
        useMidenStore.getState().setClient(clientB as never);
      });
      rerender();
      await waitFor(() => {
        expect(clientB.getInputNotes).toHaveBeenCalledTimes(1);
      });

      await act(async () => {
        pendingA.resolve([createMockInputNoteRecord("0xnoteA")]);
        await pendingA.promise;
      });

      await waitFor(() => {
        expect(result.current.notes.map((n) => n.id()?.toString())).toEqual([
          "0xnoteB",
        ]);
      });
    });

    it("drops a fetch error that lands after the store was reset", async () => {
      const pendingA = deferred<unknown[]>();
      const clientA = createMockWebClient({
        getInputNotes: vi.fn().mockReturnValue(pendingA.promise),
        getConsumableNotes: vi.fn().mockResolvedValue([]),
      });
      const clientB = createMockWebClient({
        getInputNotes: vi
          .fn()
          .mockResolvedValue([createMockInputNoteRecord("0xnoteB")]),
        getConsumableNotes: vi.fn().mockResolvedValue([]),
      });
      mockUseMiden.mockReturnValue({ client: clientA, isReady: true });
      act(() => {
        useMidenStore.getState().setClient(clientA as never);
      });

      const { result, rerender } = renderHook(() => useNotes());
      await waitFor(() => {
        expect(clientA.getInputNotes).toHaveBeenCalledTimes(1);
      });

      act(() => {
        useMidenStore.getState().resetInMemoryState();
      });
      mockUseMiden.mockReturnValue({ client: clientB, isReady: true });
      act(() => {
        useMidenStore.getState().setClient(clientB as never);
      });
      rerender();
      await waitFor(() => {
        expect(result.current.notes.length).toBe(1);
      });

      await act(async () => {
        pendingA.reject(new Error("old identity"));
        await pendingA.promise.catch(() => {});
      });

      expect(result.current.error).toBeNull();
      expect(result.current.notes.length).toBe(1);
    });
  });

  describe("account given as an object", () => {
    it("keys the consumable bucket by the account id string", async () => {
      const mockClient = createMockWebClient({
        getInputNotes: vi.fn().mockResolvedValue([]),
        getConsumableNotes: vi.fn().mockResolvedValue([]),
      });
      mockUseMiden.mockReturnValue({ client: mockClient, isReady: true });
      act(() => {
        useMidenStore.getState().setClient(mockClient as never);
      });
      const header = createMockAccountHeader("0xacct");

      renderHook(() => useNotes({ accountId: header as any }));

      await waitFor(() => {
        expect(
          useMidenStore.getState().consumableNotesByAccount.has("0xacct")
        ).toBe(true);
      });
    });

    it("does not refetch when each render passes a new object for the same account", async () => {
      // A macrotask per fetch keeps a refetch loop from starving the test's timers.
      const mockClient = createMockWebClient({
        getInputNotes: vi.fn().mockResolvedValue([]),
        getConsumableNotes: vi.fn(
          () => new Promise((resolve) => setTimeout(() => resolve([]), 0))
        ),
      });
      mockUseMiden.mockReturnValue({ client: mockClient, isReady: true });
      act(() => {
        useMidenStore.getState().setClient(mockClient as never);
      });

      renderHook(() =>
        useNotes({ accountId: createMockAccountHeader("0xacct") as any })
      );
      await waitFor(() => {
        expect(mockClient.getConsumableNotes).toHaveBeenCalledTimes(1);
      });

      act(() => {
        useMidenStore.getState().setSyncState({ lastSyncTime: Date.now() });
      });
      await waitFor(() => {
        expect(mockClient.getConsumableNotes).toHaveBeenCalledTimes(2);
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });

      expect(mockClient.getConsumableNotes).toHaveBeenCalledTimes(2);
    });
  });

  describe("filtering", () => {
    it("replaces a consumed list when a refetch only reverses order", async () => {
      const first = createMockInputNoteRecord("0xA", true);
      const second = createMockInputNoteRecord("0xB", true);
      const mockClient = createMockWebClient({
        getInputNotes: vi
          .fn()
          .mockResolvedValueOnce([first, second])
          .mockResolvedValue([second, first]),
        getConsumableNotes: vi.fn().mockResolvedValue([]),
      });
      mockUseMiden.mockReturnValue({ client: mockClient, isReady: true });
      useMidenStore.getState().setClient(mockClient as never);

      const now = vi.spyOn(Date, "now").mockReturnValue(1000);
      try {
        const { result } = renderHook(() => useNotes({ status: "consumed" }));
        await waitFor(() => {
          expect(result.current.notes).toEqual([first, second]);
        });

        now.mockReturnValue(2000);
        await act(async () => {
          await result.current.refetch();
        });

        expect(
          result.current.notes.map((note) => note.id()?.toString())
        ).toEqual(["0xB", "0xA"]);
        expect(useMidenStore.getState().noteFirstSeen.get("0xA")).toBe(1000);
        expect(useMidenStore.getState().noteFirstSeen.get("0xB")).toBe(1000);

        const orderedNotes = result.current.notes;
        mockClient.getInputNotes.mockResolvedValueOnce([
          createMockInputNoteRecord("0xB", true),
          createMockInputNoteRecord("0xA", true),
        ]);
        await act(async () => {
          await result.current.refetch();
        });
        expect(result.current.notes).toBe(orderedNotes);
      } finally {
        now.mockRestore();
      }
    });

    it("should apply status filter", async () => {
      const mockClient = createMockWebClient({
        getInputNotes: vi.fn().mockResolvedValue([]),
        getConsumableNotes: vi.fn().mockResolvedValue([]),
      });

      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
      });

      act(() => {
        useMidenStore.getState().setClient(mockClient as any);
      });

      // Test each filter status
      const statuses = [
        "all",
        "consumed",
        "committed",
        "expected",
        "processing",
      ] as const;

      for (const status of statuses) {
        const { result } = renderHook(() => useNotes({ status }));

        await act(async () => {
          await result.current.refetch();
        });

        // Verify NoteFilter was created (via the mock)
        expect(mockClient.getInputNotes).toHaveBeenCalled();
      }
    });

    it("should filter consumable notes by account ID", async () => {
      const accountId = "0xaccount123";
      const mockClient = createMockWebClient({
        getInputNotes: vi.fn().mockResolvedValue([]),
        getConsumableNotes: vi.fn().mockResolvedValue([]),
      });

      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
      });

      act(() => {
        useMidenStore.getState().setClient(mockClient as any);
      });

      const { result } = renderHook(() => useNotes({ accountId }));

      await act(async () => {
        await result.current.refetch();
      });

      // Should call getConsumableNotes with account ID
      expect(mockClient.getConsumableNotes).toHaveBeenCalled();
    });

    it("should fetch all consumable notes when no account filter", async () => {
      const mockClient = createMockWebClient({
        getInputNotes: vi.fn().mockResolvedValue([]),
        getConsumableNotes: vi.fn().mockResolvedValue([]),
      });

      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
      });

      act(() => {
        useMidenStore.getState().setClient(mockClient as any);
      });

      const { result } = renderHook(() => useNotes());

      await act(async () => {
        await result.current.refetch();
      });

      expect(mockClient.getConsumableNotes).toHaveBeenCalled();
    });
  });

  describe("refetch", () => {
    it("ignores an older same-client rejection after the latest read succeeds", async () => {
      const retainedNotes = [createMockInputNoteRecord("0xretained")];
      const currentNotes = [createMockInputNoteRecord("0xcurrent")];
      const currentConsumable = [createMockConsumableNoteRecord("0xcurrent")];
      let rejectPrevious!: (error: Error) => void;
      let resolveCurrent!: (notes: typeof currentNotes) => void;
      const previousRead = new Promise<typeof currentNotes>((_, reject) => {
        rejectPrevious = reject;
      });
      const currentRead = new Promise<typeof currentNotes>((resolve) => {
        resolveCurrent = resolve;
      });
      const mockClient = createMockWebClient({
        getInputNotes: vi
          .fn()
          .mockReturnValueOnce(previousRead)
          .mockReturnValueOnce(currentRead),
        getConsumableNotes: vi.fn().mockResolvedValue(currentConsumable),
      });
      useMidenStore.getState().setClient(mockClient as any);
      useMidenStore.getState().setNotes(retainedNotes as any, "all");
      useMidenStore.getState().setConsumableNotes([], "default");
      mockUseMiden.mockReturnValue({ client: mockClient, isReady: true });
      const { result } = renderHook(() => useNotes());
      expect(mockClient.getInputNotes).not.toHaveBeenCalled();

      let previousRefetch!: Promise<void>;
      let currentRefetch!: Promise<void>;
      act(() => {
        previousRefetch = result.current.refetch();
        currentRefetch = result.current.refetch();
      });
      expect(mockClient.getInputNotes).toHaveBeenCalledTimes(2);
      expect(result.current.isLoading).toBe(true);

      await act(async () => {
        resolveCurrent(currentNotes);
        await currentRefetch;
      });

      expect(result.current.notes).toBe(currentNotes);
      expect(result.current.error).toBeNull();
      expect(result.current.isLoading).toBe(false);
      expect(useMidenStore.getState().notesByFilter.get("all")).toBe(
        currentNotes
      );
      expect(
        useMidenStore.getState().consumableNotesByAccount.get("default")
      ).toEqual(currentConsumable);

      await act(async () => {
        rejectPrevious(new Error("Older note read failed"));
        await previousRefetch;
      });

      expect(result.current.error).toBeNull();
      expect(result.current.notes).toBe(currentNotes);
      expect(useMidenStore.getState().notesByFilter.get("all")).toBe(
        currentNotes
      );
      expect(
        useMidenStore.getState().consumableNotesByAccount.get("default")
      ).toEqual(currentConsumable);
    });

    it("should refetch notes when called", async () => {
      const initialNotes = [createMockInputNoteRecord("0xnote1")];
      const updatedNotes = [
        createMockInputNoteRecord("0xnote1"),
        createMockInputNoteRecord("0xnote2"),
      ];

      const mockClient = createMockWebClient({
        getInputNotes: vi
          .fn()
          .mockResolvedValueOnce(initialNotes)
          .mockResolvedValueOnce(updatedNotes),
        getConsumableNotes: vi.fn().mockResolvedValue([]),
      });

      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
      });

      act(() => {
        useMidenStore.getState().setClient(mockClient as any);
      });

      const { result } = renderHook(() => useNotes());

      // Wait for auto-fetch on mount (since isReady is true and notes are empty)
      await waitFor(() => {
        expect(result.current.notes.length).toBe(1);
      });

      // Refetch to get updated notes
      await act(async () => {
        await result.current.refetch();
      });

      await waitFor(() => {
        expect(result.current.notes.length).toBe(2);
      });

      // Should have been called twice (auto-fetch + manual refetch)
      expect(mockClient.getInputNotes).toHaveBeenCalledTimes(2);
    });

    it("should not refetch when client is not ready", async () => {
      const mockClient = createMockWebClient();

      mockUseMiden.mockReturnValue({
        client: null,
        isReady: false,
      });

      const { result } = renderHook(() => useNotes());

      await act(async () => {
        await result.current.refetch();
      });

      expect(mockClient.getInputNotes).not.toHaveBeenCalled();
    });
  });

  describe("loading state", () => {
    it("should track loading state during fetch", async () => {
      let resolveInputNotes: (value: any[]) => void;
      let resolveConsumable: (value: any[]) => void;

      const inputNotesPromise = new Promise<any[]>((resolve) => {
        resolveInputNotes = resolve;
      });
      const consumablePromise = new Promise<any[]>((resolve) => {
        resolveConsumable = resolve;
      });

      const mockClient = createMockWebClient({
        getInputNotes: vi.fn().mockReturnValue(inputNotesPromise),
        getConsumableNotes: vi.fn().mockReturnValue(consumablePromise),
      });

      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
      });

      act(() => {
        useMidenStore.getState().setClient(mockClient as any);
      });

      const { result } = renderHook(() => useNotes());

      // Trigger fetch
      act(() => {
        result.current.refetch();
      });

      await waitFor(() => {
        expect(result.current.isLoading).toBe(true);
      });

      // Resolve promises
      await act(async () => {
        resolveInputNotes!([]);
        resolveConsumable!([]);
      });

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });
    });
  });

  describe("error handling", () => {
    it("should capture errors during fetch", async () => {
      const fetchError = new Error("Failed to fetch notes");

      const mockClient = createMockWebClient({
        getInputNotes: vi.fn().mockRejectedValue(fetchError),
        getConsumableNotes: vi.fn().mockResolvedValue([]),
      });

      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
      });

      act(() => {
        useMidenStore.getState().setClient(mockClient as any);
      });

      const { result } = renderHook(() => useNotes());

      await act(async () => {
        await result.current.refetch();
      });

      expect(result.current.error).not.toBeNull();
      expect(result.current.error?.message).toBe("Failed to fetch notes");
      expect(result.current.isLoading).toBe(false);
    });

    it("should handle consumable notes fetch error", async () => {
      const mockClient = createMockWebClient({
        getInputNotes: vi.fn().mockResolvedValue([]),
        getConsumableNotes: vi
          .fn()
          .mockRejectedValue(new Error("Consumable error")),
      });

      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
      });

      act(() => {
        useMidenStore.getState().setClient(mockClient as any);
      });

      const { result } = renderHook(() => useNotes());

      await act(async () => {
        await result.current.refetch();
      });

      expect(result.current.error).not.toBeNull();
    });
  });

  describe("note states", () => {
    it("should return notes with different states", async () => {
      const committedNote = createMockInputNoteRecord("0xnote1", false);
      const consumedNote = createMockInputNoteRecord("0xnote2", true);

      const mockClient = createMockWebClient({
        getInputNotes: vi.fn().mockResolvedValue([committedNote, consumedNote]),
        getConsumableNotes: vi.fn().mockResolvedValue([]),
      });

      mockUseMiden.mockReturnValue({
        client: mockClient,
        isReady: true,
      });

      act(() => {
        useMidenStore.getState().setClient(mockClient as any);
      });

      const { result } = renderHook(() => useNotes());

      await act(async () => {
        await result.current.refetch();
      });

      expect(result.current.notes.length).toBe(2);
    });
  });
});
