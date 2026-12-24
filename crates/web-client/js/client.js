import { AccountsResource } from "./resources/accounts.js";
import { TransactionsResource } from "./resources/transactions.js";
import { NotesResource } from "./resources/notes.js";
import { TagsResource } from "./resources/tags.js";
import { ChainResource } from "./resources/chain.js";
import { SettingsResource } from "./resources/settings.js";
import { CompilerResource } from "./resources/compiler.js";
import { KeystoreResource } from "./resources/keystore.js";
import { PswapResource } from "./resources/pswap.js";
import { ContractsResource } from "./resources/contracts.js";
import {
  hashSeed,
  resolveAccountRef,
  validateNoteTransportRetryOptions,
} from "./utils.js";
import { validateCallbackTimeoutMs } from "./callbackBridge.js";

const MAX_U64 = 0xffff_ffff_ffff_ffffn;
const MAX_U32 = 0xffff_ffff;

// The bindings take the max fee as a 64-bit integer. A value outside that range
// must not reach them: the Node.js binding aborts on one.
function resolveMaxFee(maxFee) {
  if (maxFee === undefined) {
    return undefined;
  }
  const isInteger =
    typeof maxFee === "bigint" ||
    (typeof maxFee === "number" && Number.isSafeInteger(maxFee));
  if (!isInteger || maxFee < 0 || BigInt(maxFee) > MAX_U64) {
    throw new TypeError(
      "maxFee must be a non-negative integer of at most 64 bits, in the native fee asset"
    );
  }
  return BigInt(maxFee);
}

function resolveFeeMarginPercent(feeMarginPercent) {
  if (
    !Number.isInteger(feeMarginPercent) ||
    feeMarginPercent < 1 ||
    feeMarginPercent > MAX_U32
  ) {
    throw new TypeError(
      "feeMarginPercent must be a positive integer: 100 keeps the max fee, and 150 adds half of it"
    );
  }
  return feeMarginPercent;
}

// The longest delay setTimeout can hold; a larger one fires at once.
const MAX_TIMER_MS = 2147483647;

/**
 * MidenClient wraps the existing proxy-wrapped WebClient with a resource-based API.
 *
 * Resource classes receive the proxy client and call its methods, handling all type
 * conversions (string -> AccountId, number -> BigInt, string -> enum).
 */
export class MidenClient {
  // Injected by index.js to resolve circular imports
  static _WasmWebClient = null;
  static _MockWasmWebClient = null;
  static _getWasmOrThrow = null;
  static _createTrustedHandle = null;

  #inner;
  #getWasm;
  #terminated = false;
  #defaultProver = null;
  #isMock = false;
  #healthRpc = null;
  #healthRpcUsers = 0;
  #healthMonitors = new Set();
  #idleNoteWaits = new Set();

