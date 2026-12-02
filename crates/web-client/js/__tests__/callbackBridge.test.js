import { readFileSync } from "node:fs";
import { describe, it, expect, vi, afterEach, afterAll } from "vitest";
const { BatchItem } = vi.hoisted(() => {
  class BatchItem {
    accountId() {
      return { toString: () => "account" };
    }
    request() {
      return { serialize: () => new Uint8Array([1]) };
    }
  }
  return { BatchItem };
});
vi.mock("../../Cargo.toml", () => ({ BatchItem }));
vi.mock("../wasm.js", () => ({
  default: async () => ({ BatchItem }),
  resolveWasmUrl: async () => undefined,
}));
import { WasmWebClient } from "../index.js";
import { CallbackType, MethodName, WorkerAction } from "../constants.js";
import {
  DEFAULT_CALLBACK_TIMEOUT_MS,
  appendAuthError,
  callbackTimeoutFor,
  createCallbackForwarder,
  deserializeCallbackError,
  serializeCallbackError,
  validateCallbackTimeoutMs,
} from "../callbackBridge.js";

const REVIEW_URL = "https://review.example/pending-1";
const REVIEW_ID = "pending-1";

function walkLogged(value, seen = new Set()) {
  if (typeof value === "string") return value;
  if (value === null || value === undefined || typeof value !== "object") {
    return value === null || value === undefined ? "" : String(value);
  }
  if (seen.has(value)) return "";
  seen.add(value);
  const parts = [];
  if (typeof value.message === "string") parts.push(value.message);
  if (typeof value.stack === "string") parts.push(value.stack);
  for (const key of Object.getOwnPropertyNames(value)) {
    if (key === "message" || key === "stack") continue;
    let prop;
    try {
      prop = value[key];
    } catch {
      continue;
    }
    if (typeof prop === "string") parts.push(prop);
    else if (prop !== null && typeof prop === "object") {
      parts.push(walkLogged(prop, seen));
    }
  }
  return parts.join("\n");
}

function expectLogOmitsReview(errorLog) {
  for (const entry of errorLog.mock.calls.flat()) {
    const text = walkLogged(entry);
    expect(text).not.toContain(REVIEW_URL);
    expect(text).not.toContain(REVIEW_ID);
  }
}

// ── helpers ───────────────────────────────────────────────────────────────────

// Wires a forwarder to a fake main thread that runs `callback` the way the
// EXECUTE_CALLBACK handler in index.js does, with structuredClone standing in
// for postMessage in both directions.
function bridgeTo(callback, { timeoutMs } = {}) {
  let forwarder;
  forwarder = createCallbackForwarder({
    post: (request) => {
      const { callbackType, args, requestId } = structuredClone(request);
      Promise.resolve()
        .then(() => callback(...args))
        .then(
          (result) => ({
            callbackOk: true,
            callbackResult: result,
            callbackRequestId: requestId,
          }),
          (error) => ({
            callbackOk: false,
            callbackError: serializeCallbackError(error, callbackType),
            callbackRequestId: requestId,
          })
        )
        .then((reply) => forwarder.handleReply(structuredClone(reply)));
    },
    timeoutMs: () => timeoutMs,
  });
  return forwarder;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("Para review handoff across a sign callback", () => {
  const reviewError = () =>
    Object.assign(new Error("transaction review required"), {
      name: "TransactionReviewRequired",
      transactionReviewUrl: REVIEW_URL,
      pendingTransactionId: REVIEW_ID,
    });

  it("round-trips the two own strings for sign only", () => {
    const thrown = reviewError();
    expect(thrown.message).not.toContain(REVIEW_URL);
    expect(thrown.message).not.toContain(REVIEW_ID);

    const revived = deserializeCallbackError(
      structuredClone(serializeCallbackError(thrown, "sign"))
    );
    expect(revived.name).toBe("TransactionReviewRequired");
    expect(revived.message).toBe("transaction review required");
    expect(revived.transactionReviewUrl).toBe(REVIEW_URL);
    expect(revived.pendingTransactionId).toBe(REVIEW_ID);

    for (const callbackType of ["getKey", "insertKey"]) {
      const serialized = serializeCallbackError(thrown, callbackType);
      expect(serialized.transactionReviewUrl).toBeUndefined();
      expect(serialized.pendingTransactionId).toBeUndefined();
    }
  });

  it("omits empty, non-string, inherited, throwing, and extra fields", () => {
    const empty = Object.assign(new Error("transaction review required"), {
      name: "TransactionReviewRequired",
      transactionReviewUrl: "",
      pendingTransactionId: "",
    });
    const emptySerialized = serializeCallbackError(empty, "sign");
    expect(emptySerialized.transactionReviewUrl).toBeUndefined();
    expect(emptySerialized.pendingTransactionId).toBeUndefined();

    const nonString = Object.assign(new Error("transaction review required"), {
      name: "TransactionReviewRequired",
      transactionReviewUrl: { href: REVIEW_URL },
      pendingTransactionId: 1,
    });
    const nonStringSerialized = serializeCallbackError(nonString, "sign");
    expect(nonStringSerialized.transactionReviewUrl).toBeUndefined();
    expect(nonStringSerialized.pendingTransactionId).toBeUndefined();
    expect(JSON.stringify(nonStringSerialized)).not.toContain(REVIEW_URL);

    const inherited = Object.assign(
      Object.create({
        transactionReviewUrl: REVIEW_URL,
        pendingTransactionId: REVIEW_ID,
      }),
      {
        message: "transaction review required",
        name: "TransactionReviewRequired",
      }
    );
    const inheritedSerialized = serializeCallbackError(inherited, "sign");
    expect(inheritedSerialized.transactionReviewUrl).toBeUndefined();
    expect(inheritedSerialized.pendingTransactionId).toBeUndefined();

    const throwing = Object.assign(new Error("transaction review required"), {
      name: "TransactionReviewRequired",
      pendingTransactionId: REVIEW_ID,
    });
    Object.defineProperty(throwing, "transactionReviewUrl", {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error(REVIEW_URL);
      },
    });
    const throwingSerialized = serializeCallbackError(throwing, "sign");
    expect(throwingSerialized.message).toBe("transaction review required");
    expect(throwingSerialized.transactionReviewUrl).toBeUndefined();
    expect(throwingSerialized.pendingTransactionId).toBe(REVIEW_ID);
    expect(() => structuredClone(throwingSerialized)).not.toThrow();

    const extra = Object.assign(reviewError(), { noteId: "note-secret" });
    const extraSerialized = serializeCallbackError(extra, "sign");
    expect(extraSerialized.noteId).toBeUndefined();
    expect(extraSerialized.transactionReviewUrl).toBe(REVIEW_URL);
    const extraRevived = deserializeCallbackError(
      structuredClone(extraSerialized)
    );
    expect(extraRevived.noteId).toBeUndefined();
    expect(extraRevived.transactionReviewUrl).toBe(REVIEW_URL);
    expect(extraRevived.pendingTransactionId).toBe(REVIEW_ID);

    const rebuilt = deserializeCallbackError({
      message: "transaction review required",
      name: "TransactionReviewRequired",
      transactionReviewUrl: "",
      pendingTransactionId: REVIEW_ID,
      noteId: "note-secret",
    });
    expect(rebuilt.transactionReviewUrl).toBeUndefined();
    expect(rebuilt.pendingTransactionId).toBe(REVIEW_ID);
    expect(rebuilt.noteId).toBeUndefined();
  });

  it("does not copy a cause that owns both strings", () => {
    const cause = reviewError();
    cause.message = "nested";
    const thrown = Object.assign(reviewError(), { cause });
    const serialized = serializeCallbackError(thrown, "sign");
    expect(serialized.transactionReviewUrl).toBe(REVIEW_URL);
    expect(serialized.pendingTransactionId).toBe(REVIEW_ID);
    expect(serialized.cause.transactionReviewUrl).toBeUndefined();
    expect(serialized.cause.pendingTransactionId).toBeUndefined();
    expect(JSON.stringify(serialized.cause)).not.toContain(REVIEW_URL);
    expect(JSON.stringify(serialized.cause)).not.toContain(REVIEW_ID);
  });

  it("documents the default browser worker on the handoff changelog line", () => {
    const changelog = readFileSync(
      new URL("../../../../CHANGELOG.md", import.meta.url),
      "utf8"
    );
    const handoffLine = changelog
      .split("\n")
      .find((line) => line.includes("TransactionReviewRequired"));
    expect(handoffLine).toContain("default browser worker");
    expect(handoffLine).not.toContain("noteTransportUrl");
    expect(handoffLine).not.toContain("/rpc.Api");
  });
});

