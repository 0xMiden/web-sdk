import { afterEach, describe, expect, it, vi } from "vitest";

import {
  insertBlockHeader,
  insertPartialBlockchainNodes,
  getBlockHeaders,
  getTrackedBlockHeaders,
  getTrackedBlockHeaderNumbers,
  getPartialBlockchainNodesAll,
  getPartialBlockchainNodes,
  getPartialBlockchainNodesUpToInOrderIndex,
  pruneIrrelevantBlocks,
} from "./chainData.js";
import { getDatabase, openDatabase } from "./schema.js";
import { uniqueDbName } from "./test-utils.js";

// Track opened DB ids for per-test cleanup so suites don't leak state into
// each other (fake-indexeddb is process-global).
const openDbIds: string[] = [];

afterEach(async () => {
  for (const dbId of openDbIds) {
    const db = getDatabase(dbId);
    db.dexie.close();
    await db.dexie.delete();
  }
  openDbIds.length = 0;
});

async function openTestDb(): Promise<string> {
  const name = uniqueDbName();
  await openDatabase(name, "0.1.0");
  openDbIds.push(name);
  return name;
}

const BLOCK_NUM = 100;
const HEADER_V1 = new Uint8Array([1, 2, 3]);
const HEADER_V2 = new Uint8Array([9, 9, 9]);

describe("insertBlockHeader: add-if-not-exists semantics", () => {
  it("inserts a brand-new row when none exists (genesis path)", async () => {
    const dbId = await openTestDb();

    await insertBlockHeader(dbId, BLOCK_NUM, HEADER_V1, false, [], []);

    const stored = await getDatabase(dbId).blockHeaders.get(BLOCK_NUM);
    expect(stored).toBeDefined();
    expect(stored!.header).toEqual(HEADER_V1);
    expect(stored!.hasClientNotes).toBe("false");
  });

  it("does NOT overwrite the existing header when called a second time for the same block", async () => {
    const dbId = await openTestDb();

    // Step 1: first insert stores header V1.
    await insertBlockHeader(dbId, BLOCK_NUM, HEADER_V1, false, [], []);

    // Step 2: second insert with a different payload must NOT replace V1.
    await insertBlockHeader(dbId, BLOCK_NUM, HEADER_V2, true, [], []);

    const stored = await getDatabase(dbId).blockHeaders.get(BLOCK_NUM);
    expect(stored!.header).toEqual(HEADER_V1);
  });

  it("upgrades has_client_notes from false to true on a second call (matches SQLite set_block_header_has_client_notes)", async () => {
    // Scenario: block N was synced as irrelevant (hasClientNotes=false).
    // Later a private note with inclusion block N arrives via the transport
    // layer, `get_and_store_authenticated_block` fires with hasClientNotes=true.
    // SQLite does an explicit upgrade after its INSERT OR IGNORE; the IndexedDB
    // path must match or `get_tracked_block_header_numbers` misses this block.
    const dbId = await openTestDb();

    await insertBlockHeader(dbId, BLOCK_NUM, HEADER_V1, false, [], []);

    let stored = await getDatabase(dbId).blockHeaders.get(BLOCK_NUM);
    expect(stored!.hasClientNotes).toBe("false");

    // Second insert with hasClientNotes=true.
    await insertBlockHeader(
      dbId,
      BLOCK_NUM,
      HEADER_V2, // (ignored — header stays HEADER_V1)
      true,
      [],
      []
    );

    stored = await getDatabase(dbId).blockHeaders.get(BLOCK_NUM);
    // Header preserved...
    expect(stored!.header).toEqual(HEADER_V1);
    // ...but has_client_notes upgraded to true.
    expect(stored!.hasClientNotes).toBe("true");
  });

  it("does NOT downgrade has_client_notes from true to false on a second call with false", async () => {
    // Mirror SQLite's semantics: `set_block_header_has_client_notes` only sets
    // the flag to true; there is no downgrade path. Once a block is known to
    // contain a client note, subsequent writes should not flip that back.
    const dbId = await openTestDb();

    await insertBlockHeader(dbId, BLOCK_NUM, HEADER_V1, true, [], []);

    await insertBlockHeader(dbId, BLOCK_NUM, HEADER_V2, false, [], []);

    const stored = await getDatabase(dbId).blockHeaders.get(BLOCK_NUM);
    expect(stored!.hasClientNotes).toBe("true");
  });
});