  constructor(inner, getWasm, defaultProver) {
    this.#inner = inner;
    this.#getWasm = getWasm;
    this.#defaultProver = defaultProver ?? null;

    this.accounts = new AccountsResource(inner, getWasm, this);
    this.transactions = new TransactionsResource(inner, getWasm, this);
    this.notes = new NotesResource(inner, getWasm, this);
    this.tags = new TagsResource(inner, getWasm, this);
    this.chain = new ChainResource(getWasm, this, (fn) => this.#withRpc(fn));
    this.settings = new SettingsResource(inner, getWasm, this);
    this.compile = new CompilerResource(inner, getWasm, this);
    this.keystore = new KeystoreResource(inner, this);
    this.pswap = new PswapResource(inner, getWasm, this);
    this.contracts = new ContractsResource(getWasm, this);
  }

  /**
   * Escape hatch: runs `fn` with exclusive access to the proxied JS
   * WebClient that backs this MidenClient.
   *
   * The proxy forwards missing properties to the underlying wasm-bindgen
   * `WebClient`, so `fn` can reach lower-level methods like
   * `executeTransaction`, `proveTransaction[WithProver]`,
   * `submitProvenTransaction`, `applyTransaction`,
   * `newSendTransactionRequest`, `newConsumeTransactionRequest`, etc.
   *
   * Intended for advanced consumers that need to split the bundled
   * execute → prove → submit → apply pipeline across contexts — for example,
   * a Chrome MV3 extension that runs `executeTransaction` in its service
   * worker, dispatches the prove step to a `chrome.offscreen` document
   * (where wasm-bindgen-rayon can spawn a real thread pool), then runs
   * `submitProvenTransaction` + `applyTransaction` back in the SW.
   *
   * The callback runs inside `_serializeWasmCall`, so the WASM RefCell is
   * held for the duration of `fn`. Concurrent SDK calls (sync, other
   * transactions, etc.) queue on the same chain and run after `fn`
   * settles, including calls that land during one of `fn`'s awaits. The
   * raw-bound accessors in `SYNC_METHODS` (index.js) and the `keystore`
   * getter are the exception: they never queue.
   * Without this serialization, raw inner-client access would race the
   * proxy's chain and trip wasm-bindgen's "recursive use of an object
   * detected" panic.
   *
   * Re-entrancy: `fn` receives a trusted handle on the client, and only
   * calls made through that handle run inline in the slot `fn` holds;
   * queueing them would deadlock behind `fn` itself. Use the handle, not
   * another reference to the client, inside `fn`: a queued call through any
   * other reference queues behind `fn` and never settles while `fn`
   * awaits it. Local reads take no turn, so they run from any reference.
   * Calls through the handle run inline, so await them one at a
   * time. Once `fn` settles, calls through a kept handle queue like any
   * other.
   *
   * A call inside `fn` that takes the store lock (see
   * `WebClient._withStoreLock`) still waits for other clients on the same
   * store, and runs its own work rather than joining a sync this client
   * queued behind `fn`.
   *
   * Stability: marked `@internal`. The shape of the proxied client is
   * intentionally not part of the documented public API and may change
   * between SDK versions. If you depend on this method, pin the SDK
   * version and test the lower-level surface carefully on each upgrade.
   * If your use case is common enough to warrant a stable public API,
   * file an issue.
   *
   * @internal
   * @template T
   * @param {(inner: object) => Promise<T>} fn - Async callback receiving
   *   the proxied JS WebClient. Must not return references that escape
   *   the callback's lifetime (the lock is released on settle).
   * @returns {Promise<T>} The resolved value of `fn`.
   */
  _withInnerWebClient(fn) {
    this.assertNotTerminated();
    if (typeof fn !== "function") {
      throw new TypeError("_withInnerWebClient: fn must be a function");
    }
    const inner = this.#inner;
    return inner._serializeWasmCall(async () => {
      const { handle, release } = MidenClient._createTrustedHandle(inner);
      try {
        return await fn(handle);
      } finally {
        release();
      }
    });
  }

  /**
   * Creates and initializes a new MidenClient.
   *
   * If no `rpcUrl` is provided, defaults to testnet with full configuration
   * (RPC, prover, note transport, autoSync).
   *
   * `feeFaucetId` is deprecated and not needed: creating the client stores the
   * chain's protocol configuration, which names the fee asset.
   *
   * `noteTransportMaxRetries` and `noteTransportRetryIntervalMs` are checked
   * before anything is created; an out-of-range value throws a `TypeError`.
   *
   * @param {ClientOptions} [options] - Client configuration options.
   * @returns {Promise<MidenClient>} A fully initialized client.
   */
  static async create(options) {
    validateNoteTransportRetryOptions(
      options?.noteTransportMaxRetries,
      options?.noteTransportRetryIntervalMs
    );

    if (!options?.rpcUrl) {
      return MidenClient.createTestnet(options);
    }

    const getWasm = MidenClient._getWasmOrThrow;
    const WebClientClass = MidenClient._WasmWebClient;

    if (!WebClientClass || !getWasm) {
      throw new Error(
        "MidenClient not initialized. Import from the SDK package entry point."
      );
    }

    validateCallbackTimeoutMs(options?.callbackTimeoutMs);

    const seed = options?.seed ? await hashSeed(options.seed) : undefined;

    const rpcUrl = resolveRpcUrl(options?.rpcUrl);
    const noteTransportUrl = resolveNoteTransportUrl(options?.noteTransportUrl);

    // `useWorker: false` opts out of the Web Worker shim that wraps WASM
    // calls. The shim exists to keep the main thread responsive in
    // browser/extension contexts, but it serializes the prover via
    // `TransactionProver.serialize()` — a format that has no encoding for
    // `newCallbackProver(jsFn)` and silently downgrades it to `"local"`.
    // Mobile/Tauri/native-prover consumers must pass `useWorker: false`.
    const useWorker = options?.useWorker;
    // The observability options reach the wrapper's constructor, which is the
    // only place `observeSensitive` can be set — see `applyObserverOptions`.
    let inner;
    if (options?.keystore) {
      inner = await WebClientClass.createClientWithExternalKeystore(
        rpcUrl,
        noteTransportUrl,
        seed,
        options?.storeName,
        options.keystore.getKey,
        options.keystore.insertKey,
        options.keystore.sign,
        undefined,
        useWorker,
        options,
        options?.feeFaucetId,
        options?.noteTransportMaxRetries,
        options?.noteTransportRetryIntervalMs,
        options?.callbackTimeoutMs,
        options?.exclusive
      );
    } else {
      inner = await WebClientClass.createClient(
        rpcUrl,
        noteTransportUrl,
        seed,
        options?.storeName,
        undefined,
        useWorker,
        options,
        options?.feeFaucetId,
        options?.noteTransportMaxRetries,
        options?.noteTransportRetryIntervalMs,
        undefined,
        options?.exclusive
      );
    }

    let client;
    try {
      let defaultProver = null;
      if (options?.proverUrl) {
        const wasm = await getWasm();
        defaultProver = resolveProver(options.proverUrl, wasm);
      }

      client = new MidenClient(inner, getWasm, defaultProver);

      if (options?.autoSync) {
        await client.sync();
      }
    } catch (error) {
      // Never handed to the caller, so nothing else would terminate it.
      if (client) {
        client.terminate();
      } else {
        inner.terminate?.();
      }
      throw error;
    }

    return client;
  }

  /**
   * Creates a client preconfigured for testnet use.
   *
   * Defaults: rpcUrl "testnet", proverUrl "testnet", noteTransportUrl "testnet", autoSync true.
   * All defaults can be overridden via options.
   *
   * `feeFaucetId` is deprecated and not needed: creating the client stores the
   * chain's protocol configuration, which names the fee asset.
   *
   * @param {ClientOptions} [options] - Options to override defaults.
   * @returns {Promise<MidenClient>} A fully initialized testnet client.
   */
  static async createTestnet(options) {
    return MidenClient.create({
      rpcUrl: "testnet",
      proverUrl: "testnet",
      noteTransportUrl: "testnet",
      autoSync: true,
      ...options,
    });
  }

  /**
   * Creates a client preconfigured for devnet use.
   *
   * Defaults: rpcUrl "devnet", proverUrl "devnet", noteTransportUrl "devnet", autoSync true.
   * All defaults can be overridden via options.
   *
   * `feeFaucetId` is deprecated and not needed: creating the client stores the
   * chain's protocol configuration, which names the fee asset.
   *
   * @param {ClientOptions} [options] - Options to override defaults.
   * @returns {Promise<MidenClient>} A fully initialized devnet client.
   */
  static async createDevnet(options) {
    return MidenClient.create({
      rpcUrl: "devnet",
      proverUrl: "devnet",
      noteTransportUrl: "devnet",
      autoSync: true,
      ...options,
    });
  }

  /**
   * Creates a client preconfigured for mainnet use.
   *
   * Defaults: rpcUrl "mainnet", proverUrl "mainnet", noteTransportUrl "mainnet", autoSync true.
   * All defaults can be overridden via options.
   *
   * `feeFaucetId` is deprecated and not needed: creating the client stores the
   * chain's protocol configuration, which names the fee asset.
   *
   * @param {ClientOptions} [options] - Options to override defaults.
   * @returns {Promise<MidenClient>} A fully initialized mainnet client.
   */
  static async createMainnet(options) {
    return MidenClient.create({
      rpcUrl: "mainnet",
      proverUrl: "mainnet",
      noteTransportUrl: "mainnet",
      autoSync: true,
      ...options,
    });
  }

  /**
   * Resolves once the WASM module is initialized and safe to use.
   *
   * Idempotent and shared across callers: the underlying loader memoizes the
   * in-flight promise, so concurrent `ready()` calls await the same
   * initialization and post-init callers resolve immediately from a cached
   * module. Safe to call from `MidenProvider`, tutorial helpers, and any
   * other consumer simultaneously.
   *
   * Useful on the `/lazy` entry (e.g. Next.js / Capacitor), where no
   * top-level await runs at import time. On the default (eager) entry this
   * is redundant — importing the module already awaits WASM — but calling it
   * is still harmless.
   *
   * @returns {Promise<void>} Resolves when WASM is initialized.
   */
  static async ready() {
    const getWasm = MidenClient._getWasmOrThrow;
    if (!getWasm) {
      throw new Error(
        "MidenClient not initialized. Import from the SDK package entry point."
      );
    }
    await getWasm();
  }

  /**
   * Creates a mock client for testing.
   *
   * @param {MockOptions} [options] - Mock client options.
   * @returns {Promise<MidenClient>} A mock client.
   */
  static async createMock(options) {
    const getWasm = MidenClient._getWasmOrThrow;
    const MockWebClientClass = MidenClient._MockWasmWebClient;

    if (!MockWebClientClass || !getWasm) {
      throw new Error(
        "MidenClient not initialized. Import from the SDK package entry point."
      );
    }

    const seed = options?.seed ? await hashSeed(options.seed) : undefined;

    const inner = await MockWebClientClass.createClient(
      options?.serializedMockChain,
      options?.serializedNoteTransport,
      seed,
      undefined,
      options?.storeName
    );

    const client = new MidenClient(inner, getWasm, null);
    client.#isMock = true;
    return client;
  }

  /** Returns the client-level default prover (set from ClientOptions.proverUrl). */
  get defaultProver() {
    return this.#defaultProver;
  }

  /**
   * Syncs the client: fetches private notes from the Note Transport Layer, then syncs on-chain
   * state with the Miden node. Fails fast on either.
   *
   * @returns {Promise<SyncSummary>} The sync summary.
   */
  async sync() {
    this.assertNotTerminated();
    return await this.#inner.syncState();
  }

  /**
   * Syncs on-chain state only (no NTL fetch).
   *
   * @returns {Promise<SyncSummary>}
   */
  async syncChain() {
    this.assertNotTerminated();
    return await this.#inner.syncChain();
  }

  /**
   * Fetches private notes from the Note Transport Layer.
   *
   * @returns {Promise<void>}
   */
  async syncNoteTransport() {
    this.assertNotTerminated();
    return await this.#inner.syncNoteTransport();
  }

  /**
   * Returns the current sync height.
   *
   * @returns {Promise<number>} The current sync height.
   */
  async getSyncHeight() {
    this.assertNotTerminated();
    return await this.#inner.getSyncHeight();
  }

  /**
   * Resolves once every serialized WASM call that was already on the
   * internal `_serializeWasmCall` chain when `waitForIdle()` was called
   * (execute, submit, prove, apply, sync, or account creation) has
   * settled. Use this from callers that need to perform a non-WASM-side
   * action — e.g. clearing an in-memory auth key on wallet lock — after
   * the kernel finishes, so its auth callback doesn't race with the key
   * being cleared.
   *
   * Does NOT wait for calls enqueued after `waitForIdle()` returns —
   * intentional, so a caller can drain and proceed without being blocked
   * indefinitely by concurrent workload.
   *
   * A call that takes the store lock is on the chain from the moment it is
   * made, like every other call; see `WebClient._withStoreLock`.
   *
   * Safe to call at any time; returns immediately if nothing was in
   * flight.
   *
   * @returns {Promise<void>}
   */
  async waitForIdle() {
    this.assertNotTerminated();
    await this.#inner.waitForIdle();
  }

  /**
   * Returns the raw JS value that the most recent sign-callback invocation
   * threw, or `null` if the last sign call succeeded (or no call has
   * happened yet).
   *
   * Useful for recovering structured metadata (e.g. a `reason: 'locked'`
   * property) that the kernel-level `auth::request` diagnostic would
   * otherwise erase. Call immediately after catching a failed
   * `transactions.submit` / `transactions.send` / `transactions.consume`.
   *
   * Meaningful only with `useWorker: false`: under the worker shim the
   * sign callback fires against the worker's WASM keystore, while this
   * accessor reads the main-thread instance — which never signed — so it
   * returns `null`. The callback itself still fires under the worker (it is
   * proxied back to the main thread); it is only this accessor that cannot
   * see the error, so consumers who need the signal require
   * `useWorker: false`.
   *
   * @returns {any} The raw thrown value, or `null`.
   */
  lastAuthError() {
    this.assertNotTerminated();
    return this.#inner.lastAuthError();
  }

  /**
   * Terminates the underlying client: stops its Web Worker if there is one,
   * and releases the main-realm wasm client and, through it, its IndexedDB
   * store connection once the calls already queued or running have settled.
   * After this, all method calls will throw. To wait for the release, use
   * `await using` or `await client[Symbol.asyncDispose]()`. The release is
   * browser-only: on the Node.js binding only the store's ownership claim
   * (see `ClientOptions.exclusive`) is released.
   * A store handle you obtain yourself, such as an AccountReader from
   * `accountReader`, keeps the connection open until you free it.
   */
  terminate() {
    this.#terminated = true;
    for (const stop of this.#healthMonitors) stop();
    for (const cancel of [...this.#idleNoteWaits]) {
      cancel(new Error("Client terminated"));
    }
    this.#releaseHealthRpc();
    const defaultProver = this.#defaultProver;
    this.#defaultProver = null;
    try {
      this.#inner.terminate?.();
    } finally {
      defaultProver?.free?.();
    }
  }

  /** Terminates the client without waiting for the release; see `terminate()`. */
  [Symbol.dispose]() {
    this.terminate();
  }

  /**
   * Terminates the client, then waits until its wasm client is freed and its
   * store connection released, so the store can be deleted or reopened once
   * this settles. On the Node.js binding it releases only the store's
   * ownership claim and resolves at once.
   * A store handle you obtain yourself, such as an AccountReader from
   * `accountReader`, keeps the connection open until you free it.
   */
  async [Symbol.asyncDispose]() {
    this.terminate();
    await this.#inner.waitForIdle?.();
  }

  /**
   * Returns the faucet of the chain's fee asset.
   *
   * Replaces `BlockHeader.feeFaucetId()`: since 0.17 the fee asset lives in the
   * protocol configuration rather than the block header. Creating the client
   * stores the configuration the genesis block commits to, and syncs store the
   * one later blocks commit to, so this reports the faucet that configuration
   * names from creation on.
   *
   * @returns {Promise<AccountId>} The fee faucet's account ID.
   */
  async feeFaucetId() {
    this.assertNotTerminated();
    return await this.#inner.feeFaucetId();
  }

  /**
   * Returns the protocol configuration of the connected network, including its
   * fee asset, so a dApp need not hardcode it per network.
   *
   * Creating the client stores the configuration the genesis block commits to,
   * and syncs store the one later blocks commit to, so this resolves from
   * creation on.
   *
   * @returns {Promise<ProtocolConfig>} The configuration the synced block commits to.
   */
  async protocolConfig() {
    this.assertNotTerminated();
    return await this.#inner.protocolConfig();
  }

  /**
   * Returns the identifier of the underlying store (e.g. IndexedDB database name, file path).
   *
   * @returns {string} The store identifier.
   */
  async storeIdentifier() {
    this.assertNotTerminated();
    return await this.#inner.storeIdentifier();
  }

  /**
   * Returns the URL of the node this client was created against, e.g.
   * `"https://rpc.devnet.miden.io"`. Shorthands are already resolved, and a
   * client created without `rpcUrl` reports the testnet endpoint it defaulted
   * to. A mock client talks to no node and returns `undefined`.
   *
   * Synchronous: the value is fixed at creation, so it never waits behind an
   * in-flight call.
   *
   * @returns {string | undefined} The node URL, or `undefined` for a mock client.
   */
  endpoint() {
    this.assertNotTerminated();
    return this.#inner.endpoint();
  }

  /**
   * Asks the node for its status. Never rejects for a node problem: an
   * unreachable node, a failed request or a mock client (which has no node)
   * resolve to `{ reachable: false, error }`. Runs outside the client's call
   * queue, so it answers while a sync is in flight.
   *
   * @returns {Promise<HealthStatus>} The node's health.
   */
  async checkHealth() {
    this.assertNotTerminated();
    return await this.#probeHealth();
  }

  /**
   * Checks the node's health now and then every `intervalMs` after the
   * previous check settles, and calls `onChange` with the first result and
   * then whenever reachability or the block producer status changes.
   * `terminate()` stops it too.
   *
   * @param {{ intervalMs: number, onChange: (status: HealthStatus) => void }} options
   *   `intervalMs` is at most 2147483647, the longest delay a timer can hold.
   * @returns {() => void} Stops the monitor.
   */
  monitorHealth({ intervalMs, onChange } = {}) {
    this.assertNotTerminated();
    if (
      !(
        Number.isFinite(intervalMs) &&
        intervalMs > 0 &&
        intervalMs <= MAX_TIMER_MS
      )
    ) {
      throw new TypeError(
        `monitorHealth: intervalMs must be a positive number no greater than ${MAX_TIMER_MS}`
      );
    }
    if (typeof onChange !== "function") {
      throw new TypeError("monitorHealth: onChange must be a function");
    }
    let stopped = false;
    let timer;
    let lastState;
    const stop = () => {
      stopped = true;
      clearTimeout(timer);
      this.#healthMonitors.delete(stop);
    };
    const tick = async () => {
      const status = await this.#probeHealth();
      if (stopped) return;
      const state = status.reachable
        ? `up:${status.blockProducer?.status ?? ""}`
        : "down";
      if (state !== lastState) {
        lastState = state;
        try {
          onChange(status);
        } catch (error) {
          console.error("monitorHealth: onChange threw", error);
        }
      }
      if (!stopped) timer = setTimeout(tick, intervalMs);
    };
    this.#healthMonitors.add(stop);
    tick();
    return stop;
  }

  // Frees the cached RPC client once no probe is using it.
  #releaseHealthRpc() {
    if (this.#healthRpcUsers > 0 || !this.#healthRpc) return;
    this.#healthRpc.free?.();
    this.#healthRpc = null;
  }

  // Runs `fn` with the cached RPC client, creating it on first use, and keeps it alive until
  // `fn` settles even if the client is terminated meanwhile.
  async #withRpc(fn) {
    let held = false;
    try {
      if (!this.#healthRpc) {
        const endpoint = this.#inner.endpoint();
        if (!endpoint) throw new Error("A mock client is connected to no node");
        const wasm = await this.#getWasm();
        if (this.#terminated) throw new Error("Client terminated");
        this.#healthRpc ??= new wasm.RpcClient(new wasm.Endpoint(endpoint));
      }
      held = true;
      this.#healthRpcUsers++;
      return await fn(this.#healthRpc);
    } finally {
      if (held) {
        this.#healthRpcUsers--;
        if (this.#terminated) this.#releaseHealthRpc();
      }
    }
  }

  async #probeHealth() {
    try {
      return await this.#withRpc(async (rpc) => {
        const status = await rpc.getStatus();
        const producer = status.blockProducer;
        const mempool = producer?.mempoolStats;
        const genesis = status.genesisCommitment;
        try {
          return {
            reachable: true,
            version: status.version,
            chainTip: status.chainTip,
            ...(genesis && { genesisCommitment: genesis.toHex() }),
            ...(producer && {
              blockProducer: {
                version: producer.version,
                status: producer.status,
                chainTip: producer.chainTip,
                ...(mempool && {
                  mempoolStats: {
                    unbatchedTransactions: Number(
                      mempool.unbatchedTransactions
                    ),
                    proposedBatches: Number(mempool.proposedBatches),
                    provenBatches: Number(mempool.provenBatches),
                  },
                }),
              },
            }),
          };
        } finally {
          for (const wrapper of [mempool, genesis, producer, status]) {
            wrapper?.free?.();
          }
        }
      });
    } catch (error) {
      return { reachable: false, error: error?.message ?? String(error) };
    }
  }

  /**
   * Returns a `TransactionRequestBuilder` that already carries the chain's fee
   * conversion info for the account that will execute the request.
   *
   * Use this instead of `new TransactionRequestBuilder()` whenever you assemble
   * a request yourself for a MULTISIG account. Since protocol 0.16 the
   * verification fee is paid inside the account's auth procedure, which reads it
   * from the transaction's auth argument. Fees settle in the chain's native fee
   * asset at rate 1/1 and miden-client commits that itself, so an ordinary
   * account needs nothing; a multisig reuses the fee conversion salt as its
   * summary's replay guard, so miden-client refuses to invent one and execution
   * fails with `FeeConversionInfoRequired`.
   *
   * The argument is the account that **executes** the request — the one whose
   * auth procedure pays — not the recipient or a note's sender. For an account
   * that is not a multisig the builder comes back untouched, so this is a safe
   * drop-in; a zero base fee is not a second condition, since 0.17 a multisig
   * resolves its auth args whatever the chain charges. `withAuthArgs` and
   * `withFeeConversionSalt` are mutually exclusive: `build()` throws when a
   * builder sets both.
   *
   * Four options let a caller pin what the approvers sign over. All are
   * multisig-only and all are defaulted when omitted.
   *
   * `feeConversionSalt` and `boundBlockNum` are what a co-signer needs to
   * REPRODUCE a proposal rather than receive one. Left out, the salt is drawn
   * fresh and the block is the store's sync height: right for the party
   * creating the proposal, wrong for anyone rebuilding it, since both are bound
   * by the summary. A co-signer holding the proposer's serialized request needs
   * neither - it carries the auth argument and its advice-map preimage.
   *
   * `maxFee` is the fee cap that the summary binds. Left out, the auth
   * procedure estimates the fee on each execution and the summary binds that
   * estimate. See `withEstimatedMaxFee` for a cap taken from an estimate.
   *
   * For a multisig the request executes at the current chain tip:
   * miden-client tracks the bound block when it executes the request.
   * The summary stays bound to the bound block while foreign accounts, the fee
   * faucet among them, load at the tip, so the request still executes after
   * the node has pruned the bound block's account state (about 50 blocks), and
   * `transactions.preview` reproduces the proposal's summary at the tip. With
   * a max fee the summary binds that value. Without one it binds the fee that
   * the auth procedure estimates on each execution, so it reproduces only
   * while that estimate comes out the same. The builder also declares the
   * bound block through `withBlockNumbers`, which only the height check below
   * reads.
   * Each party's client must first have synced to at least that bound block,
   * the largest of `request.blockNumbers()` and by default the proposer's sync
   * height when it built the request; below it execution fails with
   * "requested block N is after transaction reference block M" until it syncs.
   *
   * Do not call `withFeeConversionSalt` or `withAuthArgs` on the builder this
   * returns for a multisig: it already carries the auth args, so
   * `withFeeConversionSalt` makes `build()` throw and `withAuthArgs` replaces
   * them. Pass `feeConversionSalt` here.
   *
   * @param {AccountRef} account - The executing account.
   * @param {object} [options] - Multisig-only overrides.
   * @param {number} [options.approvalExpirationDelta] - Expires the approvers'
   *   signatures this many blocks after the block the summary binds. Omit it
   *   for an approval that never expires; at least 1.
   * @param {Word} [options.feeConversionSalt] - The salt the summary binds.
   *   Consumed by the call: build a fresh `Word` per call, since a spent handle
   *   arrives as "no salt given" rather than as an error.
   * @param {number} [options.boundBlockNum] - The block the summary binds.
   * @param {number | bigint} [options.maxFee] - The max fee that the summary
   *   binds, in the native fee asset. Omitted or zero, the auth procedure
   *   estimates the fee.
   * @returns {Promise<TransactionRequestBuilder>} A fee-aware builder.
   * @throws {TypeError} If `maxFee` is not a non-negative integer of at most
   *   64 bits.
   */
  async feeAwareTransactionRequestBuilder(account, options) {
    this.assertNotTerminated();
    const maxFee = resolveMaxFee(options?.maxFee);
    const wasm = await this.#getWasm();
    return await this.#inner.feeAwareTransactionRequestBuilder(
      resolveAccountRef(account, wasm),
      options?.approvalExpirationDelta,
      options?.feeConversionSalt,
      options?.boundBlockNum,
      maxFee
    );
  }

  /**
   * Returns a copy of a finished `TransactionRequest` that carries the auth
   * args the executing account needs.
   *
   * Use this when another party built the request, such as a dApp that gives a
   * finished request to a wallet, and the executing account is a multisig. For
   * a multisig this sets the same auth args that
   * `feeAwareTransactionRequestBuilder` declares, through
   * `TransactionRequest.withAuthArgs`: the auth argument and its advice-map
   * preimage. The auth args replace a declared fee conversion salt.
   * Every other field of the request stays the same. For every other account
   * the request comes back unchanged, auth argument and all.
   *
   * The copy does not declare the bound block among its block numbers.
   * miden-client tracks the bound block when it executes the request, so it
   * executes at the tip, but a co-signer cannot read the bound block from
   * `request.blockNumbers()` to check its sync height: sync before previewing
   * the copy.
   *
   * @param {TransactionRequest} request - The finished request. It is not
   *   consumed and not changed.
   * @param {AccountRef} account - The executing account.
   * @param {object} [options] - Multisig-only overrides, the same as for
   *   `feeAwareTransactionRequestBuilder`.
   * @param {number} [options.approvalExpirationDelta] - Expires the approvers'
   *   signatures this many blocks after the block the summary binds.
   * @param {Word} [options.feeConversionSalt] - The salt the summary binds.
   *   Consumed by the call. When omitted, the salt that the request declares,
   *   or a fresh one.
   * @param {number} [options.boundBlockNum] - The block the summary binds.
   * @param {number | bigint} [options.maxFee] - The max fee that the summary
   *   binds, in the native fee asset. Omitted or zero, the auth procedure
   *   estimates the fee.
   * @returns {Promise<TransactionRequest>} The request with the auth inputs.
   * @throws An error with `code` `"AUTH_ALREADY_SET"` if the account is a
   *   multisig and the request already has an auth argument (on Node.js the
   *   code prefixes the message instead).
   * @throws {TypeError} If `maxFee` is not a non-negative integer of at most
   *   64 bits.
   */
  async withFeeAwareAuth(request, account, options) {
    this.assertNotTerminated();
    const maxFee = resolveMaxFee(options?.maxFee);
    const wasm = await this.#getWasm();
    return await this.#inner.withFeeAwareAuth(
      request,
      resolveAccountRef(account, wasm),
      options?.approvalExpirationDelta,
      options?.feeConversionSalt,
      options?.boundBlockNum,
      maxFee
    );
  }

