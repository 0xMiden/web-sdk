import { describe, it, expect, afterEach, vi, beforeEach } from "vitest";
import { openDatabase, getDatabase } from "./schema.js";
import {
  getCodeTreeStamp,
  getCodeTreeState,
  getProcedure,
  getProcedureCount,
  getProcedureRoots,
  insertProcedures,
  type CodeForestInput,
} from "./code.js";
import { CODE_REGISTRY_EPOCH_KEY } from "./schema.js";
import { uint8ArrayToBase64 } from "./utils.js";

let dbCounter = 0;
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
  const name = `test-code-${++dbCounter}-${Date.now()}`;
  await openDatabase(name, "0.1.0");
  openDbIds.push(name);
  return name;
}

function forest(
  commitment: string,
  procedureRoots: string[],
  byte: number
): CodeForestInput {
  return { commitment, mast: new Uint8Array([byte]), procedureRoots };
}

describe("code registry", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns the forest of a registered procedure", async () => {
    const dbId = await openTestDb();
    await insertProcedures(dbId, [forest("0xf1", ["0xa", "0xb"], 1)]);

    const expected = { mast: uint8ArrayToBase64(new Uint8Array([1])) };
    expect(await getProcedure(dbId, "0xa")).toEqual(expected);
    expect(await getProcedure(dbId, "0xb")).toEqual(expected);
    expect(await getProcedure(dbId, "0xc")).toBeNull();
    expect(await getProcedureRoots(dbId)).toEqual(["0xa", "0xb"]);
    expect(await getProcedureCount(dbId)).toBe(2);
  });

  it("keeps the first forest of a procedure that two forests share", async () => {
    const dbId = await openTestDb();
    await insertProcedures(dbId, [
      forest("0xf1", ["0xa", "0xshared"], 1),
      forest("0xf2", ["0xb", "0xshared"], 2),
    ]);

    const first = uint8ArrayToBase64(new Uint8Array([1]));
    const second = uint8ArrayToBase64(new Uint8Array([2]));
    expect((await getProcedure(dbId, "0xshared"))?.mast).toBe(first);
    expect((await getProcedure(dbId, "0xb"))?.mast).toBe(second);
  });

  it("keeps a forest that is already stored", async () => {
    const dbId = await openTestDb();
    await insertProcedures(dbId, [forest("0xf1", ["0xa"], 1)]);
    await insertProcedures(dbId, [forest("0xf1", ["0xa", "0xb"], 9)]);

    const db = getDatabase(dbId);
    expect(await db.codeMastForests.count()).toBe(1);
    expect((await getProcedure(dbId, "0xb"))?.mast).toBe(
      uint8ArrayToBase64(new Uint8Array([1]))
    );
  });

  it("skips writing a new forest when all of its roots are already registered", async () => {
    const dbId = await openTestDb();
    await insertProcedures(dbId, [forest("0xf1", ["0xa", "0xb"], 1)]);
    await insertProcedures(dbId, [forest("0xf2", ["0xa", "0xb"], 2)]);

    const db = getDatabase(dbId);
    expect(await db.codeMastForests.count()).toBe(1);
    expect(await db.codeMastForests.get("0xf2")).toBeUndefined();
    expect((await getProcedure(dbId, "0xa"))?.mast).toBe(
      uint8ArrayToBase64(new Uint8Array([1]))
    );
  });

  it("changes nothing when the same forests are added twice", async () => {
    const dbId = await openTestDb();
    const db = getDatabase(dbId);
    const forests = [
      {
        commitment: "0xf1",
        mast: new Uint8Array([1]),
        procedureRoots: ["0xa"],
      },
      {
        commitment: "0xf2",
        mast: new Uint8Array([2]),
        procedureRoots: ["0xa", "0xb"],
      },
    ];
    const rows = async () => ({
      forests: await db.codeMastForests.toArray(),
      procedures: await db.codeProcedures.toArray(),
    });

    await insertProcedures(dbId, forests);
    const afterFirst = await rows();
    await insertProcedures(dbId, forests);

    expect(await rows()).toEqual(afterFirst);
    expect(afterFirst.forests).toHaveLength(2);
    expect(afterFirst.procedures).toHaveLength(2);
  });

  it("adds no forest when one of them fails", async () => {
    const dbId = await openTestDb();
    const db = getDatabase(dbId);
    const bulkAdd = db.codeProcedures.bulkAdd.bind(db.codeProcedures);
    let calls = 0;
    vi.spyOn(db.codeProcedures, "bulkAdd").mockImplementation((...args) => {
      calls += 1;
      if (calls === 2) {
        throw new Error("write failed");
      }
      return bulkAdd(...args);
    });

    await expect(
      insertProcedures(dbId, [
        {
          commitment: "0xf1",
          mast: new Uint8Array([1]),
          procedureRoots: ["0xa"],
        },
        {
          commitment: "0xf2",
          mast: new Uint8Array([2]),
          procedureRoots: ["0xb"],
        },
      ])
    ).rejects.toThrow("write failed");

    vi.mocked(db.codeProcedures.bulkAdd).mockRestore();
    expect(await db.codeMastForests.count()).toBe(0);
    expect(await getProcedureRoots(dbId)).toEqual([]);
  });

  it("handles empty input", async () => {
    const dbId = await openTestDb();

    await insertProcedures(dbId, []);

    expect(await getProcedureRoots(dbId)).toEqual([]);
    expect(await getProcedureCount(dbId)).toBe(0);
  });

  it("reads procedure count, roots, and import epoch consistently", async () => {
    const dbId = await openTestDb();
    await insertProcedures(dbId, [forest("0xf1", ["0xa", "0xb"], 1)]);
    expect(await getCodeTreeStamp(dbId)).toEqual({ count: 2, epoch: "" });
    expect(await getCodeTreeState(dbId)).toEqual({
      roots: ["0xa", "0xb"],
      epoch: "",
    });

    const epoch = "epoch-1";
    await getDatabase(dbId).clientConfig.put({
      key: CODE_REGISTRY_EPOCH_KEY,
      value: new TextEncoder().encode(epoch),
    });
    expect(await getCodeTreeStamp(dbId)).toEqual({ count: 2, epoch });
    expect(await getCodeTreeState(dbId)).toEqual({
      roots: ["0xa", "0xb"],
      epoch,
    });
  });

  it("rethrows errors of an unknown database", async () => {
    await expect(getProcedure("missing-db", "0xa")).rejects.toThrow();
    await expect(getProcedureRoots("missing-db")).rejects.toThrow();
    await expect(getProcedureCount("missing-db")).rejects.toThrow();
    await expect(getCodeTreeStamp("missing-db")).rejects.toThrow();
    await expect(getCodeTreeState("missing-db")).rejects.toThrow();
    await expect(insertProcedures("missing-db", [])).rejects.toThrow();
  });
});
