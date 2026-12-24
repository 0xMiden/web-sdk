// Import types needed for type references in the public API
import type {
  SyncSummary,
  TransactionProver,
  Account,
  AccountHeader,
  AccountId,
  AccountFile,
  AccountCode,
  AssetVault,
  Word,
  StorageMapWitness,
  Felt,
  TransactionId,
  TransactionRequest,
  TransactionRequestBuilder,
  TransactionResult,
  TransactionStoreUpdate,
  ProtocolConfig,
  ProvenBatchSubmission,
  ProvenTransaction,
  TransactionSummary,
  TransactionRecord,
  TransactionLogs,
  InputNoteRecord,
  OutputNoteRecord,
  ConsumableNoteRecord,
  NoteConsumability,
  NoteId,
  NoteInclusionProof,
  NoteFile,
  NoteTag,
  Note,
  OutputNote,
  NoteExportFormat,
  StorageSlot,
  AccountComponent,
  Library,
  Package,
  AuthSecretKey,
  AccountStorageRequirements,
  TransactionScript,
  NoteScript,
  NoteRecipient,
  NoteExecutionHint,
  NetworkAccountTarget,
  AdviceInputs,
  FeltArray,
  ForeignAccount,
  FungibleAsset,
  PswapLineageRecord,
  ClaimProofData,
  ClaimLeafData,
  BlockHeader,
  BlockHeaderWithProof,
  MmrProof,
  NullifierUpdate,
} from "./crates/miden_client_web";

// `Account.prototype.storage()` is patched at WASM load time to return the
// `StorageView` wrapper declared in `index.d.ts`, so anything that surfaces the
// result of that call is typed against the wrapper, not the raw WASM class.
import type { StorageResult, StorageView } from "./index";

// Import the full namespace for the MidenArrayConstructors type
import type * as WasmExports from "./crates/miden_client_web";

// Source of truth for standalone-wrapper return types. By deriving them from
// the wasm-bindgen-generated namespace (rather than hand-writing `: Note`),
// the declarations below cannot drift from the actual runtime behavior — the
// exact class of bug behind #2042. Any forwarder-style wrapper should follow
// the same pattern: `ReturnType<WasmModule["Class"]["method"]>`.
type WasmModule = typeof import("./crates/miden_client_web");

// ════════════════════════════════════════════════════════════════
// Callback types for external keystore support
// ════════════════════════════════════════════════════════════════

export type GetKeyCallback = (
  pubKey: Uint8Array
) => Promise<Uint8Array | null | undefined> | Uint8Array | null | undefined;

export type InsertKeyCallback = (
  pubKey: Uint8Array,
  secretKey: Uint8Array
) => Promise<void> | void;

export type SignCallback = (
  pubKey: Uint8Array,
  signingInputs: Uint8Array
) => Promise<Uint8Array> | Uint8Array;

type MidenArrayConstructors = {
  [K in keyof typeof WasmExports as K extends `${string}Array`
    ? K
    : never]: (typeof WasmExports)[K];
};

export declare const MidenArrays: MidenArrayConstructors;

// ════════════════════════════════════════════════════════════════
// Constants
// ════════════════════════════════════════════════════════════════

/**
 * User-friendly auth scheme constants for MidenClient options.
 * Use `AuthScheme.Falcon` or `AuthScheme.ECDSA` instead of raw strings.
 */
export declare const AuthScheme: {
  readonly Falcon: "falcon";
  readonly ECDSA: "ecdsa";
};

/**
 * Union of all values in the AuthScheme const.
 */
export type AuthSchemeType = (typeof AuthScheme)[keyof typeof AuthScheme];

/**
 * The same union under the const's own name, so `AuthScheme` also works as a
 * type.
 */
export type AuthScheme = AuthSchemeType;

/**
 * User-friendly note visibility constants.
 * Use `NoteVisibility.Public` or `NoteVisibility.Private` instead of raw strings.
 */
export declare const NoteVisibility: {
  readonly Public: "public";
  readonly Private: "private";
};

/** Union of valid NoteVisibility string values. */
export type NoteVisibility = "public" | "private";

/**
 * User-friendly storage mode constants.
 * Use `StorageMode.Public` or `StorageMode.Private` instead of raw strings.
 *
 * The `"network"` storage mode was removed in the migration to miden-client
 * PR #2214 — the 0.15 protocol surface no longer has a separate
 * network-account flag (network execution is now driven by the calling
 * surface, not the account's storage mode).
 */
export declare const StorageMode: {
  readonly Public: "public";
  readonly Private: "private";
};

/** Union of valid StorageMode string values. */
export type StorageMode = "public" | "private";

/**
 * Library linking mode for script compilation.
 * Use `Linking.Dynamic` or `Linking.Static` instead of raw strings.
 */
export declare const Linking: {
  readonly Dynamic: "dynamic";
  readonly Static: "static";
};

/** Union of valid Linking string values. */
export type Linking = "dynamic" | "static";

/** Union of the faucet-kind selectors accepted by `accounts.create({ type })`. */
export type FaucetType = (typeof FaucetType)[keyof typeof FaucetType];

/**
 * Faucet-kind selector for `accounts.create({ type })`, the same object on browser and Node.
 *
 * Its value is a string, so it cannot be confused with the native
 * `AccountType.Private` / `AccountType.Public` visibility enum, which
 * `AccountBuilder.accountType()` takes. Wallets are the default when `type` is
 * omitted; contracts are selected by passing `components`.
 */
export declare const FaucetType: {
  readonly FungibleFaucet: "FungibleFaucet";
};

// ════════════════════════════════════════════════════════════════
// Observability
// ════════════════════════════════════════════════════════════════

/**
 * High-fidelity observation detail. Present **only** when the client was
 * constructed with `observeSensitive: true`. Carries account identifiers and
 * verbatim error text, so an application with confidentiality obligations to
 * its users must leave `observeSensitive` unset and never read this field.
 */
export interface MidenObservationSensitive {
  /** Verbatim error message, when the operation failed. */
  errorMessage?: string;
  /** Verbatim error stack, when the operation failed. */
  errorStack?: string;
  /** Account the operation acted on, when the operation targets one. */
  accountId?: string;
}

/** One observed client operation. */
export interface MidenObservation {
  /** Client operation name, e.g. `"syncState"`, `"proveTransaction"`. */
  op: string;
  outcome: "ok" | "error";
  /**
   * Milliseconds from when the call's turn on its client's queue started
   * until it settled; time queued behind the same client's earlier calls is
   * not counted. A store-locked call that times out before its turn starts
   * has no turn, so it reports 0, delivered when it rejects, and the wait it
   * spent queued is not counted.
   */
  durationMs: number;
  /**
   * Absent unless the client was constructed with `observeSensitive: true`.
   * Test with `"sensitive" in observation`.
   */
  sensitive?: MidenObservationSensitive;
}

// ════════════════════════════════════════════════════════════════
// Client options
// ════════════════════════════════════════════════════════════════

export interface IndexedDbFailure {
  phase: "open" | "read" | "write" | "commit";
  kind: "quota" | "io" | "unavailable";
  errorName: string;
}

export interface IndexedDbOptions {
  /** Browser durability hint for write transactions. */
  durability?: "default" | "strict" | "relaxed";
  /** Receives failures from IndexedDB without database names, messages or note data. */
  onFailure?: (failure: IndexedDbFailure) => void;
}

/** Mempool statistics of the node's block producer. */
export interface HealthMempoolStats {
  /** Transactions not yet in a batch. */
  unbatchedTransactions: number;
  /** Proposed batches not yet proven. */
  proposedBatches: number;
  /** Proven batches not yet in a block. */
  provenBatches: number;
}

/** Status of the node's block producer. */
export interface HealthBlockProducer {
  version: string;
  /** The block producer's status as the node reports it. */
  status: string;
  /** Block number of the block producer's chain tip. */
  chainTip: number;
  /** Present when the node reports it. */
  mempoolStats?: HealthMempoolStats;
}

/** Result of {@link MidenClient.checkHealth}. */
export type HealthStatus =
  | {
      reachable: true;
      /** The node's RPC version. */
      version: string;
      /** Block number of the node's chain tip. */
      chainTip: number;
      /** Hex genesis commitment, when the node reports one. */
      genesisCommitment?: string;
      /** Present when the node reports it. */
      blockProducer?: HealthBlockProducer;
    }
  | {
      reachable: false;
      /** Why the node could not be reached or did not answer. */
      error: string;
    };

/** Options of {@link MidenClient.monitorHealth}. */
export interface MonitorHealthOptions {
  /**
   * Delay in milliseconds between one check settling and the next starting,
   * at most 2147483647 (the longest delay a timer can hold).
   */
  intervalMs: number;
  /** Called with the first result and whenever the health state changes. */
  onChange: (status: HealthStatus) => void;
}

export interface ClientOptions {
  /**
   * RPC endpoint. Accepts shorthands or a raw URL:
   * - `"mainnet"` — Miden mainnet RPC (`https://rpc.mainnet.miden.io`)
   * - `"testnet"` — Miden testnet RPC (`https://rpc.testnet.miden.io`)
   * - `"devnet"` — Miden devnet RPC (`https://rpc.devnet.miden.io`)
   * - `"localhost"` / `"local"` — local node (`http://localhost:57291`)
   * - any other string — treated as a raw RPC endpoint URL
   * Defaults to the SDK testnet RPC if omitted.
   */
  rpcUrl?:
    | "mainnet"
    | "testnet"
    | "devnet"
    | "localhost"
    | "local"
    | (string & {});
  /**
   * Note transport endpoint. Accepts shorthands or a raw URL:
   * - `"mainnet"` — Miden mainnet transport (`https://transport.mainnet.miden.io`)
   * - `"testnet"` — Miden testnet transport (`https://transport.miden.io`)
   * - `"devnet"` — Miden devnet transport (`https://transport.devnet.miden.io`)
   * - any other string — treated as a raw note transport endpoint URL
   */
  noteTransportUrl?: "mainnet" | "testnet" | "devnet" | (string & {});
  /**
   * Prover to use for transactions. Accepts shorthands or a raw URL:
   * - `"local"` — local (in-browser) prover
   * - `"mainnet"` — Miden mainnet remote prover (`https://tx-prover.mainnet.miden.io`)
   * - `"devnet"` — Miden devnet remote prover
   * - `"testnet"` — Miden testnet remote prover
   * - any other string — treated as a raw remote prover URL
   */
  proverUrl?: "local" | "mainnet" | "devnet" | "testnet" | (string & {});
  /** Hashed to 32 bytes via SHA-256. */
  seed?: string | Uint8Array;
  /** Store isolation key. */
  storeName?: string;
  /** Browser-only IndexedDB durability and failure reporting. */
  indexedDb?: IndexedDbOptions;
  /**
   * Refuse to share the store. Opening a store that another live client in
   * this realm has open warns by default, naming that client; with
   * `exclusive: true` the open throws instead, and while this client lives
   * every other open of its store throws too. `terminate()` releases the
   * store. Defaults to `false`.
   */
  exclusive?: boolean;
  /**
   * Faucet of the chain's fee asset, as a bech32 address or a hex account ID.
   *
   * @deprecated Not needed. Miden 0.17 moved the fee asset out of the block header and into the
   * protocol configuration, and creating the client stores the configuration the chain commits
   * to, so `client.feeFaucetId()` reports the chain's own faucet and execution does not need
   * this. The option is still accepted.
   */
  feeFaucetId?: string;
  /**
   * How many times a private note send is retried after a transient note
   * transport failure, within the same `notes.sendPrivate` /
   * `notes.sendPrivateOutput` call. An integer from 0 to 10; defaults to 3.
   * Together with {@link ClientOptions.noteTransportRetryIntervalMs} the total
   * computed backoff, `interval * (2^retries - 1)` with an omitted value taken
   * at its default, may not exceed 120000 ms.
   *
   * Retried: a failed connection, and the service answering `Unavailable`,
   * `DeadlineExceeded`, or `ResourceExhausted` with a `retry-after` value.
   * Nothing else is, since a retry would get the same answer. In the browser a
   * failed `fetch` (network down, CORS, DNS) reaches the client as an
   * `Unknown` status and is **not** retried; a request that times out is.
   *
   * The retries run inside the client's serialized call, so a slow or
   * rate-limiting transport blocks every other call on this client until the
   * send finishes. A non-zero `retry-after` from the service replaces the
   * computed delay with no upper bound; a zero one falls back to the computed
   * delay. Pass `0` to bound a send to a single attempt, which suits a
   * latency-sensitive UI.
   *
   * Validated before the client is built: anything else throws a `TypeError`.
   * Ignored by `MidenClient.createMock()`, whose note transport is in-process.
   */
  noteTransportMaxRetries?: number;
  /**
   * Delay before the first of those retries, in milliseconds; each later retry
   * waits twice as long as the one before. An integer from 0 to 60000;
   * defaults to 250. Together with
   * {@link ClientOptions.noteTransportMaxRetries} the total computed backoff,
   * `interval * (2^retries - 1)` with an omitted value taken at its default,
   * may not exceed 120000 ms, which is also the longest computed wait.
   *
   * The retries run inside the client's serialized call, blocking every other
   * call on this client until the send finishes. A non-zero `retry-after` from
   * the service replaces the computed delay with no upper bound, so a
   * rate-limited send can wait longer than this bound; a zero one falls back to
   * the computed delay. Use `noteTransportMaxRetries: 0` to rule that out.
   *
   * Validated before the client is built: anything else throws a `TypeError`.
   * Ignored by `MidenClient.createMock()`.
   */
  noteTransportRetryIntervalMs?: number;
  /** Sync state on creation (default: false). */
  autoSync?: boolean;
  /** External keystore callbacks. */
  keystore?: {
    getKey: GetKeyCallback;
    insertKey: InsertKeyCallback;
    sign: SignCallback;
  };
  /**
   * How long, in milliseconds, the client waits for each `keystore` callback
   * (`getKey`, `insertKey`, `sign`) before the call that needed it fails with
   * `Callback <id> timed out after <n>ms`.
   *
   * Applies only when the callbacks run through the Web Worker (the browser
   * default; see `useWorker`). Left unset, `sign` waits without a limit, since
   * it can wait on a person approving in a wallet or on a hardware device, and
   * `getKey` and `insertKey` time out after 30 seconds. A positive value applies
   * to all three callbacks, rounded up to a whole millisecond, and `0` removes
   * the limit for all three. Throws a `TypeError` at creation for a negative,
   * non-finite, non-number, or greater-than-2147483647 value.
   *
   * Without a limit, a stalled `sign` holds its batch or transaction and leaves
   * later worker calls in the queue; set a finite value if a signer can stall.
   * See https://github.com/0xMiden/web-sdk/blob/main/crates/web-client/README.md#keystore-callback-timeouts
   *
   * Under the Web Worker, a callback that throws counts as a failure whatever
   * it throws: an `Error`, a string, an object such as `{ code: 4001 }`, or
   * `null`. Cyclic causes are reported as a finite cause chain, and unreadable
   * thrown properties use a safe fallback message. A failed `sign` fails the
   * call with an error that includes the thrown value's message.
   */
  callbackTimeoutMs?: number;
  /**
   * Enable the Web Worker shim that runs WASM calls off the main thread.
   * Defaults to `true` — leave it that way in browsers/extensions so the UI
   * stays responsive while WASM is busy.
   *
   * Set to `false` when:
   * - You pass a `CallbackProver` via `TransactionProver.newCallbackProver(jsFn)`.
   *   The worker boundary serializes the prover with `TransactionProver.serialize()`,
   *   which has no encoding for the callback variant and silently downgrades
   *   to `"local"` — your callback would never fire.
   * - You're embedding the client in a single-WebView native shell (iOS/Android
   *   Capacitor host, Tauri, Electron preload), where the UI thread isn't
   *   competing with the WASM thread anyway.
   */
  useWorker?: boolean;
  /**
   * Observation sink. Called synchronously once per client operation with the
   * operation name, outcome, and duration.
   *
   * The SDK never transports observations itself — it has no telemetry
   * dependency and no network capability in this path. Forward them to your
   * own provider, or use an opt-in binding package
   * (`@miden-sdk/telemetry-sentry`, `@miden-sdk/telemetry-otel`).
   *
   * A throwing observer is swallowed and can never fail a client operation.
   */
  observer?: (observation: MidenObservation) => void;
  /**
   * Populate {@link MidenObservation.sensitive} with account identifiers and
   * verbatim error text. Defaults to `false`, in which case the `sensitive`
   * key is **absent** from every observation. Enabling it logs a one-time
   * console warning.
   *
   * Read once, at construction: it cannot be turned on for a client that was
   * built without it.
   */
  observeSensitive?: boolean;
}

