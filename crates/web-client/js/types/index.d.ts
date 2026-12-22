// Re-export everything from the WASM module
export * from "./crates/miden_client_web";

// Re-export all simplified API types
export * from "./api-types";

// Both star exports above provide an `AuthScheme`; the runtime exports the
// friendly const, so name it explicitly to keep the wasm enum from winning.
export { AuthScheme } from "./api-types";

// The runtime wraps these two bindings so they take the friendly scheme as
// well as the wasm enum value; widen their declarations to match. Instances
// and return values are still the wasm classes.
export type AccountComponent = WasmAccountComponent;
export declare const AccountComponent: typeof WasmAccountComponent & {
  /**
   * Builds a single-signature auth component from a public key commitment.
   *
   * @param commitment - The public key commitment.
   * @param auth_scheme - `AuthScheme.ECDSA` or `AuthScheme.Falcon`, or a
   *   numeric value of the wasm `AuthScheme` enum.
   */
  createAuthComponentFromCommitment(
    commitment: Word,
    auth_scheme: AuthSchemeType | number
  ): WasmAccountComponent;
};
export type AuthGuardedMultisigConfig = WasmAuthGuardedMultisigConfig;
export declare const AuthGuardedMultisigConfig: typeof WasmAuthGuardedMultisigConfig & {
  /**
   * Builds a guarded-multisig configuration.
   *
   * @param auth_scheme - `AuthScheme.ECDSA` or `AuthScheme.Falcon`, or a
   *   numeric value of the wasm `AuthScheme` enum. It applies to every
   *   approver and to the guardian.
   */
  new (
    approvers: Word[],
    default_threshold: number,
    guardian: Word,
    auth_scheme: AuthSchemeType | number
  ): WasmAuthGuardedMultisigConfig;
};

// Import types needed for the @internal class declarations below
import type {
  Account,
  AccountComponent as WasmAccountComponent,
  AccountStorageMode,
  AuthGuardedMultisigConfig as WasmAuthGuardedMultisigConfig,
  AuthSecretKey,
  WebClient as WasmWebClientBase,
  SyncSummary,
} from "./crates/miden_client_web";
import type {
  AuthSchemeType,
  GetKeyCallback,
  IndexedDbOptions,
  InsertKeyCallback,
  MidenObservation,
  SignCallback,
} from "./api-types";

export type LogLevel =
  | "error"
  | "warn"
  | "info"
  | "debug"
  | "trace"
  | "off"
  | "none";

/**
 * Initializes the tracing subscriber that routes Rust log output to the
 * browser console. Call once per thread (main thread / Web Worker).
 * Subsequent calls on the same thread are harmless no-ops.
 *
 * @param logLevel - The maximum log level to display.
 */
export declare function setupLogging(logLevel: LogLevel): void;

/**
 * Run `fn` under the sync lock for (`dbId`, `methodId`), the same per-store
 * lock a `WebClient` takes on the store named `dbId`. For clients that omit
 * `storeName`, pass `resolveStoreName(nodeUrl, storeName)` so both use the
 * same lock ID.
 *
 * Concurrent calls with the same (`dbId`, `methodId`) coalesce through the
 * module-local `inFlight` map in the current JS realm (separate from
 * `WebClient._syncRuns`, which is per client and epoch-gated), so calls in
 * other realms or tabs serialize on the lock rather than coalescing. A joiner
 * skips its own `fn` and returns the first caller's promise verbatim
 * (including if it hangs or rejects). A registered run stays joinable for
 * 5 minutes (`MAX_JOIN_AGE_MS`); later callers start a new run queued behind
 * the lock.
 *
 * Calls on the same `dbId` with different `methodId`s serialize via Web Locks
 * (`navigator.locks.request`), or degrade to a per-realm, per-`dbId`
 * in-process promise chain (`fallbackTails`) when Web Locks are unavailable.
 * Non-coalesced waiters reject after 10 minutes (`LOCK_WAIT_TIMEOUT_MS`)
 * without running `fn` on both Web Locks and the per-realm fallback; an
 * already-started holder is never aborted.
 *
 * The lock is not reentrant: `fn` must not wait, directly or through any
 * lock or queue, for anything that waits for a call on a client of that
 * store, or every client on the store stalls until the waiting call's
 * bound runs out. Re-entering `withSyncLock` with the same (`dbId`,
 * `methodId`) within 5 minutes returns the outer pending promise after its
 * waiter timer has already been cleared, causing a permanent self-deadlock
 * while holding the lock indefinitely; re-entering with a different
 * `methodId` stalls waiting for the lock until the 10-minute
 * `LOCK_WAIT_TIMEOUT_MS` rejects. Browser only; the Node.js entry does not
 * export it.
 *
 * @param dbId - Store lock ID (use `resolveStoreName(nodeUrl, storeName)`
 *   when a client omits `storeName`).
 * @param methodId - Method identifier for same-method coalescing.
 * @param fn - Work to run under the lock.
 */