describe("the production WebClient worker bridge", () => {
  class RecordingWorker {
    static instances = [];

    constructor() {
      this.messages = [];
      this.listeners = new Map();
      RecordingWorker.instances.push(this);
    }

    addEventListener(type, listener) {
      this.listeners.set(type, listener);
    }

    postMessage(message) {
      this.messages.push(structuredClone(message));
    }

    terminate() {
      this.terminated = true;
    }

    async emit(data) {
      return this.listeners.get("message")({ data });
    }
  }

  function createClient({ sign, callbackTimeoutMs } = {}) {
    const client = new WasmWebClient(
      "https://rpc.example",
      "https://notes.example",
      undefined,
      "callback-bridge-store",
      undefined,
      undefined,
      sign,
      undefined,
      true,
      undefined,
      "0xfee",
      undefined,
      undefined,
      callbackTimeoutMs
    );
    return { client, worker: RecordingWorker.instances.at(-1) };
  }

  async function initialize(worker) {
    await worker.emit({ loaded: true });
    // classic INIT resolves the WASM URL asynchronously (#286)
    await vi.waitFor(() => {
      expect(
        worker.messages.some(({ action }) => action === WorkerAction.INIT)
      ).toBe(true);
    });
  }

  async function connectWorker(worker, wasm) {
    vi.resetModules();
    const messages = [];
    const deliveryErrors = [];
    vi.stubGlobal("__midenWorkerWasm", wasm);
    vi.stubGlobal("self", {
      postMessage(message) {
        messages.push(structuredClone(message));
        worker.emit(structuredClone(message)).catch((error) => {
          deliveryErrors.push(error);
        });
      },
    });
    const record = worker.postMessage.bind(worker);
    worker.postMessage = (message) => {
      record(message);
      self.onmessage({ data: structuredClone(message) });
    };
    await import("../workers/web-client-methods-worker.js");
    await vi.waitFor(() => expect(messages).toContainEqual({ ready: true }));
    return { messages, deliveryErrors };
  }

  function settleWithin(promise, timeoutMs = 50) {
    return new Promise((resolve) => {
      const timeout = setTimeout(
        () => resolve({ state: "pending" }),
        timeoutMs
      );
      promise.then(
        () => {
          clearTimeout(timeout);
          resolve({ state: "resolved" });
        },
        (error) => {
          clearTimeout(timeout);
          resolve({ state: "rejected", error });
        }
      );
    });
  }

  it("posts a flat failure reply when posting the serialized failure throws", async () => {
    vi.stubGlobal("Worker", RecordingWorker);
    vi.spyOn(console, "log").mockImplementation(() => {});
    const thrown = new Error("cause 0");
    let current = thrown;
    for (let depth = 1; depth <= 12000; depth++) {
      current.cause = new Error(`cause ${depth}`);
      current = current.cause;
    }
    const { worker } = createClient({ sign: () => Promise.reject(thrown) });
    const postMessage = worker.postMessage.bind(worker);
    let failFirstFailureReply = true;
    worker.postMessage = (message) => {
      if (message.callbackOk === false && failFirstFailureReply) {
        failFirstFailureReply = false;
        throw new RangeError("simulated postMessage clone failure");
      }
      postMessage(message);
    };

    await worker
      .emit({
        action: WorkerAction.EXECUTE_CALLBACK,
        callbackType: CallbackType.SIGN,
        args: [],
        requestId: "req-deep",
      })
      .catch(() => {});

    expect(worker.messages).toContainEqual({
      callbackOk: false,
      callbackError: { message: "sign callback threw an unreadable value" },
      callbackRequestId: "req-deep",
    });
  });

  it("settles a flat failure through the real worker proxy without settling another pending sign", async () => {
    vi.stubGlobal("Worker", RecordingWorker);
    vi.spyOn(console, "log").mockImplementation(() => {});
    let releaseSecond;
    const sign = vi.fn((key) => {
      if (key === "pk-fail") throw new Error("wallet locked");
      return new Promise((resolve) => {
        releaseSecond = resolve;
      });
    });
    let signProxy;
    class WorkerWebClient {
      async createClientWithExternalKeystore(...args) {
        signProxy = args[7];
      }
    }
    const { worker } = createClient({ sign });
    const { messages, deliveryErrors } = await connectWorker(worker, {
      WebClient: WorkerWebClient,
    });
    const postMessage = worker.postMessage.bind(worker);
    let failFirstFailureReply = true;
    worker.postMessage = (message) => {
      if (message.callbackOk === false && failFirstFailureReply) {
        failFirstFailureReply = false;
        throw new RangeError("simulated postMessage clone failure");
      }
      postMessage(message);
    };

    const first = signProxy("pk-fail", "inputs");
    const firstSettlement = settleWithin(first);
    const second = signProxy("pk-pending", "inputs");
    const requests = messages.filter(
      ({ action }) => action === WorkerAction.EXECUTE_CALLBACK
    );
    expect(requests).toHaveLength(2);
    expect(requests[0].requestId).not.toBe(requests[1].requestId);
    expect(failFirstFailureReply).toBe(false);
    expect(await firstSettlement).toMatchObject({
      state: "rejected",
      error: { message: "sign callback threw an unreadable value" },
    });
    expect(worker.messages).toContainEqual({
      callbackOk: false,
      callbackError: { message: "sign callback threw an unreadable value" },
      callbackRequestId: requests[0].requestId,
    });
    expect(await settleWithin(second)).toEqual({ state: "pending" });
    releaseSecond("signed");
    expect(await settleWithin(second)).toEqual({ state: "resolved" });
    await expect(second).resolves.toBe("signed");
    expect(worker.messages).toContainEqual({
      callbackOk: true,
      callbackResult: "signed",
      callbackRequestId: requests[1].requestId,
    });
    expect(sign.mock.calls).toEqual([
      ["pk-fail", "inputs"],
      ["pk-pending", "inputs"],
    ]);
    expect(deliveryErrors).toEqual([]);
  });

  it("returns Para review metadata through both worker hops without logging it", async () => {
    vi.stubGlobal("Worker", RecordingWorker);
    vi.spyOn(console, "log").mockImplementation(() => {});
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    const review = {
      transactionReviewUrl: "https://review.example/pending-1",
      pendingTransactionId: "pending-1",
    };
    const sign = () => {
      throw Object.assign(new Error("transaction review required"), review, {
        name: "TransactionReviewRequired",
      });
    };

    let workerAuthError;
    class WorkerWebClient {
      async createClientWithExternalKeystore(...args) {
        this.sign = args[7];
      }
      lastAuthError() {
        return workerAuthError;
      }
      async executeTransaction() {
        try {
          await this.sign("pk", "inputs");
        } catch (error) {
          workerAuthError = error;
          throw Object.assign(new Error("authentication failed"), {
            code: "AUTH",
            help: "unlock wallet",
          });
        }
      }
    }

    const { client, worker } = createClient({ sign });
    const { deliveryErrors } = await connectWorker(worker, {
      WebClient: WorkerWebClient,
      AccountId: { fromHex: (value) => value },
      TransactionRequest: { deserialize: () => ({}) },
    });
    const received = await client
      .callMethodWithWorker(
        MethodName.EXECUTE_TRANSACTION,
        "account",
        new Uint8Array()
      )
      .catch((error) => error);

    expect(deliveryErrors).toEqual([]);
    expect(received).toMatchObject({
      message: "authentication failed: transaction review required",
      code: "AUTH",
      help: "unlock wallet",
    });
    expect.soft(workerAuthError).toMatchObject({
      name: "TransactionReviewRequired",
      ...review,
    });
    expect.soft(received).toMatchObject(review);

    expect(errorLog.mock.calls.length).toBeGreaterThanOrEqual(2);
    for (const entry of errorLog.mock.calls.flat()) {
      expect(entry?.transactionReviewUrl).toBeUndefined();
      expect(entry?.pendingTransactionId).toBeUndefined();
      expect(String(entry)).not.toContain(review.transactionReviewUrl);
      expect(String(entry)).not.toContain(review.pendingTransactionId);
    }
  });

  it("keeps Para review fields on signing rejections and off logs, retries, and stale auth", async () => {
    vi.stubGlobal("Worker", RecordingWorker);
    vi.spyOn(console, "log").mockImplementation(() => {});
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    let phase = "sign";
    let authError = null;
    const retryThrows = [];
    const reused = Object.assign(new Error("authentication failed"), {
      code: "AUTH",
      help: "unlock wallet",
    });
    class WorkerWebClient {
      async createClientWithExternalKeystore(...args) {
        this.sign = args[7];
      }
      lastAuthError() {
        return authError;
      }
      async rejectSigning() {
        try {
          await this.sign("pk", "inputs");
        } catch (error) {
          authError = error;
          throw Object.assign(new Error("authentication failed"), {
            code: "AUTH",
            help: "unlock wallet",
          });
        }
      }
      async executeTransaction() {
        if (phase === "uninitialized") {
          throw new Error("Client not initialized");
        }
        authError = null;
        if (phase === "reuse") {
          try {
            await this.sign("pk", "inputs");
          } catch (error) {
            authError = error;
            throw reused;
          }
        }
        if (phase === "reuse-again") throw reused;
        await this.rejectSigning();
      }
      async executeTransactionAt() {
        authError = null;
        await this.rejectSigning();
      }
      async submitNewTransactionBatch() {
        authError = null;
        if (phase === "unknown") {
          throw Object.assign(new Error("outcome unknown"), {
            code: "BATCH_SUBMISSION_OUTCOME_UNKNOWN",
            submission: {
              free() {},
              transactionIds: () => [{ toHex: () => "tx-1" }],
            },
          });
        }
        await this.rejectSigning();
      }
      async retryProvenBatch() {
        throw retryThrows.shift();
      }
    }

    const sign = () => {
      throw Object.assign(new Error("transaction review required"), {
        name: "TransactionReviewRequired",
        transactionReviewUrl: REVIEW_URL,
        pendingTransactionId: REVIEW_ID,
      });
    };
    const { client, worker } = createClient({ sign });
    const { deliveryErrors } = await connectWorker(worker, {
      WebClient: WorkerWebClient,
      AccountId: { fromHex: (value) => value },
      TransactionRequest: { deserialize: () => ({}) },
      TransactionProver: { deserialize: () => ({}) },
      ChainAnchor: { deserialize: () => ({ free() {} }) },
      BatchItem: class {},
    });
    const account = { toString: () => "account" };
    const request = { serialize: () => new Uint8Array([1]) };
    const anchor = { serialize: () => new Uint8Array([2]) };
    const prover = { serialize: () => new Uint8Array([3]) };
    const calls = [
      [
        "executeTransaction",
        () => client.executeTransaction(account, request),
        "INDEX.JS: Error in executeTransaction:",
      ],
      [
        "executeTransactionAt",
        () => client.executeTransactionAt(account, request, anchor),
        "INDEX.JS: Error in executeTransactionAt:",
      ],
      [
        "submitNewTransaction",
        () => client.submitNewTransaction(account, request),
        "INDEX.JS: Error in submitNewTransaction:",
      ],
      [
        "submitNewTransactionWithProver",
        () => client.submitNewTransactionWithProver(account, request, prover),
        "INDEX.JS: Error in submitNewTransactionWithProver:",
      ],
      [
        "submitNewTransactionBatch",
        () => client.submitNewTransactionBatch([new BatchItem()]),
        "INDEX.JS: Error in submitNewTransactionBatch (worker):",
      ],
    ];

    for (const [methodName, call, outerLabel] of calls) {
      errorLog.mockClear();
      const received = await call().catch((error) => error);
      expect(received).toMatchObject({
        message: "authentication failed: transaction review required",
        code: "AUTH",
        help: "unlock wallet",
        transactionReviewUrl: REVIEW_URL,
        pendingTransactionId: REVIEW_ID,
      });
      const labels = errorLog.mock.calls.map((entry) => entry[0]);
      expect(labels).toContain("WORKER: Error occurred - %s");
      expect(labels).toContain(
        `WebClient: Error from worker in ${methodName}:`
      );
      expect(labels).toContain(outerLabel);
      for (const entry of errorLog.mock.calls) {
        if (
          entry[0] === `WebClient: Error from worker in ${methodName}:` ||
          entry[0] === outerLabel
        ) {
          expect(entry[1]).toMatchObject({
            message: "authentication failed: transaction review required",
            code: "AUTH",
            help: "unlock wallet",
          });
          expect(entry[1].transactionReviewUrl).toBeUndefined();
          expect(entry[1].pendingTransactionId).toBeUndefined();
          expect(entry[1]).not.toBe(received);
        }
      }
      expectLogOmitsReview(errorLog);
    }

    errorLog.mockClear();
    phase = "reuse";
    const firstReuse = await client
      .executeTransaction(account, request)
      .catch((error) => error);
    expect(firstReuse.pendingTransactionId).toBe(REVIEW_ID);
    expectLogOmitsReview(errorLog);

    errorLog.mockClear();
    phase = "reuse-again";
    const secondReuse = await client
      .executeTransaction(account, request)
      .catch((error) => error);
    expect(secondReuse.transactionReviewUrl).toBeUndefined();
    expect(secondReuse.pendingTransactionId).toBeUndefined();
    expect(secondReuse.message).toBe(
      "authentication failed: transaction review required"
    );
    expectLogOmitsReview(errorLog);

    errorLog.mockClear();
    phase = "uninitialized";
    const uninitialized = await client
      .executeTransaction(account, request)
      .catch((error) => error);
    expect(uninitialized.message).toBe("Client not initialized");
    expect(uninitialized.transactionReviewUrl).toBeUndefined();
    expect(uninitialized.pendingTransactionId).toBeUndefined();
    expectLogOmitsReview(errorLog);

    phase = "sign";
    await client.executeTransaction(account, request).catch((error) => error);

    errorLog.mockClear();
    phase = "unknown";
    const unknown = await client
      .submitNewTransactionBatch([new BatchItem()])
      .catch((error) => error);
    expect(unknown.code).toBe("BATCH_SUBMISSION_OUTCOME_UNKNOWN");
    expect(unknown.transactionReviewUrl).toBeUndefined();
    expect(unknown.pendingTransactionId).toBeUndefined();
    expect(unknown.submissionId).toEqual(expect.any(String));
    expectLogOmitsReview(errorLog);

    errorLog.mockClear();
    retryThrows.push(new Error("network down"));
    const retried = await client
      .retryProvenBatch(unknown.submissionId)
      .catch((error) => error);
    expect(retried.transactionReviewUrl).toBeUndefined();
    expect(retried.pendingTransactionId).toBeUndefined();
    expect(retried.message).toBe("network down");
    expectLogOmitsReview(errorLog);

    errorLog.mockClear();
    retryThrows.push(
      Object.assign(new Error("applying to the store failed"), {
        code: "ApplyTransactionAfterSubmitFailed",
      })
    );
    const applied = await client
      .retryProvenBatch(unknown.submissionId)
      .catch((error) => error);
    expect(applied.transactionReviewUrl).toBeUndefined();
    expect(applied.pendingTransactionId).toBeUndefined();
    expect(applied.message).toBe("applying to the store failed");
    expectLogOmitsReview(errorLog);
    expect(deliveryErrors).toEqual([]);
  });

  it("reads the worker auth slot only after the signing call starts", async () => {
    vi.stubGlobal("Worker", RecordingWorker);
    vi.spyOn(console, "log").mockImplementation(() => {});
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    const order = [];
    let authError = null;
    class WorkerWebClient {
      async createClient() {}
      lastAuthError() {
        order.push("read");
        return authError;
      }
      async executeTransaction() {
        order.push("enter");
        authError = null;
        authError = Object.assign(new Error("transaction review required"), {
          name: "TransactionReviewRequired",
          transactionReviewUrl: REVIEW_URL,
          pendingTransactionId: REVIEW_ID,
        });
        throw Object.assign(new Error("authentication failed"), {
          code: "AUTH",
          help: "unlock wallet",
        });
      }
    }
    const { client, worker } = createClient();
    const { deliveryErrors } = await connectWorker(worker, {
      WebClient: WorkerWebClient,
      AccountId: { fromHex: (value) => value },
      TransactionRequest: { deserialize: () => ({}) },
    });

    const received = await client
      .callMethodWithWorker(
        MethodName.EXECUTE_TRANSACTION,
        "account",
        new Uint8Array()
      )
      .catch((error) => error);

    expect(order).toEqual(["enter", "read"]);
    expect(deliveryErrors).toEqual([]);
    expect(received).toMatchObject({
      message: "authentication failed: transaction review required",
      code: "AUTH",
      help: "unlock wallet",
      transactionReviewUrl: REVIEW_URL,
      pendingTransactionId: REVIEW_ID,
    });
    expectLogOmitsReview(errorLog);
  });

  it("preserves structured MASM diagnostics across a worker execution error", async () => {
    vi.stubGlobal("Worker", RecordingWorker);
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const failure = Object.assign(new Error("transaction assertion failed"), {
      code: "EXECUTION_FAILED",
      help: "Inspect the transaction script.",
      masm: {
        errorCode: "18446744069414584320",
        assertionMessage: "expected a nonzero amount",
        file: "transaction.masm",
        span: { start: 12, end: 23 },
      },
    });
    class WorkerWebClient {
      async createClient() {}
      lastAuthError() {
        return null;
      }
      async executeTransaction() {
        throw failure;
      }
    }
    const { client, worker } = createClient();
    const { deliveryErrors } = await connectWorker(worker, {
      WebClient: WorkerWebClient,
      AccountId: { fromHex: (value) => value },
      TransactionRequest: { deserialize: () => ({}) },
    });

    const received = await client
      .callMethodWithWorker(
        MethodName.EXECUTE_TRANSACTION,
        "account",
        new Uint8Array()
      )
      .catch((error) => error);
    expect(received).toBeInstanceOf(Error);
    expect(received).toMatchObject({
      message: failure.message,
      code: failure.code,
      help: failure.help,
      masm: failure.masm,
    });
    expect(deliveryErrors).toEqual([]);
  });

  it.each([
    [MethodName.SUBMIT_NEW_TRANSACTION, "proving"],
    [MethodName.SUBMIT_NEW_TRANSACTION, "submission"],
    [MethodName.SUBMIT_NEW_TRANSACTION_WITH_PROVER, "proving"],
    [MethodName.SUBMIT_NEW_TRANSACTION_WITH_PROVER, "submission"],
  ])(
    "does not append stale auth detail after successful authentication in worker %s at %s",
    async (methodName, stage) => {
      vi.stubGlobal("Worker", RecordingWorker);
      vi.spyOn(console, "log").mockImplementation(() => {});
      vi.spyOn(console, "error").mockImplementation(() => {});
      const events = [];
      const sign = vi
        .fn()
        .mockImplementationOnce(() => {
          events.push("sign rejected");
          throw new Error("wallet locked");
        })
        .mockImplementationOnce(() => {
          events.push("sign resolved");
          return new Uint8Array([7]);
        });
      const authFailure = Object.assign(new Error("authentication failed"), {
        code: "AUTH",
        help: "unlock wallet",
      });
      const laterFailure = Object.assign(new Error(`${stage} failed`), {
        code: stage === "proving" ? "PROOF" : "TRANSPORT",
        help: "retry later",
      });
      let native;
      class WorkerWebClient {
        constructor() {
          native = this;
          this.authError = null;
        }
        async createClientWithExternalKeystore(...args) {
          this.sign = args[7];
        }
        lastAuthError() {
          return this.authError;
        }
        async executeTransaction() {
          try {
            await this.sign("pk", "inputs");
          } catch (error) {
            this.authError = error;
            throw authFailure;
          }
          this.authError = null;
          events.push("execution succeeded");
          return { id: () => ({ toHex: () => "tx-id" }) };
        }
        async proveTransaction() {
          events.push("proving");
          if (stage === "proving") throw laterFailure;
          return {};
        }
        async submitProvenTransaction() {
          events.push("submission");
          throw laterFailure;
        }
      }
      const { client, worker } = createClient({ sign });
      const { messages, deliveryErrors } = await connectWorker(worker, {
        WebClient: WorkerWebClient,
        AccountId: { fromHex: (value) => value },
        TransactionRequest: {
          deserialize: (value) => {
            if (value[0] === 255)
              throw new Error("invalid transaction request");
            return {};
          },
        },
        TransactionProver: { deserialize: () => ({}) },
      });
      const args = ["account", new Uint8Array()];
      if (methodName === MethodName.SUBMIT_NEW_TRANSACTION_WITH_PROVER) {
        args.push(new Uint8Array([1]));
      }

      await expect(
        client.callMethodWithWorker(methodName, ...args)
      ).rejects.toMatchObject({ code: "AUTH", help: "unlock wallet" });
      expect(native.lastAuthError().message).toBe("wallet locked");
      await expect(
        client.callMethodWithWorker(
          methodName,
          "account",
          new Uint8Array([255])
        )
      ).rejects.toMatchObject({ message: "invalid transaction request" });
      expect(native.lastAuthError().message).toBe("wallet locked");
      expect(events).toEqual(["sign rejected"]);
      const later = await client
        .callMethodWithWorker(methodName, ...args)
        .catch((error) => error);
      expect(later).toBeInstanceOf(Error);
      expect(later).toMatchObject({
        message: `${stage} failed`,
        code: laterFailure.code,
        help: "retry later",
      });
      expect(later.message).not.toContain("wallet locked");
      expect(native.lastAuthError()).toBeNull();
      expect(events).toEqual([
        "sign rejected",
        "sign resolved",
        "execution succeeded",
        "proving",
        ...(stage === "submission" ? ["submission"] : []),
      ]);
      const requests = messages.filter(
        ({ action }) => action === WorkerAction.EXECUTE_CALLBACK
      );
      expect(requests).toHaveLength(2);
      expect(requests[0].requestId).not.toBe(requests[1].requestId);
      for (const [index, callbackOk] of [false, true].entries()) {
        expect(worker.messages).toContainEqual(
          expect.objectContaining({
            callbackRequestId: requests[index].requestId,
            callbackOk,
          })
        );
      }
      const calls = worker.messages.filter(
        ({ action }) => action === WorkerAction.CALL_METHOD
      );
      expect(calls).toHaveLength(3);
      expect(new Set(calls.map(({ requestId }) => requestId)).size).toBe(3);
      for (const call of calls) {
        expect(messages).toContainEqual(
          expect.objectContaining({
            requestId: call.requestId,
            methodName,
            error: expect.any(Object),
          })
        );
      }
      expect(client.pendingRequests.size).toBe(0);
      expect(deliveryErrors).toEqual([]);
    }
  );

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    RecordingWorker.instances = [];
  });

  afterAll(() => {
    delete globalThis.self;
    delete globalThis.__midenWorkerWasm;
  });

  it("posts a successful sign reply from the real handler", async () => {
    vi.stubGlobal("Worker", RecordingWorker);
    vi.spyOn(console, "log").mockImplementation(() => {});
    const sign = vi.fn(async () => "signed");
    const { worker } = createClient({ sign, callbackTimeoutMs: 120000 });

    await worker.emit({
      action: WorkerAction.EXECUTE_CALLBACK,
      callbackType: CallbackType.SIGN,
      args: ["pk", "inputs"],
      requestId: "req-ok",
    });

    expect(sign).toHaveBeenCalledWith("pk", "inputs");
    expect(worker.messages).toContainEqual({
      callbackOk: true,
      callbackResult: "signed",
      callbackRequestId: "req-ok",
    });
  });

  it("settles current and later worker calls when terminated", async () => {
    vi.stubGlobal("Worker", RecordingWorker);
    vi.spyOn(console, "log").mockImplementation(() => {});
    const { client, worker } = createClient();
    await worker.emit({ ready: true });

    const current = client._serializeWasmCall(
      () => client.callMethodWithWorker("current"),
      "current"
    );
    await vi.waitFor(() => expect(client.pendingRequests.size).toBe(1));
    const currentSettlement = settleWithin(current);

    const later = client._serializeWasmCall(
      () => client.callMethodWithWorker("later"),
      "later"
    );
    const laterSettlement = settleWithin(later);
    const idleSettlement = settleWithin(client.waitForIdle());

    client.terminate();
    const afterTermination = settleWithin(
      client.callMethodWithWorker("after termination")
    );

    const [currentResult, laterResult, idleResult, afterResult] =
      await Promise.all([
        currentSettlement,
        laterSettlement,
        idleSettlement,
        afterTermination,
      ]);

    for (const [label, result] of [
      ["current", currentResult],
      ["later", laterResult],
      ["after termination", afterResult],
    ]) {
      expect(result.state, label).toBe("rejected");
      expect(result.error).toBeInstanceOf(Error);
      expect(result.error.message).toMatch(/terminated/i);
    }
    expect(idleResult.state).toBe("resolved");
    expect(client.pendingRequests.size).toBe(0);
    expect(worker.terminated).toBe(true);
    expect(
      worker.messages.some(
        ({ methodName }) => methodName === "after termination"
      )
    ).toBe(false);
  });

  it("rejects worker calls waiting for initialization when terminated", async () => {
    vi.stubGlobal("Worker", RecordingWorker);
    vi.spyOn(console, "log").mockImplementation(() => {});
    const { client, worker } = createClient();
    const call = client._serializeWasmCall(
      () => client.callMethodWithWorker("waiting for ready"),
      "waiting for ready"
    );
    const callSettlement = settleWithin(call);

    client.terminate();

    const result = await callSettlement;
    expect(result.state).toBe("rejected");
    expect(result.error).toBeInstanceOf(Error);
    expect(result.error.message).toMatch(/terminated/i);
    expect(client.pendingRequests.size).toBe(0);
    expect(worker.messages).toHaveLength(0);
  });

  it("posts a cloneable failure reply from the real handler", async () => {
    vi.stubGlobal("Worker", RecordingWorker);
    vi.spyOn(console, "log").mockImplementation(() => {});
    const { worker } = createClient({
      sign: async () => {
        throw new Error("wallet locked");
      },
      callbackTimeoutMs: 120000,
    });

    await worker.emit({
      action: WorkerAction.EXECUTE_CALLBACK,
      callbackType: CallbackType.SIGN,
      args: ["pk", "inputs"],
      requestId: "req-fail",
    });

    expect(worker.messages).toContainEqual({
      callbackOk: false,
      callbackError: { name: "Error", message: "wallet locked" },
      callbackRequestId: "req-fail",
    });
  });

  it.each([0, 120000, 2147483647])(
    "posts callbackTimeoutMs %s as INIT arg 12 (before optional classic wasmUrl)",
    async (callbackTimeoutMs) => {
      vi.stubGlobal("Worker", RecordingWorker);
      vi.spyOn(console, "log").mockImplementation(() => {});
      const { worker } = createClient({ sign: () => {}, callbackTimeoutMs });

      await initialize(worker);

      const init = worker.messages.find(
        ({ action }) => action === WorkerAction.INIT
      );
      // args[13] is the classic-worker WASM URL override (#286); may be set or undefined
      expect(init.args).toHaveLength(14);
      expect(init.args[0]).toBe("https://rpc.example");
      expect(init.args[4]).toBe(false);
      expect(init.args[5]).toBe(false);
      expect(init.args[6]).toBe(true);
      expect(init.args[9]).toBe("0xfee");
      expect(init.args[12]).toBe(callbackTimeoutMs);
    }
  );

  it.each([-1, Number.NaN, 2147483648])(
    "rejects invalid callbackTimeoutMs %s in the constructor before creating a worker",
    (callbackTimeoutMs) => {
      vi.stubGlobal("Worker", RecordingWorker);
      vi.spyOn(console, "log").mockImplementation(() => {});

      expect(() => createClient({ sign: () => {}, callbackTimeoutMs })).toThrow(
        "callbackTimeoutMs must be a non-negative finite number no greater than 2147483647"
      );
      expect(RecordingWorker.instances).toHaveLength(0);
    }
  );
});