// ════════════════════════════════════════════════════════════════
// Shared types
// ════════════════════════════════════════════════════════════════

/**
 * An account reference: hex string, bech32 string, Account, AccountHeader, or AccountId object.
 * All ID fields throughout the SDK accept any of these forms.
 */
export type AccountRef = string | Account | AccountHeader | AccountId;

/** Represents an amount of a specific token (identified by its faucet account). */
export interface Asset {
  /** Token identifier (faucet account ID). */
  token: AccountRef;
  /** Auto-converted to bigint internally. A `number` must be a safe integer; pass a `bigint` above `2 ** 53 - 1`. */
  amount: number | bigint;
}

/**
 * Options for development funding via `accounts.requestFundingNote` /
 * `accounts.fundAccount`. Amounts are in the native fee asset's base units.
 */
export interface FundingOptions {
  /**
   * Faucet API base URL. Testnet and devnet have defaults derived from the
   * client's RPC endpoint; other networks require this field.
   */
  faucetUrl?: string;
  /**
   * Amount to request. A `number` must be a safe integer; pass a `bigint` or
   * decimal string above that. Omit to use the faucet's advertised base amount.
   */
  amount?: number | bigint | string;
  /**
   * Limit for each stage (faucet request, note discovery, confirmation) in
   * milliseconds. Must be an integer between 1 and 2_147_483_647. Default 60_000.
   */
  timeout?: number;
  /**
   * Delay between chain syncs while waiting for the funding note, in
   * milliseconds. Same bounds as `timeout`. Default 5_000.
   */
  pollInterval?: number;
  /**
   * Override the network inferred from the RPC endpoint when selecting the
   * default faucet URL and validating a bech32 faucet id.
   */
  network?: "testnet" | "devnet" | "mainnet" | string;
}

/** Receipt when the faucet accepts a funding request. The note can still be pending. */
export interface FundingNote {
  noteId: string;
  /** Faucet mint transaction ID, or null when the faucet does not report it. */
  transactionId: string | null;
  /** Expected chain fee asset issuer, as a hex account ID. */
  faucetId: string;
  amount: bigint;
}

/** Confirmed funding result after the note is consumed. */
export interface FundingResult {
  noteId: string;
  /** Transaction that consumes the funding note. */
  transactionId: string;
  /** Balance of the fee asset after the consumption fee is paid. */
  balance: bigint;
}

/**
 * A note reference: hex note ID string, NoteId object, InputNoteRecord, or Note object.
 */
export type NoteInput = string | NoteId | Note | InputNoteRecord;

// ════════════════════════════════════════════════════════════════
// Account types
// ════════════════════════════════════════════════════════════════

/**
 * Create a wallet, faucet, or contract. A faucet sets `type:
 * FaucetType.FungibleFaucet`, a contract passes `components` with `auth` as an
 * `AuthSecretKey` or `"none"` (no key stored), and a wallet is the default
 * (neither). Visibility comes from `storage`.
 */
export type CreateAccountOptions =
  | WalletCreateOptions
  | FaucetCreateOptions
  | ContractCreateOptions;

export interface WalletCreateOptions {
  storage?: StorageMode;
  auth?: AuthSchemeType;
  seed?: string | Uint8Array;
}

export interface FaucetCreateOptions {
  /** Use `FaucetType.FungibleFaucet`. */
  type: FaucetType;
  /** Human-readable token name. Defaults to `symbol` when omitted. */
  name?: string;
  symbol: string;
  decimals: number;
  /** A `number` must be a safe integer; pass a `bigint` above `2 ** 53 - 1`. */
  maxSupply: number | bigint;
  storage?: StorageMode;
  auth?: AuthSchemeType;
}

export interface ContractCreateOptions {
  /** Raw 32-byte seed (Uint8Array). Required. */
  seed: Uint8Array;
  /**
   * Auth secret key, or `"none"` to build a NoAuth contract that anyone can
   * call without a signature (no key is generated or stored). Required: an
   * omitted `auth` is rejected rather than defaulting to NoAuth.
   */
  auth: AuthSecretKey | "none";
  /**
   * Pre-compiled AccountComponent instances. Required for contracts: at least
   * one must export a non-auth (`@account_procedure`) procedure, or
   * `accounts.create` rejects the request.
   */
  components: AccountComponent[];
  /** Storage mode. Defaults to "public" for contracts. */
  storage?: StorageMode;
}

/** Options for {@link ContractsResource.deploy}. */
export interface DeployContractOptions {
  /** Pre-compiled components, as for `accounts.create`. Required. */
  components: AccountComponent[];
  /** Raw 32-byte seed. Defaults to 32 random bytes. */
  seed?: Uint8Array;
  /**
   * Auth secret key, or `"none"` for a NoAuth contract. Defaults to a freshly
   * generated Falcon key, stored with the account.
   */
  auth?: AuthSecretKey | "none";
  /** Storage mode. Defaults to "public", as `accounts.create` does for contracts. */
  storage?: StorageMode;
}

/** The account {@link ContractsResource.deploy} created and the inputs it used. */
export interface DeployedContract {
  account: Account;
  seed: Uint8Array;
  auth: AuthSecretKey | "none";
}

export interface ContractsResource {
  /**
   * Create a contract from compiled components, generating the `seed` and
   * `auth` that are omitted. It is `accounts.create` for a contract and shares
   * its validation, so `components` must include a non-auth procedure. The
   * account is tracked locally; it reaches the chain with its first
   * transaction.
   *
   * @throws TypeError if `components` is missing, instead of creating a wallet.
   */
  deploy(options: DeployContractOptions): Promise<DeployedContract>;
}

/**
 * A single account's full on-chain state, as returned by
 * {@link AccountsResource.getDetails}.
 */
export interface AccountDetails {
  /** The account itself. */
  account: Account;
  /** The account's asset vault. */
  vault: AssetVault;
  /**
   * The account's storage, wrapped in a {@link StorageView}.
   *
   * This is **not** the raw WASM `AccountStorage`: `Account.prototype.storage()`
   * is patched at WASM load time to return the wrapper, whose `getItem(slotName)`
   * resolves both Value and StorageMap slots to a {@link StorageResult} rather
   * than returning a map's commitment root as if it were a value. Reach the raw
   * `AccountStorage` through `storage.raw` when you need the protocol-level
   * behavior.
   *
   * A `StorageResult` is designed to be used directly, and two of its conversions
   * are worth knowing before you write against it:
   *
   * - `valueOf()` backs arithmetic and `+result`. It returns a JS `number`, and
   *   throws `RangeError` for felts above `Number.MAX_SAFE_INTEGER` rather than
   *   silently losing precision. Use `toBigInt()` for exact u64 access.
   * - `toJSON()` returns a **string**, not a number, so `JSON.stringify` of a
   *   value holding a large felt round-trips losslessly.
   *
   * @example
   * ```ts
   * const { storage } = await client.accounts.getDetails(id);
   * storage.getSlotNames();              // string[]
   * storage.getItem("balance")?.toBigInt();  // bigint, full u64
   * storage.getCommitment("owners");     // Word: a map slot's Merkle root
   * ```
   */
  storage: StorageView;
  /** The account's code, or `null` for an account with no code. */
  code: AccountCode | null;
  /** Public-key commitments known for this account. */
  keys: Word[];
}

/**
 * Discriminated union for account import.
 *
 * - `AccountRef` (string, AccountId, Account, AccountHeader) — Import a public account by ID (fetches state from the network).
 * - `{ file: AccountFile }` — Import from a previously exported account file (works for both public and private accounts).
 * - `{ seed, auth? }` — Reconstruct a **public** account from its init seed. **Does not work for private accounts** — use the account file workflow instead.
 */
export type ImportAccountInput =
  | AccountRef
  | { file: AccountFile }
  | {
      seed: Uint8Array;
      auth?: AuthSchemeType;
    };

export interface InsertAccountOptions {
  /** The pre-built account to insert. */
  account: Account;
  /** Whether to overwrite an existing account with the same ID. Defaults to `false`. */
  overwrite?: boolean;
}

/** Options for accounts.export(). Exists for forward-compatible extensibility. */
export interface ExportAccountOptions {}

/** Options for accounts.register(). */
export interface RegisterAccountOptions {
  /** The tracked, not yet deployed account to register. */
  account: AccountRef;
  /** The invitation code the network operator issued. Consumed by a successful registration. */
  invitationCode: string;
}

// ════════════════════════════════════════════════════════════════
// Transaction types
// ════════════════════════════════════════════════════════════════

export interface TransactionOptions {
  waitForConfirmation?: boolean;
  /**
   * Wall-clock polling timeout in milliseconds for waitFor() (default: 60_000).
   * This is NOT a block height. For block-height-based parameters, see
   * `reclaimAfter` and `timelockUntil` on SendOptions.
   */
  timeout?: number;
  /** Override default prover. */
  prover?: TransactionProver;
}

export interface SendOptionsDefault extends TransactionOptions {
  account: AccountRef;
  to: AccountRef;
  token: AccountRef;
  /** Amount to send. A `number` must be a safe integer; pass a `bigint` above `2 ** 53 - 1`. */
  amount: number | bigint;
  type?: NoteVisibility;
  returnNote?: false;
  /** Block height after which the sender can reclaim the note. This is a block number, not wall-clock time. */
  reclaimAfter?: number;
  /** Block height until which the note is timelocked. This is a block number, not wall-clock time. */
  timelockUntil?: number;
}

export interface SendOptionsReturnNote extends TransactionOptions {
  account: AccountRef;
  to: AccountRef;
  token: AccountRef;
  /** Amount to send. A `number` must be a safe integer; pass a `bigint` above `2 ** 53 - 1`. */
  amount: number | bigint;
  type?: NoteVisibility;
  returnNote: true;
}

/** @deprecated Use SendOptionsDefault or SendOptionsReturnNote instead */
export type SendOptions = SendOptionsDefault | SendOptionsReturnNote;

export interface SendResult {
  txId: TransactionId;
  note: Note | null;
  result: TransactionResult;
}

/**
 * Options for {@link TransactionsResource.createNetworkNote} and the standalone
 * {@link buildNetworkNote}. Builds a Public, custom-script note carrying a
 * `NetworkAccountTarget` attachment so a public network account auto-consumes it.
 *
 * Provide exactly one of `recipient` or `script`.
 */
export interface NetworkNoteOptions extends TransactionOptions {
  /** Account that creates, funds, and submits the note (the executing sender). */
  account: AccountRef;
  /**
   * The network account the note targets. Any account reference, or a pre-built
   * `NetworkAccountTarget`. Encoded as the note's `NetworkAccountTarget`
   * attachment — this is what makes `isNetworkNote()` true.
   */
  target: AccountRef | NetworkAccountTarget;
  /** Execution hint when `target` is an account reference. Defaults to `always`. */
  executionHint?: NoteExecutionHint;
  /**
   * Recipient carrying the note's custom consumption script. Build with
   * `new NoteRecipient(serialNum, noteScript, noteStorage)`, or omit and pass
   * `script` to have the recipient built for you.
   */
  recipient?: NoteRecipient;
  /** Custom consumption script; the recipient is built with a fresh serial number. */
  script?: NoteScript;
  /** Note storage / inputs the script reads (used with `script`). */
  inputs?: bigint[];
  /** Assets locked into the note. Optional — a note may carry no assets. */
  assets?: Asset | Asset[];
  /** Extra attachment payload appended AFTER the required `NetworkAccountTarget`. */
  attachment?: bigint[];
}

/** Result of {@link TransactionsResource.createNetworkNote}. */
export interface NetworkNoteResult {
  txId: TransactionId;
  /** The built network note (read its id / attachments). */
  note: Note;
  result: TransactionResult;
}

/** Result of methods that previously returned bare TransactionId. */
export interface TransactionSubmitResult {
  txId: TransactionId;
  result: TransactionResult;
}

export interface MintOptions extends TransactionOptions {
  /** Faucet (executing account). */
  account: AccountRef;
  /** Recipient account. */
  to: AccountRef;
  /** Amount to mint. A `number` must be a safe integer; pass a `bigint` above `2 ** 53 - 1`. */
  amount: number | bigint;
  /** Note visibility. Defaults to "public". */
  type?: NoteVisibility;
}

export interface BridgeOptions extends TransactionOptions {
  /** Account that creates and funds the bridge note (the sender / executing account). */
  account: AccountRef;
  /** Bridge account that consumes the note and burns the bridged asset. */
  bridgeAccount: AccountRef;
  /** Faucet / token ID of the fungible asset to bridge. */
  token: AccountRef;
  /** Amount of the asset to bridge. A `number` must be a safe integer; pass a `bigint` above `2 ** 53 - 1`. */
  amount: number | bigint;
  /** AggLayer-assigned network ID of the destination chain. */
  destinationNetwork: number;
  /** Destination Ethereum address on the destination network (0x-prefixed hex). */
  destinationAddress: string;
}

export interface WithdrawUsdcxOptions extends TransactionOptions {
  /** Account that creates and funds the burn note (the sender / executing account). */
  account: AccountRef;
  /** USDCx faucet ID. It consumes the note and burns the asset; it must be a public account. */
  token: AccountRef;
  /**
   * Amount of USDCx to withdraw. A `number` must be a safe integer; any other
   * `number` throws before a burn note is built, so pass a `bigint` above
   * `2 ** 53 - 1`.
   */
  amount: number | bigint;
  /** Circle domain ID as an integer from 0 to 4294967295, inclusive. */
  destinationDomain: number;
  /**
   * Destination recipient as Circle's 32-byte form, 0x-prefixed hex (64 hex
   * digits). An EVM address is left-padded with zeros to 32 bytes.
   */
  destinationRecipient: string;
}

