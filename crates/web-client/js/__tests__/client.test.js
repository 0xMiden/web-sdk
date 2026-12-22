import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkerAction } from "../constants.js";

// `index.js` re-exports the wasm-bindgen surface from `../Cargo.toml`, which
// the node test environment cannot load, and reaches the wasm module through
// `../wasm.js`. Both are stubbed; the stand-in module's `WebClient` counts the
// clients built, so a test can tell that a terminated wrapper builds none, keeps
// the last one built, lets a test hold `createMockClient` open, and fails every
// create call with `createFailure` when a test sets it. `resolveStoreName`
// stands in for the export the factories name a client's store with.
const fakeWasm = vi.hoisted(() => {
  class WebClient {
    static constructed = 0;
    static latest = null;
    static pendingCreateMockClient = null;
    static createFailure = null;
    constructor() {
      WebClient.constructed += 1;
      WebClient.latest = this;
      this.free = vi.fn();
      const create = async () => {
        if (WebClient.createFailure) throw WebClient.createFailure;
      };
      this.createClient = vi.fn(create);
      this.createClientWithExternalKeystore = vi.fn(create);
      this.createMockClient = vi.fn(async () => {
        if (WebClient.createFailure) throw WebClient.createFailure;
        return WebClient.pendingCreateMockClient;
      });
      // MockWebClient.createClient hands these to the worker's INIT_MOCK.
      this.serializeMockChain = vi.fn(async () => new Uint8Array());
      this.serializeMockNoteTransportNode = vi.fn(async () => new Uint8Array());
    }
  }
  return {
    WebClient,
    resolveStoreName: (nodeUrl, storeName) =>
      storeName ?? `MidenClientDB_${nodeUrl}`,
    TransactionResult: { deserialize: () => ({ id: () => "tx-id" }) },
    // The AuthScheme enum in the shape wasm-bindgen emits (each value also
    // maps back to its name), read by the WebClient wrapper's scheme resolution.
    AuthScheme: Object.freeze({
      AuthEcdsaK256Keccak: 1,
      1: "AuthEcdsaK256Keccak",
      AuthRpoFalcon512: 2,
      2: "AuthRpoFalcon512",
    }),
  };
});
vi.mock("../../Cargo.toml", () => ({}));
vi.mock("../wasm.js", () => ({
  default: async () => fakeWasm,
  resolveWasmUrl: async () => undefined,
}));

import { MidenClient } from "../client.js";
import {
  WasmWebClient,
  MockWasmWebClient,
  __createClientProxyForTest as createClientProxy,
} from "../index.js";

// `MidenClient` is constructible without a real WASM module as long as the test
// supplies the two things its constructor takes: the proxied inner client and a
// `getWasm` thunk. The resource classes it builds are covered separately under
// `__tests__/resources/`; what is exercised here is the client's own surface.

const makeWasm = () => ({
  AccountId: {
    fromHex: vi.fn((hex) => ({ kind: "fromHex", hex, toString: () => hex })),
    fromBech32: vi.fn((b32) => ({
      kind: "fromBech32",
      bech32: b32,
      toString: () => b32,
    })),
  },
});

const makeClient = (innerOverrides = {}) => {
  const wasm = makeWasm();
  const inner = {
    feeAwareTransactionRequestBuilder: vi
      .fn()
      .mockResolvedValue({ kind: "builder" }),
    withFeeAwareAuth: vi.fn().mockResolvedValue({ kind: "authedRequest" }),
    storeIdentifier: vi.fn().mockResolvedValue("store"),
    ...innerOverrides,
  };
  const client = new MidenClient(inner, async () => wasm, null);
  return { client, inner, wasm };
};

describe("MidenClient.feeAwareTransactionRequestBuilder", () => {
  let client;
  let inner;
  let wasm;

  beforeEach(() => {
    ({ client, inner, wasm } = makeClient());
  });

  it("returns the builder the inner client produced", async () => {
    await expect(
      client.feeAwareTransactionRequestBuilder("0xabc")
    ).resolves.toEqual({ kind: "builder" });
  });

  // Every documented call form goes through `resolveAccountRef`. Without it the
  // hex/bech32/Account forms reach the WASM boundary unparsed, which is what the
  // README, the narrative docs and the CHANGELOG all show a consumer passing.
  it("parses a hex string into an AccountId", async () => {
    await client.feeAwareTransactionRequestBuilder("0xabc");
    expect(wasm.AccountId.fromHex).toHaveBeenCalledWith("0xabc");
    expect(inner.feeAwareTransactionRequestBuilder).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "fromHex", hex: "0xabc" }),
      undefined,
      undefined,
      undefined,
      undefined
    );
  });

  it("parses a bech32 string into an AccountId", async () => {
    await client.feeAwareTransactionRequestBuilder("mtst1qabc");
    expect(wasm.AccountId.fromBech32).toHaveBeenCalledWith("mtst1qabc");
    expect(inner.feeAwareTransactionRequestBuilder).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "fromBech32", bech32: "mtst1qabc" }),
      undefined,
      undefined,
      undefined,
      undefined
    );
  });

  it("resolves an Account through its id()", async () => {
    const id = { toString: () => "0xfromAccount" };
    const account = { id: vi.fn(() => id) };
    await client.feeAwareTransactionRequestBuilder(account);
    expect(account.id).toHaveBeenCalled();
    expect(inner.feeAwareTransactionRequestBuilder).toHaveBeenCalledWith(
      id,
      undefined,
      undefined,
      undefined,
      undefined
    );
  });

  it("passes an AccountId through untouched", async () => {
    const accountId = { toString: () => "0xalready" };
    await client.feeAwareTransactionRequestBuilder(accountId);
    expect(wasm.AccountId.fromHex).not.toHaveBeenCalled();
    expect(inner.feeAwareTransactionRequestBuilder).toHaveBeenCalledWith(
      accountId,
      undefined,
      undefined,
      undefined,
      undefined
    );
  });

  it("rejects a nullish account rather than passing null into WASM", async () => {
    await expect(
      client.feeAwareTransactionRequestBuilder(undefined)
    ).rejects.toThrow(/cannot be null or undefined/i);
    expect(inner.feeAwareTransactionRequestBuilder).not.toHaveBeenCalled();
  });

  // Every multisig override is off unless asked for: the cases above pin the
  // `undefined`s that mean "SDK default", these pin that each option reaches the
  // WASM boundary unchanged, in its own positional slot.
  it("forwards an approval expiration delta", async () => {
    const accountId = { kind: "accountId" };
    await client.feeAwareTransactionRequestBuilder(accountId, {
      approvalExpirationDelta: 100,
    });
    expect(inner.feeAwareTransactionRequestBuilder).toHaveBeenCalledWith(
      accountId,
      100,
      undefined,
      undefined,
      undefined
    );
  });

  // The two a co-signer needs to reproduce a proposal rather than receive it.
  it("forwards the salt and bound block a co-signer must agree on", async () => {
    const accountId = { kind: "accountId" };
    const salt = { kind: "word" };
    await client.feeAwareTransactionRequestBuilder(accountId, {
      feeConversionSalt: salt,
      boundBlockNum: 42,
    });
    expect(inner.feeAwareTransactionRequestBuilder).toHaveBeenCalledWith(
      accountId,
      undefined,
      salt,
      42,
      undefined
    );
  });

  // The max fee crosses the boundary as a 64-bit integer, so a number becomes a
  // bigint here.
  it.each([
    [5000n, 5000n],
    [5000, 5000n],
    [0, 0n],
    [0xffff_ffff_ffff_ffffn, 0xffff_ffff_ffff_ffffn],
  ])("forwards a max fee of %s as a bigint", async (maxFee, forwarded) => {
    const accountId = { kind: "accountId" };
    await client.feeAwareTransactionRequestBuilder(accountId, { maxFee });
    expect(inner.feeAwareTransactionRequestBuilder).toHaveBeenCalledWith(
      accountId,
      undefined,
      undefined,
      undefined,
      forwarded
    );
  });

  // The Node.js binding aborts on a value that does not fit in 64 bits, so the
  // wrapper refuses it before the call.
  it.each([-1, -1n, 1.5, 2n ** 64n, 2 ** 53, Number.NaN, null, "5000", {}])(
    "rejects a max fee of %s before it reaches the binding",
    async (maxFee) => {
      await expect(
        client.feeAwareTransactionRequestBuilder("0xabc", { maxFee })
      ).rejects.toThrow(TypeError);
      expect(inner.feeAwareTransactionRequestBuilder).not.toHaveBeenCalled();
    }
  );

  it("throws once terminated", async () => {
    client.terminate();
    await expect(
      client.feeAwareTransactionRequestBuilder("0xabc")
    ).rejects.toThrow("Client terminated");
    expect(inner.feeAwareTransactionRequestBuilder).not.toHaveBeenCalled();
  });
});

