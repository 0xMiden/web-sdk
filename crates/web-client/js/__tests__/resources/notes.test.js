import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { MidenClient } from "../../client.js";
import { NotesResource } from "../../resources/notes.js";

const P2ID_ROOT = "0xp2id";
const P2IDE_ROOT = "0xp2ide";
const PSWAP_ROOT = "0xpswap";

const scriptWithRoot = (root) => ({ root: () => ({ toHex: () => root }) });

// An InputNoteRecord whose recipient runs the script with `root`.
const noteRecord = (name, root = P2ID_ROOT) => ({
  name,
  details: () => ({
    recipient: () => ({ script: () => scriptWithRoot(root) }),
  }),
});

/**
 * Stands in for a wasm-bindgen `AccountId`: a method that takes it by value
 * frees the handle, and any later use of that handle fails.
 */
class FakeAccountId {
  constructor(hex) {
    this.hex = hex;
    this.freed = false;
  }

  toString() {
    if (this.freed) throw new Error("null pointer passed to rust");
    return this.hex;
  }

  free() {
    this.freed = true;
  }
}

/** A by-value wasm method: frees the AccountId it is given, like wasm-bindgen. */
function consumeAccountId(result) {
  return vi.fn(async (accountId) => {
    if (accountId) {
      if (accountId.freed) throw new Error("null pointer passed to rust");
      accountId.free();
    }
    return result;
  });
}

const names = (records) => records.map((record) => record.name);

function makeWasm(overrides = {}) {
  const NoteFilterTypes = {
    All: "All",
    Consumed: "Consumed",
    Committed: "Committed",
    Expected: "Expected",
    Processing: "Processing",
    Unverified: "Unverified",
    List: "List",
    ScriptRoots: "ScriptRoots",
    Nullifiers: "Nullifiers",
  };
  const filterInstance = { type: "filter" };
  return {
    NoteFilter: vi.fn().mockReturnValue(filterInstance),
    NoteFilterTypes,
    NoteId: {
      fromHex: vi.fn((hex) => ({ hex })),
    },
    Word: {
      fromHex: vi.fn((hex) => ({ hex })),
    },
    NoteExportFormat: { Full: "Full" },
    NoteScript: {
      p2id: vi.fn(() => scriptWithRoot(P2ID_ROOT)),
      p2ide: vi.fn(() => scriptWithRoot(P2IDE_ROOT)),
    },
    AccountId: {
      fromHex: vi.fn((hex) => ({ hex, toString: () => hex })),
      fromBech32: vi.fn((b) => ({ bech32: b, toString: () => b })),
    },
    Address: {
      fromBech32: vi.fn((b) => ({ bech32: b })),
      fromAccountId: vi.fn((id, _) => ({ accountId: id })),
    },
    ...overrides,
  };
}