  /**
   * Returns a multisig request with a max fee, and the summary to sign.
   *
   * The summary of a multisig binds a max fee. A request from
   * `feeAwareTransactionRequestBuilder` or `withFeeAwareAuth` without a
   * `maxFee` makes the auth procedure estimate the fee on each execution, so
   * its summary reproduces only while that estimate comes out the same. This
   * turns the estimate of one preview into a cap that the approvers sign:
   *
   * 1. Build the request without a `maxFee` and preview it.
   * 2. Pass the request and the summary here, with a margin.
   * 3. Ship the returned request and summary. The approvers sign the returned
   *    summary, and the executor submits the returned request.
   *
   * The max fee is the max fee that `summary` binds, scaled by
   * `feeMarginPercent` and rounded up. Executing the returned request
   * reproduces the returned summary, so no second preview is needed. The
   * signed execution pays any fee up to the max fee, also after the fee of
   * the chain has changed.
   *
   * On a chain that charges no fee the estimate is zero. Zero means that the
   * auth procedure estimates the fee, so the result then equals the input.
   *
   * @param {TransactionRequest} request - The multisig request that was
   *   previewed. It is not consumed and not changed.
   * @param {TransactionSummary} summary - The summary from the preview of
   *   `request`. It is not consumed and not changed.
   * @param {object} options
   * @param {number} options.feeMarginPercent - The margin on the max fee that
   *   `summary` binds: 100 keeps it, and 150 adds half of it.
   * @returns {Promise<{request: TransactionRequest, summary: TransactionSummary, maxFee: bigint}>}
   *   The request to submit, the summary to sign, and the max fee in the
   *   native fee asset.
   * @throws {TypeError} If `feeMarginPercent` is not a positive integer.
   * @throws An error with `code` `"AUTH_ARGS_NOT_MULTISIG"` if the request has
   *   no multisig auth args (on Node.js the code prefixes the message
   *   instead).
   * @throws If `summary` is not the summary of `request`.
   */
  async withEstimatedMaxFee(request, summary, options) {
    this.assertNotTerminated();
    const feeMarginPercent = resolveFeeMarginPercent(options?.feeMarginPercent);
    const estimated = request.withEstimatedMaxFee(summary, feeMarginPercent);
    try {
      return {
        request: estimated.request(),
        summary: estimated.summary(),
        maxFee: estimated.maxFee(),
      };
    } finally {
      estimated.free?.();
    }
  }