describe("insertBlockHeader: MMR nodes + atomicity", () => {
  it("persists the header and its MMR nodes atomically", async () => {
    const dbId = await openTestDb();
    const db = getDatabase(dbId);

    // Header and its nodes are stored together.
    await insertBlockHeader(
      dbId,
      4,
      HEADER_V1,
      false,
      ["10", "20"],
      ["0xa", "0xb"]
    );
    expect((await db.blockHeaders.get(4))!.header).toEqual(HEADER_V1);
    expect((await db.partialBlockchainNodes.get(10))!.node).toBe("0xa");

    // A conflicting node write fails and rolls back the header (one transaction).
    await expect(
      insertBlockHeader(dbId, 5, HEADER_V2, true, ["10"], ["0xz"])
    ).rejects.toThrow("Refusing to overwrite partial blockchain node 10");
    expect(await db.blockHeaders.get(5)).toBeUndefined();
  });
});

// ============================================================
// insertPartialBlockchainNodes
// ============================================================
describe("insertPartialBlockchainNodes", () => {
  it("inserts nodes and retrieves them", async () => {
    const dbId = await openTestDb();
    await insertPartialBlockchainNodes(
      dbId,
      ["1", "2", "3"],
      ["0xnode1", "0xnode2", "0xnode3"]
    );
    const db = getDatabase(dbId);
    const all = await db.partialBlockchainNodes.toArray();
    expect(all).toHaveLength(3);
  });

  it("no-ops when ids array is empty", async () => {
    const dbId = await openTestDb();
    await insertPartialBlockchainNodes(dbId, [], []);
    const db = getDatabase(dbId);
    const all = await db.partialBlockchainNodes.toArray();
    expect(all).toHaveLength(0);
  });

  it("rejects when ids and nodes arrays have different lengths", async () => {
    const dbId = await openTestDb();
    // The error is thrown, caught by the catch block, then re-thrown by
    // logWebStoreError — so the outer promise rejects.
    await expect(
      insertPartialBlockchainNodes(dbId, ["1", "2"], ["0xnode1"])
    ).rejects.toThrow("ids and nodes arrays must be of the same length");
  });

  it("accepts re-inserting the same node index with the same value", async () => {
    const dbId = await openTestDb();
    await insertPartialBlockchainNodes(dbId, ["1"], ["0xsame"]);
    await insertPartialBlockchainNodes(dbId, ["1"], ["0xsame"]);
    const db = getDatabase(dbId);
    const node = await db.partialBlockchainNodes.get(1);
    expect(node!.node).toBe("0xsame");
    const all = await db.partialBlockchainNodes.toArray();
    expect(all).toHaveLength(1);
  });

  it("rejects a conflicting write and keeps the stored value", async () => {
    const dbId = await openTestDb();
    await insertPartialBlockchainNodes(dbId, ["1"], ["0xold"]);
    await expect(
      insertPartialBlockchainNodes(dbId, ["1"], ["0xnew"])
    ).rejects.toThrow("Refusing to overwrite partial blockchain node 1");
    const db = getDatabase(dbId);
    const node = await db.partialBlockchainNodes.get(1);
    expect(node!.node).toBe("0xold");
  });

  it("deduplicates identical node indexes within a single insert", async () => {
    const dbId = await openTestDb();
    await insertPartialBlockchainNodes(dbId, ["1", "1"], ["0xnode", "0xnode"]);
    const db = getDatabase(dbId);
    const all = await db.partialBlockchainNodes.toArray();
    expect(all).toEqual([{ id: 1, node: "0xnode" }]);
  });

  it("rejects conflicting node indexes within a single insert", async () => {
    const dbId = await openTestDb();
    await expect(
      insertPartialBlockchainNodes(dbId, ["1", "1"], ["0xold", "0xnew"])
    ).rejects.toThrow(
      "Conflicting partial blockchain node 1 within the same write"
    );
    const db = getDatabase(dbId);
    expect(await db.partialBlockchainNodes.count()).toBe(0);
  });

  it("inserts only the missing nodes when some indexes already exist", async () => {
    const dbId = await openTestDb();
    await insertPartialBlockchainNodes(dbId, ["1"], ["0xnode1"]);
    await insertPartialBlockchainNodes(
      dbId,
      ["1", "2"],
      ["0xnode1", "0xnode2"]
    );
    const db = getDatabase(dbId);
    const all = await db.partialBlockchainNodes.toArray();
    expect(all).toHaveLength(2);
    expect((await db.partialBlockchainNodes.get(2))!.node).toBe("0xnode2");
  });
});