describe("MidenClient.endpoint", () => {
  it("returns the inner client's endpoint synchronously", () => {
    const { client, inner } = makeClient({
      endpoint: vi.fn(() => "https://rpc.devnet.miden.io"),
    });

    expect(client.endpoint()).toBe("https://rpc.devnet.miden.io");
    expect(inner.endpoint).toHaveBeenCalledTimes(1);
  });

  it("passes a mock client's undefined through", () => {
    const { client } = makeClient({ endpoint: vi.fn(() => undefined) });

    expect(client.endpoint()).toBeUndefined();
  });

  it("throws once terminated", () => {
    const { client, inner } = makeClient({
      endpoint: vi.fn(() => "https://rpc.devnet.miden.io"),
    });
    client.terminate();

    expect(() => client.endpoint()).toThrow("Client terminated");
    expect(inner.endpoint).not.toHaveBeenCalled();
  });
});

describe("MidenClient.protocolConfig", () => {
  it("returns what the inner client reads", async () => {
    const config = { kind: "protocolConfig" };
    const { client, inner } = makeClient({
      protocolConfig: vi.fn().mockResolvedValue(config),
    });

    await expect(client.protocolConfig()).resolves.toBe(config);
    expect(inner.protocolConfig).toHaveBeenCalledTimes(1);
  });

  it("surfaces the inner error when no configuration is stored", async () => {
    const { client } = makeClient({
      protocolConfig: vi.fn().mockRejectedValue(new Error("not known yet")),
    });

    await expect(client.protocolConfig()).rejects.toThrow("not known yet");
  });

  it("throws once terminated", async () => {
    const { client, inner } = makeClient({ protocolConfig: vi.fn() });
    client.terminate();

    await expect(client.protocolConfig()).rejects.toThrow("Client terminated");
    expect(inner.protocolConfig).not.toHaveBeenCalled();
  });
});

describe("MidenClient.withFeeAwareAuth", () => {
  let client;
  let inner;
  let wasm;
  const request = { kind: "request" };

  beforeEach(() => {
    ({ client, inner, wasm } = makeClient());
  });

  it("returns the request the inner client produced", async () => {
    await expect(client.withFeeAwareAuth(request, "0xabc")).resolves.toEqual({
      kind: "authedRequest",
    });
  });

  // The request goes first and untouched; the account goes through
  // `resolveAccountRef` like every other account argument.
  it("passes the request through and parses a hex account", async () => {
    await client.withFeeAwareAuth(request, "0xabc");
    expect(wasm.AccountId.fromHex).toHaveBeenCalledWith("0xabc");
    expect(inner.withFeeAwareAuth).toHaveBeenCalledWith(
      request,
      expect.objectContaining({ kind: "fromHex", hex: "0xabc" }),
      undefined,
      undefined,
      undefined,
      undefined
    );
  });

  it("parses a bech32 account into an AccountId", async () => {
    await client.withFeeAwareAuth(request, "mtst1qabc");
    expect(wasm.AccountId.fromBech32).toHaveBeenCalledWith("mtst1qabc");
    expect(inner.withFeeAwareAuth).toHaveBeenCalledWith(
      request,
      expect.objectContaining({ kind: "fromBech32", bech32: "mtst1qabc" }),
      undefined,
      undefined,
      undefined,
      undefined
    );
  });

  it("resolves an Account through its id()", async () => {
    const id = { toString: () => "0xfromAccount" };
    const account = { id: vi.fn(() => id) };
    await client.withFeeAwareAuth(request, account);
    expect(account.id).toHaveBeenCalled();
    expect(inner.withFeeAwareAuth).toHaveBeenCalledWith(
      request,
      id,
      undefined,
      undefined,
      undefined,
      undefined
    );
  });

  it("rejects a nullish account rather than passing null into WASM", async () => {
    await expect(client.withFeeAwareAuth(request, undefined)).rejects.toThrow(
      /cannot be null or undefined/i
    );
    expect(inner.withFeeAwareAuth).not.toHaveBeenCalled();
  });

  it("forwards every multisig option in its own positional slot", async () => {
    const accountId = { kind: "accountId" };
    const salt = { kind: "word" };
    await client.withFeeAwareAuth(request, accountId, {
      approvalExpirationDelta: 100,
      feeConversionSalt: salt,
      boundBlockNum: 42,
    });
    expect(inner.withFeeAwareAuth).toHaveBeenCalledWith(
      request,
      accountId,
      100,
      salt,
      42,
      undefined
    );
  });

  // The coded refusals come from the WASM side; the wrapper must let them
  // through unchanged so a caller can branch on `code`.
  it("propagates a coded refusal from the inner client", async () => {
    const refusal = Object.assign(new Error("auth already set"), {
      code: "AUTH_ALREADY_SET",
    });
    inner.withFeeAwareAuth.mockRejectedValueOnce(refusal);
    await expect(
      client.withFeeAwareAuth(request, "0xabc")
    ).rejects.toMatchObject({ code: "AUTH_ALREADY_SET" });
  });

  it("forwards a max fee as a bigint in the last positional slot", async () => {
    const accountId = { kind: "accountId" };
    await client.withFeeAwareAuth(request, accountId, { maxFee: 7000 });
    expect(inner.withFeeAwareAuth).toHaveBeenCalledWith(
      request,
      accountId,
      undefined,
      undefined,
      undefined,
      7000n
    );
  });

  it("throws once terminated", async () => {
    client.terminate();
    await expect(client.withFeeAwareAuth(request, "0xabc")).rejects.toThrow(
      "Client terminated"
    );
    expect(inner.withFeeAwareAuth).not.toHaveBeenCalled();
  });
});