// ── failed callbacks (#316) ───────────────────────────────────────────────────

describe("a callback that throws", () => {
  it("rejects with a thrown string as the message", async () => {
    const forwarder = bridgeTo(() => {
      throw "user rejected";
    });

    await expect(forwarder.forward("sign", [])).rejects.toMatchObject({
      message: "user rejected",
    });
  });

  it("rejects with the code of a thrown object that has no message", async () => {
    const forwarder = bridgeTo(() => {
      throw { code: 4001 };
    });

    const error = await forwarder.forward("sign", []).catch((e) => e);

    expect(error).toBeInstanceOf(Error);
    expect(error.code).toBe(4001);
    expect(error.message).toBe("sign callback threw an object with no message");
  });

  it("does not include unrelated thrown object fields in the error message", async () => {
    const forwarder = bridgeTo(() => {
      throw { code: 4001, privateData: "must not leak" };
    });

    const error = await forwarder.forward("sign", []).catch((e) => e);

    expect(error.code).toBe(4001);
    expect(error.message).toBe("sign callback threw an object with no message");
    expect(error.message).not.toContain("must not leak");
  });

  it("rejects when the callback throws null", async () => {
    const forwarder = bridgeTo(() => {
      throw null;
    });

    await expect(forwarder.forward("getKey", [])).rejects.toMatchObject({
      message: "getKey callback threw null",
    });
  });

  it("rejects when the callback throws undefined", async () => {
    const forwarder = bridgeTo(() => {
      throw undefined;
    });

    await expect(forwarder.forward("insertKey", [])).rejects.toMatchObject({
      message: "insertKey callback threw undefined",
    });
  });

  it("rejects for an Error with an empty message, keeping its name and code", async () => {
    const forwarder = bridgeTo(() => {
      throw Object.assign(new TypeError(""), { code: "LOCKED" });
    });

    const error = await forwarder.forward("sign", []).catch((e) => e);

    expect(error.name).toBe("TypeError");
    expect(error.code).toBe("LOCKED");
    expect(error.message).toBe("sign callback threw TypeError with no message");
  });

  it("keeps an Error's message, name, code, reason and cause", async () => {
    const forwarder = bridgeTo(async () => {
      throw Object.assign(new Error("wallet locked"), {
        name: "WalletError",
        code: "E_LOCKED",
        reason: "locked",
        cause: new Error("vault sealed"),
      });
    });

    const error = await forwarder.forward("sign", []).catch((e) => e);

    expect(error).toMatchObject({
      name: "WalletError",
      message: "wallet locked",
      code: "E_LOCKED",
      reason: "locked",
    });
    expect(error.cause).toBeInstanceOf(Error);
    expect(error.cause.message).toBe("vault sealed");
  });

  it("rejects when a sign callback throws an error with a circular cause", async () => {
    vi.useFakeTimers();
    const error = new Error("wallet locked");
    error.cause = error;
    const forwarder = bridgeTo(
      () => {
        throw error;
      },
      { timeoutMs: 10 }
    );

    const result = forwarder.forward("sign", []).catch((error) => error);
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(10);

    await expect(result).resolves.toMatchObject({
      message: "wallet locked",
      cause: { message: "sign callback threw a circular cause" },
    });
  });

  it("rejects when two callback errors have a circular cause", async () => {
    vi.useFakeTimers();
    const outer = new Error("wallet locked");
    const inner = new Error("vault sealed");
    outer.cause = inner;
    inner.cause = outer;
    const forwarder = bridgeTo(
      () => {
        throw outer;
      },
      { timeoutMs: 10 }
    );

    const result = forwarder.forward("sign", []).catch((error) => error);
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(10);

    await expect(result).resolves.toMatchObject({
      message: "wallet locked",
      cause: {
        message: "vault sealed",
        cause: { message: "sign callback threw a circular cause" },
      },
    });
  });

  it("replies with a fallback when all thrown value properties are unreadable", async () => {
    vi.useFakeTimers();
    const thrown = Object.defineProperties(
      {},
      {
        name: {
          get() {
            throw new Error("name unreadable");
          },
        },
        message: {
          get() {
            throw new Error("message unreadable");
          },
        },
        code: {
          get() {
            throw new Error("code unreadable");
          },
        },
        reason: {
          get() {
            throw new Error("reason unreadable");
          },
        },
        cause: {
          get() {
            throw new Error("cause unreadable");
          },
        },
      }
    );
    const forwarder = bridgeTo(
      () => {
        throw thrown;
      },
      { timeoutMs: 10 }
    );

    const result = forwarder.forward("sign", []).catch((error) => error);
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(10);

    await expect(result).resolves.toMatchObject({
      message: "sign callback threw an unreadable value",
    });
    expect(() =>
      structuredClone(serializeCallbackError(thrown, "sign"))
    ).not.toThrow();
  });

  it("keeps a readable message when later error properties throw", () => {
    const thrown = Object.defineProperties(
      { message: "wallet locked" },
      {
        code: {
          get() {
            throw new Error("code unreadable");
          },
        },
        cause: {
          get() {
            throw new Error("cause unreadable");
          },
        },
      }
    );

    const serialized = serializeCallbackError(thrown, "sign");

    expect(serialized).toEqual({ message: "wallet locked" });
    expect(() => structuredClone(serialized)).not.toThrow();
  });

  it("keeps a 12000-cause chain cloneable and truncates past 8", () => {
    const thrown = new Error("cause 0");
    let current = thrown;
    for (let depth = 1; depth <= 12000; depth++) {
      current.cause = new Error(`cause ${depth}`);
      current = current.cause;
    }

    const serialized = serializeCallbackError(thrown, "sign");

    expect(() => structuredClone(serialized)).not.toThrow();
    current = serialized;
    for (let depth = 0; depth < 8; depth++) {
      expect(current.message).toBe(`cause ${depth}`);
      current = current.cause;
    }
    expect(current.message).toBe("cause 8");
    expect(current.cause).toEqual({
      message: "sign callback threw a cause nested too deeply",
    });
  });

  it("does not invoke coercion hooks on thrown objects", () => {
    const toJSON = vi.fn(() => {
      throw new Error("json conversion failed");
    });
    const toPrimitive = vi.fn(() => {
      throw new Error("string conversion failed");
    });
    const thrown = {
      message: "",
      toJSON,
      [Symbol.toPrimitive]: toPrimitive,
    };

    expect(serializeCallbackError(thrown, "sign")).toEqual({
      message: "sign callback threw an object with no message",
    });
    expect(toJSON).not.toHaveBeenCalled();
    expect(toPrimitive).not.toHaveBeenCalled();
  });

  it("keeps the parent message and sanitizes an object cause without a message", () => {
    const thrown = Object.assign(new Error("wallet locked"), {
      name: "WalletError",
      code: "E_LOCKED",
      cause: Object.create(null),
    });

    const serialized = serializeCallbackError(thrown, "sign");

    expect(serialized).toEqual({
      name: "WalletError",
      message: "wallet locked",
      code: "E_LOCKED",
      cause: { message: "sign callback threw an object with no message" },
    });
    expect(() => structuredClone(serialized)).not.toThrow();
  });

  it("drops a code that cannot be structured-cloned instead of failing the reply", () => {
    const serialized = serializeCallbackError(
      { message: "no", code: () => {} },
      "sign"
    );

    expect(() => structuredClone(serialized)).not.toThrow();
    expect(serialized).toEqual({ message: "no" });
  });
});