export interface ClaimAggLayerDepositOptions extends TransactionOptions {
  /** Account that creates the CLAIM note (the sender / executing account). */
  account: AccountRef;
  /** Bridge account that consumes the note and mints the deposit; it must be public. */
  bridgeAccount: AccountRef;
  /** Proof data from the AggLayer `claimAsset` call. */
  proof: ClaimProofData;
  /** Deposit leaf from the AggLayer `claimAsset` call. */
  leaf: ClaimLeafData;
  /**
   * The faucet's decimal scale, an integer from 0 to 18. The Miden amount is
   * `floor(leaf amount / 10^scale)`.
   */
  scale: number;
}

export interface ConsumeOptions extends TransactionOptions {
  account: AccountRef;
  notes: NoteInput | NoteInput[];
}

export interface ConsumeAllOptions extends TransactionOptions {
  account: AccountRef;
  maxNotes?: number;
}

/**
 * A single operation inside a transaction batch. Each shape carries the
 * request-building fields of its singular options type (`SendOptions`,
 * `MintOptions`, ...) and none of the per-submission ones. Each operation
 * specifies which local account executes it via `account`; a batch may mix
 * operations across any combination of local accounts. Neither `prover`,
 * `waitForConfirmation` and `timeout` nor `returnNote`, which selects a
 * different request shape, has any per-operation meaning.
 */
export type BatchOperation =
  | {
      kind: "send";
      account: AccountRef;
      to: AccountRef;
      token: AccountRef;
      /** A `number` must be a safe integer; pass a `bigint` above `2 ** 53 - 1`. */
      amount: number | bigint;
      type?: NoteVisibility;
      reclaimAfter?: number;
      timelockUntil?: number;
    }
  | {
      kind: "mint";
      account: AccountRef;
      to: AccountRef;
      /** A `number` must be a safe integer; pass a `bigint` above `2 ** 53 - 1`. */
      amount: number | bigint;
      type?: NoteVisibility;
    }
  | {
      kind: "consume";
      account: AccountRef;
      notes: NoteInput | NoteInput[];
    }
  | {
      kind: "swap";
      account: AccountRef;
      offer: Asset;
      request: Asset;
      type?: NoteVisibility;
      paybackType?: NoteVisibility;
    }
  | {
      kind: "execute";
      account: AccountRef;
      script: TransactionScript;
      foreignAccounts?: (
        | AccountRef
        | { id: AccountRef; storage?: AccountStorageRequirements }
      )[];
    }
  | {
      /** Escape hatch for pre-built TransactionRequests. */
      kind: "custom";
      account: AccountRef;
      request: TransactionRequest;
    };

export interface BatchOptions {
  /** Operations to execute atomically as a batch. Must be non-empty. */
  operations: BatchOperation[];
  /**
   * Resolve only once every transaction of the batch is committed. The call
   * syncs the chain and polls the transactions the submission recorded, and
   * rejects with `Batch transaction rejected: <id>` if the node discards one,
   * with `Batch confirmation found no transactions to wait for` when no stored
   * transaction can be attributed to the batch, or with
   * `Batch confirmation timed out` when `timeout` runs out first.
   *
   * The returned `blockNumber` is still the node's chain tip as of submission,
   * not the block the batch committed in.
   */
  waitForConfirmation?: boolean;
  /**
   * Wall-clock polling timeout for `waitForConfirmation` in milliseconds
   * (default 60_000). Set to 0 to poll until the batch is committed or
   * discarded. A sync or query already in flight still finishes first.
   */
  timeout?: number;
}

export interface BatchSubmitResult {
  /**
   * The node's chain tip as of submission — not the block the batch commits
   * in. Sync to learn where it landed.
   */
  blockNumber: number;
}

/** Options for {@link TransactionExecution.prove}. */
export interface ProveOptions {
  /**
   * Per-call prover override. Falls back to the client's default prover, or
   * the built-in local prover if none is configured.
   *
   * A prover is consumed by the call — build (or clone) a fresh one per
   * `prove()`. Reusing an already-passed prover silently falls back to the
   * built-in local prover.
   */
  prover?: TransactionProver;
}

/**
 * A locally-executed transaction — nothing proven, submitted, or persisted yet.
 * First stage of the manual transaction lifecycle, returned by
 * {@link TransactionsResource.executeRequest}. Advance it with {@link prove}.
 */
export interface TransactionExecution {
  /** The raw execution artifact (account delta, output notes, …). */
  readonly result: TransactionResult;
  /** The executed transaction's id. */
  readonly id: TransactionId;
  /**
   * Prove this execution, then continue with {@link TransactionProof.submit}.
   * Pure computation — touches neither the network nor the local store.
   *
   * @param options - Optional per-call prover override.
   */
  prove(options?: ProveOptions): Promise<TransactionProof>;
}

/**
 * A proven transaction, ready for the network. Second stage of the manual
 * transaction lifecycle, returned by {@link TransactionExecution.prove}.
 * Advance it with {@link submit}.
 */
export interface TransactionProof {
  /** The raw proof — e.g. to serialize and submit from a different client. */
  readonly proof: ProvenTransaction;
  /** The execution result this proof was produced from. */
  readonly result: TransactionResult;
  /**
   * Submit the proof to the network, then persist with
   * {@link TransactionSubmission.apply}. Does NOT persist locally on its own.
   * It registers no script the request declared through
   * `withExpectedNtxScripts`; submit `newRegisterNoteScriptsTransactionRequest`
   * first.
   */
  submit(): Promise<TransactionSubmission>;
}

/**
 * A submitted transaction. Final stage of the manual transaction lifecycle,
 * returned by {@link TransactionProof.submit}. Persist it with {@link apply},
 * or block until it commits with {@link waitForConfirmation}.
 */
export interface TransactionSubmission {
  /** The block height the transaction was submitted at. */
  readonly blockNumber: number;
  /** The execution result that was submitted. */
  readonly result: TransactionResult;
  /**
   * Persist the transaction into the local store, firing registered
   * transaction observers (e.g. PSWAP lineage tracking). Until this runs the
   * local store is unaware of the transaction.
   *
   * Browser stores require the stored account to match the execution input;
   * a mismatch rejects before changing account state or transaction history.
   * The node already accepted the transaction, so a local apply failure
   * rejects with `code: "ApplyTransactionAfterSubmitFailed"`, `transactionId`,
   * `submissionHeight` and the original error as `cause`. Do not resubmit.
   *
   * @returns The pre-apply store update.
   * @throws An error with `code` `"ApplyTransactionAfterSubmitFailed"` when the
   *   local store update fails.
   */
  apply(): Promise<TransactionStoreUpdate>;
  /**
   * Poll local sync height until the transaction commits on-chain.
   *
   * @param options - Polling options (timeout, interval, onProgress).
   */
  waitForConfirmation(options?: WaitOptions): Promise<void>;
}

export interface SwapOptions extends TransactionOptions {
  account: AccountRef;
  offer: Asset;
  request: Asset;
  type?: NoteVisibility;
  paybackType?: NoteVisibility;
}

/**
 * Options for {@link TransactionsResource.pswapCreate}. V1 PSWAP notes carry
 * no attachment, so there is no `attachment` field.
 */
export interface PswapCreateOptions extends TransactionOptions {
  /** Account that creates the partial-swap (PSWAP) note. */
  account: AccountRef;
  /** Fungible asset offered by the creator. */
  offer: Asset;
  /** Fungible asset requested in exchange. */
  request: Asset;
  /** Visibility of the PSWAP note itself. */
  type?: NoteVisibility;
  /**
   * Visibility of the payback note fillers emit to the creator.
   *
   * Defaults to `type`, NOT to `public`: both `swap` and `pswapCreate` resolve
   * it as `paybackType ?? type`. Omit it on a private swap and the payback note
   * is private too.
   */
  paybackType?: NoteVisibility;
}

export interface PswapConsumeOptions extends TransactionOptions {
  /** Consumer account filling the PSWAP note. */
  account: AccountRef;
  /** PSWAP note to consume — accepts a note id (hex), `NoteId`, `InputNoteRecord`, or `Note`. */
  note: NoteInput;
  /** Requested-asset amount the consumer supplies from its own vault; a partial amount emits a remainder PSWAP note. A `number` must be a safe integer. */
  fillAmount: number | bigint;
  /** Requested-asset amount supplied by other in-flight notes in the same tx. Defaults to `0`; leave unset normally. A `number` must be a safe integer. */
  noteFillAmount?: number | bigint;
}

export interface PswapCancelOptions extends TransactionOptions {
  /** Creator account reclaiming the offered asset. */
  account: AccountRef;
  /** PSWAP note to cancel — accepts a note id (hex), `NoteId`, `InputNoteRecord`, or `Note`. */
  note: NoteInput;
}

export interface PswapCancelByOrderOptions extends TransactionOptions {
  /**
   * Stable order id of the lineage to cancel, as reported by
   * {@link PswapLineageRecord.orderId}. Accepts the decimal string or a
   * `bigint`. `number` is rejected: a PSWAP order id is `u64`-shaped and
   * routinely exceeds `Number.MAX_SAFE_INTEGER`, which a JS `number` cannot
   * represent without silent precision loss. The creator account and current
   * tip note are resolved from the tracked lineage.
   */
  orderId: string | bigint;
}

export interface ExecuteOptions extends TransactionOptions {
  /** Account executing the custom script. */
  account: AccountRef;
  /** Compiled TransactionScript. */
  script: TransactionScript;
  /** Foreign accounts referenced by the script. */
  foreignAccounts?: (
    | AccountRef
    | { id: AccountRef; storage?: AccountStorageRequirements }
  )[];
}

/** Additional details on a browser transaction error caused by a MASM assertion. */
export interface MasmExecutionDiagnostic {
  /** The unsigned field element in decimal, preserving its full precision. */
  errorCode: string;
  /** Assertion text, when available from the VM. */
  assertionMessage?: string;
  /** Source file URI, present together with a valid span. */
  file?: string;
  /** Byte offsets in the source file, with an inclusive start and exclusive end. */
  span?: { start: number; end: number };
}

export interface ExecuteProgramOptions {
  /** Account to execute the program against. */
  account: AccountRef;
  /** Compiled TransactionScript to execute. */
  script: TransactionScript;
  /** Advice inputs for the execution. Defaults to empty. */
  adviceInputs?: AdviceInputs;
  /** Foreign accounts referenced by the script. */
  foreignAccounts?: (
    | AccountRef
    | { id: AccountRef; storage?: AccountStorageRequirements }
  )[];
}

export interface PreviewSendOptions {
  operation: "send";
  account: AccountRef;
  to: AccountRef;
  token: AccountRef;
  /** A `number` must be a safe integer; pass a `bigint` above `2 ** 53 - 1`. */
  amount: number | bigint;
  type?: NoteVisibility;
  reclaimAfter?: number;
  timelockUntil?: number;
}

export interface PreviewMintOptions {
  operation: "mint";
  account: AccountRef;
  to: AccountRef;
  /** A `number` must be a safe integer; pass a `bigint` above `2 ** 53 - 1`. */
  amount: number | bigint;
  type?: NoteVisibility;
}

export interface PreviewBridgeOptions {
  operation: "bridge";
  account: AccountRef;
  bridgeAccount: AccountRef;
  token: AccountRef;
  /** A `number` must be a safe integer; pass a `bigint` above `2 ** 53 - 1`. */
  amount: number | bigint;
  destinationNetwork: number;
  destinationAddress: string;
}

export interface PreviewConsumeOptions {
  operation: "consume";
  account: AccountRef;
  notes: NoteInput | NoteInput[];
}

export interface PreviewSwapOptions {
  operation: "swap";
  account: AccountRef;
  offer: Asset;
  request: Asset;
  type?: NoteVisibility;
  paybackType?: NoteVisibility;
}

export interface PreviewPswapCreateOptions {
  operation: "pswapCreate";
  account: AccountRef;
  offer: Asset;
  request: Asset;
  type?: NoteVisibility;
  paybackType?: NoteVisibility;
}

export interface PreviewPswapConsumeOptions {
  operation: "pswapConsume";
  account: AccountRef;
  note: NoteInput;
  /** A `number` must be a safe integer; pass a `bigint` above `2 ** 53 - 1`. */
  fillAmount: number | bigint;
  /** A `number` must be a safe integer; pass a `bigint` above `2 ** 53 - 1`. */
  noteFillAmount?: number | bigint;
}

export interface PreviewPswapCancelOptions {
  operation: "pswapCancel";
  account: AccountRef;
  note: NoteInput;
}

export interface PreviewCustomOptions {
  operation: "custom";
  account: AccountRef;
  request: TransactionRequest;
}

export type PreviewOptions =
  | PreviewSendOptions
  | PreviewMintOptions
  | PreviewBridgeOptions
  | PreviewConsumeOptions
  | PreviewSwapOptions
  | PreviewPswapCreateOptions
  | PreviewPswapConsumeOptions
  | PreviewPswapCancelOptions
  | PreviewCustomOptions;

/** Status values reported during waitFor polling. */
export type WaitStatus = "pending" | "submitted" | "committed";

export interface WaitOptions {
  /** Wall-clock polling timeout in ms (default: 60_000). Set to 0 to disable timeout and poll indefinitely. */
  timeout?: number;
  /**
   * Polling interval in ms (default: 5_000). When `timeout` is set, the wait
   * between polls ends at the timeout, so `waitFor` gives up at the deadline
   * rather than up to one interval later. A sync or query already in flight
   * still finishes first.
   */
  interval?: number;
  onProgress?: (status: WaitStatus) => void;
}

/**
 * Result of consumeAll. `consumed` and `remaining` count only the P2ID and
 * P2IDE notes consumable at the last synced block, so `remaining === 0` means
 * no payment is consumable now, not that the account has no unconsumed notes:
 * block-locked notes and notes running any other script appear in neither
 * count. Use {@link NotesResource.listConsumable} to see those.
 */
export interface ConsumeAllResult {
  txId: TransactionId | null;
  consumed: number;
  remaining: number;
  result?: TransactionResult;
}

/**
 * Discriminated union for transaction queries.
 * Mirrors the underlying WASM TransactionFilter enum.
 */
export type TransactionQuery =
  | { status: "uncommitted" }
  | { ids: (string | TransactionId)[] }
  /**
   * Transactions executed by `account` in `status`, newest first, keeping at
   * most `limit` of them; only those reach JavaScript. An omitted criterion
   * matches every transaction. `"uncommitted"` with a `limit` reads as
   * `"pending"`. Not combinable with `ids`.
   */
  | {
      account?: AccountRef;
      status?: "uncommitted" | "pending" | "committed" | "discarded";
      limit?: number;
    };

// ════════════════════════════════════════════════════════════════
// Note types
// ════════════════════════════════════════════════════════════════

export interface WaitForNotesOptions {
  /** Account to check for available payments. */
  account: AccountRef;
  /** Minimum available payments to wait for. A positive integer (default: 1). */
  minCount?: number;
  /** Polling timeout in ms. A non-negative integer (default: 60_000). Use 0 to disable the timeout. */
  timeout?: number;
  /** Time between checks in ms. An integer from 1 to 2_147_483_647 (default: 5_000). */
  interval?: number;
  /** Called after each query with the current available payment count. */
  onProgress?: (availableCount: number) => void;
}