  // ── Mock-only methods ──

  /** Advances the mock chain by one block. Only available on mock clients. */
  proveBlock() {
    this.assertNotTerminated();
    this.#assertMock("proveBlock");
    return this.#inner.proveBlock();
  }

  /** Returns true if this client uses a mock chain. */
  usesMockChain() {
    return this.#isMock;
  }

  /** Serializes the mock chain state for snapshot/restore in tests. */
  serializeMockChain() {
    this.assertNotTerminated();
    this.#assertMock("serializeMockChain");
    return this.#inner.serializeMockChain();
  }

  /** Serializes the mock note transport node state. */
  serializeMockNoteTransportNode() {
    this.assertNotTerminated();
    this.#assertMock("serializeMockNoteTransportNode");
    return this.#inner.serializeMockNoteTransportNode();
  }

  // ── Internal ──

  /** @internal Registers an idle note wait until it settles. */
  _adoptIdleNoteWait(cancel) {
    if (this.#terminated) {
      cancel(new Error("Client terminated"));
      return () => {};
    }

    this.#idleNoteWaits.add(cancel);
    return () => {
      this.#idleNoteWaits.delete(cancel);
    };
  }

  /** @internal Throws if the client has been terminated. */
  assertNotTerminated() {
    if (this.#terminated) {
      throw new Error("Client terminated");
    }
  }