describe("a callback that succeeds", () => {
  it("resolves with its result, including a falsy one", async () => {
    await expect(bridgeTo(() => undefined).forward("getKey", [])).resolves.toBe(
      undefined
    );
    await expect(
      bridgeTo(async () => new Uint8Array([1, 2])).forward("sign", [])
    ).resolves.toEqual(new Uint8Array([1, 2]));
  });
});

// ── time limits (#316) ────────────────────────────────────────────────────────

describe("callback time limits", () => {
  it("lets an unset sign wait past 30 seconds", async () => {
    vi.useFakeTimers();
    const forwarder = bridgeTo(
      () =>
        new Promise((resolve) =>
          setTimeout(() => resolve(new Uint8Array([7])), 45_000)
        )
    );

    const result = forwarder.forward("sign", []);
    await vi.advanceTimersByTimeAsync(45_000);

    await expect(result).resolves.toEqual(new Uint8Array([7]));
  });

  it("keeps the 30 second limit for an unset getKey", async () => {
    vi.useFakeTimers();
    const forwarder = bridgeTo(() => new Promise(() => {}));

    const result = forwarder.forward("getKey", []);
    const settled = expect(result).rejects.toThrow(/timed out after 30000ms$/);
    await vi.advanceTimersByTimeAsync(DEFAULT_CALLBACK_TIMEOUT_MS);

    await settled;
  });

  it("applies a configured limit to sign", async () => {
    vi.useFakeTimers();
    const forwarder = bridgeTo(() => new Promise(() => {}), {
      timeoutMs: 5_000,
    });

    const result = forwarder.forward("sign", []);
    const settled = expect(result).rejects.toThrow(/timed out after 5000ms$/);
    await vi.advanceTimersByTimeAsync(5_000);

    await settled;
  });

  it("ignores a reply that arrives after the limit", async () => {
    vi.useFakeTimers();
    const forwarder = bridgeTo(
      () => new Promise((resolve) => setTimeout(() => resolve("late"), 2_000)),
      { timeoutMs: 1_000 }
    );

    const result = forwarder.forward("getKey", []).catch((e) => e);
    await vi.advanceTimersByTimeAsync(2_000);

    expect((await result).message).toMatch(/timed out after 1000ms$/);
  });

  it("consumes a reply that arrives after its timeout", async () => {
    vi.useFakeTimers();
    let callbackRequestId;
    const forwarder = createCallbackForwarder({
      post: (request) => {
        callbackRequestId = request.requestId;
      },
      timeoutMs: () => 1_000,
    });

    const result = forwarder.forward("getKey", []);
    const timedOut = expect(result).rejects.toThrow(/timed out after 1000ms$/);
    await vi.advanceTimersByTimeAsync(1_000);
    await timedOut;

    expect(
      forwarder.handleReply({
        callbackRequestId,
        callbackOk: true,
        callbackResult: "late",
      })
    ).toBe(true);
    await expect(result).rejects.toThrow(/timed out after 1000ms$/);
  });

  it("maps callbackTimeoutMs to a limit for each callback", () => {
    expect(callbackTimeoutFor("sign", undefined)).toBeUndefined();
    expect(callbackTimeoutFor("getKey", undefined)).toBe(30_000);
    expect(callbackTimeoutFor("insertKey", undefined)).toBe(30_000);
    expect(callbackTimeoutFor("sign", 0)).toBeUndefined();
    expect(callbackTimeoutFor("getKey", 0)).toBeUndefined();
    expect(callbackTimeoutFor("sign", 0.5)).toBe(1);
    expect(callbackTimeoutFor("sign", 120_000)).toBe(120_000);
    expect(callbackTimeoutFor("insertKey", 120_000)).toBe(120_000);
  });

  it("rejects an invalid callbackTimeoutMs", () => {
    expect(validateCallbackTimeoutMs(undefined)).toBeUndefined();
    expect(validateCallbackTimeoutMs(0)).toBe(0);
    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY, "1000"]) {
      expect(() => validateCallbackTimeoutMs(bad)).toThrow(TypeError);
    }
  });

  it("reports non-finite numeric callbackTimeoutMs values accurately", () => {
    for (const [bad, value] of [
      [Number.NaN, "NaN"],
      [Number.POSITIVE_INFINITY, "Infinity"],
      [Number.NEGATIVE_INFINITY, "-Infinity"],
    ]) {
      expect(() => validateCallbackTimeoutMs(bad)).toThrow(
        `callbackTimeoutMs must be a non-negative finite number no greater than 2147483647, got ${value}`
      );
    }
  });

  it("rejects a callbackTimeoutMs above the timer limit", () => {
    expect(() => validateCallbackTimeoutMs(2_147_483_648)).toThrow(
      "callbackTimeoutMs must be a non-negative finite number no greater than 2147483647, got 2147483648"
    );
    expect(validateCallbackTimeoutMs(2_147_483_647)).toBe(2_147_483_647);
  });

  it("passes the largest callback timeout to timers for every callback", () => {
    vi.useFakeTimers();
    const timer = vi.spyOn(globalThis, "setTimeout");

    for (const callbackType of ["sign", "getKey", "insertKey"]) {
      const forwarder = createCallbackForwarder({
        post: () => {},
        timeoutMs: () => 2_147_483_647,
      });
      forwarder.forward(callbackType, []);
    }

    expect(timer).toHaveBeenCalledTimes(3);
    for (const [, delay] of timer.mock.calls) {
      expect(delay).toBe(2_147_483_647);
    }
  });

  it("binds INIT timeouts and settles worker callback replies", async () => {
    vi.resetModules();
    const messages = [];
    let callbacks;

    class WorkerWebClient {
      async createClientWithExternalKeystore(
        _rpcUrl,
        _noteTransportUrl,
        _seed,
        _storeName,
        _feeFaucetId,
        getKey,
        insertKey,
        sign
      ) {
        callbacks = { getKey, insertKey, sign };
      }
    }

    globalThis.self = {
      postMessage(message) {
        messages.push(structuredClone(message));
      },
    };
    globalThis.__midenWorkerWasm = {
      WebClient: WorkerWebClient,
      setupLogging() {},
    };

    await import("../workers/web-client-methods-worker.js");
    expect(messages).toContainEqual({ loaded: true });

    globalThis.self.onmessage({
      data: {
        action: WorkerAction.INIT,
        args: [
          "https://rpc.example",
          undefined,
          undefined,
          "worker-callback-bridge-store",
          true,
          true,
          true,
          null,
          1,
          "0xfee",
          undefined,
          undefined,
          1000,
        ],
      },
    });
    await vi.waitFor(() => expect(messages).toContainEqual({ ready: true }));

    const successfulReply = callbacks.sign("pk-success", "inputs");
    const successRequest = messages.findLast(
      ({ action }) => action === WorkerAction.EXECUTE_CALLBACK
    );
    globalThis.self.onmessage({
      data: {
        callbackOk: true,
        callbackResult: "signed",
        callbackRequestId: successRequest.requestId,
      },
    });
    await expect(successfulReply).resolves.toBe("signed");

    const rejectedReply = callbacks.sign("pk-rejected", "inputs");
    const rejectedRequest = messages.findLast(
      ({ action }) => action === WorkerAction.EXECUTE_CALLBACK
    );
    globalThis.self.onmessage({
      data: {
        callbackOk: false,
        callbackError: { message: "wallet locked" },
        callbackRequestId: rejectedRequest.requestId,
      },
    });
    await expect(rejectedReply).rejects.toThrow("wallet locked");

    vi.useFakeTimers();
    const timeoutRequest = async (callbackType, callback) => {
      const pending = callback();
      const request = messages.findLast(
        (message) =>
          message.action === WorkerAction.EXECUTE_CALLBACK &&
          message.callbackType === callbackType
      );
      const rejection = expect(pending).rejects.toThrow(
        new RegExp(`Callback ${callbackType}-.+ timed out after 1000ms`)
      );
      await vi.advanceTimersByTimeAsync(1000);
      await rejection;
      return request;
    };

    const lateRequest = await timeoutRequest("sign", () =>
      callbacks.sign("pk-timeout", "inputs")
    );
    await timeoutRequest("getKey", () => callbacks.getKey("pk"));
    await timeoutRequest("insertKey", () => callbacks.insertKey("pk", "key"));

    globalThis.self.onmessage({
      data: {
        callbackOk: true,
        callbackResult: "late",
        callbackRequestId: lateRequest.requestId,
      },
    });
    expect(
      messages.some(
        ({ error }) => error?.message === "Unsupported action: undefined"
      )
    ).toBe(false);
  });
});