describe("MidenClient.withEstimatedMaxFee", () => {
  let client;
  const summary = { kind: "summary" };
  const cappedRequest = { kind: "cappedRequest" };
  const cappedSummary = { kind: "cappedSummary" };

  const makeRequest = () => ({
    withEstimatedMaxFee: vi.fn(() => ({
      request: () => cappedRequest,
      summary: () => cappedSummary,
      maxFee: () => 1500n,
    })),
  });

  beforeEach(() => {
    ({ client } = makeClient());
  });

  it("returns the capped request, the summary to sign and the max fee", async () => {
    const request = makeRequest();

    const result = await client.withEstimatedMaxFee(request, summary, {
      feeMarginPercent: 150,
    });

    expect(request.withEstimatedMaxFee).toHaveBeenCalledWith(summary, 150);
    expect(result).toEqual({
      request: cappedRequest,
      summary: cappedSummary,
      maxFee: 1500n,
    });
  });

  // The margin is required. A missing one would otherwise reach the binding as
  // zero in the browser.
  it.each([undefined, {}, { feeMarginPercent: 0 }, { feeMarginPercent: -50 }])(
    "rejects options of %o before it reads the request",
    async (options) => {
      const request = makeRequest();
      await expect(
        client.withEstimatedMaxFee(request, summary, options)
      ).rejects.toThrow(/feeMarginPercent must be a positive integer/);
      expect(request.withEstimatedMaxFee).not.toHaveBeenCalled();
    }
  );

  it.each([1.5, "150", 150n, 2 ** 32, Number.NaN])(
    "rejects a margin of %s",
    async (feeMarginPercent) => {
      const request = makeRequest();
      await expect(
        client.withEstimatedMaxFee(request, summary, { feeMarginPercent })
      ).rejects.toThrow(TypeError);
      expect(request.withEstimatedMaxFee).not.toHaveBeenCalled();
    }
  );

  it("throws once terminated", async () => {
    const request = makeRequest();
    client.terminate();
    await expect(
      client.withEstimatedMaxFee(request, summary, { feeMarginPercent: 150 })
    ).rejects.toThrow("Client terminated");
    expect(request.withEstimatedMaxFee).not.toHaveBeenCalled();
  });
});

describe("WebClient AuthScheme resolution", () => {
  let client;
  let inner;
  let lockRequest;
  let navigatorDescriptor;

  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    // Without Web Locks the store lock is an in-process chain, which leaves no
    // request to assert on.
    navigatorDescriptor = Object.getOwnPropertyDescriptor(
      globalThis,
      "navigator"
    );
    lockRequest = vi.fn((_name, _options, fn) => fn());
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: { locks: { request: lockRequest } },
    });
    inner = {
      getSyncHeight: vi.fn().mockResolvedValue(0),
      syncBeforeAccountCreation: vi.fn().mockResolvedValue(undefined),
      newWallet: vi.fn().mockResolvedValue("wallet"),
      newFaucet: vi.fn().mockResolvedValue("faucet"),
      importPublicAccountFromSeed: vi.fn().mockResolvedValue("account"),
    };
    const instance = new WasmWebClient(
      null,
      null,
      undefined,
      "auth-scheme-store",
      undefined,
      undefined,
      undefined,
      undefined,
      false
    );
    instance.wasmWebClient = inner;
    client = createClientProxy(instance);
  });

  afterEach(() => {
    if (navigatorDescriptor) {
      Object.defineProperty(globalThis, "navigator", navigatorDescriptor);
    } else {
      delete globalThis.navigator;
    }
    vi.restoreAllMocks();
  });

  it("newWallet hands the wasm client the ECDSA enum value", async () => {
    await expect(client.newWallet("mode", "ecdsa")).resolves.toBe("wallet");
    expect(inner.newWallet).toHaveBeenCalledWith("mode", 1, undefined, true);
  });

  it("newFaucet hands the wasm client the Falcon enum value", async () => {
    await expect(
      client.newFaucet("mode", false, "Token", "TOK", 8, 1000n, "falcon")
    ).resolves.toBe("faucet");
    expect(inner.newFaucet).toHaveBeenCalledWith(
      "mode",
      false,
      "Token",
      "TOK",
      8,
      1000n,
      2,
      true
    );
  });

  it("importPublicAccountFromSeed hands the wasm client the Falcon enum value", async () => {
    const seed = new Uint8Array(32);
    await expect(
      client.importPublicAccountFromSeed(seed, "falcon")
    ).resolves.toBe("account");
    expect(inner.importPublicAccountFromSeed).toHaveBeenCalledWith(seed, 2);
  });

  it("importPublicAccountFromSeed rejects a number that is not an AuthScheme value", async () => {
    await expect(
      client.importPublicAccountFromSeed(new Uint8Array(32), 99)
    ).rejects.toThrow('Unknown auth scheme: "99"');
    expect(inner.importPublicAccountFromSeed).not.toHaveBeenCalled();
  });

  it.each([
    { method: "newWallet", call: (c) => c.newWallet("mode", 99) },
    {
      method: "newFaucet",
      call: (c) => c.newFaucet("mode", false, "Token", "TOK", 8, 1000n, 99),
    },
  ])(
    "$method rejects a number that is not an AuthScheme value before its genesis sync or a store-lock request",
    async ({ method, call }) => {
      await expect(call(client)).rejects.toThrow('Unknown auth scheme: "99"');
      expect(lockRequest).not.toHaveBeenCalled();
      expect(inner.getSyncHeight).not.toHaveBeenCalled();
      expect(inner.syncBeforeAccountCreation).not.toHaveBeenCalled();
      expect(inner[method]).not.toHaveBeenCalled();
    }
  );
});