/** Discriminated union for note queries. */
export type NoteQuery =
  | {
      status:
        | "consumed"
        | "committed"
        | "expected"
        | "processing"
        | "unverified";
    }
  | { ids: (string | NoteId)[] }
  /**
   * Filter received notes by note script root, given as hex strings or Word
   * instances (e.g. from `NoteScript.root()`). Notes match regardless of their
   * state. Only supported by `notes.list`; `notes.listSent` returns an empty
   * list for this query.
   */
  | { scriptRoots: (string | Word)[] }
  /**
   * Filter by nullifier, given as hex strings or Word instances (e.g. from
   * `InputNoteRecord.nullifier()`). Notes match regardless of their state, and
   * a nullifier no stored note has matches nothing.
   */
  | { nullifiers: (string | Word)[] }
  /** Filter by note details commitment as hex, including records without a note ID. */
  | { detailsCommitments: string[] };

/** Options for standalone note creation utilities. */
export interface NoteOptions {
  from: AccountRef;
  to: AccountRef;
  assets: Asset | [Asset, ...Asset[]];
  type?: NoteVisibility;
  attachment?: Felt[];
}

export interface P2IDEOptions extends NoteOptions {
  reclaimAfter?: number;
  timelockUntil?: number;
}

export interface ExportNoteOptions {
  /** Export format. Defaults to NoteExportFormat.Full. Use the NoteExportFormat enum. */
  format?: NoteExportFormat;
}

export interface SendPrivateOptions {
  /** The note to relay — a `Note`, or a note id/record resolved from this client's input notes. */
  note: NoteInput;
  /** The recipient. */
  to: AccountRef;
  /**
   * Inclusion proof the transport verifies. The recipient scans from the block the proof names.
   * The proof exists once the creating transaction is committed and this client has synced past
   * that block. For one of this client's own output notes, prefer `sendPrivateOutput`, which
   * reads the stored proof.
   */
  inclusionProof: NoteInclusionProof;
}

export interface SendPrivateOutputOptions {
  /** Id of one of this client's own output notes (its transaction must have been applied). */
  noteId: NoteInput;
  /** The recipient. */
  to: AccountRef;
}

export interface MockOptions {
  seed?: string | Uint8Array;
  serializedMockChain?: Uint8Array;
  serializedNoteTransport?: Uint8Array;
  /**
   * IndexedDB database name for this mock client. Defaults to `mock_client_db`.
   * Use a distinct name when a second mock client in the same origin must not
   * share store state with another live mock (otherwise `syncState` can fail
   * genesis tip validation).
   */
  storeName?: string;
}

// ════════════════════════════════════════════════════════════════
// Swap tag options
// ════════════════════════════════════════════════════════════════

export interface BuildSwapTagOptions {
  type?: NoteVisibility;
  offer: Asset;
  request: Asset;
}

// ════════════════════════════════════════════════════════════════
// Resource interfaces
// ════════════════════════════════════════════════════════════════

export interface AccountsResource {
  /**
   * Create a new wallet, faucet, or contract account. Defaults to a wallet
   * if no options are provided.
   *
   * The legacy selectors `0`, `1` and `"NonFungibleFaucet"` are still read as
   * faucet types (non-fungible faucets are rejected). `0` and `1` are also
   * `AccountType.Private` / `AccountType.Public`, so never pass a visibility
   * value as `type`; use `storage`.
   *
   * @param options - Account creation options. A faucet sets `type`, a
   * contract passes `components`, and a wallet is the default. A contract also
   * needs a raw 32-byte `seed` and `auth`. `auth` is an `AuthSecretKey` stored
   * with the account, or `"none"` for a NoAuth contract that anyone can call
   * and that stores no key. Omitting `auth` is rejected and does not default
   * to NoAuth. `"none"` is only valid on a contract; wallet and faucet `auth`
   * stays `AuthScheme.Falcon` or `AuthScheme.ECDSA`.
   * @throws TypeError naming `FaucetType`, before creating anything, for an
   * unrecognised `type`, for faucet fields (`name`, `symbol`, `decimals`,
   * `maxSupply`) without a faucet type, for `components` on a faucet, and for a
   * faucet missing `symbol`, `decimals` or `maxSupply`.
   */
  create(options?: CreateAccountOptions): Promise<Account>;
  /**
   * Insert a pre-built account into the local store. Useful for external signer
   * integrations that construct accounts via `AccountBuilder` with custom auth commitments.
   *
   * @param options - Insert options.
   */
  insert(options: InsertAccountOptions): Promise<void>;
  /**
   * Bind an invitation code to a tracked account on the network allowlist.
   *
   * A network that enforces an account allowlist creates an account on chain only
   * once it is registered. The first transaction of an account is what creates it,
   * so register before submitting that transaction: a submission that would create
   * an account the network does not accept fails with code `ACCOUNT_NOT_ALLOWLISTED`.
   * Only creation is gated - an account that already exists on chain is never
   * checked, and network accounts are exempt.
   *
   * The account must be tracked, not yet deployed, and not a network account. A
   * registration consumes the code, so the node is asked first whether it already
   * allows the account: if so this fails with `ACCOUNT_ALREADY_ALLOWED` and the code
   * is kept, which is also what a network without an allowlist answers for every
   * account. The node's own rejections carry `INVITATION_NOT_FOUND`,
   * `ALREADY_REGISTERED` or `INVALID_REGISTRATION_REQUEST`.
   *
   * When the network operator runs a funding service, the node pays the registered
   * account a public P2ID note with the native asset and answers once it is
   * committed, so this can take a few blocks. The note is not returned: it arrives
   * with the next `sync()`, and consuming it is the first transaction, which creates
   * the account on chain and pays its fee out of the received funds.
   *
   * @param options - The account and its invitation code.
   */
  register(options: RegisterAccountOptions): Promise<void>;
  /**
   * Whether the network lets the account be created on chain.
   *
   * `true` when the node does not enforce an account allowlist, or when the account
   * is registered. Only creation is gated, so the answer says nothing about an
   * account that already exists on chain.
   *
   * @param accountId - The account to check.
   */
  isAllowed(accountId: AccountRef): Promise<boolean>;
  /**
   * Whether the invitation code can be used to register an account.
   *
   * `true` when the node does not enforce an account allowlist, or when the code
   * exists and is not registered to an account. Unknown and registered codes
   * answer `false`. An empty code throws before the node is asked.
   *
   * The query does not consume the code and does not identify the account that
   * holds it. A `true` answer is not a reservation: another account can register
   * the code before `register` runs, which then fails with `ALREADY_REGISTERED`.
   *
   * @param invitationCode - The invitation code the network operator issued.
   */
  isInvitationCodeValid(invitationCode: string): Promise<boolean>;
  /**
   * Request a public P2ID note of the chain's native fee asset from a
   * development faucet. Returns the faucet receipt before checking the note
   * on chain.
   *
   * Defaults to the public testnet / devnet faucet APIs when the client RPC
   * endpoint names those networks; other networks require `faucetUrl`. The
   * request is never retried: a timeout during minting can leave a note on
   * the chain.
   *
   * @param account - Account that will receive the note.
   * @param options - Faucet URL, amount, and per-stage timeouts.
   */
  requestFundingNote(
    account: AccountRef,
    options?: FundingOptions
  ): Promise<FundingNote>;
  /**
   * Fund a tracked account from a development faucet: request a public P2ID
   * note, wait until it is committed locally, verify that it contains the
   * native fee asset, consume it, and wait for confirmation. A fresh wallet
   * can pay its first fee from this note. After a failure that retains a note
   * id, resume that note instead of requesting funds again.
   *
   * @param account - Tracked account to fund.
   * @param options - Faucet URL, amount, and per-stage timeouts.
   */
  fundAccount(
    account: AccountRef,
    options?: FundingOptions
  ): Promise<FundingResult>;
  /**
   * Retrieve an account by ID. Returns `null` if not found in the local store.
   * Browser stores read a coherent persisted snapshot, including changes made
   * by other clients sharing the database. This does not sync from the network.
   *
   * @param accountId - The account to retrieve.
   */
  get(accountId: AccountRef): Promise<Account | null>;
  /**
   * Retrieve an account locally, or import it from the network if not found.
   * Importing by ID fetches at the client's sync height, so call `sync()`
   * after the account is created and before calling this method.
   *
   * @param accountId - The account to retrieve or import.
   */
  getOrImport(accountId: AccountRef): Promise<Account>;
  /**
   * List all accounts in the local store.
   */
  list(): Promise<AccountHeader[]>;
  /**
   * Retrieve detailed account information including vault, storage, code, and keys.
   *
   * @param accountId - The account to retrieve details for.
   */
  getDetails(accountId: AccountRef): Promise<AccountDetails>;
  /**
   * Get the balance of a specific token for an account.
   *
   * @param accountId - The account to check.
   * @param tokenId - The faucet account that identifies the token.
   */
  getBalance(accountId: AccountRef, tokenId: AccountRef): Promise<bigint>;

  /**
   * Import an account from the network by ID, from an exported file, or
   * reconstruct from a seed. Network imports fetch at the client's sync
   * height, so call `sync()` after the account is created and before
   * importing by ID or seed.
   *
   * @param input - Account reference, file, or seed-based import options.
   */
  import(input: ImportAccountInput): Promise<Account>;
  /**
   * Start watching a public on-chain account by ID, without subscribing to its
   * note tag. Sync keeps the account's commitment, nonce and storage current,
   * but notes addressed to it are not pulled.
   *
   * The account is fetched at the client's sync height, so call `sync()` after
   * the account is created and before watching it. A client that has never
   * synced asks for the account at the genesis block, whose state the node has
   * usually pruned.
   *
   * @param accountId - The public account to watch.
   */
  importWatched(accountId: AccountRef): Promise<Account>;
  /**
   * Keep the account's witness up to date on every sync, so transactions that
   * use it as a foreign account resolve the witness locally. The first sync
   * after this call fetches it. Resolves to `true` if the account was not
   * tracked before.
   *
   * The account is not validated against the network here. Sync fails while a
   * tracked account has no witness the node can return, so an account that is
   * not in the account tree blocks sync until it is untracked.
   *
   * @param accountId - The account whose witness to track.
   */
  trackWitness(accountId: AccountRef): Promise<boolean>;
  /**
   * Stop tracking the account's witness and drop the cached one. Resolves to
   * `true` if the account was tracked.
   *
   * @param accountId - The account to stop tracking.
   */
  untrackWitness(accountId: AccountRef): Promise<boolean>;
  /**
   * List the accounts whose witness is tracked.
   */
  trackedWitnesses(): Promise<AccountId[]>;
  /**
   * Read the stored witness for a key of a storage map slot.
   *
   * @param accountId - The account that owns the slot.
   * @param slotName - The name of the storage map slot.
   * @param key - The map key.
   */
  getStorageMapWitness(
    accountId: AccountRef,
    slotName: string,
    key: Word
  ): Promise<StorageMapWitness>;
  /**
   * Export an account to an {@link AccountFile} for backup or transfer.
   *
   * @param accountId - The account to export.
   * @param options - Export options (reserved for future use).
   */
  export(
    accountId: AccountRef,
    options?: ExportAccountOptions
  ): Promise<AccountFile>;

  /**
   * Associate a Bech32 address with an account.
   *
   * @param accountId - The account to add the address to.
   * @param address - The Bech32 address string.
   */
  addAddress(accountId: AccountRef, address: string): Promise<void>;
  /**
   * Remove a Bech32 address from an account.
   *
   * @param accountId - The account to remove the address from.
   * @param address - The Bech32 address string to remove.
   */
  removeAddress(accountId: AccountRef, address: string): Promise<void>;
}

export interface TransactionsResource {
  /**
   * Send tokens to another account by creating a pay-to-ID note. Set
   * `returnNote: true` to get the created note back.
   *
   * @param options - Send options including sender, recipient, token, and amount.
   */
  send(
    options: SendOptionsDefault
  ): Promise<{ txId: TransactionId; note: null; result: TransactionResult }>;
  send(
    options: SendOptionsReturnNote
  ): Promise<{ txId: TransactionId; note: Note; result: TransactionResult }>;
  send(options: SendOptions): Promise<SendResult>;
  /**
   * Mint new tokens from a faucet account.
   *
   * @param options - Mint options including the faucet, recipient, and amount.
   */
  mint(options: MintOptions): Promise<TransactionSubmitResult>;
  /**
   * Builds a Public custom-script note carrying a `NetworkAccountTarget`
   * attachment, submits it as an own output note, and (optionally) waits for
   * confirmation. The submitted note satisfies `Note.isNetworkNote()`, so a
   * public network account will auto-consume it.
   *
   * Pricing the note calls `estimate_note_fee` on the target, which applies the
   * standards' default expiration delta: the transaction must be included
   * within 20 blocks of its reference block, about a minute at a three-second
   * block interval. An expiration can only be lowered, never raised, so this
   * cannot be widened. If a slow prove makes the node reject the submission as
   * expired, `sync()` first and then call this again: the method does not sync,
   * so calling it again on its own rebuilds against the same reference block
   * and expires the same way.
   */
  createNetworkNote(options: NetworkNoteOptions): Promise<NetworkNoteResult>;
  /**
   * Bridge a fungible asset out to another network via the AggLayer. Emits a
   * single public B2AGG (Bridge-to-AggLayer) note that the bridge account
   * consumes, burning the asset so it can be claimed at the destination
   * Ethereum address on the destination network.
   *
   * @param options - Sender, bridge account, token, amount, and destination.
   */
  bridge(options: BridgeOptions): Promise<TransactionSubmitResult>;
  /**
   * Withdraw USDCx through Circle xReserve. Emits a single public burn note
   * with the fixed `BURN` tag; the USDCx faucet consumes it and Circle releases
   * USDC to the destination recipient on the destination domain.
   *
   * @param options - Sender, USDCx faucet, amount, and destination.
   */
  withdrawUsdcx(
    options: WithdrawUsdcxOptions
  ): Promise<TransactionSubmitResult>;
  /**
   * Claim an inbound AggLayer deposit. Emits the public CLAIM note built by
   * `Note.createClaimNote`, which the bridge account consumes to mint the
   * deposit; the bridge is declared as a foreign account.
   *
   * @param options - Sender, bridge account, claim proof and leaf, and scale.
   */
  claimAggLayerDeposit(
    options: ClaimAggLayerDepositOptions
  ): Promise<NetworkNoteResult>;
  /**
   * Consume one or more notes for an account.
   *
   * @param options - Consume options including the account and notes to consume.
   */
  consume(options: ConsumeOptions): Promise<TransactionSubmitResult>;
  /**
   * Execute an atomic swap between two assets.
   *
   * @param options - Swap options including the account, offered asset, and requested asset.
   */
  swap(options: SwapOptions): Promise<TransactionSubmitResult>;
  /**
   * Create a partial-swap (PSWAP) note offering one fungible asset for
   * another. Unlike `swap`, the resulting note can be filled by multiple
   * consumers; each fill emits a payback note to the creator and, on a
   * partial fill, a remainder PSWAP note carrying the unfilled amount.
   *
   * @param options - Creator, offered asset, requested asset, and visibility.
   */
  pswapCreate(options: PswapCreateOptions): Promise<TransactionSubmitResult>;
  /**
   * Consume (fully or partially fill) an existing PSWAP note. The consumer
   * supplies `fillAmount` of the requested asset and receives a proportional
   * share of the offered asset. A full fill (`fillAmount` equal to the
   * note's requested amount) produces only the payback note; a partial fill
   * also produces a remainder PSWAP note.
   *
   * @param options - Consumer account, PSWAP note, and fill amount.
   */
  pswapConsume(options: PswapConsumeOptions): Promise<TransactionSubmitResult>;
  /**
   * Cancel a PSWAP note as the creator and reclaim the offered asset.
   *
   * @param options - Creator account and PSWAP note to cancel.
   */
  pswapCancel(options: PswapCancelOptions): Promise<TransactionSubmitResult>;
  /**
   * Consume the payments an account can consume right now, up to an optional
   * limit: the set {@link NotesResource.listAvailable} returns. Only P2ID and
   * P2IDE notes are taken, and block-locked ones are skipped. A note running
   * any other script can spend from the account (consuming another trader's
   * public PSWAP order fills it from this account's vault), so pass such a note
   * to {@link TransactionsResource.consume} by name. Returns the count of
   * remaining payments for pagination.
   *
   * @param options - Options including the account and optional max notes limit.
   */
  consumeAll(options: ConsumeAllOptions): Promise<ConsumeAllResult>;
  /**
   * Execute a custom transaction script with optional foreign account references.
   *
   * A script that fails in the VM rejects with `code: "TRANSACTION_EXECUTION_FAILED"`
   * (see {@link MasmErrorCode}).
   *
   * @param options - Execute options including the account, compiled script, and foreign accounts.
   * @throws A browser MASM assertion may expose a {@link MasmExecutionDiagnostic} as `error.masm`.
   */
  execute(options: ExecuteOptions): Promise<TransactionSubmitResult>;

