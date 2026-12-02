import loadWasm from "../../dist/wasm.js";
import { CallbackType, MethodName, WorkerAction } from "../constants.js";
import { appendAuthError, createCallbackForwarder } from "../callbackBridge.js";

let wasmModule = null;
/** Optional WASM URL from the main thread (classic worker path, #286). */
let initWasmUrl = undefined;

const getWasmOrThrow = async (moduleOrPath) => {
  if (!wasmModule) {
    wasmModule = await loadWasm(moduleOrPath ?? initWasmUrl);
  }
  if (!wasmModule) {
    throw new Error(
      "Miden WASM bindings are unavailable in the worker environment."
    );
  }
  return wasmModule;
};

const serializeUnknown = (value) => {
  if (typeof value === "string") {
    return value;
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
};

// Opaque ProvenBatchSubmission handles cannot cross postMessage. Stash them
// here and round-trip a submissionId so retryProvenBatch can reuse the same
// worker WASM instance without re-proving (#571).
const provenBatchSubmissions = new Map();
// A caller can abandon an unknown outcome without retrying; bound what those
// leave behind by releasing the oldest handle first.
const MAX_PROVEN_BATCH_SUBMISSIONS = 8;
let nextProvenBatchSubmissionId = 1;

const stashProvenBatchSubmission = (error, reuseId) => {
  if (
    !error ||
    error.code !== "BATCH_SUBMISSION_OUTCOME_UNKNOWN" ||
    !error.submission
  ) {
    return error;
  }
  // A repeated indeterminate retry replaces its own entry, so one batch holds
  // one handle, and the superseded handle is released.
  const submissionId = reuseId ?? String(nextProvenBatchSubmissionId++);
  provenBatchSubmissions.get(submissionId)?.free?.();
  provenBatchSubmissions.set(submissionId, error.submission);
  if (provenBatchSubmissions.size > MAX_PROVEN_BATCH_SUBMISSIONS) {
    const [oldestId, oldest] = provenBatchSubmissions.entries().next().value;
    provenBatchSubmissions.delete(oldestId);
    oldest.free?.();
  }
  error.submissionId = submissionId;
  if (
    !error.transactionIds &&
    typeof error.submission.transactionIds === "function"
  ) {
    error.transactionIds = Array.from(error.submission.transactionIds(), (id) =>
      id.toHex()
    );
  }
  // Drop the WASM handle before structured clone.
  delete error.submission;
  return error;
};

const serializeError = (error) => {
  if (error instanceof Error) {
    return {
      name: error.name,
      message: error.message,
      stack: error.stack,
      cause: error.cause ? serializeError(error.cause) : undefined,
      code: error.code,
      // Remediation text the Rust layer attaches alongside `code`. Without it
      // here, a worker-backed failure is less diagnosable than the identical
      // failure on the main thread.
      help: error.help,
      masm: error.masm,
      submissionId: error.submissionId,
      transactionIds: error.transactionIds,
    };
  }

  if (typeof error === "object" && error !== null) {
    return {
      name: error.name ?? "Error",
      message: error.message ?? serializeUnknown(error),
    };
  }

  return {
    name: "Error",
    message: serializeUnknown(error),
  };
};

/**
 * Worker for executing WebClient methods in a separate thread.
 *
 * This worker offloads computationally heavy tasks from the main thread by handling
 * WebClient operations asynchronously. It imports the WASM module and instantiates a
 * WASM WebClient, then listens for messages from the main thread to perform one of two actions:
 *
 * 1. **Initialization (init):**
 *    - The worker receives an "init" message along with user parameters (RPC URL and seed).
 *    - It instantiates the WASM WebClient and calls its createClient method.
 *    - Once initialization is complete, the worker sends a `{ ready: true }` message back to signal
 *      that it is fully initialized.
 *
 * 2. **Method Invocation (callMethod):**
 *    - The worker receives a "callMethod" message with a specific method name and arguments.
 *    - It uses a mapping (defined in `methodHandlers`) to route the call to the corresponding WASM WebClient method.
 *    - Complex data is serialized before being sent and deserialized upon return.
 *    - The result (or any error) is then posted back to the main thread.
 *
 * The worker uses a message queue to process incoming messages sequentially, ensuring that only one message
 * is handled at a time.
 *
 * Additionally, the worker immediately sends a `{ loaded: true }` message upon script load. This informs the main
 * thread that the worker script is loaded and ready to receive the "init" message.
 *
 * Supported actions (defined in `WorkerAction`):
 *   - "init"       : Initialize the WASM WebClient with provided parameters.
 *   - "callMethod" : Invoke a designated method on the WASM WebClient.
 *
 * Supported method names are defined in the `MethodName` constant.
 */

// Global state variables.
let wasmWebClient = null;
let wasmSeed = null; // Seed for the WASM WebClient, if needed.
// IndexedDB name the mock client opened. SYNC/SUBMIT mock paths recreate the
// wasm client and must reopen the same store as INIT_MOCK.
let wasmMockStoreName = "mock_client_db";
let ready = false; // Indicates if the worker is fully initialized.

const createMockClientOn = async (
  client,
  seed,
  serializedMockChain,
  serializedMockNoteTransportNode
) =>
  client.createMockClient(
    seed,
    serializedMockChain,
    serializedMockNoteTransportNode,
    wasmMockStoreName
  );
let messageQueue = []; // Queue for sequential processing.
let processing = false; // Flag to ensure one message is processed at a time.

// The `callbackTimeoutMs` client option, received with INIT.
let callbackTimeoutMs;

// Keystore callbacks run on the main thread; this forwards each one there and
// settles it from the reply `self.onmessage` hands back.
const callbackForwarder = createCallbackForwarder({
  post: (request) =>
    self.postMessage({ action: WorkerAction.EXECUTE_CALLBACK, ...request }),
  timeoutMs: () => callbackTimeoutMs,
});

// Define proxy functions for callbacks that communicate with main thread
const callbackProxies = {
  getKey: async (pubKey) =>
    callbackForwarder.forward(CallbackType.GET_KEY, [pubKey]),
  insertKey: async (pubKey, secretKey) =>
    callbackForwarder.forward(CallbackType.INSERT_KEY, [pubKey, secretKey]),
  sign: async (pubKey, signingInputs) =>
    callbackForwarder.forward(CallbackType.SIGN, [pubKey, signingInputs]),
};

// Define a mapping from method names to handler functions.
const methodHandlers = {
  [MethodName.SYNC_STATE]: async () => {
    // Call the internal WASM method (sync lock is handled at the JS wrapper level)
    const syncSummary = await wasmWebClient.syncStateImpl();
    const serializedSyncSummary = syncSummary.serialize();
    return serializedSyncSummary.buffer;
  },
  [MethodName.SYNC_NOTE_TRANSPORT]: async () => {
    await wasmWebClient.syncNoteTransportImpl();
  },
  [MethodName.SYNC_CHAIN]: async () => {
    const syncSummary = await wasmWebClient.syncChainImpl();
    const serializedSyncSummary = syncSummary.serialize();
    return serializedSyncSummary.buffer;
  },
  [MethodName.APPLY_TRANSACTION]: async (args) => {
    const wasm = await getWasmOrThrow();
    const [serializedTransactionResult, submissionHeight] = args;
    const transactionResultBytes = new Uint8Array(serializedTransactionResult);
    const transactionResult = wasm.TransactionResult.deserialize(
      transactionResultBytes
    );
    const transactionUpdate = await wasmWebClient.applyTransaction(
      transactionResult,
      submissionHeight
    );
    const serializedUpdate = transactionUpdate.serialize();
    return serializedUpdate.buffer;
  },
  [MethodName.EXECUTE_TRANSACTION]: async (args) => {
    const wasm = await getWasmOrThrow();
    const [accountIdHex, serializedTransactionRequest] = args;
    const accountId = wasm.AccountId.fromHex(accountIdHex);
    const transactionRequestBytes = new Uint8Array(
      serializedTransactionRequest
    );
    const transactionRequest = wasm.TransactionRequest.deserialize(
      transactionRequestBytes
    );
    let result;
    try {
      result = await wasmWebClient.executeTransaction(
        accountId,
        transactionRequest
      );
    } catch (error) {
      const authError = wasmWebClient.lastAuthError();
      if (typeof error === "string") {
        throw appendAuthError(error, authError);
      }
      if (error instanceof Error) {
        error.message = appendAuthError(error.message, authError);
      }
      throw error;
    }
    const serializedResult = result.serialize();
    return serializedResult.buffer;
  },
  [MethodName.EXECUTE_TRANSACTION_AT]: async (args) => {
    const wasm = await getWasmOrThrow();
    const [accountIdHex, serializedTransactionRequest, serializedAnchor] = args;
    const accountId = wasm.AccountId.fromHex(accountIdHex);
    const transactionRequest = wasm.TransactionRequest.deserialize(
      new Uint8Array(serializedTransactionRequest)
    );
    const anchor = wasm.ChainAnchor.deserialize(
      new Uint8Array(serializedAnchor)
    );
    try {
      const result = await wasmWebClient.executeTransactionAt(
        accountId,
        transactionRequest,
        anchor
      );
      const serializedResult = result.serialize();
      return serializedResult.buffer;
    } catch (error) {
      const authError = wasmWebClient.lastAuthError();
      if (typeof error === "string") {
        throw appendAuthError(error, authError);
      }
      if (error instanceof Error) {
        error.message = appendAuthError(error.message, authError);
      }
      throw error;
    } finally {
      // Rebuilt from bytes on every anchored execution and the largest
      // transient here, since it carries a partial blockchain. The binding
      // borrows it, so it is dead once the call settles; waiting for the
      // finalizer would let linear memory track GC pressure on a tiny wrapper.
      anchor.free();
    }
  },
  [MethodName.PROVE_TRANSACTION]: async (args) => {
    const wasm = await getWasmOrThrow();
    const [serializedTransactionResult, proverPayload] = args;
    const transactionResultBytes = new Uint8Array(serializedTransactionResult);
    const transactionResult = wasm.TransactionResult.deserialize(
      transactionResultBytes
    );

    const prover = proverPayload
      ? wasm.TransactionProver.deserialize(proverPayload)
      : undefined;

    const proven = await wasmWebClient.proveTransaction(
      transactionResult,
      prover
    );
    const serializedProven = proven.serialize();
    return serializedProven.buffer;
  },
  [MethodName.SUBMIT_NEW_TRANSACTION]: async (args) => {
    const wasm = await getWasmOrThrow();
    const [accountIdHex, serializedTransactionRequest] = args;
    const accountId = wasm.AccountId.fromHex(accountIdHex);
    const transactionRequestBytes = new Uint8Array(
      serializedTransactionRequest
    );
    const transactionRequest = wasm.TransactionRequest.deserialize(
      transactionRequestBytes
    );

    let result;
    try {
      result = await wasmWebClient.executeTransaction(
        accountId,
        transactionRequest
      );
    } catch (error) {
      const authError = wasmWebClient.lastAuthError();
      if (typeof error === "string") throw appendAuthError(error, authError);
      if (error instanceof Error) {
        error.message = appendAuthError(error.message, authError);
      }
      throw error;
    }

    const transactionId = result.id().toHex();

    const proven = await wasmWebClient.proveTransaction(result);
    const submissionHeight = await wasmWebClient.submitProvenTransaction(
      proven,
      result
    );
    const transactionUpdate = await wasmWebClient.applyTransaction(
      result,
      submissionHeight
    );

    return {
      transactionId,
      submissionHeight,
      serializedTransactionResult: result.serialize().buffer,
      serializedTransactionUpdate: transactionUpdate.serialize().buffer,
    };
  },
  [MethodName.SUBMIT_NEW_TRANSACTION_BATCH]: async (args) => {
    const wasm = await getWasmOrThrow();
    const [serializedItems] = args;
    // Rebuild each (account, request) pair in this instance, in order, so the
    // batch runs exactly as the main-thread path runs it. This returns a plain
    // block number, so unlike the single-submit handlers there is no result
    // object to serialize back across the boundary.
    const items = serializedItems.map(
      ([accountIdHex, serializedTransactionRequest]) =>
        new wasm.BatchItem(
          wasm.AccountId.fromHex(accountIdHex),
          wasm.TransactionRequest.deserialize(
            new Uint8Array(serializedTransactionRequest)
          )
        )
    );
    try {
      return await wasmWebClient.submitNewTransactionBatch(items);
    } catch (error) {
      const authError = wasmWebClient.lastAuthError();
      if (typeof error === "string") {
        throw appendAuthError(error, authError);
      }
      if (error instanceof Error) {
        error.message = appendAuthError(error.message, authError);
      }
      throw stashProvenBatchSubmission(error);
    }
  },
  [MethodName.RETRY_PROVEN_BATCH]: async (args) => {
    const [submissionId] = args;
    const submission = provenBatchSubmissions.get(String(submissionId));
    if (!submission) {
      throw new Error(
        `Unknown proven batch submission id: ${submissionId}. Retries must use the submissionId from the same worker that produced BATCH_SUBMISSION_OUTCOME_UNKNOWN, and the worker keeps only the ${MAX_PROVEN_BATCH_SUBMISSIONS} most recent unresolved ones.`
      );
    }
    try {
      const blockNumber = await wasmWebClient.retryProvenBatch(submission);
      provenBatchSubmissions.delete(String(submissionId));
      submission.free?.();
      return blockNumber;
    } catch (error) {
      // Only an accepted batch (late local apply failure) leaves nothing to
      // retry. Any other failure may have happened before the node saw the
      // retry (stale key, transport), so the handle stays for another attempt.
      if (error?.code === "ApplyTransactionAfterSubmitFailed") {
        provenBatchSubmissions.delete(String(submissionId));
        submission.free?.();
        throw error;
      }
      const authError = wasmWebClient.lastAuthError();
      if (typeof error === "string") {
        throw appendAuthError(error, authError);
      }
      if (error instanceof Error) {
        error.message = appendAuthError(error.message, authError);
      }
      throw stashProvenBatchSubmission(error, String(submissionId));
    }
  },
  [MethodName.SUBMIT_NEW_TRANSACTION_WITH_PROVER]: async (args) => {
    const wasm = await getWasmOrThrow();
    const [accountIdHex, serializedTransactionRequest, proverPayload] = args;
    const accountId = wasm.AccountId.fromHex(accountIdHex);
    const transactionRequestBytes = new Uint8Array(
      serializedTransactionRequest
    );
    const transactionRequest = wasm.TransactionRequest.deserialize(
      transactionRequestBytes
    );

    // Deserialize the prover from the serialized payload
    const prover = proverPayload
      ? wasm.TransactionProver.deserialize(proverPayload)
      : undefined;

    let result;
    try {
      result = await wasmWebClient.executeTransaction(
        accountId,
        transactionRequest
      );
    } catch (error) {
      const authError = wasmWebClient.lastAuthError();
      if (typeof error === "string") throw appendAuthError(error, authError);
      if (error instanceof Error) {
        error.message = appendAuthError(error.message, authError);
      }
      throw error;
    }

    const transactionId = result.id().toHex();

    const proven = await wasmWebClient.proveTransaction(result, prover);
    const submissionHeight = await wasmWebClient.submitProvenTransaction(
      proven,
      result
    );
    const transactionUpdate = await wasmWebClient.applyTransaction(
      result,
      submissionHeight
    );

    return {
      transactionId,
      submissionHeight,
      serializedTransactionResult: result.serialize().buffer,
      serializedTransactionUpdate: transactionUpdate.serialize().buffer,
    };
  },
};

// Add mock methods to the handler mapping.
methodHandlers[MethodName.SYNC_STATE_MOCK] = async (args) => {
  let [serializedMockChain, serializedMockNoteTransportNode] = args;
  serializedMockChain = new Uint8Array(serializedMockChain);
  serializedMockNoteTransportNode = serializedMockNoteTransportNode
    ? new Uint8Array(serializedMockNoteTransportNode)
    : null;
  await createMockClientOn(
    wasmWebClient,
    wasmSeed,
    serializedMockChain,
    serializedMockNoteTransportNode
  );

  return await methodHandlers[MethodName.SYNC_STATE]();
};

methodHandlers[MethodName.SYNC_CHAIN_MOCK] = async (args) => {
  let [serializedMockChain, serializedMockNoteTransportNode] = args;
  serializedMockChain = new Uint8Array(serializedMockChain);
  serializedMockNoteTransportNode = serializedMockNoteTransportNode
    ? new Uint8Array(serializedMockNoteTransportNode)
    : null;
  await createMockClientOn(
    wasmWebClient,
    wasmSeed,
    serializedMockChain,
    serializedMockNoteTransportNode
  );

  return await methodHandlers[MethodName.SYNC_CHAIN]();
};

methodHandlers[MethodName.SYNC_NOTE_TRANSPORT_MOCK] = async (args) => {
  let [serializedMockChain, serializedMockNoteTransportNode] = args;
  serializedMockChain = new Uint8Array(serializedMockChain);
  serializedMockNoteTransportNode = serializedMockNoteTransportNode
    ? new Uint8Array(serializedMockNoteTransportNode)
    : null;
  await createMockClientOn(
    wasmWebClient,
    wasmSeed,
    serializedMockChain,
    serializedMockNoteTransportNode
  );

  return await methodHandlers[MethodName.SYNC_NOTE_TRANSPORT]();
};

methodHandlers[MethodName.SUBMIT_NEW_TRANSACTION_MOCK] = async (args) => {
  const wasm = await getWasmOrThrow();
  let serializedMockNoteTransportNode = args.pop();
  let serializedMockChain = args.pop();
  serializedMockChain = new Uint8Array(serializedMockChain);
  serializedMockNoteTransportNode = serializedMockNoteTransportNode
    ? new Uint8Array(serializedMockNoteTransportNode)
    : null;

  wasmWebClient = new wasm.WebClient();
  await createMockClientOn(
    wasmWebClient,
    wasmSeed,
    serializedMockChain,
    serializedMockNoteTransportNode
  );

  const result = await methodHandlers[MethodName.SUBMIT_NEW_TRANSACTION](args);

  const updatedMockChain = (await wasmWebClient.serializeMockChain()).buffer;
  const updatedMockNoteTransportNode = (
    await wasmWebClient.serializeMockNoteTransportNode()
  ).buffer;

  return {
    transactionId: result.transactionId,
    submissionHeight: result.submissionHeight,
    serializedTransactionResult: result.serializedTransactionResult,
    serializedTransactionUpdate: result.serializedTransactionUpdate,
    serializedMockChain: updatedMockChain,
    serializedMockNoteTransportNode: updatedMockNoteTransportNode,
  };
};

methodHandlers[MethodName.SUBMIT_NEW_TRANSACTION_WITH_PROVER_MOCK] = async (
  args
) => {
  const wasm = await getWasmOrThrow();
  let serializedMockNoteTransportNode = args.pop();
  let serializedMockChain = args.pop();
  serializedMockChain = new Uint8Array(serializedMockChain);
  serializedMockNoteTransportNode = serializedMockNoteTransportNode
    ? new Uint8Array(serializedMockNoteTransportNode)
    : null;

  wasmWebClient = new wasm.WebClient();
  await createMockClientOn(
    wasmWebClient,
    wasmSeed,
    serializedMockChain,
    serializedMockNoteTransportNode
  );

  const result =
    await methodHandlers[MethodName.SUBMIT_NEW_TRANSACTION_WITH_PROVER](args);

  const updatedMockChain = (await wasmWebClient.serializeMockChain()).buffer;
  const updatedMockNoteTransportNode = (
    await wasmWebClient.serializeMockNoteTransportNode()
  ).buffer;

  return {
    transactionId: result.transactionId,
    submissionHeight: result.submissionHeight,
    serializedTransactionResult: result.serializedTransactionResult,
    serializedTransactionUpdate: result.serializedTransactionUpdate,
    serializedMockChain: updatedMockChain,
    serializedMockNoteTransportNode: updatedMockNoteTransportNode,
  };
};

/**
 * Process a single message event.
 */
async function processMessage(event) {
  const { action, args, methodName, requestId } = event.data;
  try {
    if (action === WorkerAction.INIT) {
      const [
        rpcUrl,
        noteTransportUrl,
        seed,
        storeName,
        hasGetKeyCb,
        hasInsertKeyCb,
        hasSignCb,
        logLevel,
        numThreads,
        feeFaucetId,
        noteTransportMaxRetries,
        noteTransportRetryIntervalMs,
        initCallbackTimeoutMs,
        wasmUrl,
        storageOptions,
      ] = args;
      callbackTimeoutMs = initCallbackTimeoutMs;
      // Prefer the main-thread-resolved URL when present (classic worker).
      initWasmUrl = wasmUrl;
      const wasm = await getWasmOrThrow(wasmUrl);

      if (logLevel) {
        wasm.setupLogging(logLevel);
      }

      // Initialize rayon's thread pool inside THIS worker's WASM instance.
      // The SDK runs proving here rather than on the main thread wherever a
      // worker is in use, so a pool initialized only in main-thread WASM does
      // not parallelize the prove. Without this, par_iter()/par_chunks() in
      // miden-crypto + p3-maybe-rayon return current_num_threads() == 1 and fall
      // through to sequential code despite the parallel features being on.
      if (
        numThreads &&
        numThreads > 1 &&
        typeof wasm.initThreadPool === "function"
      ) {
        await wasm.initThreadPool(numThreads);
      }

      wasmWebClient = new wasm.WebClient();

      // Check if any callbacks are provided
      const useExternalKeystore = hasGetKeyCb || hasInsertKeyCb || hasSignCb;
      const indexedDb = storageOptions?.indexedDb;
      const storageArgs = indexedDb
        ? [
            {
              durability: indexedDb.durability,
              onFailure: indexedDb.notify
                ? (failure) =>
                    self.postMessage({
                      action: WorkerAction.INDEXED_DB_FAILURE,
                      failure,
                    })
                : undefined,
            },
          ]
        : [];

      if (useExternalKeystore) {
        // Use callback proxies that communicate with the main thread
        await wasmWebClient.createClientWithExternalKeystore(
          rpcUrl,
          noteTransportUrl,
          seed,
          storeName,
          feeFaucetId,
          hasGetKeyCb ? callbackProxies.getKey : undefined,
          hasInsertKeyCb ? callbackProxies.insertKey : undefined,
          hasSignCb ? callbackProxies.sign : undefined,
          noteTransportMaxRetries,
          noteTransportRetryIntervalMs,
          ...storageArgs
        );
      } else {
        await wasmWebClient.createClient(
          rpcUrl,
          noteTransportUrl,
          seed,
          storeName,
          feeFaucetId,
          noteTransportMaxRetries,
          noteTransportRetryIntervalMs,
          ...storageArgs
        );
      }

      wasmSeed = seed;
      ready = true;
      self.postMessage({ ready: true });
      return;
    } else if (action === WorkerAction.INIT_MOCK) {
      const [
        seed,
        logLevel,
        numThreads,
        serializedMockChain,
        serializedMockNoteTransportNode,
        storeName,
        wasmUrl,
      ] = args;
      initWasmUrl = wasmUrl;
      const wasm = await getWasmOrThrow(wasmUrl);

      if (logLevel) {
        wasm.setupLogging(logLevel);
      }

      // Initialize rayon's pool inside THIS worker's WASM instance — same
      // rationale as the INIT path above: any proving that happens here uses
      // this instance, and a pool initialized in another one does not
      // parallelize it.
      if (
        numThreads &&
        numThreads > 1 &&
        typeof wasm.initThreadPool === "function"
      ) {
        await wasm.initThreadPool(numThreads);
      }

      wasmMockStoreName = storeName ?? "mock_client_db";
      wasmWebClient = new wasm.WebClient();
      await createMockClientOn(
        wasmWebClient,
        seed,
        serializedMockChain ? new Uint8Array(serializedMockChain) : undefined,
        serializedMockNoteTransportNode
          ? new Uint8Array(serializedMockNoteTransportNode)
          : undefined
      );

      wasmSeed = seed;
      ready = true;
      self.postMessage({ ready: true });
      return;
    } else if (action === WorkerAction.CALL_METHOD) {
      if (!ready) {
        throw new Error("Worker is not ready. Please initialize first.");
      }
      if (!wasmWebClient) {
        throw new Error("WebClient not initialized in worker.");
      }
      // Look up the handler from the mapping.
      const handler = methodHandlers[methodName];
      if (!handler) {
        throw new Error(`Unsupported method: ${methodName}`);
      }
      const result = await handler(args);
      self.postMessage({ requestId, result, methodName });
      return;
    } else {
      throw new Error(`Unsupported action: ${action}`);
    }
  } catch (error) {
    const serializedError = serializeError(error);
    console.error(
      "WORKER: Error occurred - %s",
      serializedError.message,
      error
    );
    self.postMessage({ requestId, error: serializedError, methodName });
  }
}

/**
 * Process messages one at a time from the messageQueue.
 */
async function processQueue() {
  if (processing || messageQueue.length === 0) return;
  processing = true;
  const event = messageQueue.shift();
  try {
    await processMessage(event);
  } finally {
    processing = false;
    processQueue(); // Process next message in queue.
  }
}

// Enqueue incoming messages and process them sequentially.
self.onmessage = (event) => {
  if (callbackForwarder.handleReply(event.data)) {
    return;
  }
  messageQueue.push(event);
  processQueue();
};

// Immediately signal that the worker script has loaded.
// This tells the main thread that the file is fully loaded before sending the "init" message.
self.postMessage({ loaded: true });
