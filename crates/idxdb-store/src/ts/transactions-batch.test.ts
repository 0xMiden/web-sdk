import { describe, it, expect, afterEach } from "vitest";
import { openDatabase, getDatabase } from "./schema.js";
import { applyTransactionBatch } from "./transactions.js";

// Unique DB names to avoid collisions between tests.
let dbCounter = 0;
function uniqueDbName(): string {
  return `test-tx-${++dbCounter}-${Date.now()}`;
}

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

// Build a minimal valid payload for applyTransactionBatch. Short readable
// strings are fine here — the JS layer does not validate data formats (all
// validation happens in the Rust layer before values reach IndexedDB).
// See the same pattern in accounts.test.ts.
function buildPayload(suffix: string) {
  const dummy = new Uint8Array([1, 2, 3]);
  return {
    transactionRecord: {
      id: `tx-${suffix}`,
      details: dummy,
      blockNum: 1,
      statusVariant: 0,
      status: dummy,
    },
    transactionLogs: [],
    accountState: {
      kind: "delta" as const,
      accountId: `0xacc-${suffix}`,
      nonce: "1",
      updatedSlots: [],
      changedMapEntries: [],
      changedAssets: [],
      codeRoot: "0xcode",
      storageRoot: `0xsroot-${suffix}`,
      vaultRoot: `0xvroot-${suffix}`,
      committed: false,
      commitment: `0xcommit-${suffix}`,
    },
    inputNotes: [
      {
        detailsCommitment: `details-${suffix}`,
        noteId: `note-${suffix}`,
        noteAssets: dummy,
        attachments: dummy,
        serialNumber: dummy,
        inputs: dummy,
        noteScriptRoot: `script-root-${suffix}`,
        noteScript: dummy,
        nullifier: `nullifier-${suffix}`,
        createdAt: `0x${suffix}`,
        stateDiscriminant: 0,
        state: dummy,
      },
    ],
    outputNotes: [],
    tags: [],
  };
}

function buildFullPayload(suffix: string) {
  const payload = buildPayload(suffix);
  const code = new Uint8Array([4, 5, 6]);
  return {
    ...payload,
    accountState: {
      kind: "full" as const,
      account: {
        accountId: `0xacc-${suffix}`,
        nonce: "1",
        storageSlots: [],
        storageMapEntries: [],
        assets: [],
        codeRoot: `0xcode-${suffix}`,
        code,
        storageRoot: `0xsroot-${suffix}`,
        vaultRoot: `0xvroot-${suffix}`,
        committed: false,
        accountCommitment: `0xcommit-${suffix}`,
        accountSeed: undefined,
      },
    },
  };
}

describe("applyTransactionBatch atomicity", () => {
  it("commits all writes from a valid 2-payload batch (positive control)", async () => {
    const dbId = await openTestDb();
    const db = getDatabase(dbId);

    await applyTransactionBatch(dbId, [buildPayload("a"), buildPayload("b")]);

    expect(await db.transactions.count()).toBe(2);
    expect(await db.inputNotes.count()).toBe(2);
    expect(await db.latestAccountHeaders.count()).toBe(2);
  });

  it("persists account code with a full-state update", async () => {
    const dbId = await openTestDb();
    const db = getDatabase(dbId);

    await applyTransactionBatch(dbId, [buildFullPayload("full")]);

    expect((await db.accountCodes.get("0xcode-full"))?.code).toEqual(
      new Uint8Array([4, 5, 6])
    );
  });

  it("commits non-empty transaction logs and rolls them back on mid-batch failure", async () => {
    const dbId = await openTestDb();
    const db = getDatabase(dbId);
    const withLog = (suffix: string) => ({
      ...buildFullPayload(suffix),
      transactionLogs: [
        {
          emitter: "0xemit",
          topic: new Uint8Array([1, 2]),
          content: new Uint8Array([3, 4]),
        },
      ],
    });

    let noteCreations = 0;
    const failSecond = () => {
      noteCreations += 1;
      if (noteCreations === 2) {
        throw new Error("simulated Dexie write failure");
      }
    };
    db.inputNotes.hook("creating", failSecond);

    await expect(
      applyTransactionBatch(dbId, [withLog("la"), withLog("lb")])
    ).rejects.toThrow();
    expect(await db.transactionLogs.count()).toBe(0);

    db.inputNotes.hook("creating").unsubscribe(failSecond);
    await applyTransactionBatch(dbId, [withLog("ok")]);
    expect(await db.transactionLogs.count()).toBe(1);
  });

  it("rolls back all writes when a mid-batch write fails", async () => {
    const dbId = await openTestDb();
    const db = getDatabase(dbId);

    // Install a Dexie `creating` hook on inputNotes that throws on the second
    // insert. This simulates a realistic mid-batch Dexie write failure (e.g.
    // quota exceeded, constraint violation) — payload 1 has already written
    // its row before payload 2's inputNote insert fails. If the outer Dexie
    // transaction is truly atomic, payload 1's writes must also roll back.
    let noteCreations = 0;
    db.inputNotes.hook("creating", () => {
      noteCreations += 1;
      if (noteCreations === 2) {
        throw new Error("simulated Dexie write failure");
      }
    });

    await expect(
      applyTransactionBatch(dbId, [
        buildFullPayload("a"),
        buildFullPayload("b"),
      ])
    ).rejects.toThrow();

    expect(await db.transactions.count()).toBe(0);
    expect(await db.inputNotes.count()).toBe(0);
    expect(await db.latestAccountHeaders.count()).toBe(0);
    expect(await db.accountCodes.count()).toBe(0);
    expect(await db.notesScripts.count()).toBe(0);
  });
});