  /**
   * Dry-run a transaction to obtain the {@link TransactionSummary} the
   * account is being asked to authorize, without submitting anything to the
   * network.
   *
   * The summary only exists while authorization is pending: it is returned
   * when the account's auth procedure aborts with the unauthorized event
   * (e.g. a multisig below its signing threshold), so it can be signed
   * out-of-band. If the transaction is already fully authorized, execution
   * succeeds without producing a summary and this method rejects with an
   * error whose `code` is `"TRANSACTION_ALREADY_AUTHORIZED"` (on Node.js the
   * code prefixes the error message instead) — submit the transaction with
   * `execute` instead.
   *
   * To collect signatures over the summary and submit afterwards, preview with
   * `operation: "custom"` and pass the *same* `TransactionRequest` object to
   * both this call and the submission. Every other operation builds its request
   * from the options given, and two builds are not identical — output note
   * serial numbers and the fee conversion info's salt are both drawn from the
   * client's RNG — so the summary signed here would not be the summary the
   * submitted transaction produces.
   *
   * The summary is derived at the current sync height. For a multisig request
   * built by {@link MidenClient.feeAwareTransactionRequestBuilder} that
   * reproduces the proposal's summary at any later tip, so a co-signer can
   * verify it once its client has synced to at least the bound block (the
   * largest of `request.blockNumbers()`). A request from
   * {@link MidenClient.withFeeAwareAuth} does not declare the bound block, so
   * that check cannot read it: sync before previewing such a request.
   *
   * A multisig summary also binds a max fee. Without the `maxFee` option of
   * both methods the auth procedure estimates the fee on each execution, and
   * the summary reproduces at a later tip only while that estimate, which
   * depends on the base fee of the reference block, comes out the same.
   * {@link MidenClient.withEstimatedMaxFee} turns the estimate of this preview
   * into a cap. A multisig preview does not reach the fee payment, and its
   * summary has no fee note.
   *
   * @param options - Preview options discriminated by `operation` field.
   */
  preview(options: PreviewOptions): Promise<TransactionSummary>;

  /**
   * Submit a pre-built TransactionRequest. Note: WASM requires accountId
   * separately, so `account` is the first argument.
   *
   * The request is yours, so paying protocol 0.16's verification fee is yours
   * too. miden-client settles it in the chain's native fee asset at rate 1/1
   * and commits that itself, so a request from `new TransactionRequestBuilder()`
   * pays normally — except against a multisig account, which needs a fee
   * conversion salt declared. Build those from
   * {@link MidenClient.feeAwareTransactionRequestBuilder}, or add the auth
   * args to a finished request you did not build with
   * {@link MidenClient.withFeeAwareAuth}. Raises the same fee errors
   * {@link executeRequest} does.
   *
   * The request is submitted as given: scripts it declares through
   * `withExpectedNtxScripts` are not registered, so submit
   * `newRegisterNoteScriptsTransactionRequest` first. `executeRequest` and the
   * staged `prove` and `submit` calls behave the same.
   *
   * @param account - The account executing the transaction.
   * @param request - The pre-built transaction request.
   * @param options - Optional transaction options (prover, confirmation).
   */
  submit(
    account: AccountRef,
    request: TransactionRequest,
    options?: TransactionOptions
  ): Promise<TransactionSubmitResult>;

  /**
   * Execute a transaction request locally — nothing is proven, submitted, or
   * persisted. Returns a {@link TransactionExecution} handle; advance the
   * lifecycle by chaining `.prove()` → `.submit()` → `.apply()`, benchmarking
   * or error-handling each stage independently:
   *
   * ```ts
   * const executed  = await client.transactions.executeRequest(account, request);
   * const proven    = await executed.prove({ prover });
   * const submitted = await proven.submit();
   * await submitted.apply();
   * ```
   *
   * No stage registers the scripts the request declares through
   * `withExpectedNtxScripts`; submit `newRegisterNoteScriptsTransactionRequest`
   * first.
   *
   * {@link submit} runs every stage in one call. The stages are not atomic as a
   * group: awaiting other mutating calls on the same account between them can
   * interleave state — drive the chain as an uninterrupted sequence per account.
   *
   * The request is yours, so paying protocol 0.16's verification fee is yours
   * too. miden-client settles it in the chain's native fee asset at rate 1/1
   * and commits that itself, so a request from `new TransactionRequestBuilder()`
   * pays normally — except against a multisig account, which needs a fee
   * conversion salt declared. Build those from
   * {@link MidenClient.feeAwareTransactionRequestBuilder}, or add the auth
   * args to a finished request you did not build with
   * {@link MidenClient.withFeeAwareAuth}.
   *
   * @param account - The account executing the transaction.
   * @param request - The pre-built transaction request. It executes at the
   *   current sync height. A multisig request from
   *   {@link MidenClient.feeAwareTransactionRequestBuilder} or
   *   {@link MidenClient.withFeeAwareAuth} executes once this client has synced
   *   to its bound block.
   * @returns A handle to the executed transaction, ready to prove.
   * @throws `FeeConversionInfoRequired`, naming the auth component, when the
   *   executing account is a multisig and the request declares no fee
   *   conversion salt. Multisig accounts reuse that salt as their summary's
   *   replay guard, so miden-client will not invent one.
   *   {@link MidenClient.withFeeAwareAuth} adds the auth args to such a
   *   request.
   * @throws `FeeConversionInfoUnsupported`, naming the auth component, when the
   *   request declares a fee conversion salt the account's auth component never
   *   reads.
   */
  executeRequest(
    account: AccountRef,
    request: TransactionRequest
  ): Promise<TransactionExecution>;

  /**
   * Submit a proof produced somewhere that shares nothing with this client —
   * e.g. a detached prover that never saw the local store. Returns a
   * {@link TransactionSubmission} handle; call `.apply()` on it to persist
   * locally. For the in-process flow prefer
   * `executeRequest(...)` → `.prove()` → `.submit()`, which threads the proof
   * and result for you.
   *
   * @param proof - A proof for `result`, proven elsewhere.
   * @param result - The matching execution result.
   * @returns A handle to the submitted transaction, ready to apply.
   */
  submitProven(
    proof: ProvenTransaction,
    result: TransactionResult
  ): Promise<TransactionSubmission>;

  /**
   * Execute a heterogeneous batch of operations across one or more local
   * accounts. Each operation specifies its executing `account`. Each
   * operation is proven individually as it is added, then a single batch
   * proof is produced over all of them and submitted as one batch; the node
   * commits them together or not at all. Every proof runs inside the batch
   * primitive on the client's built-in local prover, so `proverUrl` does not
   * apply to batches.
   * In the browser the batch is forwarded to the client's Web Worker, so the
   * page's main thread stays responsive; without a worker (`useWorker: false`,
   * or no `Worker` in the environment), and on a mock client, it proves on the
   * calling thread and blocks it until it settles.
   * Through the worker, `sign` waits without a limit unless `callbackTimeoutMs`
   * sets one, so a stalled signer holds the batch and later worker calls. See
   * https://github.com/0xMiden/web-sdk/blob/main/crates/web-client/README.md#keystore-callback-timeouts
   *
   * The named operations attach fee conversion info themselves; a request you
   * supply through the `custom` operation is subject to the fee checks
   * described on {@link submitBatch}, which this delegates to.
   *
   * @param options - Batch options including the operations array.
   */
  batch(options: BatchOptions): Promise<BatchSubmitResult>;

  /**
   * Submit pre-built TransactionRequests as an atomic batch. Plural
   * counterpart of {@link submit} — for callers that already have built
   * requests in hand and want to skip the high-level operation builders.
   *
   * No fee conversion salt is declared for you here. miden-client commits the
   * chain's native conversion info itself while preparing each transaction, so
   * requests against ordinary accounts pay normally; a multisig account needs a
   * salt declared on the request, or the push fails with
   * `FeeConversionInfoRequired`. Note that a batch proves each transaction as it
   * is pushed, so a rejection discovered mid-push has already cost the proofs
   * ahead of it — build multisig requests from
   * {@link MidenClient.feeAwareTransactionRequestBuilder}, or pass a finished
   * one through {@link MidenClient.withFeeAwareAuth} before batching it.
   *
   * @param items - Per-tx (account, request) pairs (must be non-empty).
   * @param options - Optional batch settings (`waitForConfirmation` and its
   *   `timeout`, see {@link BatchOptions}).
   *   There is no prover option: every transaction is proven inside the batch
   *   primitive by the client's built-in local prover, and `proverUrl` does not
   *   apply.
   *   In the browser the batch runs in the client's Web Worker where it has
   *   one; see {@link batch} for when it runs in-thread instead.
   *
   *   With an external keystore and a worker, signing happens at push time
   *   and this wrapper treats a failed push as fatal, so one failed or timed
   *   out signature callback fails the whole batch. `sign` has no time limit
   *   unless `callbackTimeoutMs` sets one, so a stalled signer holds the batch
   *   and later worker calls. See
   *   https://github.com/0xMiden/web-sdk/blob/main/crates/web-client/README.md#keystore-callback-timeouts
   *   Relatedly, `lastAuthError()` reads the main-thread instance, so it does
   *   not report a forwarded batch's auth error.
   */
  submitBatch(
    items: { account: AccountRef; request: TransactionRequest }[],
    options?: Omit<BatchOptions, "operations">
  ): Promise<BatchSubmitResult>;

  /**
   * Resubmit an already-proven batch after an indeterminate admission response.
   *
   * When {@link batch} / {@link submitBatch} fails with
   * `code: "BATCH_SUBMISSION_OUTCOME_UNKNOWN"`, the node may or may not have
   * accepted the batch and nothing was recorded locally. Pass
   * `error.submission` (browser in-thread / Node.js) or
   * `{ submissionId: error.submissionId }` (browser Web Worker) to resend the
   * same proven bytes without re-proving. Do not call `batch` / `submitBatch`
   * again for that attempt: a new prove changes identities.
   *
   * After a successful retry, confirm with {@link waitFor} / {@link list} for
   * the transaction ids on the error (`error.transactionIds` or
   * `submission.transactionIds()`). A retry the node rejects as a conflict
   * usually means the original attempt landed, but it records nothing locally and
   * a sync does not insert the missing records: look the ids up on the node.
   *
   * Accepting an externally proved transaction as a batch member
   * (`push_proven_transaction`) needs a rust-sdk release that exposes it on
   * the pinned client and is tracked as a follow-up on #571.
   *
   * @param submission - ProvenBatchSubmission handle, worker `submissionId`,
   *   or `{ submissionId }` from the unknown-outcome error.
   */
  retryProvenBatch(
    submission:
      | ProvenBatchSubmission
      | { submissionId: string; submission?: ProvenBatchSubmission }
      | string
  ): Promise<{ blockNumber: number }>;

  /** Execute a program (view call) and return the resulting stack output. */
  executeProgram(options: ExecuteProgramOptions): Promise<FeltArray>;

  /**
   * List transactions, optionally filtered by account, status, IDs or a limit.
   *
   * Omitting `query`, or passing a shape this method does not recognise, returns every
   * stored transaction. A query with an `account`, a `limit` or a `pending`, `committed` or
   * `discarded` status returns the matching transactions newest first, at most `limit` of
   * them.
   *
   * @param query - Optional filter for transaction account, status, IDs or limit.
   * @throws If `query` carries a defined `expiredBefore` and neither `status: "uncommitted"`
   * nor `ids` — the two shapes that outranked the expiry filter before it was removed. A
   * bounded query throws the same way.
   * That filter was removed upstream — expiry is decided during state sync — and silently
   * widening it to the unfiltered query would return a superset of what was asked for.
   * Compare {@link TransactionRecord.expirationBlockNum} against the height you care about
   * instead.
   */
  list(query?: TransactionQuery): Promise<TransactionRecord[]>;

  /**
   * Returns the logs that a tracked transaction emitted, in emission order.
   *
   * The store records the logs when the transaction is applied, so this reads the store and
   * does not contact the node. The logs are available before the transaction is committed. The
   * store also keeps the logs of a discarded transaction, which the network did not apply.
   *
   * Each {@link TransactionLog} has an `emitter()` (the account that emitted it, which may be a
   * foreign account), a topic (`topicPrefix()` and `topicSuffix()`) and `content()` words.
   *
   * To read the logs of a transaction that this client does not track, use
   * `RpcClient.getTransactionLogs(accountId, transactionId)`. The node returns the logs of a
   * public account, and only their commitment for a private account.
   *
   * @param txId - The transaction ID, as a hex string or a `TransactionId`.
   * @returns The logs, which are empty for a transaction that emitted none, or `null` if the
   *   client does not track the transaction.
   */
  logs(txId: string | TransactionId): Promise<TransactionLogs | null>;

  /**
   * Poll until a transaction is confirmed on-chain. Throws on rejection
   * or timeout.
   *
   * @param txId - The transaction ID to wait for.
   * @param options - Optional polling timeout, interval, and progress callback.
   */
  waitFor(txId: string | TransactionId, options?: WaitOptions): Promise<void>;
}

