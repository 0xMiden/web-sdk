import { afterEach, expect, it, vi } from "vitest";

vi.mock("../../Cargo.toml", () => ({}));
vi.mock("../wasm.js", () => ({
  default: async () => ({
    resolveStoreName: (_nodeUrl, storeName) => storeName,
  }),
}));

import { MidenClient, WasmWebClient } from "../index.js";
import { WorkerAction } from "../constants.js";
import { createWasmWebClient } from "../node/client-factory.js";

const STORE = "storage-continuity-test";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each([false, true])(
  "forwards IndexedDB options to browser WASM with external keystore %s",
  async (external) => {
    const wasm = {
      createClient: vi.fn(async () => {}),
      createClientWithExternalKeystore: vi.fn(async () => {}),
    };
    vi.spyOn(WasmWebClient.prototype, "getWasmWebClient").mockResolvedValue(
      wasm
    );
    const onFailure = vi.fn();
    const keystore = external
      ? { getKey: vi.fn(), insertKey: vi.fn(), sign: vi.fn() }
      : undefined;
    const client = await MidenClient.create({
      rpcUrl: "testnet",
      storeName: STORE,
      useWorker: false,
      keystore,
      indexedDb: { durability: "strict", onFailure },
    });

    try {
      const creation = external
        ? wasm.createClientWithExternalKeystore
        : wasm.createClient;
      expect(creation.mock.calls[0].at(-1)).toMatchObject({
        durability: "strict",
        onFailure: expect.any(Function),
      });
    } finally {
      client.terminate();
    }
  }
);

it("forwards sanitized IndexedDB failures from the method worker", async () => {
  let worker;
  vi.stubGlobal(
    "Worker",
    class {
      messages = [];
      listeners = new Map();

      constructor() {
        worker = this;
      }
      addEventListener(name, listener) {
        this.listeners.set(name, listener);
      }
      postMessage(message) {
        this.messages.push(structuredClone(message));
      }
      emit(data) {
        return this.listeners.get("message")({ data });
      }
      terminate() {}
    }
  );
  vi.spyOn(console, "log").mockImplementation(() => {});
  const onFailure = vi.fn();
  const client = new WasmWebClient(
    "rpc",
    "transport",
    undefined,
    STORE,
    undefined,
    undefined,
    undefined,
    undefined,
    true,
    { indexedDb: { durability: "strict", onFailure } }
  );
  await worker.emit({ loaded: true });
  await Promise.resolve();
  try {
    const init = worker.messages.find(
      ({ action }) => action === WorkerAction.INIT
    );
    expect.soft(init?.args.at(-1)).toEqual({
      indexedDb: { durability: "strict", notify: true },
    });

    const failure = { phase: "commit", kind: "io", errorName: "UnknownError" };
    await worker.emit({
      action: "indexedDbFailure",
      failure: { ...failure, message: "private note data" },
    });
    expect(onFailure).toHaveBeenCalledExactlyOnceWith(failure);
  } finally {
    client.terminate();
  }
});

it("rejects browser-only IndexedDB options in the Node factory", async () => {
  const createClient = vi.fn(async () => {});
  const factory = createWasmWebClient(
    {
      WebClient: class {
        createClient = createClient;
      },
    },
    { dataDir: "/unused" }
  );
  await expect(
    factory.createClient(
      "rpc",
      undefined,
      undefined,
      STORE,
      undefined,
      undefined,
      { indexedDb: { durability: "strict" } }
    )
  ).rejects.toThrow(/indexedDb.*Node/);
  expect(createClient).not.toHaveBeenCalled();
});

it("uses the native commitment lookup without fetching the full note list", async () => {
  const commitment = "0x" + "01".repeat(32);
  const wasm = {
    NoteFilterTypes: { All: 0, DetailsCommitments: 1 },
    NoteFilter: class {
      constructor(type, ids, roots, nullifiers, commitments) {
        Object.assign(this, { type, ids, roots, nullifiers, commitments });
      }
    },
    Word: { fromHex: vi.fn((value) => ({ value })) },
  };
  const inner = { getInputNotes: vi.fn().mockResolvedValue(["note"]) };
  const client = new MidenClient(inner, async () => wasm);
  await expect(
    client.notes.list({ detailsCommitments: [commitment] })
  ).resolves.toEqual(["note"]);
  expect(inner.getInputNotes).toHaveBeenCalledWith({
    type: 1,
    ids: undefined,
    roots: undefined,
    nullifiers: undefined,
    commitments: [{ value: commitment }],
  });
});

it("passes the exclusive cursor and a bounded limit to the native page reader", async () => {
  const cursor = "0x" + "01".repeat(32);
  const inner = { getInputNotesPage: vi.fn().mockResolvedValue(["next"]) };
  const client = new MidenClient(inner, async () => ({ platform: "browser" }));
  // Report missing behavior as an assertion failure, even on a frozen SDK.
  expect(typeof client.notes.listPage).toBe("function");
  await expect(
    client.notes.listPage({ after: cursor, limit: 16 })
  ).resolves.toEqual(["next"]);
  expect(inner.getInputNotesPage).toHaveBeenCalledWith(cursor, 16);
  await expect(client.notes.listPage({ limit: 257 })).rejects.toThrow(
    RangeError
  );
  expect(inner.getInputNotesPage).toHaveBeenCalledTimes(1);
});
