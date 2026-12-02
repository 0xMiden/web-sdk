import { describe, it, expect, beforeEach, vi } from "vitest";
import { renderHook, act } from "@testing-library/react";
import {
  useMidenStore,
  useSignerConnected,
  useIsInitializing,
} from "../../store/MidenStore";
import {
  createMockWebClient,
  createMockAccountHeader,
  createMockInputNoteRecord,
  createMockConsumableNoteRecord,
  createMockAccount,
} from "../mocks/miden-sdk";

beforeEach(() => {
  useMidenStore.getState().reset();
});

describe("in-progress tokens", () => {
  const flags = [
    ["beginLoadingAccounts", "endLoadingAccounts", "isLoadingAccounts"],
    ["beginLoadingNotes", "endLoadingNotes", "isLoadingNotes"],
    ["beginSync", "endSync", "sync"],
    ["beginInitializing", "endInitializing", "isInitializing"],
  ] as const;

  it.each(flags)("%s only ends the latest flow", (begin, end, flag) => {
    const store = useMidenStore.getState();
    const old = store[begin]();
    const latest = store[begin]();
    store[end](old);
    const value = () =>
      flag === "sync"
        ? useMidenStore.getState().sync.isSyncing
        : useMidenStore.getState()[flag];
    expect(value()).toBe(true);
    store[end](latest);
    expect(value()).toBe(false);
  });

  it.each(flags)(
    "%s invalidates ownership on full reset",
    (begin, end, flag) => {
      const store = useMidenStore.getState();
      const old = store[begin]();
      store.reset();
      const latest = store[begin]();
      store[end](old);
      const value = () =>
        flag === "sync"
          ? useMidenStore.getState().sync.isSyncing
          : useMidenStore.getState()[flag];
      expect(value()).toBe(true);
      store[end](latest);
      expect(value()).toBe(false);
    }
  );

  it.each(flags)(
    "%s preserves only initialization ownership on cache reset",
    (begin, end, flag) => {
      const store = useMidenStore.getState();
      const old = store[begin]();
      store.resetInMemoryState();
      if (flag === "isInitializing") {
        expect(useMidenStore.getState().isInitializing).toBe(true);
        store[end](old);
        expect(useMidenStore.getState().isInitializing).toBe(false);
      } else {
        const latest = store[begin]();
        store[end](old);
        expect(
          flag === "sync"
            ? useMidenStore.getState().sync.isSyncing
            : useMidenStore.getState()[flag]
        ).toBe(true);
        store[end](latest);
      }
    }
  );
});