export interface PswapResource {
  /**
   * Returns every partial-swap (PSWAP) lineage tracked by this client. A
   * lineage records how a PSWAP note has been filled round by round, from the
   * original note through each remainder to the current tip.
   */
  lineages(): Promise<PswapLineageRecord[]>;
  /**
   * Returns the PSWAP lineages created by a specific local account.
   *
   * @param account - Creator account (hex, bech32, `Account`, or `AccountId`).
   */
  lineagesFor(account: AccountRef): Promise<PswapLineageRecord[]>;
  /**
   * Returns the lineage for a single order, or `null` if this client is not
   * tracking it — either because the order was not created by this client, or
   * because tracking did not register when it was created. Registration runs as
   * a transaction observer at create time and does not block the create
   * transaction if it fails.
   *
   * @param orderId - Stable order id (decimal string or bigint). `number` is
   *   rejected: a PSWAP order id is `u64`-shaped and routinely exceeds
   *   `Number.MAX_SAFE_INTEGER`, which a JS `number` cannot represent without
   *   silent precision loss.
   */
  lineage(orderId: string | bigint): Promise<PswapLineageRecord | null>;
  /**
   * Reclaim the unfilled offered asset on the current tip of an active
   * lineage, identified by its stable order id. Builds the cancel transaction,
   * resolves the creator account from the tracked lineage, and submits it
   * through the same prove/submit path as the other transaction helpers.
   * Throws if no lineage is tracked for the order.
   *
   * This is the one request-building path the SDK cannot declare a fee
   * conversion salt on: miden-client builds the request internally from a bare
   * builder. On a chain whose `BlockHeader.verificationBaseFee()` is non-zero
   * that leaves the outcome to the creator's auth component — an ordinary
   * creator has its conversion info committed by miden-client and pays normally,
   * while a multisig creator fails with `FeeConversionInfoRequired`. For those,
   * cancel by note with {@link TransactionsResource.pswapCancel}, which declares
   * a salt against the creator before submitting.
   *
   * @param options - Order id and optional transaction options.
   */
  cancelByOrder(
    options: PswapCancelByOrderOptions
  ): Promise<TransactionSubmitResult>;
}

export interface NotesResource {
  /**
   * List received (input) notes, optionally filtered by status, IDs, note
   * script roots, nullifiers or details commitments.
   *
   * @param query - Optional filter by note status, note IDs, script roots or
   * nullifiers or details commitments.
   */
  list(query?: NoteQuery): Promise<InputNoteRecord[]>;

  /**
   * Browser-only scan of at most 256 input notes in details commitment order.
   * Use the last record's detailsCommitment().toHex() as the exclusive next
   * cursor.
   * Each page reflects the store at the time of its own read.
   */
  listPage(options: { after?: string; limit: number }): Promise<InputNoteRecord[]>;
  /**
   * Retrieve a note by ID. Returns `null` if not found.
   *
   * @param noteId - The note to retrieve.
   */
  get(noteId: NoteInput): Promise<InputNoteRecord | null>;

  /**
   * List sent (output) notes, optionally filtered by status, IDs or nullifiers.
   * A script root query returns an empty list, since script roots are only
   * tracked for received notes.
   *
   * @param query - Optional filter by note status, note IDs or nullifiers.
   */
  listSent(query?: NoteQuery): Promise<OutputNoteRecord[]>;

  /**
   * List the payments a specific account can consume, as of the client's last
   * sync: P2ID and P2IDE notes only, see {@link isStandardPayment}.
   *
   * Excludes block-locked notes (status `consumableAfterBlock`) and notes
   * running any other script. The screener lists a note for every tracked
   * account that a trial consume succeeds for, so another trader's public
   * PSWAP order shows up for an account holding the asset it requests, and
   * consuming it fills the order from that account's vault. Consumability is
   * what miden-client's note screener reports at the last synced block, so
   * sync first for a current answer. Use {@link NotesResource.listConsumable}
   * to include the other notes, with their consumability metadata.
   *
   * @param options - Options containing the account to check availability for.
   */
  listAvailable(options: { account: AccountRef }): Promise<InputNoteRecord[]>;

  /**
   * Runs {@link MidenClient.sync} before each {@link NotesResource.listAvailable}
   * check. Returns every currently consumable P2ID and P2IDE payment once
   * `minCount` is reached, including any payments that were already available.
   * Sync, query, and termination errors reject the wait. A pending sync or
   * query can finish before the timeout is observed.
   * `terminate()` rejects an idle wait with `Client terminated` and clears its
   * timer. An in-flight sync or query still finishes, and a count that already
   * meets `minCount` still resolves.
   */
  waitFor(options: WaitForNotesOptions): Promise<InputNoteRecord[]>;

  /**
   * List notes consumable by an account, including block-locked ones and
   * notes running any script, keeping each note's consumability metadata.
   * `noteConsumability()` holds one status per account; its
   * `consumableAfterBlock()` is set when the note unlocks at a later block.
   * Like {@link NotesResource.listAvailable}, it reflects the last sync.
   *
   * Not every note here is a payment. Consuming a note that is not a P2ID or
   * P2IDE note can spend from the consuming account: another trader's public
   * PSWAP order is listed for any account holding the asset it requests, and
   * consuming it fills the order at their price. Check
   * {@link isStandardPayment} before consuming a note from this list unless
   * you know its script.
   *
   * @param options - Optional account to check; omit to list notes consumable
   *   by any tracked account.
   */
  listConsumable(options?: {
    account?: AccountRef;
  }): Promise<ConsumableNoteRecord[]>;

  /**
   * Screen a note the client has not imported, with the screener sync uses.
   * The note is not stored.
   *
   * Returns one {@link NoteConsumability} per account that can consume the
   * note now, after a block, or with authorization. The screener drops
   * accounts that can never consume the note, and accounts that cannot
   * consume it under the current conditions, so an empty array means no
   * screened account can consume it now. It is also empty when the client
   * tracks no accounts, so it does not mean never consumable.
   *
   * @param note - The note to screen.
   * @param options - Optional account to screen against; it must be in the
   *   client's store. Omit to screen against every tracked account.
   */
  screen(
    note: Note,
    options?: { account?: AccountRef }
  ): Promise<NoteConsumability[]>;

  /**
   * Import a note from a {@link NoteFile}.
   *
   * @param noteFile - The note file to import.
   * @returns The imported note's id (hex) when the file carries metadata (a
   *   note id or a full note with proof); for a details-only file, which has no
   *   note id yet, the note's details commitment (hex) is returned instead.
   *   In both cases the value is a hex string, not a `NoteId` object — pass it
   *   to {@link NoteId.fromHex} if a `NoteId` instance is required.
   */
  import(noteFile: NoteFile): Promise<string>;
  /**
   * Export a note to a {@link NoteFile} for transfer or backup.
   *
   * @param noteId - The note to export.
   * @param options - Optional export format options.
   */
  export(noteId: NoteInput, options?: ExportNoteOptions): Promise<NoteFile>;

  /**
   * Fetch private notes from the note transport service.
   *
   * Fetches incrementally: only notes past the stored pagination cursor are
   * downloaded. Historical notes for a newly tracked tag sit below that cursor
   * and are recovered automatically by {@link MidenClient.sync}, which
   * backfills each newly tracked tag.
   */
  fetchPrivate(): Promise<void>;
  /**
   * Relay a private note to a recipient via the note transport service, with the note's
   * inclusion proof. The transport verifies the proof and the recipient scans from the block
   * it names.
   *
   * This is the agnostic form for relaying an arbitrary note. For one of this client's own
   * output notes prefer {@link NotesResource.sendPrivateOutput}, which reads the proof sync
   * stored on the note and throws if this client has not synced past the commitment.
   *
   * A rejection means the note did not reach the transport or the outcome is not known, and
   * it is final. The SDK keeps no queue and no `sync()` sends the note again;
   * transient transport failures are already retried within the call (see
   * {@link ClientOptions.noteTransportMaxRetries}). To try again, call this again with the
   * same note: delivery is idempotent by note id.
   *
   * @param options - The note, the recipient, and `inclusionProof`.
   */
  sendPrivate(options: SendPrivateOptions): Promise<void>;
  /**
   * Relay one of this client's own private output notes via the note transport service.
   *
   * The inclusion proof is the one sync stored on the output note. It is absent until this
   * client has synced past the block that committed the note, and the call throws in that
   * case. The note must exist in this client's store as an output note.
   *
   * A rejection means the note did not reach the transport or the outcome is not known, and
   * it is final. The SDK keeps no queue and no `sync()` sends the note again;
   * transient transport failures are already retried within the call (see
   * {@link ClientOptions.noteTransportMaxRetries}). To try again, call this again with the
   * same note id: delivery is idempotent by note id.
   *
   * @param options - The output note id and the recipient.
   */
  sendPrivateOutput(options: SendPrivateOutputOptions): Promise<void>;
}

// ════════════════════════════════════════════════════════════════
// Compiler types
// ════════════════════════════════════════════════════════════════

export interface CompileComponentOptions {
  /** MASM source code for the component. */
  code: string;
  /**
   * Module path used to derive procedure identities. Use the same namespace when
   * linking this component into transaction scripts.
   */
  namespace?: string;
  /** Initial storage slots for the component. */
  slots?: StorageSlot[];
  /**
   * When true, the component accepts all input types for Falcon-signed
   * transactions by automatically adding `exec.auth::auth_tx_rpo_falcon512`
   * to a library context. Default: true.
   *
   * **BREAKING (v0.12):** This flag was added in v0.12 and defaults to `true`.
   * Set to `false` if you compile a component that already includes its own
   * auth transaction kernel invocation or intentionally omits one.
   */
  supportAllTypes?: boolean;
  /**
   * Dependency modules the component imports (e.g. auth libraries), linked as
   * source modules before compilation, the same sequence a raw code builder
   * would run. There is no `linking` option here. Two entries sharing a
   * `namespace` cause a link error.
   */
  libraries?: Pick<CompileTxScriptLibrary, "namespace" | "code">[];
}

/** Builds a component from a compiled package (`.masp`) instead of source. */
export interface CompileComponentPackageOptions {
  /**
   * A compiled package, as a `Package` or its serialized bytes, built through
   * `AccountComponent.fromPackage`: the component gets the fixed metadata name
   * `"custom"`.
   */
  package: Package | Uint8Array;
  code?: never;
  /** Source-only: a package carries its own code. */
  namespace?: never;
  /** Source-only: a package carries its own code. */
  libraries?: never;
  /** Initial storage slots for the component. */
  slots?: StorageSlot[];
  /** Same meaning as for source. Default: true. */
  supportAllTypes?: boolean;
}

export interface CompileTxScriptLibrary {
  /** MASM namespace for the library (e.g. "counter::module"). */
  namespace: string;
  /** MASM source code for the library. */
  code: string;
  /**
   * `Linking.Dynamic` (default) - the script references the procedures without
   * copying them, so they must be installed on an account the transaction
   * reaches (its own or a foreign one). `Linking.Static` - the procedures are
   * copied into the script, which is what a helper library installed on no
   * account needs.
   */
  linking?: Linking;
}

/** Links the exact compiled code installed by an account component. */
export interface CompileAccountComponentLibrary {
  /** Account component whose installed code should be linked. */
  component: AccountComponent;
  /**
   * `Linking.Dynamic` (default) - the script references the procedures without
   * copying them, so they must be installed on an account the transaction
   * reaches (its own or a foreign one). `Linking.Static` - the procedures are
   * copied into the script.
   */
  linking?: Linking;
}

/**
 * A script library supplied inline, pre-built, or from an installed account
 * component. A pre-built `Library` is always linked dynamically.
 */
export type CompileScriptLibrary =
  | CompileTxScriptLibrary
  | CompileAccountComponentLibrary
  | Library;

export interface CompileTxScriptOptions {
  /** MASM source code for the transaction script. */
  code: string;
  /** Component libraries to link. */
  libraries?: CompileScriptLibrary[];
}

/** Builds the transaction script from a compiled package instead of source. */
export interface CompileTxScriptPackageOptions {
  /**
   * A compiled package of the matching kind, as a `Package` or its serialized
   * bytes.
   */
  package: Package | Uint8Array;
  code?: never;
  /** Source-only: a package carries its own code. */
  libraries?: never;
}

export interface CompileNoteScriptOptions {
  /** MASM source code for the note script. */
  code: string;
  /** Component libraries to link. */
  libraries?: CompileScriptLibrary[];
}

/** Builds the note script from a compiled package instead of source. */
export interface CompileNoteScriptPackageOptions {
  /**
   * A compiled package of the matching kind, as a `Package` or its serialized
   * bytes.
   */
  package: Package | Uint8Array;
  code?: never;
  /** Source-only: a package carries its own code. */
  libraries?: never;
}

/**
 * Stable `code` of the errors MASM failures raise (a message prefix on Node.js, where the
 * binding cannot attach a property): `MASM_COMPILE_FAILED` when source does not assemble or
 * link, `TRANSACTION_EXECUTION_FAILED` when a transaction program fails in the VM, for example
 * a failing `assert`. The message carries the compiler or VM diagnostic.
 */
export type MasmErrorCode =
  | "MASM_COMPILE_FAILED"
  | "TRANSACTION_EXECUTION_FAILED";

export declare class CompilerResource {
  /**
   * Create a standalone `CompilerResource` over a WASM `WebClient` proxy.
   *
   * Normally accessed as `client.compile` on a `MidenClient`; construct
   * directly only when you need the compiler surface without the full
   * `MidenClient` wrapper (e.g. inside a framework-specific hook).
   *
   * @param inner - The WASM `WebClient` (e.g. the `WasmWebClient` proxy).
   * @param getWasm - Async accessor for the WASM module, used to reach
   *   `AccountComponent.compile` at runtime. `getWasmOrThrow` satisfies this.
   * @param client - Optional wrapper with `assertNotTerminated()`; used
   *   internally by `MidenClient` and may be omitted by external callers.
   */
  constructor(
    inner: WasmExports.WebClient,
    getWasm: () => Promise<typeof WasmExports>,
    client?: { assertNotTerminated(): void } | null
  );

  /**
   * Compile MASM source, or build from a compiled package, into an AccountComponent.
   *
   * Only exports marked `@account_procedure` or `@auth_script` become component
   * procedures. A component with none logs a `[miden-sdk]` console warning and
   * is still returned, since a storage-only component is legitimate beside one
   * that has procedures; nothing can call into it, and `accounts.create`
   * rejects a contract none of whose components exports a non-auth procedure.
   *
   * @param options - Component source code, storage slots, and auth options.
   */
  component(
    options:
      | (CompileComponentOptions & { package?: never })
      | CompileComponentPackageOptions
  ): Promise<AccountComponent>;
  /** Source input. Declared last so `Parameters` resolves to the source options. */
  component(options: CompileComponentOptions): Promise<AccountComponent>;
  /**
   * Compile MASM source into a TransactionScript.
   *
   * @param options - Script source code and optional libraries to link.
   */
  txScript(
    options:
      | (CompileTxScriptOptions & { package?: never })
      | CompileTxScriptPackageOptions
  ): Promise<TransactionScript>;
  /** Source input. Declared last so `Parameters` resolves to the source options. */
  txScript(options: CompileTxScriptOptions): Promise<TransactionScript>;
  /**
   * Compile MASM source into a NoteScript.
   *
   * @param options - Script source code and optional libraries to link.
   */
  noteScript(
    options:
      | (CompileNoteScriptOptions & { package?: never })
      | CompileNoteScriptPackageOptions
  ): Promise<NoteScript>;
  /** Source input. Declared last so `Parameters` resolves to the source options. */
  noteScript(options: CompileNoteScriptOptions): Promise<NoteScript>;
}

export interface TagsResource {
  /**
   * Add a note tag to listen for during sync.
   *
   * @param tag - The numeric note tag to register.
   */
  add(tag: number): Promise<void>;
  /**
   * Remove a note tag so it is no longer tracked during sync.
   *
   * @param tag - The numeric note tag to unregister.
   */
  remove(tag: number): Promise<void>;
  /**
   * List all registered note tags.
   */
  list(): Promise<number[]>;
}