// ============================================================
// getBlockHeaders
// ============================================================
describe("getBlockHeaders", () => {
  it("returns null entries for missing block numbers", async () => {
    const dbId = await openTestDb();
    const results = await getBlockHeaders(dbId, [999]);
    expect(results).toHaveLength(1);
    expect(results![0]).toBeNull();
  });

  it("returns base64-encoded headers for existing blocks", async () => {
    const dbId = await openTestDb();
    await insertBlockHeader(dbId, 1, HEADER_V1, false, [], []);
    await insertBlockHeader(dbId, 2, HEADER_V2, true, [], []);

    const results = await getBlockHeaders(dbId, [1, 2]);
    expect(results).toHaveLength(2);
    expect(results![0]).not.toBeNull();
    expect(results![1]).not.toBeNull();
    expect(results![0]!.blockNum).toBe(1);
    expect(results![1]!.blockNum).toBe(2);
    // Both should be base64 strings
    expect(typeof results![0]!.header).toBe("string");
    expect(results![0]!.hasClientNotes).toBe(false);
    expect(results![1]!.hasClientNotes).toBe(true);
  });

  it("returns empty array for empty block list", async () => {
    const dbId = await openTestDb();
    const results = await getBlockHeaders(dbId, []);
    expect(results).toEqual([]);
  });
});

// ============================================================
// getTrackedBlockHeaders
// ============================================================
describe("getTrackedBlockHeaders", () => {
  it("returns only blocks with hasClientNotes=true", async () => {
    const dbId = await openTestDb();
    await insertBlockHeader(dbId, 10, HEADER_V1, false, [], []);
    await insertBlockHeader(dbId, 20, HEADER_V2, true, [], []);

    const results = await getTrackedBlockHeaders(dbId);
    expect(results).toHaveLength(1);
    expect(results![0].blockNum).toBe(20);
    expect(results![0].hasClientNotes).toBe(true);
    expect(typeof results![0].header).toBe("string");
  });

  it("returns empty array when no tracked blocks", async () => {
    const dbId = await openTestDb();
    await insertBlockHeader(dbId, 10, HEADER_V1, false, [], []);
    const results = await getTrackedBlockHeaders(dbId);
    expect(results).toEqual([]);
  });
});

// ============================================================
// getTrackedBlockHeaderNumbers
// ============================================================
describe("getTrackedBlockHeaderNumbers", () => {
  it("returns primary keys of tracked blocks only", async () => {
    const dbId = await openTestDb();
    await insertBlockHeader(dbId, 5, HEADER_V1, true, [], []);
    await insertBlockHeader(dbId, 6, HEADER_V2, false, [], []);
    await insertBlockHeader(dbId, 7, HEADER_V1, true, [], []);

    const nums = await getTrackedBlockHeaderNumbers(dbId);
    expect(nums).toHaveLength(2);
    expect(nums).toContain(5);
    expect(nums).toContain(7);
  });

  it("returns empty when no tracked blocks", async () => {
    const dbId = await openTestDb();
    const nums = await getTrackedBlockHeaderNumbers(dbId);
    expect(nums).toEqual([]);
  });
});

// ============================================================
// getPartialBlockchainNodesAll
// ============================================================
describe("getPartialBlockchainNodesAll", () => {
  it("returns empty array when no nodes", async () => {
    const dbId = await openTestDb();
    const result = await getPartialBlockchainNodesAll(dbId);
    expect(result).toEqual([]);
  });

  it("returns all inserted nodes", async () => {
    const dbId = await openTestDb();
    await insertPartialBlockchainNodes(dbId, ["10", "20"], ["0xa", "0xb"]);
    const result = await getPartialBlockchainNodesAll(dbId);
    expect(result).toHaveLength(2);
  });
});

// ============================================================
// getPartialBlockchainNodes
// ============================================================
describe("getPartialBlockchainNodes", () => {
  it("returns nodes for the given ids, filtering undefined for missing", async () => {
    const dbId = await openTestDb();
    await insertPartialBlockchainNodes(
      dbId,
      ["1", "3"],
      ["0xnode1", "0xnode3"]
    );
    const result = await getPartialBlockchainNodes(dbId, ["1", "2", "3"]);
    // id 2 is missing → filtered out
    expect(result).toHaveLength(2);
    const ids = result!.map((n) => n!.id);
    expect(ids).toContain(1);
    expect(ids).toContain(3);
  });

  it("returns empty array when none of the requested ids exist", async () => {
    const dbId = await openTestDb();
    const result = await getPartialBlockchainNodes(dbId, ["99", "100"]);
    expect(result).toEqual([]);
  });
});