describe("MidenStore", () => {
  describe("cacheGeneration", () => {
    it("advances on resetInMemoryState and reset", () => {
      const start = useMidenStore.getState().cacheGeneration;
      useMidenStore.getState().resetInMemoryState();
      expect(useMidenStore.getState().cacheGeneration).toBe(start + 1);
      useMidenStore.getState().reset();
      expect(useMidenStore.getState().cacheGeneration).toBe(start + 2);
    });
  });

  describe("initial state", () => {
    it("should have correct initial state", () => {
      const state = useMidenStore.getState();

      expect(state.client).toBeNull();
      expect(state.isReady).toBe(false);
      expect(state.isInitializing).toBe(false);
      expect(state.initError).toBeNull();
      expect(state.config).toEqual({});

      expect(state.sync.syncHeight).toBe(0);
      expect(state.sync.isSyncing).toBe(false);
      expect(state.sync.lastSyncTime).toBeNull();
      expect(state.sync.error).toBeNull();

      expect(state.accounts).toEqual([]);
      expect(state.accountDetails.size).toBe(0);
      expect(state.notesByFilter.size).toBe(0);
      expect(state.consumableNotesByAccount.size).toBe(0);
      expect(state.cacheGeneration).toEqual(expect.any(Number));

      expect(state.isLoadingAccounts).toBe(false);
      expect(state.isLoadingNotes).toBe(false);
    });
  });

  describe("setClient", () => {
    it("should set client and mark as ready", () => {
      const mockClient = createMockWebClient();

      useMidenStore.getState().setClient(mockClient as any);

      const state = useMidenStore.getState();
      expect(state.client).toBe(mockClient);
      expect(state.isReady).toBe(true);
      expect(state.isInitializing).toBe(false);
      expect(state.initError).toBeNull();
    });

    it.each(["another client", "null"])(
      "releases only the replaced client's in-flight flags when set to %s",
      (replacement) => {
        const previousClient = createMockWebClient();
        const currentClient =
          replacement === "null" ? null : createMockWebClient();
        const store = useMidenStore.getState();
        store.setClient(previousClient as any);
        store.setAccounts([createMockAccountHeader()] as any);
        store.setLoadingAccounts(true);
        store.setLoadingNotes(true);
        store.setSyncPaused(true);
        store.setSyncState({
          isSyncing: true,
          syncHeight: 123,
          lastSyncTime: 456,
          error: new Error("previous sync error"),
        });
        const inFlight = useMidenStore.getState();

        store.setClient(previousClient as any);
        expect(useMidenStore.getState()).toEqual(inFlight);
        expect(useMidenStore.getState().sync).toBe(inFlight.sync);

        store.setClient(currentClient as any);

        const current = useMidenStore.getState();
        expect(current.isLoadingAccounts).toBe(false);
        expect(current.isLoadingNotes).toBe(false);
        expect(current.sync).toEqual({ ...inFlight.sync, isSyncing: false });
        expect(current.sync.error).toBe(inFlight.sync.error);
        expect(current.accounts).toBe(inFlight.accounts);
        expect(current.cacheGeneration).toBe(inFlight.cacheGeneration);
        expect(current.syncPaused).toBe(true);
        expect(current.client).toBe(currentClient);
        expect(current.isReady).toBe(currentClient !== null);
      }
    );
  });

  describe("setInitializing", () => {
    it("should set initializing state", () => {
      useMidenStore.getState().setInitializing(true);
      expect(useMidenStore.getState().isInitializing).toBe(true);

      useMidenStore.getState().setInitializing(false);
      expect(useMidenStore.getState().isInitializing).toBe(false);
    });
  });

  describe("setInitError", () => {
    it("should set error and mark as not initializing/ready", () => {
      const error = new Error("Init failed");

      useMidenStore.getState().setInitError(error);

      const state = useMidenStore.getState();
      expect(state.initError).toBe(error);
      expect(state.isInitializing).toBe(false);
      expect(state.isReady).toBe(false);
    });

    it("should clear error when set to null", () => {
      useMidenStore.getState().setInitError(new Error("Error"));
      useMidenStore.getState().setInitError(null);

      expect(useMidenStore.getState().initError).toBeNull();
    });
  });

  describe("setConfig", () => {
    it("should set config", () => {
      const config = {
        rpcUrl: "https://test.rpc",
        autoSyncInterval: 30000,
      };

      useMidenStore.getState().setConfig(config);

      expect(useMidenStore.getState().config).toEqual(config);
    });
  });

  describe("setSyncState", () => {
    it("should update sync state partially", () => {
      useMidenStore.getState().setSyncState({ syncHeight: 100 });
      expect(useMidenStore.getState().sync.syncHeight).toBe(100);
      expect(useMidenStore.getState().sync.isSyncing).toBe(false);

      useMidenStore.getState().setSyncState({ isSyncing: true });
      expect(useMidenStore.getState().sync.syncHeight).toBe(100);
      expect(useMidenStore.getState().sync.isSyncing).toBe(true);
    });

    it("should update multiple sync properties", () => {
      const syncTime = Date.now();
      useMidenStore.getState().setSyncState({
        syncHeight: 200,
        isSyncing: false,
        lastSyncTime: syncTime,
        error: null,
      });

      const sync = useMidenStore.getState().sync;
      expect(sync.syncHeight).toBe(200);
      expect(sync.isSyncing).toBe(false);
      expect(sync.lastSyncTime).toBe(syncTime);
      expect(sync.error).toBeNull();
    });

    it("should set sync error", () => {
      const syncError = new Error("Sync failed");
      useMidenStore.getState().setSyncState({ error: syncError });

      expect(useMidenStore.getState().sync.error).toBe(syncError);
    });
  });

  describe("setAccounts", () => {
    it("should set accounts", () => {
      const accounts = [
        createMockAccountHeader("0x1"),
        createMockAccountHeader("0x2"),
      ];

      useMidenStore.getState().setAccounts(accounts as any);

      expect(useMidenStore.getState().accounts).toEqual(accounts);
    });

    it("should replace existing accounts", () => {
      const accounts1 = [createMockAccountHeader("0x1")];
      const accounts2 = [
        createMockAccountHeader("0x2"),
        createMockAccountHeader("0x3"),
      ];

      useMidenStore.getState().setAccounts(accounts1 as any);
      expect(useMidenStore.getState().accounts.length).toBe(1);

      useMidenStore.getState().setAccounts(accounts2 as any);
      expect(useMidenStore.getState().accounts.length).toBe(2);
    });
  });

  describe("setAccountDetails", () => {
    it("should add account details to map", () => {
      const account = createMockAccount();

      useMidenStore.getState().setAccountDetails("0x123", account as any);

      const details = useMidenStore.getState().accountDetails;
      expect(details.size).toBe(1);
      expect(details.get("0x123")).toBe(account);
    });

    it("should update existing account details", () => {
      const account1 = createMockAccount();
      const account2 = createMockAccount();

      useMidenStore.getState().setAccountDetails("0x123", account1 as any);
      useMidenStore.getState().setAccountDetails("0x123", account2 as any);

      const details = useMidenStore.getState().accountDetails;
      expect(details.size).toBe(1);
      expect(details.get("0x123")).toBe(account2);
    });

    it("should handle multiple accounts", () => {
      const account1 = createMockAccount();
      const account2 = createMockAccount();

      useMidenStore.getState().setAccountDetails("0x1", account1 as any);
      useMidenStore.getState().setAccountDetails("0x2", account2 as any);

      const details = useMidenStore.getState().accountDetails;
      expect(details.size).toBe(2);
    });
  });

  describe("setNotes", () => {
    it("should set notes", () => {
      const notes = [
        createMockInputNoteRecord("0xnote1"),
        createMockInputNoteRecord("0xnote2"),
      ];

      useMidenStore.getState().setNotes(notes as any, "all");

      expect(useMidenStore.getState().notesByFilter.get("all")!).toEqual(notes);
    });
  });

  describe("setConsumableNotes", () => {
    it("should set consumable notes", () => {
      const notes = [
        createMockConsumableNoteRecord("0xnote1"),
        createMockConsumableNoteRecord("0xnote2"),
      ];

      useMidenStore.getState().setConsumableNotes(notes as any, "default");

      expect(
        useMidenStore.getState().consumableNotesByAccount.get("default")!
      ).toEqual(notes);
    });
  });

  describe("setLoadingAccounts", () => {
    it("should set loading accounts state", () => {
      useMidenStore.getState().setLoadingAccounts(true);
      expect(useMidenStore.getState().isLoadingAccounts).toBe(true);

      useMidenStore.getState().setLoadingAccounts(false);
      expect(useMidenStore.getState().isLoadingAccounts).toBe(false);
    });
  });

  describe("setLoadingNotes", () => {
    it("should set loading notes state", () => {
      useMidenStore.getState().setLoadingNotes(true);
      expect(useMidenStore.getState().isLoadingNotes).toBe(true);

      useMidenStore.getState().setLoadingNotes(false);
      expect(useMidenStore.getState().isLoadingNotes).toBe(false);
    });
  });

  describe("reset", () => {
    it("advances the cache generation for every reset", () => {
      const initialGeneration = useMidenStore.getState().cacheGeneration;

      useMidenStore.getState().resetInMemoryState();
      expect(useMidenStore.getState().cacheGeneration).toBe(
        initialGeneration + 1
      );

      useMidenStore.getState().reset();
      expect(useMidenStore.getState().cacheGeneration).toBe(
        initialGeneration + 2
      );
    });

    it("should reset all state to initial values", () => {
      // Set some state
      useMidenStore.getState().setClient(createMockWebClient() as any);
      useMidenStore.getState().setAccounts([createMockAccountHeader()] as any);
      useMidenStore.getState().setSyncState({ syncHeight: 100 });
      useMidenStore.getState().setLoadingAccounts(true);

      // Reset
      useMidenStore.getState().reset();

      // Verify all reset
      const state = useMidenStore.getState();
      expect(state.client).toBeNull();
      expect(state.isReady).toBe(false);
      expect(state.accounts).toEqual([]);
      expect(state.sync.syncHeight).toBe(0);
      expect(state.isLoadingAccounts).toBe(false);
    });

    it("should clear account details map", () => {
      useMidenStore
        .getState()
        .setAccountDetails("0x1", createMockAccount() as any);
      useMidenStore
        .getState()
        .setAccountDetails("0x2", createMockAccount() as any);

      expect(useMidenStore.getState().accountDetails.size).toBe(2);

      useMidenStore.getState().reset();

      expect(useMidenStore.getState().accountDetails.size).toBe(0);
    });
  });

  describe("selector hooks", () => {
    it("setClient stores the client and flips isReady", () => {
      const mockClient = createMockWebClient();
      expect(useMidenStore.getState().isReady).toBe(false);

      useMidenStore.getState().setClient(mockClient as any);

      expect(useMidenStore.getState().client).toBe(mockClient);
      expect(useMidenStore.getState().isReady).toBe(true);
    });

    it("should provide useSyncStateStore selector", () => {
      useMidenStore.getState().setSyncState({ syncHeight: 50 });

      expect(useMidenStore.getState().sync.syncHeight).toBe(50);
    });
  });

  describe("state persistence", () => {
    it("should maintain state between getState calls", () => {
      useMidenStore.getState().setSyncState({ syncHeight: 100 });
      useMidenStore.getState().setAccounts([createMockAccountHeader()] as any);

      // Multiple getState calls should return same state
      expect(useMidenStore.getState().sync.syncHeight).toBe(100);
      expect(useMidenStore.getState().accounts.length).toBe(1);
    });

    it("should allow sequential updates", () => {
      const store = useMidenStore.getState();

      store.setSyncState({ syncHeight: 1 });
      store.setSyncState({ syncHeight: 2 });
      store.setSyncState({ syncHeight: 3 });

      expect(useMidenStore.getState().sync.syncHeight).toBe(3);
    });
  });

  describe("noteFirstSeen tracking", () => {
    it("should record firstSeen timestamp when setNotes is called", () => {
      const note1 = createMockInputNoteRecord("0xnote1");
      const note2 = createMockInputNoteRecord("0xnote2");

      const before = Date.now();
      useMidenStore.getState().setNotes([note1, note2] as any, "all");
      const after = Date.now();

      const firstSeen = useMidenStore.getState().noteFirstSeen;
      expect(firstSeen.has("0xnote1")).toBe(true);
      expect(firstSeen.has("0xnote2")).toBe(true);
      expect(firstSeen.get("0xnote1")!).toBeGreaterThanOrEqual(before);
      expect(firstSeen.get("0xnote1")!).toBeLessThanOrEqual(after);
    });

    it("should not overwrite existing firstSeen timestamps", () => {
      const note = createMockInputNoteRecord("0xnote1");

      useMidenStore.getState().setNotes([note] as any, "all");
      const first = useMidenStore.getState().noteFirstSeen.get("0xnote1")!;

      // Wait a tick and set again
      useMidenStore.getState().setNotes([note] as any, "all");
      const second = useMidenStore.getState().noteFirstSeen.get("0xnote1")!;

      expect(second).toBe(first); // Should be the same timestamp
    });

    it("should be empty in initial state", () => {
      expect(useMidenStore.getState().noteFirstSeen.size).toBe(0);
    });

    it("should prune stale entries when notes are removed via setNotes", () => {
      const note1 = createMockInputNoteRecord("0xnote1");
      const note2 = createMockInputNoteRecord("0xnote2");

      useMidenStore.getState().setNotes([note1, note2] as any, "all");
      expect(useMidenStore.getState().noteFirstSeen.size).toBe(2);

      // Remove note2 from the list
      useMidenStore.getState().setNotes([note1] as any, "all");
      const firstSeen = useMidenStore.getState().noteFirstSeen;
      expect(firstSeen.size).toBe(1);
      expect(firstSeen.has("0xnote1")).toBe(true);
      expect(firstSeen.has("0xnote2")).toBe(false);
    });

    it("should prune stale entries when notes are removed via setNotesIfChanged", () => {
      const note1 = createMockInputNoteRecord("0xnote1");
      const note2 = createMockInputNoteRecord("0xnote2");

      useMidenStore.getState().setNotes([note1, note2] as any, "all");
      expect(useMidenStore.getState().noteFirstSeen.size).toBe(2);

      // Remove note2
      useMidenStore.getState().setNotesIfChanged([note1] as any, "all");
      const firstSeen = useMidenStore.getState().noteFirstSeen;
      expect(firstSeen.size).toBe(1);
      expect(firstSeen.has("0xnote1")).toBe(true);
      expect(firstSeen.has("0xnote2")).toBe(false);
    });
  });

  describe("setNotesIfChanged", () => {
    it("creates an empty bucket for a missing key", () => {
      useMidenStore.getState().setNotesIfChanged([], "consumed");
      expect(useMidenStore.getState().notesByFilter.get("consumed")).toEqual(
        []
      );
    });

    it("should update notes when IDs change", () => {
      const note1 = createMockInputNoteRecord("0xnote1");
      const note2 = createMockInputNoteRecord("0xnote2");

      useMidenStore.getState().setNotes([note1] as any, "all");
      useMidenStore.getState().setNotesIfChanged([note1, note2] as any, "all");

      expect(useMidenStore.getState().notesByFilter.get("all")!.length).toBe(2);
    });

    it("should skip update when note IDs are the same", () => {
      const note1 = createMockInputNoteRecord("0xnote1");
      const note2 = createMockInputNoteRecord("0xnote2");

      useMidenStore.getState().setNotes([note1, note2] as any, "all");
      const firstRef = useMidenStore.getState().notesByFilter.get("all")!;

      // Same IDs, possibly different objects
      const note1b = createMockInputNoteRecord("0xnote1");
      const note2b = createMockInputNoteRecord("0xnote2");
      useMidenStore
        .getState()
        .setNotesIfChanged([note1b, note2b] as any, "all");

      // Should be the same reference (no update triggered)
      expect(useMidenStore.getState().notesByFilter.get("all")!).toBe(firstRef);

      useMidenStore
        .getState()
        .setNotesIfChanged([note2b, note1b] as any, "all");
      expect(useMidenStore.getState().notesByFilter.get("all")!).toBe(firstRef);
    });

    it("should track firstSeen for new notes", () => {
      const note1 = createMockInputNoteRecord("0xnote1");
      useMidenStore.getState().setNotes([note1] as any, "all");

      const note2 = createMockInputNoteRecord("0xnote2");
      useMidenStore.getState().setNotesIfChanged([note1, note2] as any, "all");

      expect(useMidenStore.getState().noteFirstSeen.has("0xnote2")).toBe(true);
    });

    it("should update notes when a note's state changes but its ID does not", () => {
      const pending = createMockInputNoteRecord("0xnote1", false);
      useMidenStore.getState().setNotes([pending] as any, "all");

      const consumed = createMockInputNoteRecord("0xnote1", true);
      useMidenStore.getState().setNotesIfChanged([consumed] as any, "all");

      const stored = useMidenStore.getState().notesByFilter.get("all")!;
      expect(stored).toHaveLength(1);
      expect(stored[0].isConsumed()).toBe(true);
    });

    it("should keep firstSeen when only a note's state changes", () => {
      const nowSpy = vi.spyOn(Date, "now").mockReturnValue(1000);
      const pending = createMockInputNoteRecord("0xnote1", false);
      useMidenStore.getState().setNotes([pending] as any, "all");
      expect(useMidenStore.getState().noteFirstSeen.get("0xnote1")).toBe(1000);

      nowSpy.mockReturnValue(2000);
      const consumed = createMockInputNoteRecord("0xnote1", true);
      useMidenStore.getState().setNotesIfChanged([consumed] as any, "all");
      nowSpy.mockRestore();

      // The refresh was applied (the stored record is the consumed one) and
      // the original timestamp survived it.
      expect(useMidenStore.getState().notesByFilter.get("all")![0]).toBe(
        consumed
      );
      expect(useMidenStore.getState().noteFirstSeen.get("0xnote1")).toBe(1000);
    });

    it("falls back to the note ID when state() throws", () => {
      const withBrokenState = (id: string) => ({
        ...createMockInputNoteRecord(id),
        state: () => {
          throw new Error("state explosion");
        },
      });
      useMidenStore
        .getState()
        .setNotes([withBrokenState("0xnote1")] as any, "all");
      const firstRef = useMidenStore.getState().notesByFilter.get("all")!;

      useMidenStore
        .getState()
        .setNotesIfChanged([withBrokenState("0xnote1")] as any, "all");
      expect(useMidenStore.getState().notesByFilter.get("all")!).toBe(firstRef);

      useMidenStore
        .getState()
        .setNotesIfChanged([withBrokenState("0xnote2")] as any, "all");
      expect(useMidenStore.getState().notesByFilter.get("all")!).not.toBe(
        firstRef
      );
    });

    it("ignores notes whose id() throws when comparing", () => {
      const note1 = createMockInputNoteRecord("0xnote1");
      const brokenNote = {
        id: () => {
          throw new Error("note id explosion");
        },
      };
      useMidenStore.getState().setNotes([note1] as any, "all");
      const firstRef = useMidenStore.getState().notesByFilter.get("all")!;

      // The id-less record adds no key, so the key sets still match.
      useMidenStore
        .getState()
        .setNotesIfChanged([note1, brokenNote] as any, "all");
      expect(useMidenStore.getState().notesByFilter.get("all")!).toBe(firstRef);
    });
  });

  describe("setConsumableNotesIfChanged", () => {
    it("creates an empty bucket for a missing key", () => {
      useMidenStore.getState().setConsumableNotesIfChanged([], "0xacct");
      expect(
        useMidenStore.getState().consumableNotesByAccount.get("0xacct")
      ).toEqual([]);
    });

    it("should update consumable notes when IDs change", () => {
      const cn1 = createMockConsumableNoteRecord("0xcn1");
      const cn2 = createMockConsumableNoteRecord("0xcn2");

      useMidenStore.getState().setConsumableNotes([cn1] as any, "default");
      useMidenStore
        .getState()
        .setConsumableNotesIfChanged([cn1, cn2] as any, "default");

      expect(
        useMidenStore.getState().consumableNotesByAccount.get("default")!.length
      ).toBe(2);
    });

    it("should skip update when consumable note IDs are the same", () => {
      const cn1 = createMockConsumableNoteRecord("0xcn1");
      useMidenStore.getState().setConsumableNotes([cn1] as any, "default");
      const firstRef = useMidenStore
        .getState()
        .consumableNotesByAccount.get("default")!;

      const cn1b = createMockConsumableNoteRecord("0xcn1");
      useMidenStore
        .getState()
        .setConsumableNotesIfChanged([cn1b] as any, "default");

      expect(
        useMidenStore.getState().consumableNotesByAccount.get("default")!
      ).toBe(firstRef);
    });

    it("should update consumable notes when a note's state changes but its ID does not", () => {
      const cn1 = createMockConsumableNoteRecord("0xcn1");
      useMidenStore.getState().setConsumableNotes([cn1] as any, "default");

      const cn1Consumed = {
        ...createMockConsumableNoteRecord("0xcn1"),
        inputNoteRecord: vi.fn(() => createMockInputNoteRecord("0xcn1", true)),
      };
      useMidenStore
        .getState()
        .setConsumableNotesIfChanged([cn1Consumed] as any, "default");

      const stored = useMidenStore
        .getState()
        .consumableNotesByAccount.get("default")!;
      expect(stored).toHaveLength(1);
      expect(stored[0].inputNoteRecord().isConsumed()).toBe(true);
    });

    it("setNotes skips notes whose id() throws (catch arm)", () => {
      const okNote = createMockInputNoteRecord("0xok");
      const brokenNote = {
        id: () => {
          throw new Error("note id explosion");
        },
      };
      // Combine OK + broken — OK is added to noteFirstSeen, broken is skipped.
      useMidenStore.getState().setNotes([okNote, brokenNote] as any, "all");

      // The OK note has its first-seen timestamp recorded. The broken note
      // didn't blow up the whole call (catch swallowed).
      expect(useMidenStore.getState().noteFirstSeen.has("0xok")).toBe(true);
    });

    it("treats notes whose inputNoteRecord throws as id-less (safeId catch)", () => {
      // Construct two "consumable note records" whose inputNoteRecord() —
      // the lookup used by safeId — throws. Both prev and new go through
      // the catch arm, leaving Set.size === 0 in both cases. Because both
      // sets are empty, the early-return shortcut fires.
      const broken1 = {
        inputNoteRecord: () => {
          throw new Error("broken record");
        },
      };
      const broken2 = {
        inputNoteRecord: () => {
          throw new Error("broken record 2");
        },
      };
      // Seed the bucket with a broken record so safeId's catch runs over
      // `consumableNotesByAccount.get("default")`.
      const seeded = [broken1];
      useMidenStore.getState().setConsumableNotes(seeded as any, "default");
      useMidenStore
        .getState()
        .setConsumableNotesIfChanged([broken2] as any, "default");
      // Both safeId calls return null, so both id sets are empty and the
      // existing bucket takes the early return: the seeded array stays.
      expect(
        useMidenStore.getState().consumableNotesByAccount.get("default")
      ).toBe(seeded);
    });
  });

  describe("selector hooks", () => {
    it("useSignerConnected returns the current signerConnected value", () => {
      const { result, rerender } = renderHook(() => useSignerConnected());
      expect(result.current).toBeNull();
      act(() => {
        useMidenStore.getState().setSignerConnected(true);
      });
      rerender();
      expect(result.current).toBe(true);
    });

    it("useIsInitializing returns the current isInitializing value", () => {
      const { result, rerender } = renderHook(() => useIsInitializing());
      expect(result.current).toBe(false);
      act(() => {
        useMidenStore.getState().setInitializing(true);
      });
      rerender();
      expect(result.current).toBe(true);
    });
  });
});