describe("handleReply", () => {
  it("consumes stale callback replies but leaves ordinary messages alone", () => {
    const forwarder = createCallbackForwarder({
      post: () => {},
      timeoutMs: () => undefined,
    });

    expect(forwarder.handleReply({ action: "init" })).toBe(false);
    expect(
      forwarder.handleReply({
        callbackRequestId: "sign-unknown",
        callbackOk: true,
      })
    ).toBe(true);
  });

  it.each([
    ["missing", undefined],
    ["null", null],
  ])("rejects a callback with a %s error payload", async (_, callbackError) => {
    const posted = [];
    const forwarder = createCallbackForwarder({
      post: (request) => posted.push(request),
      timeoutMs: () => undefined,
    });
    const pending = forwarder.forward("sign", []);
    const rejected = pending.catch((error) => error);
    const reply = {
      callbackOk: false,
      callbackRequestId: posted[0].requestId,
    };
    if (callbackError !== undefined) reply.callbackError = callbackError;

    expect(forwarder.handleReply(reply)).toBe(true);

    const error = await rejected;
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBeTruthy();
  });

  it.each([
    ["empty string", ""],
    ["null", null],
  ])(
    "rejects a legacy reply with a %s callbackError",
    async (_, callbackError) => {
      const posted = [];
      const forwarder = createCallbackForwarder({
        post: (request) => posted.push(request),
        timeoutMs: () => undefined,
      });
      const pending = forwarder.forward("sign", []);

      expect(
        forwarder.handleReply({
          callbackRequestId: posted[0].requestId,
          callbackError,
        })
      ).toBe(true);
      await expect(pending).rejects.toBeInstanceOf(Error);
    }
  );

  it("rejects the pending callback when a correlated error reply is malformed", async () => {
    let request;
    const forwarder = createCallbackForwarder({
      post: (message) => {
        request = message;
      },
      timeoutMs: () => undefined,
    });
    const result = forwarder.forward("sign", []).then(
      () => ({ status: "resolved" }),
      (error) => ({ status: "rejected", error })
    );

    let replyError = null;
    try {
      forwarder.handleReply({
        callbackRequestId: request.requestId,
        callbackOk: false,
        callbackError: null,
      });
    } catch (error) {
      replyError = error;
    }

    const settlement = await Promise.race([
      result,
      new Promise((resolve) =>
        setTimeout(() => resolve({ status: "pending" }), 1000)
      ),
    ]);

    expect({ replyError, settlement }).toMatchObject({
      replyError: null,
      settlement: {
        status: "rejected",
        error: {
          message: "Invalid callback error reply from the main thread",
        },
      },
    });
  });
});