/**
 * Chain data read straight from the node, with no local store involved. Every
 * call goes through one cached `RpcClient` that talks to the client's own
 * endpoint, so the reads are available while a sync or transaction is in
 * flight. They reject on a mock client, which has no node, and after
 * `terminate()`. Use the standalone `RpcClient` for node calls this resource
 * does not cover. Returned `BlockHeader`, `MmrProof` and `NullifierUpdate`
 * objects are WASM wrappers: call `free()` on them when done. A block number
 * that is not an integer from 0 to 2^32 - 1 rejects with a `RangeError`.
 */
export interface ChainResource {
  /**
   * Fetches a block header.
   *
   * @param blockNum - The block to fetch; the latest block when omitted.
   */
  getBlockHeader(blockNum?: number): Promise<BlockHeader>;
  /**
   * Fetches a block header together with the MMR proof that its commitment is
   * part of the chain. The proof is made against the chain length the node
   * reports, `mmrProof.forest()`, which can be later than the block.
   *
   * @param blockNum - The block to fetch.
   */
  getBlockHeaderWithProof(blockNum: number): Promise<{
    header: BlockHeader;
    mmrProof: MmrProof;
  }>;
  /**
   * Looks up the block in which each nullifier was consumed, scanning from
   * `blockFrom` up to the chain tip and comparing full nullifiers.
   *
   * @param nullifiers - Nullifiers as `Word`s or 0x-prefixed hex strings. A
   *   `Word` is only read, never consumed.
   * @param options.blockFrom - First block to scan, inclusive. Defaults to 0.
   * @returns A map keyed by each nullifier as you passed it (a `Word` by its
   *   `toHex()`), to its commit height or `null` when none was found in the
   *   range. Hex of any case matches.
   */
  getNullifierCommitHeights(
    nullifiers: Array<Word | string>,
    options?: { blockFrom?: number }
  ): Promise<Map<string, number | null>>;
  /**
   * Fetches consumed nullifiers matching 16-bit prefixes within an inclusive
   * block range. Prefixes can match unrelated nullifiers, so compare the full
   * returned nullifier with the one you track.
   *
   * @param prefixes - Nullifier prefixes, the high 16 bits of the fourth field
   *   element: integers from 0 to 65535, else a `RangeError` before any request.
   * @param blockFrom - First block to scan, inclusive.
   * @param blockTo - Last block to scan, inclusive; at or below the chain tip.
   */
  syncNullifiers(
    prefixes: ArrayLike<number>,
    blockFrom: number,
    blockTo: number
  ): Promise<NullifierUpdate[]>;
}

export interface SettingsResource {
  /**
   * Get a setting value by key. Returns `null` if not found.
   *
   * @param key - The setting key.
   */
  get<T = unknown>(key: string): Promise<T | null>;
  /**
   * Set a setting value.
   *
   * @param key - The setting key.
   * @param value - The value to store.
   */
  set(key: string, value: unknown): Promise<void>;
  /**
   * Remove a setting.
   *
   * @param key - The setting key to remove.
   */
  remove(key: string): Promise<void>;
  /**
   * List all setting keys.
   */
  listKeys(): Promise<string[]>;
}

export interface KeystoreResource {
  /** Inserts a secret key into the keystore, associating it with the given account ID. */
  insert(accountId: AccountId, secretKey: AuthSecretKey): Promise<void>;
  /** Retrieves a secret key by its public key commitment. Returns null if not found. */
  get(pubKeyCommitment: Word): Promise<AuthSecretKey | null>;
  /** Removes a key from the keystore by its public key commitment. */
  remove(pubKeyCommitment: Word): Promise<void>;
  /** Returns all public key commitments associated with the given account ID. */
  getCommitments(accountId: AccountId): Promise<Word[]>;
  /** Returns the account ID associated with a public key commitment, or null if not found. */
  getAccountId(pubKeyCommitment: Word): Promise<AccountId | null>;
}

// ════════════════════════════════════════════════════════════════
// MidenClient
// ════════════════════════════════════════════════════════════════

/**
 * Multisig-only overrides for {@link MidenClient.feeAwareTransactionRequestBuilder}
 * and {@link MidenClient.withFeeAwareAuth}.
 *
 * Each field pins a value the approvers sign over. Omit them all for the party
 * creating a proposal; supply them to reproduce one without transporting the
 * proposer's serialized request.
 */
export interface MultisigAuthOptions {
  /**
   * Expires the approvers' signatures this many blocks after the block the
   * summary binds: the transaction must be included by then. Bound by the
   * summary, so the executing party can neither shorten nor extend it. At
   * least 1; omitted, the approval does not expire.
   */
  approvalExpirationDelta?: number;
  /**
   * The salt the summary binds. If omitted or spent,
   * {@link MidenClient.feeAwareTransactionRequestBuilder} draws a fresh one;
   * {@link MidenClient.withFeeAwareAuth} uses the salt the request declares,
   * or draws a fresh one if it declares none.
   *
   * Consumed by the call: the `Word` is moved across the WASM boundary, so a
   * second call needs a freshly constructed one. Passing a spent handle is not
   * an error - it arrives as if no salt were given and follows that method's
   * default, which can change the salt the summary binds.
   */
  feeConversionSalt?: Word;
  /** The block the summary binds. Omitted, the store's sync height. */
  boundBlockNum?: number;
  /**
   * The max fee that the summary binds, in the native fee asset. The signed
   * transaction pays any fee up to it. Omitted or zero, the auth procedure
   * estimates the fee on each execution and the summary binds that estimate,
   * so the summary reproduces at a later block only while the estimate comes
   * out the same.
   *
   * To take the cap from an estimate, see
   * {@link MidenClient.withEstimatedMaxFee}.
   */
  maxFee?: number | bigint;
}

/** Options for {@link MidenClient.withEstimatedMaxFee}. */
export interface EstimatedMaxFeeOptions {
  /**
   * The margin on the max fee that the summary binds, as a percentage: 100
   * keeps the value, and 150 adds half of it. The result is rounded up. A
   * positive integer.
   */
  feeMarginPercent: number;
}

/** What {@link MidenClient.withEstimatedMaxFee} returns. */
export interface EstimatedMaxFeeResult {
  /** The request whose multisig auth args carry the max fee. Submit this one. */
  request: TransactionRequest;
  /** The summary that binds the max fee. The approvers sign this one. */
  summary: TransactionSummary;
  /**
   * The max fee, in the native fee asset. Zero means that the auth procedure
   * estimates the fee on each execution.
   */
  maxFee: bigint;
}

export declare class MidenClient {
  /**
   * Creates and initializes a new MidenClient.
   *
   * {@link ClientOptions.feeFaucetId} is not needed: creating the client stores
   * the chain's protocol configuration, which names the fee asset.
   */
  static create(options?: ClientOptions): Promise<MidenClient>;
  /**
   * Creates a client preconfigured for testnet (rpc, prover, note transport, autoSync).
   */
  static createTestnet(options?: ClientOptions): Promise<MidenClient>;
  /**
   * Creates a client preconfigured for devnet (rpc, prover, note transport, autoSync).
   */
  static createDevnet(options?: ClientOptions): Promise<MidenClient>;
  /**
   * Creates a client preconfigured for mainnet (rpc, prover, note transport, autoSync).
   */
  static createMainnet(options?: ClientOptions): Promise<MidenClient>;
  /** Creates a mock client for testing. */
  static createMock(options?: MockOptions): Promise<MidenClient>;
  /**
   * Resolves once the WASM module is initialized and safe to use.
   *
   * Idempotent and shared across callers — concurrent invocations await the
   * same in-flight promise, and post-init callers resolve immediately.
   * Primarily useful on the `/lazy` entry (Next.js / Capacitor) where no
   * top-level await runs at import time; harmless on the eager entry.
   */
  static ready(): Promise<void>;

  readonly accounts: AccountsResource;
  readonly transactions: TransactionsResource;
  readonly notes: NotesResource;
  readonly tags: TagsResource;
  readonly chain: ChainResource;
  readonly settings: SettingsResource;
  readonly compile: CompilerResource;
  readonly keystore: KeystoreResource;
  readonly pswap: PswapResource;
  readonly contracts: ContractsResource;

  /** Syncs the client: fetches private notes from the Note Transport Layer, then syncs on-chain state. Fails fast on either. */
  sync(): Promise<SyncSummary>;
  /** Syncs on-chain state only (no NTL fetch). */
  syncChain(): Promise<SyncSummary>;
  /** Fetches private notes from the Note Transport Layer. */
  syncNoteTransport(): Promise<void>;
  /** Returns the current sync height. */
  getSyncHeight(): Promise<number>;
  /**
   * Resolves once every serialized WASM call that was already on the
   * internal call chain when `waitForIdle()` was called (execute, submit,
   * prove, apply, sync, or account creation) has settled. Use this from
   * callers that need to perform a non-WASM-side action — e.g. clearing
   * an in-memory auth key on wallet lock — after the kernel finishes, so
   * its auth callback doesn't race with the key being cleared. Does NOT
   * wait for calls enqueued after `waitForIdle()` returns.
   *
   * A call that takes the store lock, a Web Lock shared by every client on
   * the same store, is on the internal chain from the moment it is made,
   * like every other call; the `frontend-pitfalls` skill shipped with this
   * package lists those calls.
   *
   * Returns immediately if nothing was in flight.
   */
  waitForIdle(): Promise<void>;
  /**
   * Returns the latest raw sign callback rejection or readable external `getKey`
   * failure string. Returns `null` after a successful sign or `getKey` callback,
   * or when `executeTransaction` starts. Raw sign values preserve structured metadata
   * such as `reason: 'locked'`. Transaction errors include any missing readable
   * callback detail on both the direct and worker paths.
   *
   * Meaningful only with `useWorker: false` (the worker shim's keystore
   * lives in the worker WASM instance, so this reads `null` there). On
   * the Node.js binding it always returns `null` - signing goes through
   * the filesystem keystore, never a JS callback.
   */
  lastAuthError(): unknown;
  /** Returns the client-level default prover. */
  readonly defaultProver: TransactionProver | null;
  /**
   * Terminates the client: stops its Web Worker if there is one, and releases
   * the main-realm wasm client and, through it, its IndexedDB store connection
   * once the calls already queued or running have settled. After this, all
   * method calls throw. To wait for the release, dispose of the client with
   * `await using` or `await client[Symbol.asyncDispose]()`. The release is
   * browser-only: on the Node.js binding nothing is released.
   * A store handle you obtain yourself, such as an AccountReader from
   * `accountReader`, keeps the connection open until you free it.
   */
  terminate(): void;

  /**
   * Returns the faucet of the chain's fee asset.
   *
   * Replaces `BlockHeader.feeFaucetId()`: since 0.17 the fee asset lives in the
   * protocol configuration rather than the block header. Creating the client stores
   * the configuration the genesis block commits to, and syncs store the one later
   * blocks commit to, so this reports the faucet named by the configuration the
   * block at the sync height commits to, from creation on.
   */
  feeFaucetId(): Promise<AccountId>;

  /**
   * Returns the protocol configuration of the connected network, including its
   * fee asset, so a dApp need not hardcode it per network.
   *
   * Creating the client stores the configuration the genesis block commits to,
   * and syncs store the one later blocks commit to, so this reports the
   * configuration of the block at the sync height from creation on.
   * {@link ProtocolConfig.feeFaucetId} agrees with {@link MidenClient.feeFaucetId}.
   */
  protocolConfig(): Promise<ProtocolConfig>;

  /** Returns the identifier of the underlying store (e.g. IndexedDB database name, file path). */
  storeIdentifier(): Promise<string>;

  /**
   * Returns the URL of the node this client was created against, e.g.
   * `"https://rpc.devnet.miden.io"`.
   *
   * The value is fixed at creation and read synchronously. `rpcUrl` shorthands
   * are already resolved, and a client created without `rpcUrl` reports the
   * testnet endpoint it defaulted to. A mock client ({@link MidenClient.createMock})
   * talks to no node and returns `undefined`.
   *
   * Use it to point a standalone `RpcClient` at the same node:
   * `new RpcClient(new Endpoint(client.endpoint()!))`.
   */
  endpoint(): string | undefined;

  /**
   * Asks the node for its status through its `Status` endpoint.
   *
   * Never rejects for a node problem: an unreachable node, a failed request
   * or a mock client (which has no node) resolve to
   * `{ reachable: false, error }`. It rejects only on a terminated client. The
   * request runs outside the client's call queue, so it answers while a sync
   * or a transaction is in flight, and it skips version negotiation, so a node
   * running an incompatible version still reports its `version`.
   */
  checkHealth(): Promise<HealthStatus>;

  /**
   * Checks the node's health now and then every `intervalMs` after the
   * previous check settles, so checks never overlap.
   *
   * `onChange` receives the first result, then a result only when
   * reachability or the block producer's `status` changes; a new chain tip
   * alone is not a change. Returns a function that stops the monitor;
   * `terminate()` stops every monitor of the client. An error thrown by
   * `onChange` is logged and the monitor keeps running.
   *
   * @throws TypeError when `intervalMs` is not a positive number of at most
   *   2147483647 or `onChange` is not a function.
   */
  monitorHealth(options: MonitorHealthOptions): () => void;