  #assertMock(method) {
    if (!this.#isMock) {
      throw new Error(`${method}() is only available on mock clients`);
    }
  }
}

const RPC_URLS = {
  mainnet: "https://rpc.mainnet.miden.io",
  testnet: "https://rpc.testnet.miden.io",
  devnet: "https://rpc.devnet.miden.io",
  localhost: "http://localhost:57291",
  local: "http://localhost:57291",
};

/**
 * Resolves an rpcUrl shorthand or raw URL into a concrete endpoint string.
 *
 * @param {string | undefined} rpcUrl - "mainnet", "testnet", "devnet", "localhost", "local", or a
 *   raw URL.
 * @returns {string | undefined} A fully qualified URL, or undefined to use the SDK default.
 */
function resolveRpcUrl(rpcUrl) {
  if (!rpcUrl) return undefined;
  return RPC_URLS[rpcUrl.trim().toLowerCase()] ?? rpcUrl;
}

const PROVER_URLS = {
  mainnet: "https://tx-prover.mainnet.miden.io",
  devnet: "https://tx-prover.devnet.miden.io",
  testnet: "https://tx-prover.testnet.miden.io",
};

const NOTE_TRANSPORT_URLS = {
  mainnet: "https://transport.mainnet.miden.io",
  testnet: "https://transport.miden.io",
  devnet: "https://transport.devnet.miden.io",
};

/**
 * Resolves a noteTransportUrl shorthand or raw URL into a concrete endpoint string.
 *
 * @param {string | undefined} noteTransportUrl - "mainnet", "testnet", "devnet", or a raw URL.
 * @returns {string | undefined} A fully qualified URL, or undefined if omitted.
 */
function resolveNoteTransportUrl(noteTransportUrl) {
  if (!noteTransportUrl) return undefined;
  return (
    NOTE_TRANSPORT_URLS[noteTransportUrl.trim().toLowerCase()] ??
    noteTransportUrl
  );
}

/**
 * Resolves a proverUrl shorthand or raw URL into a TransactionProver.
 *
 * @param {string} proverUrl - "local", "mainnet", "devnet", "testnet", or a raw URL.
 * @param {object} wasm - Loaded WASM module.
 * @returns {object} A TransactionProver instance.
 */
function resolveProver(proverUrl, wasm) {
  const normalized = proverUrl.trim().toLowerCase();
  if (normalized === "local") {
    return wasm.TransactionProver.newLocalProver();
  }
  const remoteUrl = PROVER_URLS[normalized] ?? proverUrl;
  return wasm.TransactionProver.newRemoteProver(remoteUrl, undefined);
}