// ============================================================
// getPartialBlockchainNodesUpToInOrderIndex
// ============================================================
describe("getPartialBlockchainNodesUpToInOrderIndex", () => {
  it("returns nodes with id <= maxIndex", async () => {
    const dbId = await openTestDb();
    await insertPartialBlockchainNodes(
      dbId,
      ["1", "2", "3", "4", "5"],
      ["0xa", "0xb", "0xc", "0xd", "0xe"]
    );
    const result = await getPartialBlockchainNodesUpToInOrderIndex(dbId, "3");
    expect(result).toHaveLength(3);
    const ids = result!.map((n) => n.id);
    expect(ids).toContain(1);
    expect(ids).toContain(2);
    expect(ids).toContain(3);
    expect(ids).not.toContain(4);
  });

  it("returns empty when no nodes exist below threshold", async () => {
    const dbId = await openTestDb();
    await insertPartialBlockchainNodes(dbId, ["10", "20"], ["0xa", "0xb"]);
    const result = await getPartialBlockchainNodesUpToInOrderIndex(dbId, "5");
    expect(result).toEqual([]);
  });
});

// ============================================================
// pruneIrrelevantBlocks
// ============================================================
describe("pruneIrrelevantBlocks", () => {
  it("deletes non-tracked non-sync-height non-genesis blocks", async () => {
    const dbId = await openTestDb();
    const db = getDatabase(dbId);

    // Insert sync height = 10 (default populate gives block 0)
    await db.chainAnchors.put({ blockNum: 10, peaks: new Uint8Array() });

    // Block 0 (genesis), block 5 (irrelevant), block 10 (sync height), block 20 (tracked)
    await insertBlockHeader(dbId, 0, HEADER_V1, false, [], []);
    await insertBlockHeader(dbId, 5, HEADER_V1, false, [], []); // should be pruned
    await insertBlockHeader(dbId, 10, HEADER_V1, false, [], []); // sync height, keep
    await insertBlockHeader(dbId, 20, HEADER_V2, true, [], []); // tracked, keep

    await pruneIrrelevantBlocks(dbId, [], []);

    const remaining = await db.blockHeaders.toArray();
    const blockNums = remaining.map((r) => r.blockNum);
    expect(blockNums).not.toContain(5);
    expect(blockNums).toContain(0);
    expect(blockNums).toContain(10);
    expect(blockNums).toContain(20);
  });

  it("untracks listed blocks then prunes them", async () => {
    const dbId = await openTestDb();
    const db = getDatabase(dbId);

    await db.chainAnchors.put({ blockNum: 10, peaks: new Uint8Array() });
    await insertBlockHeader(dbId, 0, HEADER_V1, false, [], []);
    await insertBlockHeader(dbId, 7, HEADER_V1, true, [], []); // tracked, will untrack
    await insertBlockHeader(dbId, 10, HEADER_V1, false, [], []);
    await insertBlockHeader(dbId, 20, HEADER_V2, true, [], []);

    await pruneIrrelevantBlocks(dbId, [7], []);

    const remaining = await db.blockHeaders.toArray();
    const blockNums = remaining.map((r) => r.blockNum);
    expect(blockNums).not.toContain(7); // untracked then pruned
    expect(blockNums).toContain(20); // still tracked
  });

  it("removes listed MMR authentication nodes", async () => {
    const dbId = await openTestDb();
    const db = getDatabase(dbId);

    await db.chainAnchors.put({ blockNum: 10, peaks: new Uint8Array() });
    await insertPartialBlockchainNodes(
      dbId,
      ["1", "2", "3"],
      ["0xa", "0xb", "0xc"]
    );

    await pruneIrrelevantBlocks(dbId, [], ["1", "3"]);

    const nodes = await db.partialBlockchainNodes.toArray();
    const ids = nodes.map((n) => Number(n.id));
    expect(ids).not.toContain(1);
    expect(ids).toContain(2);
    expect(ids).not.toContain(3);
  });

  it("keeps the chain anchors of the heights it prunes", async () => {
    const dbId = await openTestDb();
    const db = getDatabase(dbId);

    const peaksAt5 = new Uint8Array([5]);
    const peaksAt10 = new Uint8Array([10]);
    await db.chainAnchors.bulkPut([
      { blockNum: 5, peaks: peaksAt5 },
      { blockNum: 10, peaks: peaksAt10 },
    ]);
    await insertBlockHeader(dbId, 0, HEADER_V1, false, [], []);
    await insertBlockHeader(dbId, 5, HEADER_V1, false, [], []); // past sync height, pruned
    await insertBlockHeader(dbId, 10, HEADER_V1, false, [], []);

    await pruneIrrelevantBlocks(dbId, [], []);

    const blockNums = (await db.blockHeaders.toArray()).map((r) => r.blockNum);
    expect(blockNums).toEqual([0, 10]);
    // The peaks of a past sync height cannot be rebuilt from the headers, so header pruning
    // leaves them alone.
    expect(await db.chainAnchors.toArray()).toEqual([
      { blockNum: 0, peaks: new Uint8Array() },
      { blockNum: 5, peaks: peaksAt5 },
      { blockNum: 10, peaks: peaksAt10 },
    ]);
  });

  it("reads syncHeight from chainAnchors inside the readwrite transaction", async () => {
    const dbId = await openTestDb();
    const db = getDatabase(dbId);
    await db.chainAnchors.put({ blockNum: 10, peaks: new Uint8Array() });
    await insertBlockHeader(dbId, 0, HEADER_V1, false, [], []);
    await insertBlockHeader(dbId, 10, HEADER_V1, false, [], []);

    const origTransaction = db.dexie.transaction.bind(db.dexie);
    let capturedTables: string[] = [];
    const txSpy = vi
      .spyOn(db.dexie, "transaction")
      .mockImplementation((mode, tables, callback) => {
        if (Array.isArray(tables)) {
          capturedTables = tables.map((t: any) => t.name);
        }
        return origTransaction(mode, tables, callback);
      });

    try {
      await pruneIrrelevantBlocks(dbId, [], []);
    } finally {
      txSpy.mockRestore();
    }

    expect(capturedTables).toContain("chainAnchors");
  });

  it("rejects when the chainAnchors table is empty", async () => {
    const dbId = await openTestDb();
    const db = getDatabase(dbId);

    // Delete the genesis anchor that the 'populate' hook seeded.
    await db.chainAnchors.clear();

    // logWebStoreError re-throws, so the promise rejects
    await expect(pruneIrrelevantBlocks(dbId, [], [])).rejects.toThrow(
      "SyncHeight is undefined"
    );
  });
});