describe("deserializeCallbackError", () => {
  it("bounds deserialized causes while preserving parent fields", () => {
    const serialized = {
      name: "WalletError",
      message: "cause 0",
      code: "E_LOCKED",
      reason: "locked",
    };
    let current = serialized;
    for (let depth = 1; depth <= 12000; depth++) {
      current.cause = { message: `cause ${depth}` };
      current = current.cause;
    }

    const error = deserializeCallbackError(serialized);

    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({
      name: "WalletError",
      message: "cause 0",
      code: "E_LOCKED",
      reason: "locked",
    });
    current = error;
    for (let depth = 0; depth < 8; depth++) {
      expect(current.message).toBe(`cause ${depth}`);
      current = current.cause;
    }
    expect(current.message).toBe("cause 8");
    expect(current.cause.message).toBe(
      "callback failed with a cause nested too deeply"
    );
    expect(current.cause).not.toHaveProperty("cause");
  });

  it("preserves short callback cause chains", () => {
    const error = deserializeCallbackError({
      message: "outer",
      cause: { message: "inner" },
    });

    expect(error.message).toBe("outer");
    expect(error.cause).toBeInstanceOf(Error);
    expect(error.cause.message).toBe("inner");
    expect(error.cause).not.toHaveProperty("cause");
  });

  it("returns a plain Error when only a message was sent", () => {
    const error = deserializeCallbackError({ message: "boom" });

    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("Error");
    expect(error).not.toHaveProperty("code");
  });
});