describe("WasmWebClient.terminate", () => {
  const wasmSymbol = Symbol("wasm method");

  // Stands in for the wasm-bindgen client: its methods live on the prototype,
  // as wasm-bindgen's do, and refuse to run once it has been freed.
  class FakeWasmClient {
    constructor() {
      this.freed = false;
      this.calls = 0;
      this.free = vi.fn(() => {
        this.freed = true;
      });
    }
    async getAccounts() {
      this.calls += 1;
      if (this.freed) throw new Error("used after free");
      return ["account"];
    }
    async getSyncHeight() {
      if (this.freed) throw new Error("used after free");
      return 0;
    }
    async syncBeforeAccountCreation() {
      if (this.freed) throw new Error("used after free");
    }
    async newWallet() {
      if (this.freed) throw new Error("used after free");
      return "wallet";
    }
    async submitNewTransaction() {
      throw new Error("ran in-realm");
    }
    lastAuthError() {
      return null;
    }
    static buildSwapTag() {
      return "tag";
    }
    async proveBlock() {}
    get keystore() {
      return "keystore";
    }
    serializeMockChain() {
      if (this.freed) throw new Error("used after free");
      return new Uint8Array([1]);
    }
    serializeMockNoteTransportNode() {
      return new Uint8Array([2]);
    }
    [wasmSymbol]() {}
  }

  const deferred = () => {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };

  // What a promise has come to once the microtask queue drains: "resolved",
  // its rejection message, or "pending".
  const outcomeAfterFlush = (promise) =>
    Promise.race([
      promise.then(
        () => "resolved",
        (error) => error.message
      ),
      new Promise((resolve) => setTimeout(() => resolve("pending"), 0)),
    ]);

  // Node has no Worker, so the wrapper is built in-realm; a test that needs a
  // worker attaches a stand-in for one.
  const makeWebClient = (wasmClient = new FakeWasmClient()) => {
    const client = new WasmWebClient(
      undefined,
      undefined,
      undefined,
      "store",
      undefined,
      undefined,
      undefined,
      undefined,
      false
    );
    client.wasmWebClient = wasmClient;
    client.wasmWebClientPromise = Promise.resolve(wasmClient);
    return { client, wasmClient };
  };

  const attachWorker = (client, { ready = true } = {}) => {
    const worker = { postMessage: vi.fn(), terminate: vi.fn() };
    client.worker = worker;
    client.pendingRequests = new Map();
    client.ready = new Promise((resolve, reject) => {
      client.readyRejecter = reject;
      if (ready) resolve();
    });
    client.ready.catch(() => {});
    return worker;
  };

  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fakeWasm.WebClient.pendingCreateMockClient = null;
    fakeWasm.WebClient.latest = null;
  });

  it("frees the wasm client only after the serialized call already running settles", async () => {
    const { client, wasmClient } = makeWebClient();
    const inFlight = deferred();
    const running = client._serializeWasmCall(() => inFlight.promise);

    client.terminate();
    await Promise.resolve();
    expect(wasmClient.free).not.toHaveBeenCalled();
    expect(client.wasmWebClient).toBe(wasmClient);

    inFlight.resolve("done");
    await expect(running).resolves.toBe("done");
    await client.waitForIdle();
    expect(wasmClient.free).toHaveBeenCalledTimes(1);
    expect(client.wasmWebClient).toBeNull();
    expect(client.wasmWebClientPromise).toBeNull();
  });

  it("runs a wrapped call queued before terminate against the attached client", async () => {
    const { client, wasmClient } = makeWebClient();
    const inFlight = deferred();
    client._serializeWasmCall(() => inFlight.promise);
    const queued = client.newWallet("private", "falcon");

    client.terminate();
    inFlight.resolve();
    await expect(queued).resolves.toBe("wallet");
    await client.waitForIdle();
    expect(wasmClient.free).toHaveBeenCalledTimes(1);
  });

  it("rejects later calls instead of building a fresh wasm client", async () => {
    const { client } = makeWebClient();
    client.terminate();
    await client.waitForIdle();
    const constructed = fakeWasm.WebClient.constructed;

    await expect(client.getWasmWebClient()).rejects.toThrow(/terminated/);
    await expect(client.callMethodWithWorker("syncState")).rejects.toThrow(
      /terminated/
    );
    await expect(client.newWallet("private", "falcon")).rejects.toThrow(
      /terminated/
    );
    expect(fakeWasm.WebClient.constructed).toBe(constructed);
  });

  it("rejects a worker call queued before terminate instead of running it in-realm", async () => {
    const { client } = makeWebClient();
    const worker = attachWorker(client);
    const inFlight = deferred();
    client._serializeWasmCall(() => inFlight.promise);
    const queued = client.submitNewTransaction(
      { toString: () => "0xacc" },
      { serialize: () => new Uint8Array() }
    );

    client.terminate();
    expect(worker.terminate).toHaveBeenCalled();
    inFlight.resolve();
    await expect(queued).rejects.toThrow(/terminated/);
    expect(worker.postMessage).not.toHaveBeenCalled();
  });

  it("finishes a queued in-realm call and rejects a queued worker call with a worker attached", async () => {
    const { client, wasmClient } = makeWebClient();
    const worker = attachWorker(client);
    const inFlight = deferred();
    client._serializeWasmCall(() => inFlight.promise);
    const wallet = client.newWallet("private", "falcon");
    const submitted = client.submitNewTransaction(
      { toString: () => "0xacc" },
      { serialize: () => new Uint8Array() }
    );

    client.terminate();
    const submitOutcome = outcomeAfterFlush(submitted);
    inFlight.resolve();
    await expect(wallet).resolves.toBe("wallet");
    expect(await submitOutcome).toBe("WebClient terminated");
    expect(worker.postMessage).not.toHaveBeenCalled();
    await client.waitForIdle();
    expect(wasmClient.free).toHaveBeenCalledTimes(1);
  });

  it("settles a worker call in flight at terminate and still frees the client", async () => {
    const { client, wasmClient } = makeWebClient();
    const worker = attachWorker(client);
    const inFlight = client.submitNewTransaction(
      { toString: () => "0xacc" },
      { serialize: () => new Uint8Array() }
    );
    await vi.waitFor(() => expect(worker.postMessage).toHaveBeenCalled());

    client.terminate();
    const call = outcomeAfterFlush(inFlight);
    expect(await outcomeAfterFlush(client.waitForIdle())).toBe("resolved");
    expect(wasmClient.free).toHaveBeenCalledTimes(1);
    expect(await call).toBe("WebClient terminated");
    expect(client.pendingRequests.size).toBe(0);
  });

  it("settles a worker call still waiting for the worker to be ready", async () => {
    const { client, wasmClient } = makeWebClient();
    const worker = attachWorker(client, { ready: false });
    const waiting = client.submitNewTransaction(
      { toString: () => "0xacc" },
      { serialize: () => new Uint8Array() }
    );
    await new Promise((resolve) => setTimeout(resolve, 0));

    client.terminate();
    const call = outcomeAfterFlush(waiting);
    expect(await outcomeAfterFlush(client.waitForIdle())).toBe("resolved");
    expect(wasmClient.free).toHaveBeenCalledTimes(1);
    expect(await call).toBe("WebClient terminated");
    expect(worker.postMessage).not.toHaveBeenCalled();
  });

  it("never posts a worker call that terminate overtakes", async () => {
    const { client } = makeWebClient();
    const worker = attachWorker(client);
    const call = client.callMethodWithWorker("syncChain");

    client.terminate();
    expect(await outcomeAfterFlush(call)).toBe("WebClient terminated");
    expect(worker.postMessage).not.toHaveBeenCalled();
    expect(client.pendingRequests.size).toBe(0);
  });

  it("still runs a call through an in-flight _withInnerWebClient handle inline", async () => {
    const { client } = makeWebClient();
    const { handle } = MidenClient._createTrustedHandle(client);
    client.terminate();
    await expect(handle._serializeWasmCall(async () => "inline")).resolves.toBe(
      "inline"
    );
    await expect(
      client._serializeWasmCall(async () => "queued")
    ).rejects.toThrow(/terminated/);
  });

  it("keeps the call chain usable and reports it when freeing the wasm client throws", async () => {
    const { client, wasmClient } = makeWebClient();
    const borrowed = new Error("still borrowed");
    wasmClient.free = vi.fn(() => {
      throw borrowed;
    });

    client.terminate();
    // Nothing awaits the chain here, so a rejection left on it would surface
    // as an unhandled rejection and fail the run.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(wasmClient.free).toHaveBeenCalledTimes(1);
    expect(client.wasmWebClient).toBeNull();
    expect(console.error).toHaveBeenCalledWith(
      "WebClient: failed to free the wasm client on terminate:",
      borrowed
    );
  });

  it("fails each member in its live call shape as soon as terminate returns", async () => {
    const { client, wasmClient } = makeWebClient();
    const proxy = createClientProxy(client);
    // A static of the wasm class is not an instance member the proxy serves.
    expect(proxy.buildSwapTag).toBeUndefined();

    client.terminate();
    expect(proxy.buildSwapTag).toBeUndefined();
    expect(() => proxy.lastAuthError()).toThrow("WebClient terminated");
    expect(() => proxy.keystore).toThrow("WebClient terminated");
    expect(proxy.then).toBeUndefined();
    expect(proxy[wasmSymbol]).toBeUndefined();
    const proving = proxy.proveBlock();
    expect(wasmClient.free).not.toHaveBeenCalled();
    expect(proving).toBeInstanceOf(Promise);
    await expect(proving).rejects.toThrow("WebClient terminated");
  });

  it("keeps the live route for a member read through an in-flight _withInnerWebClient handle", () => {
    const { client } = makeWebClient();
    const proxy = createClientProxy(client);
    const { handle } = MidenClient._createTrustedHandle(proxy);

    client.terminate();
    expect(handle.lastAuthError()).toBeNull();
    expect(handle.keystore).toBe("keystore");
    expect(() => proxy.keystore).toThrow("WebClient terminated");
  });

  it("frees the wasm client only once a raw-bound call started before terminate settles", async () => {
    const { client, wasmClient } = makeWebClient();
    const proxy = createClientProxy(client);
    const proving = deferred();
    wasmClient.proveBlock = vi.fn(() => proving.promise);
    const running = proxy.proveBlock();

    client.terminate();
    expect(await outcomeAfterFlush(client.waitForIdle())).toBe("pending");
    expect(wasmClient.free).not.toHaveBeenCalled();

    proving.resolve("proved");
    await expect(running).resolves.toBe("proved");
    expect(await outcomeAfterFlush(client.waitForIdle())).toBe("resolved");
    expect(wasmClient.free).toHaveBeenCalledTimes(1);
    expect(client._rawWasmCalls.size).toBe(0);
  });

  it("frees the wasm client once a raw-bound call started before terminate rejects", async () => {
    const { client, wasmClient } = makeWebClient();
    const proxy = createClientProxy(client);
    const proving = deferred();
    wasmClient.proveBlock = vi.fn(() => proving.promise);
    const running = outcomeAfterFlush(proxy.proveBlock());

    client.terminate();
    proving.reject(new Error("prove failed"));
    expect(await running).toBe("prove failed");
    expect(await outcomeAfterFlush(client.waitForIdle())).toBe("resolved");
    expect(wasmClient.free).toHaveBeenCalledTimes(1);
    expect(client._rawWasmCalls.size).toBe(0);
  });

  it("can be called twice", async () => {
    const { client, wasmClient } = makeWebClient();
    const worker = attachWorker(client);
    client.terminate();
    expect(() => client.terminate()).not.toThrow();
    await client.waitForIdle();
    expect(worker.terminate).toHaveBeenCalled();
    expect(wasmClient.free).toHaveBeenCalledTimes(1);
  });

  it("lets a proxied call queued before terminate finish before the free", async () => {
    const { client, wasmClient } = makeWebClient();
    const proxy = createClientProxy(client);
    const inFlight = deferred();
    client._serializeWasmCall(() => inFlight.promise);
    const queued = proxy.getAccounts();

    client.terminate();
    inFlight.resolve();
    await expect(queued).resolves.toEqual(["account"]);
    await client.waitForIdle();
    expect(wasmClient.free).toHaveBeenCalledTimes(1);
  });

  it("rejects a proxied call made after terminate, before and after the free", async () => {
    const { client, wasmClient } = makeWebClient();
    const proxy = createClientProxy(client);

    client.terminate();
    await expect(proxy.getAccounts()).rejects.toThrow(/terminated/);
    await client.waitForIdle();
    await expect(proxy.getAccounts()).rejects.toThrow(/terminated/);
    expect(wasmClient.calls).toBe(0);
  });

  it("keeps each freed member's call shape", async () => {
    const { client } = makeWebClient();
    const proxy = createClientProxy(client);
    client.terminate();
    await client.waitForIdle();

    expect(() => proxy.lastAuthError()).toThrow(/terminated/);
    expect(proxy.buildSwapTag).toBeUndefined();
    expect(() => proxy.keystore).toThrow(/terminated/);
    const proving = proxy.proveBlock();
    expect(proving).toBeInstanceOf(Promise);
    await expect(proving).rejects.toThrow(/terminated/);
  });

  it("never answers then, a symbol or an unknown name after the free", async () => {
    class ThenableWasmClient extends FakeWasmClient {
      then() {}
    }
    const client = makeWebClient().client;
    client.wasmWebClient = new ThenableWasmClient();
    client.wasmWebClientPromise = null;
    const proxy = createClientProxy(client);

    client.terminate();
    await client.waitForIdle();
    expect(proxy.then).toBeUndefined();
    expect(proxy[wasmSymbol]).toBeUndefined();
    expect(proxy.notAWasmMethod).toBeUndefined();
  });

  const mockSubmits = [
    ["submitNewTransaction", []],
    ["submitNewTransactionWithProver", [{ serialize: () => "local" }]],
  ];

  const makeMockClient = () => {
    const client = new MockWasmWebClient();
    const replaced = new FakeWasmClient();
    client.wasmWebClient = replaced;
    attachWorker(client);
    return { client, replaced };
  };

  const workerResult = () =>
    vi.fn().mockResolvedValue({
      serializedMockChain: [1],
      serializedTransactionResult: [2],
    });

  const submit = (client, method, extraArgs) =>
    client[method](
      { toString: () => "0xacc" },
      { serialize: () => new Uint8Array() },
      ...extraArgs
    );

  it.each(mockSubmits)(
    "frees the wasm client a mock %s replaces once the queued calls settle",
    async (method, extraArgs) => {
      const { client, replaced } = makeMockClient();
      client.callMethodWithWorker = workerResult();
      const inFlight = deferred();
      client._serializeWasmCall(() => inFlight.promise);

      const submitted = submit(client, method, extraArgs);
      await Promise.resolve();
      expect(replaced.free).not.toHaveBeenCalled();

      inFlight.resolve();
      await expect(submitted).resolves.toBe("tx-id");
      await client.waitForIdle();
      const created = fakeWasm.WebClient.latest;
      expect(client.wasmWebClient).toBe(created);
      await expect(client.wasmWebClientPromise).resolves.toBe(created);
      expect(replaced.free).toHaveBeenCalledTimes(1);
      expect(created.free).not.toHaveBeenCalled();
    }
  );

  it.each(mockSubmits)(
    "does not free the client a mock %s is still creating",
    async (method, extraArgs) => {
      const { client, replaced } = makeMockClient();
      client.callMethodWithWorker = workerResult();
      const creating = deferred();
      fakeWasm.WebClient.pendingCreateMockClient = creating.promise;

      const submitted = submit(client, method, extraArgs);
      await vi.waitFor(() =>
        expect(fakeWasm.WebClient.latest?.createMockClient).toHaveBeenCalled()
      );
      const created = fakeWasm.WebClient.latest;
      expect(client.wasmWebClient).toBe(replaced);
      client.terminate();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(client.wasmWebClient).toBe(replaced);
      expect(created.free).not.toHaveBeenCalled();
      expect(replaced.free).not.toHaveBeenCalled();

      creating.resolve();
      await expect(submitted).resolves.toBe("tx-id");
      expect(replaced.free).toHaveBeenCalledTimes(1);
      await client.waitForIdle();
      expect(created.free).toHaveBeenCalledTimes(1);
      expect(replaced.free).toHaveBeenCalledTimes(1);
    }
  );

  it.each(mockSubmits)(
    "keeps the replaced client when a mock %s cannot create its replacement",
    async (method, extraArgs) => {
      const { client, replaced } = makeMockClient();
      client.callMethodWithWorker = workerResult();
      const creating = deferred();
      fakeWasm.WebClient.pendingCreateMockClient = creating.promise;

      const submitted = submit(client, method, extraArgs);
      await vi.waitFor(() =>
        expect(fakeWasm.WebClient.latest?.createMockClient).toHaveBeenCalled()
      );
      const created = fakeWasm.WebClient.latest;
      created.free = vi.fn(() => {
        throw new Error("still borrowed");
      });
      creating.reject(new Error("mock chain rejected"));

      await expect(submitted).rejects.toThrow("mock chain rejected");
      expect(client.wasmWebClient).toBe(replaced);
      expect(client.wasmWebClientPromise).toBeNull();
      expect(created.free).toHaveBeenCalledTimes(1);
      expect(replaced.free).not.toHaveBeenCalled();
    }
  );

  it.each(mockSubmits)(
    "never reads a freed client when terminate follows a mock %s at once",
    async (method, extraArgs) => {
      const { client, replaced } = makeMockClient();

      const submitted = submit(client, method, extraArgs);
      client.terminate();
      await expect(submitted).rejects.toThrow(/terminated/);
      await client.waitForIdle();
      expect(replaced.free).toHaveBeenCalledTimes(1);
    }
  );

  it.each(mockSubmits)(
    "frees the client a mock %s replaces within its own step",
    async (method, extraArgs) => {
      const { client, replaced } = makeMockClient();
      client.callMethodWithWorker = workerResult();
      const submitted = submit(client, method, extraArgs);
      const queuedBehind = deferred();
      client._serializeWasmCall(() => queuedBehind.promise);

      await expect(submitted).resolves.toBe("tx-id");
      expect(replaced.free).toHaveBeenCalledTimes(1);
      queuedBehind.resolve();
    }
  );

  it.each(mockSubmits)(
    "resolves a mock %s whose replaced client cannot be freed",
    async (method, extraArgs) => {
      const { client, replaced } = makeMockClient();
      client.callMethodWithWorker = workerResult();
      replaced.free = vi.fn(() => {
        throw new Error("still borrowed");
      });

      await expect(submit(client, method, extraArgs)).resolves.toBe("tx-id");
      expect(replaced.free).toHaveBeenCalledTimes(1);
    }
  );

  it.each(mockSubmits)(
    "rejects a mock %s made after terminate",
    async (method, extraArgs) => {
      const { client, replaced } = makeMockClient();
      client.callMethodWithWorker = workerResult();
      client.terminate();

      await expect(submit(client, method, extraArgs)).rejects.toThrow(
        /terminated/
      );
      expect(client.callMethodWithWorker).not.toHaveBeenCalled();
      await client.waitForIdle();
      expect(replaced.free).toHaveBeenCalledTimes(1);
    }
  );

  it.each(mockSubmits)(
    "frees the client a mock %s replaces only once a raw-bound call on it settles",
    async (method, extraArgs) => {
      const { client, replaced } = makeMockClient();
      client.callMethodWithWorker = workerResult();
      const proving = deferred();
      replaced.proveBlock = vi.fn(() => proving.promise);
      const running = createClientProxy(client).proveBlock();

      const submitted = submit(client, method, extraArgs);
      const outcome = outcomeAfterFlush(submitted);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(replaced.free).not.toHaveBeenCalled();
      expect(await outcome).toBe("pending");

      proving.resolve("proved");
      await expect(running).resolves.toBe("proved");
      await expect(submitted).resolves.toBe("tx-id");
      expect(replaced.free).toHaveBeenCalledTimes(1);
      await client.waitForIdle();
      expect(replaced.free).toHaveBeenCalledTimes(1);
      expect(client.wasmWebClient.free).not.toHaveBeenCalled();
    }
  );

  it.each(mockSubmits)(
    "reports a replaced client a mock %s cannot free",
    async (method, extraArgs) => {
      const { client, replaced } = makeMockClient();
      client.callMethodWithWorker = workerResult();
      const borrowed = new Error("still borrowed");
      replaced.free = vi.fn(() => {
        throw borrowed;
      });

      await expect(submit(client, method, extraArgs)).resolves.toBe("tx-id");
      expect(console.error).toHaveBeenCalledWith(
        "WebClient: failed to free the wasm client on replacement:",
        borrowed
      );
    }
  );

  it.each(mockSubmits)(
    "asyncDispose during a mock %s resolves only once the replaced client is freed",
    async (method, extraArgs) => {
      const { client, replaced } = makeMockClient();
      client.callMethodWithWorker = workerResult();
      const creating = deferred();
      fakeWasm.WebClient.pendingCreateMockClient = creating.promise;
      const proxy = createClientProxy(client);
      const midenClient = new MidenClient(proxy, async () => makeWasm(), null);

      const submitted = submit(client, method, extraArgs);
      await vi.waitFor(() =>
        expect(fakeWasm.WebClient.latest?.createMockClient).toHaveBeenCalled()
      );
      const created = fakeWasm.WebClient.latest;
      const proving = deferred();
      replaced.proveBlock = vi.fn(() => proving.promise);
      const running = proxy.proveBlock();
      const disposing = midenClient[Symbol.asyncDispose]().then(
        () => replaced.free.mock.calls.length
      );

      creating.resolve();
      const disposed = outcomeAfterFlush(disposing);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(replaced.free).not.toHaveBeenCalled();
      expect(await disposed).toBe("pending");

      proving.resolve("proved");
      await expect(running).resolves.toBe("proved");
      expect(await disposing).toBe(1);
      await expect(submitted).resolves.toBe("tx-id");
      expect(created.free).toHaveBeenCalledTimes(1);
    }
  );
});