// ============================================================
// Error-path coverage: catch blocks call logWebStoreError (re-throws)
// Passing an unregistered dbId exercises the catch body in each function.
// ============================================================
const BAD_DB = "does-not-exist-chaindata";

describe("error paths: unregistered dbId re-throws", () => {
  it("insertBlockHeader rejects on bad dbId", async () => {
    await expect(
      insertBlockHeader(BAD_DB, 1, new Uint8Array([1]), false, [], [])
    ).rejects.toThrow();
  });

  it("insertPartialBlockchainNodes rejects on bad dbId (empty ids are a no-op before db access)", async () => {
    // Non-empty ids will hit getDatabase, which throws
    await expect(
      insertPartialBlockchainNodes(BAD_DB, ["1"], ["0xnode"])
    ).rejects.toThrow();
  });

  it("getBlockHeaders rejects on bad dbId", async () => {
    await expect(getBlockHeaders(BAD_DB, [1])).rejects.toThrow();
  });

  it("getTrackedBlockHeaders rejects on bad dbId", async () => {
    await expect(getTrackedBlockHeaders(BAD_DB)).rejects.toThrow();
  });

  it("getTrackedBlockHeaderNumbers rejects on bad dbId", async () => {
    await expect(getTrackedBlockHeaderNumbers(BAD_DB)).rejects.toThrow();
  });

  it("getPartialBlockchainNodesAll rejects on bad dbId", async () => {
    await expect(getPartialBlockchainNodesAll(BAD_DB)).rejects.toThrow();
  });

  it("getPartialBlockchainNodes rejects on bad dbId", async () => {
    await expect(getPartialBlockchainNodes(BAD_DB, ["1"])).rejects.toThrow();
  });

  it("getPartialBlockchainNodesUpToInOrderIndex rejects on bad dbId", async () => {
    await expect(
      getPartialBlockchainNodesUpToInOrderIndex(BAD_DB, "5")
    ).rejects.toThrow();
  });

  it("pruneIrrelevantBlocks rejects on bad dbId", async () => {
    await expect(pruneIrrelevantBlocks(BAD_DB, [], [])).rejects.toThrow();
  });
});