export declare function withSyncLock<T>(
  dbId: string,
  methodId: string,
  fn: () => Promise<T>
): Promise<T>;

// ════════════════════════════════════════════════════════════════
// StorageView — wraps WASM AccountStorage with smart getItem()
// ════════════════════════════════════════════════════════════════

import type { AccountStorage, Word, Felt } from "./crates/miden_client_web";

/**
 * Result of reading a storage slot via `StorageView.getItem()`.
 * Works for both Value and StorageMap slots.
 */
export declare class StorageResult {
  /** True if this slot is a StorageMap. */
  get isMap(): boolean;

  /**
   * All entries from a StorageMap slot.
   * Each entry has `key` (hex), `value` (hex), and `word` (parsed Word or undefined).
   * Returns undefined for Value slots.
   */
  get entries():
    | Array<{ key: string; value: string; word: Word | undefined }>
    | undefined;

  /** The underlying Word value. */
  get word(): Word | undefined;

  /** Returns all four Felts of the stored Word. Pass-through to Word.toFelts(). */
  toFelts(): Felt[];

  /** Returns all four elements of the stored Word as a BigUint64Array. Pass-through to Word.toU64s(). */
  toU64s(): BigUint64Array;

  /** The first Felt of the stored Word. */
  felt(): Felt | undefined;

  /** First felt as a BigInt. Preserves full u64 precision. */
  toBigInt(): bigint;

  /** The Word's hex representation. */
  toHex(): string;

  /** Renders as the BigInt value (lossless). Makes `{result}` work in JSX. */
  toString(): string;

  /** Returns the value as a string for JSON precision safety. */
  toJSON(): string;

  /**
   * Allows arithmetic: `+result`, `result * 2`.
   * Returns a JS number for values fitting in Number.MAX_SAFE_INTEGER.
   * Throws RangeError for larger values — use `.toBigInt()` for exact access.
   */
  valueOf(): number;
}

/**
 * Wraps WASM AccountStorage with a developer-friendly API.
 *
 * `getItem()` returns a `StorageResult` that works intuitively for both
 * Value and StorageMap slots. The raw WASM AccountStorage is accessible
 * via `.raw`.
 *
 * Installed on `Account.prototype.storage()` at WASM load time.
 */
export declare class StorageView {
  /** The raw WASM AccountStorage. */
  get raw(): AccountStorage;

  /** Returns the commitment to the full account storage. */
  commitment(): Word;

  /** Returns the names of all storage slots. */
  getSlotNames(): string[];

  /**
   * Smart read: returns a `StorageResult` for the given slot.
   * For Value slots: wraps the stored Word.
   * For StorageMap slots: wraps the first entry's value, with all entries in `.entries`.
   */
  getItem(slotName: string): StorageResult | undefined;

  /** Returns the value for a key in a StorageMap slot. */
  getMapItem(slotName: string, key: Word): Word | undefined;

  /** Get all key-value pairs from a StorageMap slot. */
  getMapEntries(
    slotName: string
  ): Array<{ key: string; value: string }> | undefined;

  /**
   * Get at most `limit` key-value pairs from a StorageMap slot, starting at
   * position `offset` in the order `getMapEntries` returns. Only the requested
   * page is copied into JS; entries before `offset` are skipped inside WASM.
   * `limit` must be at least 1 (`0` always returns `[]`); a page shorter than
   * `limit` is the last one.
   * Returns `undefined` if the slot isn't a map or doesn't exist.
   */
  getMapEntriesPage(
    slotName: string,
    offset: number,
    limit: number
  ): Array<{ root: string; key: string; value: string }> | undefined;

  /**
   * Returns the commitment root of a storage slot.
   * For Value slots: the stored Word. For StorageMap slots: the Merkle root hash.
   * Useful for proofs, state comparison, and syncing.
   */
  getCommitment(slotName: string): Word | undefined;
}

/** Convert a Word's first felt to a BigInt (full u64 precision). */
export declare function wordToBigInt(word: Word): bigint;

// ════════════════════════════════════════════════════════════════
// Internal exports (not public API — for tests and advanced usage)
// ════════════════════════════════════════════════════════════════

/**
 * @internal Construction fields `MidenClient.create` forwards to the low-level
 * factories.
 */