  /**
   * Returns a `TransactionRequestBuilder` that already declares a fee
   * conversion salt where the account that will execute the request needs one.
   *
   * Since protocol 0.16 the verification fee is paid inside the account's auth
   * procedure, which reads it from the transaction's auth argument. Fees are
   * always settled in the chain's native fee asset at rate 1/1, so there is no
   * conversion info to supply — miden-client builds it and commits it for you.
   * The one thing it will not invent is a salt the account gives meaning to,
   * and that is what this declares. What happens without it depends on the
   * executing account:
   *
   * - **Single-sig, no-auth, network accounts** — nothing is needed. A request
   *   from `new TransactionRequestBuilder()` pays normally; miden-client
   *   commits under a fixed default salt, fixed so that a signed transaction
   *   summary stays reproducible.
   * - **Multisig, smart multisig and guarded multisig** — these reuse the salt
   *   as their transaction summary's replay guard, so miden-client refuses to
   *   guess and the transaction fails with `FeeConversionInfoRequired` naming
   *   the component. This method is what makes those accounts work.
   * - **A custom auth procedure that reads conversion info** — miden-client
   *   does not recognise the component and commits nothing, so the transaction
   *   aborts in the VM with `ERR_FEE_CONVERSION_INFO_MISSING`. Attach the
   *   auth args yourself with `TransactionRequestBuilder.withAuthArgs`, which
   *   sets the commitment and adds its advice-map preimage, or on a finished
   *   request with `request.withAuthArgs(preimage)`.
   *
   * The `new*TransactionRequest` constructors declare it, and so does every
   * `client.transactions` operation that builds its own request — but the ones
   * that take a request from you (`submit`, `executeRequest`, `submitBatch`,
   * and the `custom` operation of `batch` / `preview`) never do, so those are
   * exactly the paths this method exists for. For a finished request you did
   * not build, {@link MidenClient.withFeeAwareAuth} adds the same auth args.
   *
   * `account` is the account that **executes** the request — the one whose
   * auth procedure pays the fee — not the recipient or a note's sender.
   *
   * Safe as a drop-in: the executing account's auth component decides on its
   * own, at any base fee. For every account that is not a multisig the builder
   * comes back untouched and the request is byte-identical to one built from a
   * bare builder. A zero base fee is not a second condition: since 0.17 a
   * multisig auth procedure resolves its auth args whatever the chain charges,
   * so a multisig gets them on a fee-free chain too.
   *
   * For a multisig the request executes at the current chain tip:
   * miden-client tracks the block the summary binds when it executes the
   * request. The summary stays bound to that block while foreign accounts,
   * the fee faucet among them, load at the tip: the request still executes
   * after the node has pruned the bound block's account state (about 50
   * blocks), and {@link TransactionsResource.preview} reproduces the
   * proposal's summary at the tip. With `options.maxFee` the summary binds
   * that value. Without it the summary binds the fee that the auth procedure
   * estimates on each execution, so it reproduces only while that estimate
   * comes out the same; see {@link MidenClient.withEstimatedMaxFee}. The
   * builder also declares the bound block through `withBlockNumbers`, which
   * only the height check below reads.
   * Each party's client must first have synced to at least that bound block,
   * the largest of `request.blockNumbers()` and by default the proposer's sync
   * height when it built the request; below it execution fails with
   * "requested block N is after transaction reference block M" until it syncs.
   *
   * `withAuthArgs` and `withFeeConversionSalt` are mutually exclusive:
   * `build()` throws when a builder sets both.
   *
   * Do not call `withFeeConversionSalt` or `withAuthArgs` on the builder this
   * returns for a multisig. It already carries the three-word auth args, so
   * `withFeeConversionSalt` makes `build()` throw and `withAuthArgs` replaces
   * them. Pass `feeConversionSalt` in `options`.
   *
   * @param account - The account that will execute the request.
   * @param options - Multisig-only overrides; every field is defaulted when
   *   omitted and ignored for an account that is not a multisig.
   * @throws {TypeError} If `options.maxFee` is not a non-negative integer of
   *   at most 64 bits.
   *
   * @example
   * ```js
   * const builder = await client.feeAwareTransactionRequestBuilder(wallet);
   * const request = builder.withCustomScript(script).build();
   *
   * // An approval the co-signers have ~100 blocks to act on.
   * const urgent = await client.feeAwareTransactionRequestBuilder(multisig, {
   *   approvalExpirationDelta: 100,
   * });
   *
   * // A co-signer rebuilding the proposal rather than receiving its bytes
   * // pins both summary-binding values, or the summaries cannot match.
   * const rebuilt = await client.feeAwareTransactionRequestBuilder(multisig, {
   *   feeConversionSalt: agreedSalt,
   *   boundBlockNum: agreedBlock,
   * });
   * ```
   */
  feeAwareTransactionRequestBuilder(
    account: AccountRef,
    options?: MultisigAuthOptions
  ): Promise<TransactionRequestBuilder>;

  /**
   * Returns a copy of a finished `TransactionRequest` that carries the auth
   * args the executing account needs.
   *
   * Use this when another party built the request, such as a dApp that gives a
   * finished request to a wallet, and the executing account is a multisig.
   * miden-client derives multisig auth args only from a declared fee
   * conversion salt, so a request without one fails with
   * `FeeConversionInfoRequired`. For a multisig this sets the same auth args
   * that {@link MidenClient.feeAwareTransactionRequestBuilder} declares,
   * through `TransactionRequest.withAuthArgs`: the auth argument and its
   * advice-map preimage. The auth args replace a declared fee conversion salt. Every other field of the request stays the
   * same.
   *
   * For every other account the request comes back unchanged, auth argument
   * and all, because miden-client commits the fee conversion info for those
   * accounts itself.
   *
   * When `options.feeConversionSalt` is omitted, the auth args use the salt
   * that the request declares, or a fresh one if it declares none.
   *
   * The copy does not declare the bound block as a block number. miden-client
   * adds it when it executes the request, so the request executes at the chain
   * tip. A co-signer cannot read the bound block from
   * `request.blockNumbers()` to check its sync height, so it syncs before
   * previewing the copy.
   *
   * The request passed in is not consumed and not changed.
   *
   * @param request - The finished request.
   * @param account - The account that will execute the request.
   * @param options - Multisig-only overrides, the same as for
   *   {@link MidenClient.feeAwareTransactionRequestBuilder}; every field is
   *   defaulted when omitted and ignored for an account that is not a
   *   multisig.
   * @throws An error with `code` `"AUTH_ALREADY_SET"` if the account is a
   *   multisig and the request already has an auth argument that commits
   *   anything: its author owns that argument, so it is not replaced
   *   (`TransactionRequest.withAuthArgs` replaces it without this check). On
   *   Node.js the code prefixes the message (`"AUTH_ALREADY_SET: ..."`)
   *   instead.
   * @throws {TypeError} If `options.maxFee` is not a non-negative integer of
   *   at most 64 bits.
   *
   * @example
   * ```js
   * // A wallet executes a request that a dApp built.
   * const request = await client.withFeeAwareAuth(dappRequest, multisig);
   * await client.transactions.submit(multisig, request);
   * ```
   */
  withFeeAwareAuth(
    request: TransactionRequest,
    account: AccountRef,
    options?: MultisigAuthOptions
  ): Promise<TransactionRequest>;

  /**
   * Returns a multisig request with a max fee, and the summary to sign.
   *
   * The summary of a multisig binds a max fee. A request from
   * {@link MidenClient.feeAwareTransactionRequestBuilder} or
   * {@link MidenClient.withFeeAwareAuth} without a `maxFee` makes the auth
   * procedure estimate the fee on each execution, so its summary reproduces
   * only while that estimate comes out the same. This turns the estimate of
   * one preview into a cap that the approvers sign:
   *
   * 1. Build the request without a `maxFee` and preview it.
   * 2. Pass the request and the summary here, with a margin.
   * 3. Ship the returned request and summary. The approvers sign the returned
   *    summary, and the executor submits the returned request.
   *
   * The max fee is the max fee that `summary` binds, scaled by
   * `feeMarginPercent` and rounded up. Executing the returned request
   * reproduces the returned summary, so no second preview is needed. The
   * signed execution pays any fee up to the max fee, also after the fee of the
   * chain has changed.
   *
   * On a chain that charges no fee the estimate is zero. Zero means that the
   * auth procedure estimates the fee, so the result then equals the input.
   *
   * Neither the request nor the summary is consumed or changed.
   *
   * @param request - The multisig request that was previewed.
   * @param summary - The summary from the preview of `request`.
   * @param options - The margin on the max fee that `summary` binds.
   * @throws {TypeError} If `options.feeMarginPercent` is not a positive
   *   integer.
   * @throws An error with `code` `"AUTH_ARGS_NOT_MULTISIG"` if the request has
   *   no multisig auth args. On Node.js the code prefixes the message
   *   (`"AUTH_ARGS_NOT_MULTISIG: ..."`) instead.
   * @throws If `summary` is not the summary of `request`: it has to bind the
   *   bound block, the approval expiration and the salt of the request's auth
   *   args.
   *
   * @example
   * ```js
   * const draft = (await client.feeAwareTransactionRequestBuilder(multisig))
   *   .withCustomScript(script)
   *   .build();
   * const estimated = await client.transactions.preview({
   *   operation: "custom",
   *   account: multisig,
   *   request: draft,
   * });
   *
   * // The fee cap is the estimate plus 50%.
   * const { request, summary } = await client.withEstimatedMaxFee(
   *   draft,
   *   estimated,
   *   { feeMarginPercent: 150 }
   * );
   * ```
   */
  withEstimatedMaxFee(
    request: TransactionRequest,
    summary: TransactionSummary,
    options: EstimatedMaxFeeOptions
  ): Promise<EstimatedMaxFeeResult>;

  /** Advances the mock chain by one block. Only available on mock clients. */
  proveBlock(): Promise<void>;
  /** Returns true if this client uses a mock chain. */
  usesMockChain(): boolean;
  /** Serializes the mock chain state for snapshot/restore in tests. */
  serializeMockChain(): Promise<Uint8Array>;
  /** Serializes the mock note transport node state. */
  serializeMockNoteTransportNode(): Promise<Uint8Array>;

  /** Terminates the client without waiting for the release; see `terminate()`. */
  [Symbol.dispose](): void;
  /**
   * Terminates the client, then resolves once its wasm client is freed and its
   * store connection released, so the store can be deleted or reopened once
   * this settles. On the Node.js binding it releases only the store's
   * ownership claim and resolves at once.
   * A store handle you obtain yourself, such as an AccountReader from
   * `accountReader`, keeps the connection open until you free it.
   */
  [Symbol.asyncDispose](): Promise<void>;
}

// ════════════════════════════════════════════════════════════════
// Standalone utilities (tree-shakeable)
// ════════════════════════════════════════════════════════════════

/** Creates a P2ID (Pay-to-ID) note. */
export declare function createP2IDNote(
  options: NoteOptions
): ReturnType<WasmModule["Note"]["createP2IDNote"]>;

/** Creates a P2IDE (Pay-to-ID with Expiration) note. */
export declare function createP2IDENote(
  options: P2IDEOptions
): ReturnType<WasmModule["Note"]["createP2IDENote"]>;

/** Options for {@link createFeeSponsorshipNote}. */
export interface FeeSponsorshipNoteOptions {
  /** Sponsor account paying the fee. */
  from: AccountRef;
  /**
   * Target account the bound feature note routes to. Must be a public account
   * because fee-sponsorship notes are network-routed.
   */
  to: AccountRef;
  /** Id of the feature note this sponsorship note binds to. */
  featureNoteId: NoteId;
  /** Single fungible fee asset carried by the sponsorship note. */
  asset: FungibleAsset;
  /**
   * Account allowed to reclaim the fee if `reclaimAfter` is set. Defaults to
   * the sponsor (`from`). Passing an `AccountId` instance to
   * {@link createFeeSponsorshipNote} clones it so the caller's handle is
   * preserved.
   */
  reclaimer?: AccountRef;
  /**
   * Optional block height at which `reclaimer` can reclaim the note. Omit or
   * leave `undefined` to disable reclaim; when set, must be a positive 32-bit
   * integer (`> 0`).
   */
  reclaimAfter?: number;
}

/**
 * Creates a fee-sponsorship note bound to a feature note id.
 *
 * Binds the note to `options.featureNoteId`, routes to the public target
 * `options.to`, and defaults `options.reclaimer` to the sponsor (`options.from`).
 * Unlike `Note.createFeeSponsorshipNote`, which consumes a passed `reclaimer`
 * `AccountId` in browser WASM, this standalone helper clones `AccountId`
 * inputs to preserve the caller's handle. Omit `options.reclaimAfter` to
 * disable reclaim, or pass a positive 32-bit integer (`> 0`).
 */
export declare function createFeeSponsorshipNote(
  options: FeeSponsorshipNoteOptions
): ReturnType<WasmModule["Note"]["createFeeSponsorshipNote"]>;

/**
 * Builds (without submitting) a Public custom-script note carrying a
 * `NetworkAccountTarget` attachment. Provide exactly one of `recipient` or
 * `script`. The transaction that emits the note must declare the target as a
 * foreign account (`withForeignAccounts`), which
 * {@link TransactionsResource.createNetworkNote} does for you.
 */
export declare function buildNetworkNote(opts: NetworkNoteOptions): Note;

/** Builds a swap tag for note matching. Returns a NoteTag (use `.asU32()` for the numeric value). */
export declare function buildSwapTag(
  options: BuildSwapTagOptions
): ReturnType<WasmModule["WebClient"]["buildSwapTag"]>;

/**
 * True when a `ConsumableNoteRecord` can be consumed right now, as of the
 * client's last sync.
 *
 * `getConsumableNotes` also returns notes that unlock at a later block. This is
 * one of the two rules {@link NotesResource.listAvailable} and
 * {@link TransactionsResource.consumeAll} apply, exported for code that reads
 * the low-level client directly; {@link isStandardPayment} is the other. With `accountIdHex`, only that account's
 * consumability entry counts; without one, any account's entry does.
 */
export declare function isConsumableNow(
  record: ConsumableNoteRecord,
  accountIdHex?: string
): boolean;

/**
 * True when the note runs the standard P2ID or P2IDE payment script.
 *
 * Consuming such a note only moves its assets into the consuming account, and
 * the screener reports it consumable only for the account it pays, or for its
 * sender once a P2IDE note can be reclaimed. A note running any other script
 * can also spend from the consumer: anyone holding the requested asset can
 * consume another trader's public PSWAP order, and doing so fills it from
 * their vault at the creator's price. `getConsumableNotes` and
 * {@link NotesResource.listConsumable} list such notes; this is the rule
 * {@link NotesResource.listAvailable} and
 * {@link TransactionsResource.consumeAll} apply to leave them out. A note whose
 * script cannot be read is not a payment.
 *
 * Needs the SDK's WASM to be loaded: with a lazy entry, await
 * `MidenClient.ready()` first.
 */
export declare function isStandardPayment(
  record: ConsumableNoteRecord | InputNoteRecord
): boolean;

/**
 * Computes the commitment Bread signs for a dApp's `signBytes` request.
 * Verify a returned signature with
 * `publicKey.verify(domainSeparatedSignCommitment(data, kind), signature)`.
 *
 * The wallet signs under a domain tag: the Poseidon2 hash of the string
 * `miden-wallet/sign-bytes/v1`, one field element per UTF-8 byte. Its four
 * elements are `0x38a8bcdddf30cacf`, `0x240d1b8455bc2c58`,
 * `0x18162f6af29602dd` and `0x5385955edcd341a4`.
 *
 * - `"word"`: `data` is a serialized `Word`; the signed commitment is that of
 *   `SigningInputs.newArbitrary([...tag, ...word.toFelts()])`.
 * - `"signingInputs"`: `data` is serialized `SigningInputs`. A Blind payload
 *   signs `[...tag, ...word.toFelts()]` and an Arbitrary payload signs
 *   `[...tag, ...payload]` (the tag alone when empty), both as Arbitrary
 *   inputs. A TransactionSummary is signed unchanged, so its own commitment
 *   is returned.
 *
 * Any other `kind` or variant throws. Wallets released before this change
 * signed the raw value instead.
 *
 * Needs the SDK's WASM to be loaded: with a lazy entry, await
 * `MidenClient.ready()` first.
 */
export declare function domainSeparatedSignCommitment(
  data: Uint8Array,
  kind: "word" | "signingInputs"
): Word;

/**
 * Exports the entire contents of an IndexedDB store as a JSON string.
 *
 * @deprecated Create the client with the right `storeName` and manage store instances, or export
 * only the state you need through the typed APIs (`accounts.export`, `notes.export`).
 */
export declare function exportStore(storeName: string): Promise<string>;

/**
 * Imports store contents from a JSON string, replacing all existing data.
 *
 * Rejects, leaving the store unchanged, a dump the store could not have kept: one with no client
 * version stamp, or stamped by a client older than 0.17.0 (its data belongs to networks that no
 * longer exist) or newer than this one (upgrade the SDK to import it).
 *
 * @deprecated Create the client with the right `storeName` and manage store instances, or restore
 * only the state you need through the typed APIs (`accounts.import`, `notes.import`).
 */
export declare function importStore(
  storeName: string,
  storeDump: string
): Promise<void>;

/** Returns the initialized WASM module. Throws if WASM is unavailable. */
export declare function getWasmOrThrow(): Promise<typeof WasmExports>;