describe("WebClient factories", () => {
  // Node has no Worker; a stand-in lets the factories take the worker path.
  class StubWorker {
    static instances = [];
    constructor() {
      this.listeners = [];
      this.postMessage = vi.fn();
      this.terminate = vi.fn();
      StubWorker.instances.push(this);
    }
    addEventListener(type, listener) {
      if (type === "message") this.listeners.push(listener);
    }
    emit(data) {
      for (const listener of this.listeners) listener({ data });
    }
  }

  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

  beforeEach(() => {
    StubWorker.instances = [];
    vi.stubGlobal("Worker", StubWorker);
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    fakeWasm.WebClient.createFailure = null;
    fakeWasm.WebClient.latest = null;
  });

  const factories = [
    [
      "WebClient.createClient",
      "createClient",
      () => WasmWebClient.createClient("rpc", undefined, undefined, "store"),
    ],
    [
      "WebClient.createClientWithExternalKeystore",
      "createClientWithExternalKeystore",
      () =>
        WasmWebClient.createClientWithExternalKeystore(
          "rpc",
          undefined,
          undefined,
          "store"
        ),
    ],
    [
      "MockWebClient.createClient",
      "createMockClient",
      () => MockWasmWebClient.createClient(),
    ],
  ];

  it.each(factories)(
    "%s terminates the instance it built when the wasm %s rejects",
    async (_name, method, create) => {
      const failure = new Error("create failed");
      fakeWasm.WebClient.createFailure = failure;

      await expect(create()).rejects.toBe(failure);
      const [worker] = StubWorker.instances;
      const wasmClient = fakeWasm.WebClient.latest;
      expect(wasmClient[method]).toHaveBeenCalledTimes(1);
      await flush();
      expect(worker.terminate).toHaveBeenCalledTimes(1);
      expect(wasmClient.free).toHaveBeenCalledTimes(1);
    }
  );

  it.each(factories)(
    "%s terminates the instance it built when the worker fails to start",
    async (_name, _method, create) => {
      const failure = new Error("worker init failed");
      const creating = create();
      const [worker] = StubWorker.instances;
      worker.emit({ error: failure });

      await expect(creating).rejects.toBe(failure);
      const wasmClient = fakeWasm.WebClient.latest;
      await flush();
      expect(worker.terminate).toHaveBeenCalledTimes(1);
      expect(wasmClient.free).toHaveBeenCalledTimes(1);
    }
  );

  it.each(factories)(
    "%s returns a live client once the worker is ready",
    async (_name, method, create) => {
      const creating = create();
      const [worker] = StubWorker.instances;
      worker.emit({ ready: true });

      const client = await creating;
      const wasmClient = fakeWasm.WebClient.latest;
      expect(wasmClient[method]).toHaveBeenCalledTimes(1);
      expect(client.wasmWebClient).toBe(wasmClient);
      await flush();
      expect(worker.terminate).not.toHaveBeenCalled();
      expect(wasmClient.free).not.toHaveBeenCalled();
    }
  );

  it("passes mock_client_db to createMockClient when storeName is omitted", async () => {
    const creating = MockWasmWebClient.createClient();
    StubWorker.instances[0].emit({ ready: true });
    await creating;
    expect(fakeWasm.WebClient.latest.createMockClient).toHaveBeenCalledWith(
      null,
      null,
      null,
      "mock_client_db"
    );
  });

  it("passes a custom storeName through to createMockClient", async () => {
    const creating = MockWasmWebClient.createClient(
      undefined,
      undefined,
      undefined,
      undefined,
      "mock_isolated_db"
    );
    StubWorker.instances[0].emit({ ready: true });
    const client = await creating;
    expect(fakeWasm.WebClient.latest.createMockClient).toHaveBeenCalledWith(
      null,
      null,
      null,
      "mock_isolated_db"
    );
    expect(client.storeName).toBe("mock_isolated_db");
  });

  it("preserves empty string storeName across createMockClient and INIT_MOCK", async () => {
    const creating = MockWasmWebClient.createClient(
      undefined,
      undefined,
      undefined,
      undefined,
      ""
    );
    const worker = StubWorker.instances[0];
    worker.emit({ loaded: true });
    worker.emit({ ready: true });
    const client = await creating;
    await flush();
    expect(fakeWasm.WebClient.latest.createMockClient).toHaveBeenCalledWith(
      null,
      null,
      null,
      ""
    );
    expect(client.storeName).toBe("");
    expect(client._storeLockId()).toBe("");
    const initMock = worker.postMessage.mock.calls.find(
      ([msg]) => msg?.action === WorkerAction.INIT_MOCK
    )?.[0];
    expect(initMock?.args[5]).toBe("");
  });
});