function makeInner() {
  return {
    getInputNotes: vi.fn(),
    getInputNote: vi.fn(),
    getOutputNotes: vi.fn(),
    getConsumableNotes: vi.fn(),
    getNoteConsumability: vi.fn(),
    getNoteConsumabilityForAccount: vi.fn(),
    importNoteFile: vi.fn(),
    exportNoteFile: vi.fn(),
    fetchPrivateNotes: vi.fn(),
    sendPrivateNote: vi.fn(),
    sendPrivateOutputNote: vi.fn(),
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function makeClient() {
  return {
    assertNotTerminated: vi.fn(),
    _adoptIdleNoteWait: () => () => {},
  };
}

describe("NotesResource", () => {
  let inner;
  let client;
  let wasm;
  let getWasm;

  beforeEach(() => {
    inner = makeInner();
    client = makeClient();
    wasm = makeWasm();
    getWasm = vi.fn().mockResolvedValue(wasm);
  });

  function makeResource() {
    return new NotesResource(inner, getWasm, client);
  }

  describe("list", () => {
    it("returns notes with NoteFilterTypes.All when no query given", async () => {
      inner.getInputNotes.mockResolvedValue(["note1"]);
      const resource = makeResource();
      const result = await resource.list();
      expect(client.assertNotTerminated).toHaveBeenCalledOnce();
      expect(wasm.NoteFilter).toHaveBeenCalledWith("All", undefined);
      expect(result).toEqual(["note1"]);
    });

    it("filters by status: consumed", async () => {
      inner.getInputNotes.mockResolvedValue([]);
      const resource = makeResource();
      await resource.list({ status: "consumed" });
      expect(wasm.NoteFilter).toHaveBeenCalledWith("Consumed", undefined);
    });

    it("filters by status: committed", async () => {
      inner.getInputNotes.mockResolvedValue([]);
      const resource = makeResource();
      await resource.list({ status: "committed" });
      expect(wasm.NoteFilter).toHaveBeenCalledWith("Committed", undefined);
    });

    it("filters by status: expected", async () => {
      inner.getInputNotes.mockResolvedValue([]);
      const resource = makeResource();
      await resource.list({ status: "expected" });
      expect(wasm.NoteFilter).toHaveBeenCalledWith("Expected", undefined);
    });

    it("filters by status: processing", async () => {
      inner.getInputNotes.mockResolvedValue([]);
      const resource = makeResource();
      await resource.list({ status: "processing" });
      expect(wasm.NoteFilter).toHaveBeenCalledWith("Processing", undefined);
    });

    it("filters by status: unverified", async () => {
      inner.getInputNotes.mockResolvedValue([]);
      const resource = makeResource();
      await resource.list({ status: "unverified" });
      expect(wasm.NoteFilter).toHaveBeenCalledWith("Unverified", undefined);
    });

    it("throws on unknown status", async () => {
      const resource = makeResource();
      await expect(resource.list({ status: "bogus" })).rejects.toThrow(
        "Unknown note status: bogus"
      );
    });

    it("builds NoteFilter with ids array when query.ids provided", async () => {
      inner.getInputNotes.mockResolvedValue([]);
      const resource = makeResource();
      await resource.list({ ids: ["0xabc", "0xdef"] });
      expect(wasm.NoteId.fromHex).toHaveBeenCalledTimes(2);
      expect(wasm.NoteFilter).toHaveBeenCalledWith("List", expect.any(Array));
    });

    it("builds NoteFilter with script roots when query.scriptRoots provided", async () => {
      inner.getInputNotes.mockResolvedValue([]);
      const resource = makeResource();
      const wordRoot = { toHex: () => "0xdef" };
      await resource.list({ scriptRoots: ["0xabc", wordRoot] });
      expect(wasm.Word.fromHex).toHaveBeenCalledTimes(2);
      expect(wasm.Word.fromHex).toHaveBeenCalledWith("0xabc");
      expect(wasm.Word.fromHex).toHaveBeenCalledWith("0xdef");
      expect(wasm.NoteFilter).toHaveBeenCalledWith("ScriptRoots", undefined, [
        { hex: "0xabc" },
        { hex: "0xdef" },
      ]);
    });

    it("builds NoteFilter with nullifiers when query.nullifiers provided", async () => {
      inner.getInputNotes.mockResolvedValue([]);
      const resource = makeResource();
      const wordNullifier = { toHex: () => "0xdef" };
      await resource.list({ nullifiers: ["0xabc", wordNullifier] });
      expect(wasm.Word.fromHex).toHaveBeenCalledWith("0xabc");
      expect(wasm.Word.fromHex).toHaveBeenCalledWith("0xdef");
      expect(wasm.NoteFilter).toHaveBeenCalledWith(
        "Nullifiers",
        undefined,
        undefined,
        [{ hex: "0xabc" }, { hex: "0xdef" }]
      );
    });

    it("falls back to All when empty query object", async () => {
      inner.getInputNotes.mockResolvedValue([]);
      const resource = makeResource();
      await resource.list({});
      expect(wasm.NoteFilter).toHaveBeenCalledWith("All", undefined);
    });
  });

  describe("get", () => {
    it("returns the note when found", async () => {
      inner.getInputNote.mockResolvedValue({ id: () => "id1" });
      const resource = makeResource();
      const result = await resource.get("0xnote1");
      expect(client.assertNotTerminated).toHaveBeenCalledOnce();
      expect(result).toEqual({ id: expect.any(Function) });
    });

    it("returns null when note not found", async () => {
      inner.getInputNote.mockResolvedValue(undefined);
      const resource = makeResource();
      const result = await resource.get("0xmissing");
      expect(result).toBeNull();
    });

    it("resolves string noteId directly", async () => {
      inner.getInputNote.mockResolvedValue(null);
      const resource = makeResource();
      await resource.get("0xabc123");
      expect(inner.getInputNote).toHaveBeenCalledWith("0xabc123");
    });
  });

  describe("listSent", () => {
    it("returns output notes with NoteFilterTypes.All when no query", async () => {
      inner.getOutputNotes.mockResolvedValue(["outNote1"]);
      const resource = makeResource();
      const result = await resource.listSent();
      expect(client.assertNotTerminated).toHaveBeenCalledOnce();
      expect(wasm.NoteFilter).toHaveBeenCalledWith("All", undefined);
      expect(result).toEqual(["outNote1"]);
    });

    it("filters sent notes by status", async () => {
      inner.getOutputNotes.mockResolvedValue([]);
      const resource = makeResource();
      await resource.listSent({ status: "consumed" });
      expect(wasm.NoteFilter).toHaveBeenCalledWith("Consumed", undefined);
    });
  });

  // A ConsumableNoteRecord whose consumability for the queried account is
  // consumable-now (afterBlock null) or block-locked (afterBlock = a height).
  // The account listAvailable resolves "0xacc"/"0xaccountHex" to; entries are
  // matched against it.
  const ACC = "0xacc";
  const entry = (accountIdHex, afterBlock = null, consumableNow = null) => ({
    accountId: () => ({ toString: () => accountIdHex }),
    consumptionStatus: () => ({
      isConsumableNow: () =>
        consumableNow == null ? afterBlock == null : consumableNow,
      consumableAfterBlock: () => afterBlock,
    }),
  });

  const consumableNote = (record, afterBlock = null, root = P2ID_ROOT) => ({
    inputNoteRecord: vi.fn().mockReturnValue(noteRecord(record, root)),
    noteConsumability: vi.fn().mockReturnValue([
      {
        accountId: () => ({ toString: () => ACC }),
        consumptionStatus: () => ({
          isConsumableNow: () => afterBlock == null,
          consumableAfterBlock: () => afterBlock,
        }),
      },
    ]),
  });

  // Never-consumable and unconsumable-conditions statuses report no unlock
  // block either, so only the status reader tells them from consumable-now.
  const neverConsumableNote = (record) => ({
    inputNoteRecord: vi.fn().mockReturnValue(noteRecord(record)),
    noteConsumability: vi.fn().mockReturnValue([
      {
        accountId: () => ({ toString: () => ACC }),
        consumptionStatus: () => ({
          isConsumableNow: () => false,
          consumableAfterBlock: () => null,
        }),
      },
    ]),
  });

  describe("listAvailable", () => {
    it("resolves account and returns inputNoteRecord for each consumable-now note", async () => {
      inner.getConsumableNotes.mockResolvedValue([consumableNote("record1")]);
      const resource = makeResource();
      const result = await resource.listAvailable({
        account: ACC,
      });
      expect(client.assertNotTerminated).toHaveBeenCalledOnce();
      expect(names(result)).toEqual(["record1"]);
    });

    it("excludes block-locked (consumableAfter) notes", async () => {
      inner.getConsumableNotes.mockResolvedValue([
        consumableNote("nowRecord"),
        consumableNote("lockedRecord", 12345),
      ]);
      const resource = makeResource();
      const result = await resource.listAvailable({ account: ACC });
      expect(names(result)).toEqual(["nowRecord"]);
    });

    it("excludes a never-consumable note, which reports no unlock block either", async () => {
      inner.getConsumableNotes.mockResolvedValue([
        consumableNote("nowRecord"),
        neverConsumableNote("neverRecord"),
      ]);
      const resource = makeResource();
      const result = await resource.listAvailable({ account: ACC });
      expect(names(result)).toEqual(["nowRecord"]);
    });

    it("reads the queried account's entry, not another account's", async () => {
      // getConsumableNotes(account) screens one account today, so a record
      // carrying a second account's status is defensive: the note is locked for
      // the caller and must not be listed because someone else could spend it.
      const mixed = {
        inputNoteRecord: vi.fn().mockReturnValue(noteRecord("mixedRecord")),
        noteConsumability: vi
          .fn()
          .mockReturnValue([entry(ACC, 12345), entry("0xother")]),
      };
      inner.getConsumableNotes.mockResolvedValue([mixed]);
      const resource = makeResource();
      expect(await resource.listAvailable({ account: ACC })).toEqual([]);
    });

    it("lists P2ID and P2IDE payments only, not another trader's PSWAP order", async () => {
      // The screener lists a public PSWAP order for any account holding the
      // asset it requests; consuming it fills the order from that vault.
      inner.getConsumableNotes.mockResolvedValue([
        consumableNote("p2id", null, P2ID_ROOT),
        consumableNote("p2ide", null, P2IDE_ROOT),
        consumableNote("pswapOrder", null, PSWAP_ROOT),
      ]);
      const resource = makeResource();
      const result = await resource.listAvailable({ account: ACC });
      expect(names(result)).toEqual(["p2id", "p2ide"]);
    });

    it("excludes a note whose script cannot be read", async () => {
      const unreadable = {
        inputNoteRecord: vi.fn().mockReturnValue({
          details: () => {
            throw new Error("no details");
          },
        }),
        noteConsumability: vi.fn().mockReturnValue([entry(ACC)]),
      };
      inner.getConsumableNotes.mockResolvedValue([
        consumableNote("p2id"),
        unreadable,
      ]);
      const resource = makeResource();
      const result = await resource.listAvailable({ account: ACC });
      expect(names(result)).toEqual(["p2id"]);
    });

    it("resolves bech32 account ref", async () => {
      inner.getConsumableNotes.mockResolvedValue([]);
      const resource = makeResource();
      await resource.listAvailable({ account: "mBech32Account" });
      expect(wasm.AccountId.fromBech32).toHaveBeenCalledWith("mBech32Account");
    });

    it("returns empty array when no consumable notes", async () => {
      inner.getConsumableNotes.mockResolvedValue([]);
      const resource = makeResource();
      const result = await resource.listAvailable({ account: ACC });
      expect(result).toEqual([]);
    });

    it("moves an SDK-created hex AccountId into getConsumableNotes", async () => {
      wasm.AccountId.fromHex.mockImplementation(
        (hex) => new FakeAccountId(hex)
      );
      inner.getConsumableNotes = consumeAccountId([]);

      await makeResource().listAvailable({ account: ACC });

      const created = wasm.AccountId.fromHex.mock.results.map(
        ({ value }) => value
      );
      expect(created).toHaveLength(1);
      expect(inner.getConsumableNotes.mock.calls[0][0]).toBe(created[0]);
      expect(created[0].freed).toBe(true);
    });

    it("leaves the caller's AccountId usable across calls", async () => {
      inner.getConsumableNotes = consumeAccountId([]);
      wasm.AccountId.fromHex = vi.fn((hex) => new FakeAccountId(hex));
      const resource = makeResource();
      const mine = new FakeAccountId(ACC);
      await resource.listAvailable({ account: mine });
      await resource.listAvailable({ account: mine });
      expect(mine.freed).toBe(false);
      expect(inner.getConsumableNotes).toHaveBeenCalledTimes(2);
    });
  });

  describe("waitFor", () => {
    beforeEach(() => {
      vi.useFakeTimers();
      client.sync = vi.fn().mockResolvedValue(undefined);
    });
    afterEach(() => vi.useRealTimers());

    it("polls until minCount and returns all available payments with progress counts", async () => {
      const first = consumableNote("first");
      const order = consumableNote("order", null, PSWAP_ROOT);
      inner.getConsumableNotes
        .mockResolvedValueOnce([first, order])
        .mockResolvedValue([
          first,
          order,
          consumableNote("second", null, P2IDE_ROOT),
          consumableNote("third"),
        ]);
      const resource = makeResource();
      const onProgress = vi.fn();
      const onSettled = vi.fn();

      expect(resource.waitFor).toBeTypeOf("function");
      const wait = resource.waitFor({
        account: ACC,
        minCount: 2,
        interval: 100,
        onProgress,
      });
      wait.then(onSettled, onSettled);

      await vi.advanceTimersByTimeAsync(99);
      expect(client.sync).toHaveBeenCalledOnce();
      expect(inner.getConsumableNotes).toHaveBeenCalledOnce();
      expect(onProgress.mock.calls).toEqual([[1]]);
      expect(onSettled).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(client.sync).toHaveBeenCalledTimes(2);
      expect(inner.getConsumableNotes).toHaveBeenCalledTimes(2);
      expect(onProgress.mock.calls).toEqual([[1], [3]]);
      expect(onSettled).toHaveBeenCalledOnce();
      expect(names(await wait)).toEqual(["first", "second", "third"]);
    });

    it("times out before a longer polling interval without polling again", async () => {
      inner.getConsumableNotes.mockResolvedValue([]);
      const resource = makeResource();
      const onSettled = vi.fn();

      expect(resource.waitFor).toBeTypeOf("function");
      const wait = resource.waitFor({
        account: ACC,
        timeout: 50,
        interval: 5000,
      });
      wait.then(onSettled, onSettled);

      await vi.advanceTimersByTimeAsync(49);
      expect(onSettled).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(onSettled).toHaveBeenCalledOnce();
      await expect(wait).rejects.toThrow(/timed out/i);

      await vi.advanceTimersByTimeAsync(5000);
      expect(client.sync).toHaveBeenCalledOnce();
      expect(inner.getConsumableNotes).toHaveBeenCalledOnce();
    });

    it("uses the default count and interval and preserves an AccountId across polls", async () => {
      const account = { toString: () => ACC };
      inner.getConsumableNotes
        .mockResolvedValueOnce([])
        .mockResolvedValue([consumableNote("payment")]);
      const onSettled = vi.fn();
      const wait = makeResource().waitFor({ account });
      wait.then(onSettled, onSettled);

      await vi.advanceTimersByTimeAsync(4999);
      expect(client.sync).toHaveBeenCalledOnce();
      expect(onSettled).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(onSettled).toHaveBeenCalledOnce();
      expect(names(await wait)).toEqual(["payment"]);
      const [firstCall, secondCall] = inner.getConsumableNotes.mock.calls;
      expect(firstCall[0]).not.toBe(account);
      expect(secondCall[0]).not.toBe(firstCall[0]);
    });

    it("uses a 60-second timeout by default", async () => {
      inner.getConsumableNotes.mockResolvedValue([]);
      const onSettled = vi.fn();
      const wait = makeResource().waitFor({ account: ACC, interval: 70_000 });
      wait.then(onSettled, onSettled);

      await vi.advanceTimersByTimeAsync(59_999);
      expect(onSettled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(onSettled).toHaveBeenCalledOnce();
      await expect(wait).rejects.toThrow(/timed out/i);
    });

    it("keeps polling beyond the default deadline when timeout is zero", async () => {
      inner.getConsumableNotes
        .mockResolvedValueOnce([])
        .mockResolvedValue([consumableNote("payment")]);
      const onSettled = vi.fn();
      const wait = makeResource().waitFor({
        account: ACC,
        timeout: 0,
        interval: 70_000,
      });
      wait.then(onSettled, onSettled);

      await vi.advanceTimersByTimeAsync(69_999);
      expect(onSettled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(onSettled).toHaveBeenCalledOnce();
      expect(names(await wait)).toEqual(["payment"]);
    });

    it.each([
      ["minCount", 0],
      ["minCount", 1.5],
      ["timeout", -1],
      ["timeout", Infinity],
      ["interval", 0],
      ["interval", 1.5],
      ["interval", 2_147_483_648],
    ])("rejects invalid %s (%s) before syncing", async (option, value) => {
      await expect(
        makeResource().waitFor({ account: ACC, [option]: value })
      ).rejects.toThrow(RangeError);
      expect(client.sync).not.toHaveBeenCalled();
      expect(inner.getConsumableNotes).not.toHaveBeenCalled();
    });

    it("propagates termination before syncing", async () => {
      const error = new Error("client terminated");
      client.assertNotTerminated.mockImplementation(() => {
        throw error;
      });
      await expect(makeResource().waitFor({ account: ACC })).rejects.toBe(
        error
      );
      expect(client.sync).not.toHaveBeenCalled();
    });

    it("rejects and clears the polling timer when the client terminates", async () => {
      inner.syncState = vi.fn().mockResolvedValue(undefined);
      inner.getConsumableNotes.mockResolvedValue([]);
      const midenClient = new MidenClient(inner, getWasm);
      const onRejected = vi.fn();
      const onProgress = vi.fn();
      const wait = midenClient.notes.waitFor({
        account: ACC,
        timeout: 0,
        interval: 2_147_483_647,
        onProgress,
      });
      void wait.catch(onRejected);

      await vi.advanceTimersByTimeAsync(0);
      expect(inner.getConsumableNotes).toHaveBeenCalledOnce();
      expect(inner.syncState).toHaveBeenCalledOnce();
      expect(onProgress).toHaveBeenCalledExactlyOnceWith(0);
      expect(vi.getTimerCount()).toBe(1);

      midenClient.terminate();
      await vi.advanceTimersByTimeAsync(0);

      expect(onRejected).toHaveBeenCalledOnce();
      expect(onRejected).toHaveBeenCalledWith(
        expect.objectContaining({ message: "Client terminated" })
      );
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(2_147_483_647);
      expect(inner.syncState).toHaveBeenCalledOnce();
      expect(inner.getConsumableNotes).toHaveBeenCalledOnce();
      expect(onProgress).toHaveBeenCalledExactlyOnceWith(0);
    });

    it("waits for an in-flight sync to settle before rejecting on termination", async () => {
      const sync = deferred();
      inner.syncState = vi.fn().mockReturnValue(sync.promise);
      const midenClient = new MidenClient(inner, getWasm);
      const settled = vi.fn();
      const wait = midenClient.notes.waitFor({ account: ACC });
      void wait.then(settled, settled);

      await vi.advanceTimersByTimeAsync(0);
      expect(inner.syncState).toHaveBeenCalledOnce();
      midenClient.terminate();
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).not.toHaveBeenCalled();
      expect(inner.getConsumableNotes).not.toHaveBeenCalled();

      sync.resolve();
      await expect(wait).rejects.toThrow("Client terminated");
    });

    it.each([false, true])(
      "lets the pending query settle on termination (has payment: %s)",
      async (hasPayment) => {
        const query = deferred();
        inner.syncState = vi.fn().mockResolvedValue(undefined);
        inner.getConsumableNotes.mockReturnValue(query.promise);
        const midenClient = new MidenClient(inner, getWasm);
        const settled = vi.fn();
        const wait = midenClient.notes.waitFor({
          account: ACC,
          timeout: 0,
          interval: 2_147_483_647,
        });
        void wait.then(settled, settled);

        await vi.advanceTimersByTimeAsync(0);
        expect(inner.getConsumableNotes).toHaveBeenCalledOnce();
        midenClient.terminate();
        await vi.advanceTimersByTimeAsync(0);
        expect(settled).not.toHaveBeenCalled();

        query.resolve(hasPayment ? [consumableNote("payment")] : []);
        await vi.advanceTimersByTimeAsync(0);
        expect(settled).toHaveBeenCalledOnce();
        if (hasPayment) {
          expect(names(await wait)).toEqual(["payment"]);
        } else {
          await expect(wait).rejects.toThrow("Client terminated");
        }
        expect(vi.getTimerCount()).toBe(0);
        expect(inner.syncState).toHaveBeenCalledOnce();
      }
    );

    it("propagates a full sync failure without querying notes", async () => {
      const error = new Error("sync failed");
      client.sync.mockRejectedValue(error);
      await expect(makeResource().waitFor({ account: ACC })).rejects.toBe(
        error
      );
      expect(inner.getConsumableNotes).not.toHaveBeenCalled();
    });

    it("propagates a note query failure", async () => {
      const error = new Error("query failed");
      inner.getConsumableNotes.mockRejectedValue(error);
      await expect(makeResource().waitFor({ account: ACC })).rejects.toBe(
        error
      );
      expect(client.sync).toHaveBeenCalledOnce();
    });
  });

  describe("waitFor", () => {
    beforeEach(() => {
      vi.useFakeTimers();
      client.sync = vi.fn().mockResolvedValue(undefined);
    });
    afterEach(() => vi.useRealTimers());

    it("polls until minCount and returns all available payments with progress counts", async () => {
      const first = consumableNote("first");
      const order = consumableNote("order", null, PSWAP_ROOT);
      inner.getConsumableNotes
        .mockResolvedValueOnce([first, order])
        .mockResolvedValue([
          first,
          order,
          consumableNote("second", null, P2IDE_ROOT),
          consumableNote("third"),
        ]);
      const resource = makeResource();
      const onProgress = vi.fn();
      const onSettled = vi.fn();

      expect(resource.waitFor).toBeTypeOf("function");
      const wait = resource.waitFor({
        account: ACC,
        minCount: 2,
        interval: 100,
        onProgress,
      });
      wait.then(onSettled, onSettled);

      await vi.advanceTimersByTimeAsync(99);
      expect(client.sync).toHaveBeenCalledOnce();
      expect(inner.getConsumableNotes).toHaveBeenCalledOnce();
      expect(onProgress.mock.calls).toEqual([[1]]);
      expect(onSettled).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(client.sync).toHaveBeenCalledTimes(2);
      expect(inner.getConsumableNotes).toHaveBeenCalledTimes(2);
      expect(onProgress.mock.calls).toEqual([[1], [3]]);
      expect(onSettled).toHaveBeenCalledOnce();
      expect(names(await wait)).toEqual(["first", "second", "third"]);
    });

    it("times out before a longer polling interval without polling again", async () => {
      inner.getConsumableNotes.mockResolvedValue([]);
      const resource = makeResource();
      const onSettled = vi.fn();

      expect(resource.waitFor).toBeTypeOf("function");
      const wait = resource.waitFor({
        account: ACC,
        timeout: 50,
        interval: 5000,
      });
      wait.then(onSettled, onSettled);

      await vi.advanceTimersByTimeAsync(49);
      expect(onSettled).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(onSettled).toHaveBeenCalledOnce();
      await expect(wait).rejects.toThrow(/timed out/i);

      await vi.advanceTimersByTimeAsync(5000);
      expect(client.sync).toHaveBeenCalledOnce();
      expect(inner.getConsumableNotes).toHaveBeenCalledOnce();
    });

    it("uses the default count and interval and preserves an AccountId across polls", async () => {
      const account = { toString: () => ACC };
      inner.getConsumableNotes
        .mockResolvedValueOnce([])
        .mockResolvedValue([consumableNote("payment")]);
      const onSettled = vi.fn();
      const wait = makeResource().waitFor({ account });
      wait.then(onSettled, onSettled);

      await vi.advanceTimersByTimeAsync(4999);
      expect(client.sync).toHaveBeenCalledOnce();
      expect(onSettled).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(onSettled).toHaveBeenCalledOnce();
      expect(names(await wait)).toEqual(["payment"]);
      const [firstCall, secondCall] = inner.getConsumableNotes.mock.calls;
      expect(firstCall[0]).not.toBe(account);
      expect(secondCall[0]).not.toBe(firstCall[0]);
    });

    it("uses a 60-second timeout by default", async () => {
      inner.getConsumableNotes.mockResolvedValue([]);
      const onSettled = vi.fn();
      const wait = makeResource().waitFor({ account: ACC, interval: 70_000 });
      wait.then(onSettled, onSettled);

      await vi.advanceTimersByTimeAsync(59_999);
      expect(onSettled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(onSettled).toHaveBeenCalledOnce();
      await expect(wait).rejects.toThrow(/timed out/i);
    });

    it("keeps polling beyond the default deadline when timeout is zero", async () => {
      inner.getConsumableNotes
        .mockResolvedValueOnce([])
        .mockResolvedValue([consumableNote("payment")]);
      const onSettled = vi.fn();
      const wait = makeResource().waitFor({
        account: ACC,
        timeout: 0,
        interval: 70_000,
      });
      wait.then(onSettled, onSettled);

      await vi.advanceTimersByTimeAsync(69_999);
      expect(onSettled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(onSettled).toHaveBeenCalledOnce();
      expect(names(await wait)).toEqual(["payment"]);
    });

    it.each([
      ["minCount", 0],
      ["minCount", 1.5],
      ["timeout", -1],
      ["timeout", Infinity],
      ["interval", 0],
      ["interval", 1.5],
      ["interval", 2_147_483_648],
    ])("rejects invalid %s (%s) before syncing", async (option, value) => {
      await expect(
        makeResource().waitFor({ account: ACC, [option]: value })
      ).rejects.toThrow(RangeError);
      expect(client.sync).not.toHaveBeenCalled();
      expect(inner.getConsumableNotes).not.toHaveBeenCalled();
    });

    it("propagates termination before syncing", async () => {
      const error = new Error("client terminated");
      client.assertNotTerminated.mockImplementation(() => {
        throw error;
      });
      await expect(makeResource().waitFor({ account: ACC })).rejects.toBe(
        error
      );
      expect(client.sync).not.toHaveBeenCalled();
    });

    it("rejects and clears the polling timer when the client terminates", async () => {
      inner.syncState = vi.fn().mockResolvedValue(undefined);
      inner.getConsumableNotes.mockResolvedValue([]);
      const midenClient = new MidenClient(inner, getWasm);
      const onRejected = vi.fn();
      const onProgress = vi.fn();
      const wait = midenClient.notes.waitFor({
        account: ACC,
        timeout: 0,
        interval: 2_147_483_647,
        onProgress,
      });
      void wait.catch(onRejected);

      await vi.advanceTimersByTimeAsync(0);
      expect(inner.getConsumableNotes).toHaveBeenCalledOnce();
      expect(inner.syncState).toHaveBeenCalledOnce();
      expect(onProgress).toHaveBeenCalledExactlyOnceWith(0);
      expect(vi.getTimerCount()).toBe(1);

      midenClient.terminate();
      await vi.advanceTimersByTimeAsync(0);

      expect(onRejected).toHaveBeenCalledOnce();
      expect(onRejected).toHaveBeenCalledWith(
        expect.objectContaining({ message: "Client terminated" })
      );
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(2_147_483_647);
      expect(inner.syncState).toHaveBeenCalledOnce();
      expect(inner.getConsumableNotes).toHaveBeenCalledOnce();
      expect(onProgress).toHaveBeenCalledExactlyOnceWith(0);
    });

    it("waits for an in-flight sync to settle before rejecting on termination", async () => {
      const sync = deferred();
      inner.syncState = vi.fn().mockReturnValue(sync.promise);
      const midenClient = new MidenClient(inner, getWasm);
      const settled = vi.fn();
      const wait = midenClient.notes.waitFor({ account: ACC });
      void wait.then(settled, settled);

      await vi.advanceTimersByTimeAsync(0);
      expect(inner.syncState).toHaveBeenCalledOnce();
      midenClient.terminate();
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).not.toHaveBeenCalled();
      expect(inner.getConsumableNotes).not.toHaveBeenCalled();

      sync.resolve();
      await expect(wait).rejects.toThrow("Client terminated");
    });

    it.each([false, true])(
      "lets the pending query settle on termination (has payment: %s)",
      async (hasPayment) => {
        const query = deferred();
        inner.syncState = vi.fn().mockResolvedValue(undefined);
        inner.getConsumableNotes.mockReturnValue(query.promise);
        const midenClient = new MidenClient(inner, getWasm);
        const settled = vi.fn();
        const wait = midenClient.notes.waitFor({
          account: ACC,
          timeout: 0,
          interval: 2_147_483_647,
        });
        void wait.then(settled, settled);

        await vi.advanceTimersByTimeAsync(0);
        expect(inner.getConsumableNotes).toHaveBeenCalledOnce();
        midenClient.terminate();
        await vi.advanceTimersByTimeAsync(0);
        expect(settled).not.toHaveBeenCalled();

        query.resolve(hasPayment ? [consumableNote("payment")] : []);
        await vi.advanceTimersByTimeAsync(0);
        expect(settled).toHaveBeenCalledOnce();
        if (hasPayment) {
          expect(names(await wait)).toEqual(["payment"]);
        } else {
          await expect(wait).rejects.toThrow("Client terminated");
        }
        expect(vi.getTimerCount()).toBe(0);
        expect(inner.syncState).toHaveBeenCalledOnce();
      }
    );

    it("propagates a full sync failure without querying notes", async () => {
      const error = new Error("sync failed");
      client.sync.mockRejectedValue(error);
      await expect(makeResource().waitFor({ account: ACC })).rejects.toBe(
        error
      );
      expect(inner.getConsumableNotes).not.toHaveBeenCalled();
    });

    it("propagates a note query failure", async () => {
      const error = new Error("query failed");
      inner.getConsumableNotes.mockRejectedValue(error);
      await expect(makeResource().waitFor({ account: ACC })).rejects.toBe(
        error
      );
      expect(client.sync).toHaveBeenCalledOnce();
    });
  });

  describe("listConsumable", () => {
    it("returns the consumable records unmapped (consumability preserved)", async () => {
      const record = {
        inputNoteRecord: vi.fn(),
        noteConsumability: vi.fn(),
      };
      inner.getConsumableNotes.mockResolvedValue([record]);
      const resource = makeResource();
      const result = await resource.listConsumable({ account: "0xacc" });
      expect(client.assertNotTerminated).toHaveBeenCalledOnce();
      // Unlike listAvailable, the record itself is returned so callers can read
      // noteConsumability(), so it must not be mapped to inputNoteRecord().
      expect(result).toEqual([record]);
      expect(record.inputNoteRecord).not.toHaveBeenCalled();
    });

    it("returns block-locked notes, which listAvailable drops", async () => {
      // The reason this method exists, and the escape hatch the breaking
      // listAvailable change points at.
      const now = consumableNote("nowRecord");
      const locked = consumableNote("lockedRecord", 12345);
      inner.getConsumableNotes.mockResolvedValue([now, locked]);
      const resource = makeResource();
      expect(await resource.listConsumable({ account: ACC })).toEqual([
        now,
        locked,
      ]);
      // Same input, opposite contract.
      inner.getConsumableNotes.mockResolvedValue([now, locked]);
      expect(names(await resource.listAvailable({ account: ACC }))).toEqual([
        "nowRecord",
      ]);
    });

    it("returns notes running other scripts, which listAvailable drops", async () => {
      const payment = consumableNote("p2id");
      const order = consumableNote("pswapOrder", null, PSWAP_ROOT);
      inner.getConsumableNotes.mockResolvedValue([payment, order]);
      const resource = makeResource();
      expect(await resource.listConsumable({ account: ACC })).toEqual([
        payment,
        order,
      ]);
      inner.getConsumableNotes.mockResolvedValue([payment, order]);
      expect(names(await resource.listAvailable({ account: ACC }))).toEqual([
        "p2id",
      ]);
    });

    it("passes undefined to getConsumableNotes when account is omitted", async () => {
      inner.getConsumableNotes.mockResolvedValue([]);
      const resource = makeResource();
      await resource.listConsumable();
      expect(inner.getConsumableNotes).toHaveBeenCalledWith(undefined);
    });

    it("treats null account as 'all accounts' (matches underlying API)", async () => {
      inner.getConsumableNotes.mockResolvedValue([]);
      const resource = makeResource();
      await resource.listConsumable({ account: null });
      expect(inner.getConsumableNotes).toHaveBeenCalledWith(undefined);
    });

    it("resolves the account ref when provided", async () => {
      inner.getConsumableNotes.mockResolvedValue([]);
      const resource = makeResource();
      await resource.listConsumable({ account: "mBech32Account" });
      expect(wasm.AccountId.fromBech32).toHaveBeenCalledWith("mBech32Account");
    });

    it("moves an SDK-created hex AccountId into getConsumableNotes", async () => {
      wasm.AccountId.fromHex.mockImplementation(
        (hex) => new FakeAccountId(hex)
      );
      inner.getConsumableNotes = consumeAccountId([]);

      await makeResource().listConsumable({ account: ACC });

      const created = wasm.AccountId.fromHex.mock.results.map(
        ({ value }) => value
      );
      expect(created).toHaveLength(1);
      expect(inner.getConsumableNotes.mock.calls[0][0]).toBe(created[0]);
      expect(created[0].freed).toBe(true);
    });

    it("leaves the caller's AccountId usable across calls", async () => {
      // getConsumableNotes takes the AccountId by value and frees it. A freed
      // handle reaches Rust as None, which lists every account's notes.
      inner.getConsumableNotes = consumeAccountId([]);
      wasm.AccountId.fromHex = vi.fn((hex) => new FakeAccountId(hex));
      const resource = makeResource();
      const mine = new FakeAccountId(ACC);
      await resource.listConsumable({ account: mine });
      await resource.listConsumable({ account: mine });
      expect(mine.freed).toBe(false);
      const [first, second] = inner.getConsumableNotes.mock.calls.map(
        ([id]) => id
      );
      expect(first).not.toBe(mine);
      expect(second).not.toBe(mine);
      expect(second.hex).toBe(ACC);
    });
  });

  describe.each(["listAvailable", "listConsumable"])(
    "%s SDK-resolved account references",
    (method) => {
      it.each([
        ["bech32", "mBech32Account"],
        ["Account or AccountHeader", undefined],
      ])(
        "moves the AccountId resolved from %s into getConsumableNotes",
        async (_, ref) => {
          const resolved = new FakeAccountId(ACC);
          wasm.AccountId.fromHex.mockImplementation(
            (hex) => new FakeAccountId(hex)
          );
          wasm.AccountId.fromBech32.mockReturnValue(resolved);
          inner.getConsumableNotes = consumeAccountId([]);

          await makeResource()[method]({
            account: ref ?? { id: () => resolved },
          });

          expect(wasm.AccountId.fromHex).not.toHaveBeenCalled();
          expect(inner.getConsumableNotes.mock.calls[0][0]).toBe(resolved);
          expect(resolved.freed).toBe(true);
        }
      );
    }
  );

  describe("import", () => {
    it("delegates to inner.importNoteFile", async () => {
      inner.importNoteFile.mockResolvedValue("imported");
      const resource = makeResource();
      const result = await resource.import("noteFileData");
      expect(client.assertNotTerminated).toHaveBeenCalledOnce();
      expect(inner.importNoteFile).toHaveBeenCalledWith("noteFileData");
      expect(result).toBe("imported");
    });

    it("propagates rejection", async () => {
      inner.importNoteFile.mockRejectedValue(new Error("import error"));
      const resource = makeResource();
      await expect(resource.import("data")).rejects.toThrow("import error");
    });
  });

  describe("export", () => {
    it("uses Full format by default", async () => {
      inner.exportNoteFile.mockResolvedValue("exportedFile");
      const resource = makeResource();
      const result = await resource.export("0xnoteHex");
      expect(client.assertNotTerminated).toHaveBeenCalledOnce();
      expect(inner.exportNoteFile).toHaveBeenCalledWith("0xnoteHex", "Full");
      expect(result).toBe("exportedFile");
    });

    it("uses provided format", async () => {
      inner.exportNoteFile.mockResolvedValue("exportedFile");
      const resource = makeResource();
      await resource.export("0xnoteHex", { format: "Custom" });
      expect(inner.exportNoteFile).toHaveBeenCalledWith("0xnoteHex", "Custom");
    });

    it("resolves NoteId object via toString/constructor.fromHex", async () => {
      inner.exportNoteFile.mockResolvedValue("exportedFile");
      const noteIdObj = {
        toString: vi.fn().mockReturnValue("0xnoteid"),
        constructor: { fromHex: vi.fn() },
      };
      const resource = makeResource();
      await resource.export(noteIdObj);
      expect(inner.exportNoteFile).toHaveBeenCalledWith("0xnoteid", "Full");
    });
  });

  describe("fetchPrivate", () => {
    it("calls fetchPrivateNotes and guards against a terminated client", async () => {
      inner.fetchPrivateNotes.mockResolvedValue(undefined);
      const resource = makeResource();
      await resource.fetchPrivate();
      expect(client.assertNotTerminated).toHaveBeenCalledOnce();
      expect(inner.fetchPrivateNotes).toHaveBeenCalledOnce();
      expect(inner.fetchPrivateNotes).toHaveBeenCalledWith();
    });

    it("ignores any argument passed by legacy callers", async () => {
      inner.fetchPrivateNotes.mockResolvedValue(undefined);
      const resource = makeResource();
      await resource.fetchPrivate({ mode: "all" });
      expect(inner.fetchPrivateNotes).toHaveBeenCalledOnce();
      expect(inner.fetchPrivateNotes).toHaveBeenCalledWith();
    });

    it("does not call the client when the client is terminated", async () => {
      client.assertNotTerminated.mockImplementation(() => {
        throw new Error("client terminated");
      });
      const resource = makeResource();
      await expect(resource.fetchPrivate()).rejects.toThrow(
        "client terminated"
      );
      expect(inner.fetchPrivateNotes).not.toHaveBeenCalled();
    });

    it("propagates a rejection from the underlying client", async () => {
      inner.fetchPrivateNotes.mockRejectedValue(new Error("transport down"));
      const resource = makeResource();
      await expect(resource.fetchPrivate()).rejects.toThrow("transport down");
    });
  });

  describe("sendPrivate", () => {
    it("sends a Note object directly with its inclusion proof", async () => {
      inner.sendPrivateNote.mockResolvedValue(undefined);
      const noteObj = {
        id: vi.fn().mockReturnValue({ toString: () => "noteid" }),
        assets: vi.fn(),
      };
      const proof = { block: 7 };
      const resource = makeResource();
      await resource.sendPrivate({
        note: noteObj,
        to: "0xrecipient",
        inclusionProof: proof,
      });
      expect(client.assertNotTerminated).toHaveBeenCalledOnce();
      expect(inner.sendPrivateNote).toHaveBeenCalledWith(
        noteObj,
        expect.anything(),
        proof
      );
    });

    it("fetches note by hex string and calls toNote() before sending", async () => {
      const note = { id: vi.fn(), assets: vi.fn(), toNote: vi.fn() };
      const record = {
        toNote: vi.fn().mockReturnValue(note),
      };
      const proof = { block: 3 };
      inner.getInputNote.mockResolvedValue(record);
      inner.sendPrivateNote.mockResolvedValue(undefined);
      const resource = makeResource();
      await resource.sendPrivate({
        note: "0xnoteHex",
        to: "0xrecipient",
        inclusionProof: proof,
      });
      expect(inner.getInputNote).toHaveBeenCalledWith("0xnoteHex");
      expect(record.toNote).toHaveBeenCalledOnce();
      expect(inner.sendPrivateNote).toHaveBeenCalledWith(
        note,
        expect.anything(),
        proof
      );
    });

    it("throws when inclusionProof is missing", async () => {
      const resource = makeResource();
      await expect(
        resource.sendPrivate({
          note: { id: vi.fn(), assets: vi.fn() },
          to: "0xrec",
        })
      ).rejects.toThrow("inclusionProof");
      expect(inner.sendPrivateNote).not.toHaveBeenCalled();
    });

    it("throws when note not found by hex", async () => {
      inner.getInputNote.mockResolvedValue(undefined);
      const resource = makeResource();
      const proof = { block: 1 };
      await expect(
        resource.sendPrivate({
          note: "0xmissing",
          to: "0xrec",
          inclusionProof: proof,
        })
      ).rejects.toThrow("Note not found: 0xmissing");
    });

    it("resolves bech32 'to' address", async () => {
      inner.sendPrivateNote.mockResolvedValue(undefined);
      const noteObj = {
        id: vi.fn(),
        assets: vi.fn(),
      };
      const proof = { block: 0 };
      const resource = makeResource();
      await resource.sendPrivate({
        note: noteObj,
        to: "mBech32Address",
        inclusionProof: proof,
      });
      expect(wasm.Address.fromBech32).toHaveBeenCalledWith("mBech32Address");
    });
  });

  describe("screen", () => {
    const note = { id: () => "note" };

    it("screens against every tracked account without an account", async () => {
      const entries = [{ entry: 1 }];
      inner.getNoteConsumability.mockResolvedValue(entries);
      const resource = makeResource();
      expect(await resource.screen(note)).toBe(entries);
      expect(client.assertNotTerminated).toHaveBeenCalledOnce();
      expect(inner.getNoteConsumability).toHaveBeenCalledWith(note);
      expect(inner.getNoteConsumabilityForAccount).not.toHaveBeenCalled();
    });

    it("screens against the resolved account when one is given", async () => {
      const entries = [{ entry: 2 }];
      inner.getNoteConsumabilityForAccount.mockResolvedValue(entries);
      const resource = makeResource();
      expect(await resource.screen(note, { account: "0xacc" })).toBe(entries);
      expect(wasm.AccountId.fromHex).toHaveBeenCalledWith("0xacc");
      expect(inner.getNoteConsumabilityForAccount).toHaveBeenCalledWith(
        note,
        expect.objectContaining({ hex: "0xacc" })
      );
      expect(inner.getNoteConsumability).not.toHaveBeenCalled();
    });
  });

  describe("sendPrivateOutput", () => {
    it("relays an output note by id (the client reads the stored inclusion proof)", async () => {
      inner.sendPrivateOutputNote.mockResolvedValue(undefined);
      const resource = makeResource();
      await resource.sendPrivateOutput({
        noteId: "0xoutputNote",
        to: "0xrecipient",
      });
      expect(client.assertNotTerminated).toHaveBeenCalledOnce();
      expect(inner.sendPrivateOutputNote).toHaveBeenCalledWith(
        "0xoutputNote",
        expect.anything()
      );
    });

    it("resolves bech32 'to' address", async () => {
      inner.sendPrivateOutputNote.mockResolvedValue(undefined);
      const resource = makeResource();
      await resource.sendPrivateOutput({
        noteId: "0xoutputNote",
        to: "mBech32Address",
      });
      expect(wasm.Address.fromBech32).toHaveBeenCalledWith("mBech32Address");
    });
  });
});