export interface ClientObservabilityOptions {
  observer?: (observation: MidenObservation) => void;
  observeSensitive?: boolean;
  indexedDb?: IndexedDbOptions;
}

/** @internal Low-level WebClient wrapper. Use MidenClient instead. */
export declare class WasmWebClient extends WasmWebClientBase {
  static createClient(
    rpcUrl?: string,
    noteTransportUrl?: string,
    seed?: Uint8Array,
    storeName?: string,
    logLevel?: LogLevel,
    useWorker?: boolean,
    observability?: ClientObservabilityOptions,
    feeFaucetId?: string,
    noteTransportMaxRetries?: number,
    noteTransportRetryIntervalMs?: number,
    callbackTimeoutMs?: number,
    exclusive?: boolean
  ): Promise<WasmWebClient>;

  static createClientWithExternalKeystore(
    rpcUrl?: string,
    noteTransportUrl?: string,
    seed?: Uint8Array,
    storeName?: string,
    getKeyCb?: GetKeyCallback,
    insertKeyCb?: InsertKeyCallback,
    signCb?: SignCallback,
    logLevel?: LogLevel,
    useWorker?: boolean,
    observability?: ClientObservabilityOptions,
    feeFaucetId?: string,
    noteTransportMaxRetries?: number,
    noteTransportRetryIntervalMs?: number,
    callbackTimeoutMs?: number,
    exclusive?: boolean
  ): Promise<WasmWebClient>;

  // The wrapper resolves a friendly scheme to the wasm enum and passes a
  // numeric enum value through, so these accept both.
  newWallet(
    storage_mode: AccountStorageMode,
    auth_scheme: AuthSchemeType | number,
    init_seed?: Uint8Array | null
  ): Promise<Account>;
  newFaucet(
    storage_mode: AccountStorageMode,
    non_fungible: boolean,
    token_name: string,
    token_symbol: string,
    decimals: number,
    max_supply: bigint,
    auth_scheme: AuthSchemeType | number
  ): Promise<Account>;
  importPublicAccountFromSeed(
    init_seed: Uint8Array,
    auth_scheme: AuthSchemeType | number
  ): Promise<Account>;
  // The wrapper runs a creation's pre-sync itself, under the store lock and
  // only on a store still at genesis, and always skips the creation's own, so
  // none of the four creations takes the generated trailing `skip_pre_sync`.
  newAccount(account: Account, overwrite: boolean): Promise<void>;
  newAccountWithSecretKey(
    account: Account,
    secret_key: AuthSecretKey
  ): Promise<void>;

  syncState(): Promise<SyncSummary>;
  syncChain(): Promise<SyncSummary>;
  syncNoteTransport(): Promise<void>;
  onStateChanged(callback: (event: any) => void): (() => void) | undefined;
  /**
   * The error that latched this client's worker as dead, or `undefined` until
   * the worker fails. Every later worker call throws this same Error until
   * terminate(). After terminate(), those calls throw "WebClient terminated".
   */
  readonly workerFailure: Error | undefined;
  /**
   * Terminates this WebClient: stops its Web Worker if there is one, and
   * releases the main-realm wasm client and, through it, its IndexedDB store
   * connection, which closes once no other client in this realm holds the
   * same store.
   *
   * A call already queued or running that executes against the main-realm
   * wasm client still finishes, one that waits for the store lock first
   * included (the `frontend-pitfalls` skill lists those calls). A call that
   * needs the worker, whether in flight, waiting for the worker to be ready
   * or still queued behind terminate(), rejects with "WebClient terminated".
   * Every wasm call made after terminate() fails with it too: a synchronous
   * member or an accessor throws, every other member rejects. The release
   * waits until all of these calls have settled. Calling it again is
   * harmless.
   *
   * The release and the rejections are browser-only: on the Node.js binding
   * WasmWebClient.terminate() releases only the store's ownership claim.
   */
  terminate(): void;
}

/** @internal Low-level MockWebClient wrapper. Use MidenClient.createMock() instead. */
export declare class MockWasmWebClient extends WasmWebClient {
  static createClient(
    serializedMockChain?: Uint8Array,
    serializedMockNoteTransportNode?: Uint8Array,
    seed?: Uint8Array,
    logLevel?: LogLevel,
    storeName?: string
  ): Promise<MockWasmWebClient>;

  proveBlock(): Promise<void>;
  serializeMockChain(): Promise<Uint8Array>;
  serializeMockNoteTransportNode(): Promise<Uint8Array>;
}

/** Alias for MockWasmWebClient — used by test apps that import MockWebClient directly. */
export { MockWasmWebClient as MockWebClient };