describe("MidenClient.create", () => {
  let savedWebClient;
  let savedGetWasm;

  beforeEach(() => {
    savedWebClient = MidenClient._WasmWebClient;
    savedGetWasm = MidenClient._getWasmOrThrow;
  });

  afterEach(() => {
    MidenClient._WasmWebClient = savedWebClient;
    MidenClient._getWasmOrThrow = savedGetWasm;
  });

  const install = (inner, wasm = makeWasm()) => {
    MidenClient._WasmWebClient = {
      createClient: vi.fn().mockResolvedValue(inner),
    };
    MidenClient._getWasmOrThrow = vi.fn().mockResolvedValue(wasm);
  };

  it("terminates the client it built when the first sync fails", async () => {
    const failure = new Error("sync failed");
    const inner = {
      syncState: vi.fn().mockRejectedValue(failure),
      terminate: vi.fn(),
    };
    install(inner);

    await expect(
      MidenClient.create({ rpcUrl: "devnet", autoSync: true })
    ).rejects.toBe(failure);
    expect(inner.terminate).toHaveBeenCalledTimes(1);
  });

  it("frees defaultProver when the first sync fails", async () => {
    const failure = new Error("sync failed");
    const defaultProver = { free: vi.fn() };
    const inner = {
      syncState: vi.fn().mockRejectedValue(failure),
      terminate: vi.fn(),
    };
    install(inner, {
      ...makeWasm(),
      TransactionProver: {
        newRemoteProver: vi.fn(() => defaultProver),
      },
    });

    await expect(
      MidenClient.create({
        rpcUrl: "devnet",
        proverUrl: "https://prover.example",
        autoSync: true,
      })
    ).rejects.toBe(failure);
    expect(inner.terminate).toHaveBeenCalledTimes(1);
    expect(defaultProver.free).toHaveBeenCalledTimes(1);
  });

  it("terminates the inner client when the prover URL cannot be resolved", async () => {
    const failure = new Error("invalid prover url");
    const inner = { syncState: vi.fn(), terminate: vi.fn() };
    install(inner, {
      ...makeWasm(),
      TransactionProver: {
        newRemoteProver: vi.fn(() => {
          throw failure;
        }),
      },
    });

    await expect(
      MidenClient.create({ rpcUrl: "devnet", proverUrl: "not a url" })
    ).rejects.toBe(failure);
    expect(inner.terminate).toHaveBeenCalledTimes(1);
    expect(inner.syncState).not.toHaveBeenCalled();
  });

  it("leaves the client it returns alive", async () => {
    const inner = {
      syncState: vi.fn().mockResolvedValue({}),
      terminate: vi.fn(),
    };
    install(inner);

    const client = await MidenClient.create({
      rpcUrl: "devnet",
      autoSync: true,
    });
    expect(client).toBeInstanceOf(MidenClient);
    expect(inner.syncState).toHaveBeenCalledTimes(1);
    expect(inner.terminate).not.toHaveBeenCalled();
  });
});