describe("WebClient.createClient callback timeout", () => {
  it("rejects an invalid timeout before loading WASM", async () => {
    await expect(
      WasmWebClient.createClient(
        "https://rpc.testnet.miden.io",
        undefined,
        undefined,
        undefined,
        undefined,
        false,
        undefined,
        undefined,
        undefined,
        undefined,
        2147483648
      )
    ).rejects.toThrow(
      "callbackTimeoutMs must be a non-negative finite number no greater than 2147483647"
    );
  });
});

describe("transaction authentication error detail", () => {
  it.each(["wallet locked", new Error("wallet locked")])(
    "appends readable callback detail to the native error",
    (detail) => {
      expect(appendAuthError("authentication failed", detail)).toBe(
        "authentication failed: wallet locked"
      );
    }
  );

  it("does not duplicate callback detail already in the error", () => {
    expect(
      appendAuthError("authentication failed: wallet locked", "wallet locked")
    ).toBe("authentication failed: wallet locked");
  });

  it.each([
    null,
    undefined,
    "",
    4001,
    { privateData: "must not leak" },
    new Error(""),
  ])("ignores callback values without a readable message", (detail) => {
    expect(appendAuthError("authentication failed", detail)).toBe(
      "authentication failed"
    );
  });

  it("ignores a callback value whose message getter throws", () => {
    const detail = Object.defineProperty({}, "message", {
      get() {
        throw new Error("must not leak");
      },
    });
    expect(appendAuthError("authentication failed", detail)).toBe(
      "authentication failed"
    );
  });
});

describe("executeTransaction auth error boundaries", () => {
  it("keeps an in-thread rejection free of Para handoff fields", async () => {
    const review = Object.assign(new Error("transaction review required"), {
      name: "TransactionReviewRequired",
      transactionReviewUrl: REVIEW_URL,
      pendingTransactionId: REVIEW_ID,
    });
    const error = Object.assign(new Error("authentication failed"), {
      code: "AUTH",
      help: "unlock wallet",
    });
    const wasmWebClient = {
      executeTransaction: async () => {
        throw error;
      },
      lastAuthError: () => review,
    };
    const client = Object.assign(Object.create(WasmWebClient.prototype), {
      worker: null,
      wasmWebClient,
      getWasmWebClient: async () => wasmWebClient,
      _wasmCallChain: Promise.resolve(),
    });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(client.executeTransaction({}, {})).rejects.toBe(error);
      expect(wasmWebClient.lastAuthError()).toBe(review);
      expect(error.transactionReviewUrl).toBeUndefined();
      expect(error.pendingTransactionId).toBeUndefined();
      expectLogOmitsReview(log);
    } finally {
      log.mockRestore();
    }
  });

  it.each(["wallet locked", new Error("wallet locked")])(
    "enriches direct errors while preserving the native code and identity",
    async (detail) => {
      const error = Object.assign(new Error("authentication failed"), {
        code: "AUTH",
      });
      const wasmWebClient = {
        executeTransaction: async () => {
          throw error;
        },
        lastAuthError: () => detail,
      };
      const client = Object.assign(Object.create(WasmWebClient.prototype), {
        worker: null,
        wasmWebClient,
        getWasmWebClient: async () => wasmWebClient,
        _wasmCallChain: Promise.resolve(),
      });
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        await expect(client.executeTransaction({}, {})).rejects.toBe(error);
        expect(error.message).toBe("authentication failed: wallet locked");
        expect(error.code).toBe("AUTH");
      } finally {
        log.mockRestore();
      }
    }
  );

  it("enriches worker errors while preserving the native code", async () => {
    vi.resetModules();
    const messages = [];
    class WorkerWebClient {
      async createClient() {}
      async executeTransaction() {
        throw Object.assign(new Error("authentication failed"), {
          code: "AUTH",
        });
      }
      lastAuthError() {
        return "wallet locked";
      }
    }
    globalThis.self = {
      postMessage: (message) => messages.push(structuredClone(message)),
    };
    globalThis.__midenWorkerWasm = {
      WebClient: WorkerWebClient,
      setupLogging() {},
      AccountId: { fromHex: (value) => value },
      TransactionRequest: {
        deserialize: (value) => {
          if (value[0] === 255) throw new Error("invalid transaction request");
          return value;
        },
      },
    };
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await import("../workers/web-client-methods-worker.js");
      globalThis.self.onmessage({
        data: { action: WorkerAction.INIT, args: [] },
      });
      await vi.waitFor(() => expect(messages).toContainEqual({ ready: true }));
      globalThis.self.onmessage({
        data: {
          action: WorkerAction.CALL_METHOD,
          methodName: "executeTransaction",
          requestId: "tx-auth",
          args: ["account", new Uint8Array()],
        },
      });
      await vi.waitFor(() =>
        expect(
          messages.find((message) => message.requestId === "tx-auth")
        ).toMatchObject({
          error: {
            message: "authentication failed: wallet locked",
            code: "AUTH",
          },
        })
      );
      globalThis.self.onmessage({
        data: {
          action: WorkerAction.CALL_METHOD,
          methodName: "executeTransaction",
          requestId: "tx-invalid",
          args: ["account", new Uint8Array([255])],
        },
      });
      await vi.waitFor(() =>
        expect(
          messages.find((message) => message.requestId === "tx-invalid")
        ).toMatchObject({ error: { message: "invalid transaction request" } })
      );
    } finally {
      log.mockRestore();
      delete globalThis.self;
      delete globalThis.__midenWorkerWasm;
    }
  });

  it.each([
    ["submitNewTransaction", "proving"],
    ["submitNewTransaction", "submission"],
    ["submitNewTransactionWithProver", "proving"],
    ["submitNewTransactionWithProver", "submission"],
  ])(
    "does not append stale auth detail after successful authentication in direct %s at %s",
    async (method, stage) => {
      const events = [];
      const walletError = new Error("wallet locked");
      const sign = vi
        .fn()
        .mockImplementationOnce(() => {
          events.push("sign rejected");
          throw walletError;
        })
        .mockImplementationOnce(() => {
          events.push("sign resolved");
          return new Uint8Array([7]);
        });
      const authFailure = Object.assign(new Error("authentication failed"), {
        code: "AUTH",
        help: "unlock wallet",
      });
      const laterFailure = Object.assign(new Error(`${stage} failed`), {
        code: stage === "proving" ? "PROOF" : "TRANSPORT",
        help: "retry later",
      });
      let authError = null;
      const wasmWebClient = {
        lastAuthError: () => authError,
        async [method]() {
          try {
            await sign("pk", "inputs");
          } catch (error) {
            authError = error;
            throw authFailure;
          }
          authError = null;
          events.push("execution succeeded", "proving");
          if (stage === "submission") events.push("submission");
          throw laterFailure;
        },
      };
      const client = Object.assign(Object.create(WasmWebClient.prototype), {
        worker: null,
        wasmWebClient,
        getWasmWebClient: async () => wasmWebClient,
        _wasmCallChain: Promise.resolve(),
      });
      const args =
        method === "submitNewTransaction"
          ? ["account", {}]
          : ["account", {}, {}];
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        await expect(client[method](...args)).rejects.toBe(authFailure);
        expect(authFailure.code).toBe("AUTH");
        expect(authFailure.help).toBe("unlock wallet");
        expect(wasmWebClient.lastAuthError()).toBe(walletError);
        await expect(client[method](...args)).rejects.toBe(laterFailure);
        expect(laterFailure.code).toBe(
          stage === "proving" ? "PROOF" : "TRANSPORT"
        );
        expect(laterFailure.help).toBe("retry later");
        expect(laterFailure.message).toBe(`${stage} failed`);
        expect(laterFailure.message).not.toContain("wallet locked");
        expect(wasmWebClient.lastAuthError()).toBeNull();
        expect(events).toEqual([
          "sign rejected",
          "sign resolved",
          "execution succeeded",
          "proving",
          ...(stage === "submission" ? ["submission"] : []),
        ]);
        expect(sign.mock.calls).toEqual([
          ["pk", "inputs"],
          ["pk", "inputs"],
        ]);
      } finally {
        log.mockRestore();
      }
    }
  );

  it.each(["submitNewTransaction", "submitNewTransactionWithProver"])(
    "enriches direct submit errors via %s",
    async (method) => {
      const wasmWebClient = {
        lastAuthError: () => "wallet locked",
      };
      const client = Object.assign(Object.create(WasmWebClient.prototype), {
        worker: null,
        wasmWebClient,
        getWasmWebClient: async () => wasmWebClient,
        _wasmCallChain: Promise.resolve(),
      });
      const args =
        method === "submitNewTransaction"
          ? ["account", {}]
          : ["account", {}, {}];
      const log = vi.spyOn(console, "error").mockImplementation(() => {});

      try {
        const error = Object.assign(new Error("authentication failed"), {
          code: "AUTH",
          help: "unlock wallet",
        });
        wasmWebClient[method] = async () => {
          throw error;
        };

        await expect(client[method](...args)).rejects.toBe(error);
        expect(error.code).toBe("AUTH");
        expect(error.help).toBe("unlock wallet");
        expect(error.message).toBe("authentication failed: wallet locked");
        expect(error.message.split("wallet locked")).toHaveLength(2);
      } finally {
        log.mockRestore();
      }
    }
  );

  it.each([
    MethodName.SUBMIT_NEW_TRANSACTION,
    MethodName.SUBMIT_NEW_TRANSACTION_WITH_PROVER,
  ])("enriches worker submit errors via %s", async (methodName) => {
    vi.resetModules();
    const messages = [];
    class WorkerWebClient {
      async createClient() {}
      async executeTransaction() {
        throw Object.assign(new Error("authentication failed"), {
          code: "AUTH",
          help: "unlock wallet",
        });
      }
      lastAuthError() {
        return "wallet locked";
      }
    }
    globalThis.self = {
      postMessage: (message) => messages.push(structuredClone(message)),
    };
    globalThis.__midenWorkerWasm = {
      WebClient: WorkerWebClient,
      setupLogging() {},
      AccountId: { fromHex: (value) => value },
      TransactionRequest: { deserialize: () => ({}) },
      TransactionProver: { deserialize: () => ({}) },
    };
    const log = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      await import("../workers/web-client-methods-worker.js");
      globalThis.self.onmessage({
        data: { action: WorkerAction.INIT, args: [] },
      });
      await vi.waitFor(() => expect(messages).toContainEqual({ ready: true }));

      const requestId = `auth-${methodName}`;
      const args = ["account", new Uint8Array()];
      if (methodName === MethodName.SUBMIT_NEW_TRANSACTION_WITH_PROVER) {
        args.push(new Uint8Array([1]));
      }
      globalThis.self.onmessage({
        data: {
          action: WorkerAction.CALL_METHOD,
          methodName,
          requestId,
          args,
        },
      });
      await vi.waitFor(() =>
        expect(
          messages.find((message) => message.requestId === requestId)
        ).toBeDefined()
      );
      const reply = messages.find((message) => message.requestId === requestId);
      expect(reply.methodName).toBe(methodName);
      expect(reply.error.code).toBe("AUTH");
      expect(reply.error.help).toBe("unlock wallet");
      expect(reply.error.message).toBe("authentication failed: wallet locked");
      expect(reply.error.message.split("wallet locked")).toHaveLength(2);
    } finally {
      log.mockRestore();
      delete globalThis.self;
      delete globalThis.__midenWorkerWasm;
    }
  });
});