describe("MidenClient disposal", () => {
  const deferred = () => {
    let resolve;
    const promise = new Promise((r) => {
      resolve = r;
    });
    return { promise, resolve };
  };

  it("asyncDispose resolves only once the inner client's release has settled", async () => {
    const released = deferred();
    const inner = {
      terminate: vi.fn(),
      waitForIdle: vi.fn(() => released.promise),
    };
    const client = new MidenClient(inner, async () => makeWasm(), null);

    let disposed = false;
    const disposing = client[Symbol.asyncDispose]().then(() => {
      disposed = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(disposed).toBe(false);
    expect(inner.terminate).toHaveBeenCalledTimes(1);
    expect(inner.waitForIdle).toHaveBeenCalledTimes(1);

    released.resolve();
    await disposing;
    expect(disposed).toBe(true);
  });

  it("dispose stays synchronous and does not wait", () => {
    const inner = { terminate: vi.fn(), waitForIdle: vi.fn() };
    const client = new MidenClient(inner, async () => makeWasm(), null);

    expect(client[Symbol.dispose]()).toBeUndefined();
    expect(inner.terminate).toHaveBeenCalledTimes(1);
    expect(inner.waitForIdle).not.toHaveBeenCalled();
  });

  it("frees defaultProver once and clears it on terminate", () => {
    const defaultProver = { free: vi.fn() };
    const inner = { terminate: vi.fn() };
    const client = new MidenClient(
      inner,
      async () => makeWasm(),
      defaultProver
    );

    client.terminate();
    expect(client.defaultProver).toBeNull();
    expect(defaultProver.free).toHaveBeenCalledTimes(1);

    client.terminate();
    expect(defaultProver.free).toHaveBeenCalledTimes(1);
  });
});

describe("MidenClient.createMock storeName docs", () => {
  const repo = new URL("../../../../", import.meta.url);

  it("documents storeName isolation and mock_client_db default in consumer guides", () => {
    const skill = readFileSync(
      new URL("crates/web-client/skills/web-client-usage/SKILL.md", repo),
      "utf8"
    );
    const mockSection = skill.slice(
      skill.indexOf("### Testing without a node"),
      skill.indexOf("### Termination")
    );
    const codeEnd = mockSection.indexOf("```\n\n");
    const mockSnippet = mockSection.slice(0, codeEnd);
    const mockProse = mockSection.slice(codeEnd);
    expect(mockSnippet).toContain("storeName:");
    expect(mockProse).toContain("storeName");
    expect(mockProse).toContain("mock_client_db");

    const agents = readFileSync(
      new URL("crates/web-client/AGENTS.md", repo),
      "utf8"
    );
    const createMockSentence = agents.split("\n").slice(45, 52).join("\n");
    expect(createMockSentence).toContain("createMock");
    expect(createMockSentence).toContain("storeName");
    expect(createMockSentence).toContain("mock_client_db");

    const apiTypes = readFileSync(
      new URL("crates/web-client/js/types/api-types.d.ts", repo),
      "utf8"
    );
    const mockOptions = apiTypes.slice(
      apiTypes.indexOf("export interface MockOptions"),
      apiTypes.indexOf("export interface BuildSwapTagOptions")
    );
    expect(mockOptions).toContain("storeName?: string");
    expect(mockOptions).toContain("mock_client_db");
  });
});
