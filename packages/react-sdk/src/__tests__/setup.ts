import { vi, beforeEach, afterEach } from "vitest";
import { cleanup } from "@testing-library/react";

// Mock the entire @miden-sdk/miden-sdk module before any imports
vi.mock("@miden-sdk/miden-sdk", () => {
  const createMockAccountId = (id: string = "0x1234567890abcdef") => ({
    toString: vi.fn(() => id),
    toHex: vi.fn(() => id),
    isFaucet: vi.fn(() => id.startsWith("0x2")),
    isRegularAccount: vi.fn(() => !id.startsWith("0x2")),
    free: vi.fn(),
  });

  // Local copy of `assertIsRequest` from `__tests__/mocks/miden-sdk.ts`: this is
  // a hoisted `vi.mock` factory, so it cannot reach module-scope imports.
  const assertIsRequest = (request: unknown, method: string) => {
    if (request && typeof (request as { then?: unknown }).then === "function") {
      throw new Error(
        `${method}: expected instance of TransactionRequest, got a Promise — ` +
          `the request constructor's result was not awaited`
      );
    }
  };

  const mockClient = {
    getAccounts: vi.fn().mockResolvedValue([]),
    getAccount: vi.fn().mockResolvedValue(null),
    newWallet: vi.fn().mockResolvedValue({}),
    newFaucet: vi.fn().mockResolvedValue({}),
    newAccount: vi.fn().mockResolvedValue(undefined),
    syncState: vi.fn().mockResolvedValue({ blockNum: vi.fn(() => 100) }),
    getSyncHeight: vi.fn().mockResolvedValue(100),
    getInputNotes: vi.fn().mockResolvedValue([]),
    getConsumableNotes: vi.fn().mockResolvedValue([]),
    getTransactions: vi.fn().mockResolvedValue([
      {
        id: vi.fn(() => ({ toHex: vi.fn(() => "0xtx") })),
        transactionStatus: vi.fn(() => ({
          isPending: vi.fn(() => false),
          isCommitted: vi.fn(() => true),
          isDiscarded: vi.fn(() => false),
        })),
      },
    ]),
    // These are all `async fn` in Rust, so the mocks resolve rather than
    // return — a hook that drops an `await` must fail here.
    newMintTransactionRequest: vi.fn().mockResolvedValue({}),
    newSendTransactionRequest: vi.fn().mockResolvedValue({}),
    newB2AggTransactionRequest: vi.fn().mockResolvedValue({}),
    newConsumeTransactionRequest: vi.fn().mockResolvedValue({}),
    newSwapTransactionRequest: vi.fn().mockResolvedValue({}),
    feeAwareTransactionRequestBuilder: vi.fn().mockImplementation(async () => {
      const builder = {
        withOwnOutputNotes: vi.fn(() => builder),
        withForeignAccounts: vi.fn(() => builder),
        withInputNotes: vi.fn(() => builder),
        withCustomScript: vi.fn(() => builder),
        build: vi.fn(() => ({})),
      };
      return builder;
    }),
    // These reject a thenable for the same reason the shared mock does: a
    // request constructor whose `await` was dropped must fail here rather than
    // sail through as an opaque argument. See `assertIsRequest` in
    // `__tests__/mocks/miden-sdk.ts`.
    submitNewTransaction: vi.fn(
      async (_accountId: unknown, request: unknown) => {
        assertIsRequest(request, "submitNewTransaction");
        return { toHex: vi.fn(() => "0xtx") };
      }
    ),
    executeTransaction: vi.fn(async (_accountId: unknown, request: unknown) => {
      assertIsRequest(request, "executeTransaction");
      return {};
    }),
    proveTransaction: vi.fn().mockResolvedValue({}),
    submitProvenTransaction: vi.fn().mockResolvedValue(0),
    applyTransaction: vi.fn().mockResolvedValue({}),
    sendPrivateNote: vi.fn(async (note: unknown, _addr: unknown) => {
      // Any method call against a moved wasm-bindgen handle crashes with
      // "null pointer passed to rust"; mirror that here so move-after-use
      // bugs (e.g. building a NoteArray via Vec<Note> ctor then re-reading
      // the source notes) are caught in unit tests.
      if (
        note &&
        typeof note === "object" &&
        (note as { _live?: boolean })._live === false
      ) {
        throw new Error("null pointer passed to rust");
      }
      return undefined;
    }),
    exportStore: vi.fn().mockResolvedValue({ tables: {} }),
    forceImportStore: vi.fn().mockResolvedValue(undefined),
    exportNoteFile: vi
      .fn()
      .mockResolvedValue({ serialize: () => new Uint8Array([1, 2, 3]) }),
    importNoteFile: vi
      .fn()
      .mockResolvedValue({ toString: () => "0xnote_imported" }),
    importAccountFile: vi.fn().mockResolvedValue("Imported account"),
    importAccountById: vi.fn().mockResolvedValue(undefined),
    importPublicAccountFromSeed: vi.fn().mockResolvedValue({}),
    exportAccountFile: vi
      .fn()
      .mockResolvedValue({ serialize: () => new Uint8Array() }),
    signCb: null as
      | ((pubKey: Uint8Array, signingInputs: Uint8Array) => Promise<Uint8Array>)
      | null,
    terminate: vi.fn(),
    free: vi.fn(),
    endpoint: vi.fn(() => "https://rpc.devnet.miden.io"),
  };

  const WebClient = Object.assign(
    vi.fn().mockImplementation(() => mockClient),
    {
      createClient: vi.fn().mockResolvedValue(mockClient),
      createClientWithExternalKeystore: vi.fn().mockResolvedValue(mockClient),
    }
  );

  class Endpoint {
    constructor(_url?: string) {}
    static testnet() {
      return new Endpoint();
    }
  }

  class RpcClient {
    constructor(_endpoint: unknown) {}
    getAccountDetails = vi.fn().mockResolvedValue({ account: () => null });
  }

  return {
    // Mirrors the real `@miden-sdk/miden-sdk` export shape (see
    // `crates/web-client/js/index.js`) — the friendly string const, not the
    // internal numeric WASM enum.
    AuthScheme: {
      Falcon: "falcon",
      ECDSA: "ecdsa",
    },
    // The numeric enum lives on the wasm module, which the package hands out
    // through getWasmOrThrow.
    getWasmOrThrow: vi.fn(async () => ({
      AuthScheme: { AuthEcdsaK256Keccak: 1, AuthRpoFalcon512: 2 },
    })),
    // The real rule, so hooks are tested filtering rather than plumbing.
    isConsumableNow: (
      record: {
        noteConsumability: () => Array<{
          accountId: () => { toString: () => string };
          consumptionStatus: () => { isConsumableNow: () => boolean };
        }>;
      },
      accountIdHex?: string
    ) =>
      record
        .noteConsumability()
        .some(
          (nc) =>
            (accountIdHex == null ||
              nc.accountId().toString() === accountIdHex) &&
            nc.consumptionStatus().isConsumableNow()
        ),
    // The real rule over the roots `MOCK_P2ID_SCRIPT_ROOT` and
    // `MOCK_P2IDE_SCRIPT_ROOT` in `mocks/miden-sdk.ts`, which this hoisted
    // factory cannot import.
    isStandardPayment: (record: { inputNoteRecord?: () => unknown }) => {
      try {
        const input = (
          typeof record.inputNoteRecord === "function"
            ? record.inputNoteRecord()
            : record
        ) as {
          details: () => {
            recipient: () => {
              script: () => { root: () => { toHex: () => string } };
            };
          };
        };
        const root = input.details().recipient().script().root().toHex();
        return root === "0xp2idscript" || root === "0xp2idescript";
      } catch {
        return false;
      }
    },
    WebClient,
    WasmWebClient: WebClient,
    AccountId: {
      fromHex: vi.fn((hex: string) => createMockAccountId(hex)),
      fromBech32: vi.fn((bech32: string) => createMockAccountId(bech32)),
    },
    // `_live` lets mocks reject an already-freed `Address` handle, matching
    // `sendPrivateNote` and `sendPrivateOutputNote`.
    Address: {
      fromBech32: vi.fn((bech32: string) => ({
        _live: true,
        accountId: vi.fn(() => createMockAccountId(bech32)),
        toString: vi.fn(() => bech32),
      })),
      fromAccountId: vi.fn(
        (accountId: ReturnType<typeof createMockAccountId>) => ({
          _live: true,
          accountId: vi.fn(() => accountId),
          toString: vi.fn(() => accountId.toString()),
        })
      ),
    },
    EthAddress: {
      fromHex: vi.fn((hex: string) => ({
        toHex: vi.fn(() => hex),
        toString: vi.fn(() => hex),
        free: vi.fn(),
      })),
    },
    Endpoint,
    RpcClient,
    BasicFungibleFaucetComponent: {
      fromAccount: vi.fn(() => ({
        symbol: vi.fn(() => ({ toString: () => "TKN" })),
        decimals: vi.fn(() => 0),
      })),
    },
    NoteId: {
      // Mirror the wasm-bindgen ownership model: a NoteId handle becomes
      // unusable once the underlying Rust value is moved out of it (e.g.
      // by the NoteFilter constructor's `Vec<NoteId>` ABI). Reads after
      // that point throw, matching the real WASM behavior.
      fromHex: vi.fn((hex: string) => {
        const handle = {
          _hex: hex,
          _live: true,
          toString() {
            if (!this._live) throw new Error("invalid NoteId handle");
            return this._hex;
          },
        };
        return handle;
      }),
    },
    AccountStorageMode: {
      private: vi.fn(() => ({ type: "private" })),
      public: vi.fn(() => ({ type: "public" })),
    },
    NoteType: {
      Private: 2,
      Public: 1,
      Encrypted: 3,
    },
    Note: {
      createP2IDNote: vi.fn(
        (
          sender: ReturnType<typeof createMockAccountId>,
          receiver: ReturnType<typeof createMockAccountId>,
          assets: unknown,
          noteType: number,
          attachment: unknown
        ) => ({
          _live: true,
          id() {
            if (!this._live) throw new Error("invalid Note handle");
            return { toString: () => "0xnote" };
          },
          sender,
          receiver,
          assets,
          noteType,
          attachment,
        })
      ),
      withAttachments: vi.fn(
        (
          assets: unknown,
          metadata: unknown,
          recipient: unknown,
          attachments: unknown
        ) => ({
          _live: true,
          id() {
            if (!this._live) throw new Error("invalid Note handle");
            return { toString: () => "0xnote" };
          },
          assets,
          metadata,
          recipient,
          attachments,
        })
      ),
      createClaimNote: vi.fn(
        (
          proof: unknown,
          leaf: unknown,
          scale: number,
          bridge: unknown,
          sender: unknown
        ) => ({
          id: () => ({ toString: () => "0xclaimnote" }),
          proof,
          leaf,
          scale,
          bridge,
          sender,
        })
      ),
    },
    // Mock Felt — real WASM `Felt` wraps a field element built from a bigint;
    // `asInt()` returns it back so tests can assert on the value round-trip.
    Felt: class Felt {
      value: bigint;
      constructor(value: bigint) {
        this.value = value;
      }
      asInt() {
        return this.value;
      }
      free() {}
    },
    // Mock FeltArray — thin wrapper mirroring the real wasm-bindgen
    // `Vec<Felt>` ABI (constructed from an array of `Felt` instances).
    FeltArray: vi.fn().mockImplementation((elements: unknown[] = []) => ({
      elements,
      length: () => elements.length,
      get: (i: number) => elements[i],
      free: vi.fn(),
    })),
    NetworkAccountTarget: vi
      .fn()
      .mockImplementation(
        (
          targetId: ReturnType<typeof createMockAccountId>,
          executionHint?: unknown
        ) => ({
          targetId: vi.fn(() => targetId),
          executionHint: vi.fn(() => executionHint),
          toAttachment: vi.fn(() => ({ type: "network-account-target" })),
          free: vi.fn(),
        })
      ),
    NoteMetadata: vi
      .fn()
      .mockImplementation(
        (
          sender: ReturnType<typeof createMockAccountId>,
          noteType: number,
          noteTag: unknown
        ) => ({
          sender,
          noteType,
          noteTag,
          free: vi.fn(),
        })
      ),
    NoteStorage: vi.fn().mockImplementation((feltArray: unknown) => ({
      items: () => feltArray,
      free: vi.fn(),
    })),
    NoteRecipient: {
      fromScript: vi.fn((script: unknown, storage: unknown) => ({
        script,
        storage,
        free: vi.fn(),
      })),
    },
    NoteTag: {
      withAccountTarget: vi.fn((accountId: unknown) => ({
        accountId,
        asU32: vi.fn(() => 0),
      })),
    },
    NoteAssets: class NoteAssets {
      assets: unknown[];
      constructor(assets: unknown[]) {
        this.assets = assets;
      }
    },
    FungibleAsset: class FungibleAsset {
      faucetId: ReturnType<typeof createMockAccountId>;
      amount: bigint;
      constructor(
        faucetId: ReturnType<typeof createMockAccountId>,
        amount: bigint
      ) {
        this.faucetId = faucetId;
        this.amount = amount;
      }
    },
    NoteAttachmentScheme: {
      none: vi.fn(() => ({ type: "none" })),
    },
    Word: (() => {
      class Word {
        values: bigint[];
        free = vi.fn();
        constructor(values: ArrayLike<bigint>) {
          const scanned = Array.from(values, (item) => BigInt(item));
          for (const value of scanned) {
            if (value < 0n || value >= 2n ** 64n) {
              throw new Error(
                "BigInt value is outside the u64 range (0..2^64)"
              );
            }
          }
          this.values = scanned;
        }
        toU64s() {
          return Array.from(this.values);
        }
        toHex() {
          return (
            "0x" +
            this.values.map((v) => v.toString(16).padStart(16, "0")).join("")
          );
        }
        toFelts() {
          return [];
        }
        serialize() {
          return new Uint8Array();
        }
      }
      return Object.assign(Word, {
        deserialize: vi.fn(() => new Word([0n, 0n, 0n, 0n])),
        fromHex: vi.fn((hex: string) => {
          if (!/^0x[0-9a-fA-F]{1,64}$/.test(hex)) {
            throw new Error("Invalid hex string for Word");
          }
          const padded = hex.slice(2).padStart(64, "0");
          const limbs = Array.from({ length: 4 }, (_, i) =>
            BigInt("0x" + padded.slice(i * 16, (i + 1) * 16))
          );
          return new Word(limbs);
        }),
      });
    })(),
    NoteAttachment: (() => {
      // Faithful enough to round-trip what `createNoteAttachment` packs in:
      // it stores the Word(s) it was built from and yields them back via
      // `toWords()`, so `readNoteAttachment`'s decode path is exercised against
      // the real Word mock (which implements `toU64s()`).
      class NoteAttachment {
        words: unknown[];
        constructor(words: unknown[] = []) {
          this.words = words;
        }
        toWords() {
          return this.words;
        }
        numWords() {
          return this.words.length;
        }
      }
      return Object.assign(NoteAttachment, {
        fromWord: vi.fn(
          (_scheme: unknown, word: unknown) => new NoteAttachment([word])
        ),
        fromWords: vi.fn(
          (_scheme: unknown, words: unknown[]) => new NoteAttachment(words)
        ),
      });
    })(),
    NoteArray: class NoteArray {
      _live = true;
      notes: unknown[];
      private static assertLive(item: unknown) {
        if (item && typeof item === "object") {
          const target = item as { _live?: boolean; __wbg_ptr?: number };
          if (
            target._live === false ||
            ("__wbg_ptr" in target && target.__wbg_ptr === 0)
          ) {
            throw new Error("null pointer passed to rust");
          }
        }
      }
      private static cloneItem(item: unknown) {
        if (!item || typeof item !== "object") return item;
        const descriptors = Object.getOwnPropertyDescriptors(item);
        if ("_live" in item) {
          descriptors._live = {
            value: true,
            writable: true,
            enumerable: true,
            configurable: true,
          };
        }
        if (
          Object.prototype.hasOwnProperty.call(descriptors, "free") &&
          "value" in descriptors.free &&
          typeof descriptors.free.value === "function"
        ) {
          descriptors.free = {
            ...descriptors.free,
            /* eslint-disable camelcase */
            value: function (this: { _live?: boolean; __wbg_ptr?: number }) {
              if ("_live" in this) this._live = false;
              if ("__wbg_ptr" in this) this.__wbg_ptr = 0;
            },
            /* eslint-enable camelcase */
          };
        }
        return Object.create(Object.getPrototypeOf(item), descriptors);
      }
      constructor(notes?: unknown[]) {
        // Mirror the wasm-bindgen Vec<Note> ABI: the constructor MOVES each
        // element out of its JS handle, leaving it unusable. push(&note)
        // borrows and keeps the handle valid.
        const items = notes ? [...notes] : [];
        const seen = new Set<object>();
        for (const n of items) {
          NoteArray.assertLive(n);
          if (n && typeof n === "object") {
            if (seen.has(n)) {
              throw new Error("null pointer passed to rust");
            }
            seen.add(n);
          }
        }
        this.notes = items.map(NoteArray.cloneItem);
        for (const n of items) {
          if (n && typeof n === "object") {
            (n as { _live?: boolean })._live = false;
          }
        }
      }
      push(note: unknown) {
        NoteArray.assertLive(this);
        NoteArray.assertLive(note);
        this.notes.push(NoteArray.cloneItem(note));
      }
      // Returns a clone with a handle of its own, as the binding does.
      get(index: number) {
        NoteArray.assertLive(this);
        if (
          !Number.isInteger(index) ||
          index < 0 ||
          index >= this.notes.length
        ) {
          throw new RangeError(
            `out of bounds access -- tried to access at index: ${index} with length ${this.notes.length}`
          );
        }
        return NoteArray.cloneItem(this.notes[index]);
      }
      free() {
        this._live = false;
      }
    },
    NoteAndArgs: class NoteAndArgs {
      note: unknown;
      args: unknown;
      constructor(note: unknown, args: unknown) {
        this.note = note;
        this.args = args;
      }
    },
    NoteAndArgsArray: class NoteAndArgsArray {
      notes: unknown[];
      constructor(notes: unknown[]) {
        this.notes = notes;
      }
    },
    TransactionRequestBuilder: class TransactionRequestBuilder {
      withOwnOutputNotes = vi.fn(() => this);
      withForeignAccounts = vi.fn(() => this);
      withInputNotes = vi.fn(() => this);
      build = vi.fn(() => ({}));
    },
    NoteFile: {
      deserialize: vi.fn(() => ({ noteId: "0xnote_deserialized" })),
    },
    NoteExportFormat: {
      Full: "Full",
      Partial: "Partial",
    },
    TransactionProver: {
      newLocalProver: vi.fn(() => ({ type: "local" })),
      newRemoteProver: vi.fn((url: string, timeout: unknown) => ({
        type: "remote",
        url,
        timeout,
      })),
    },
    AdviceInputs: class AdviceInputs {},
    ForeignAccount: Object.assign(class ForeignAccount {}, {
      public: vi.fn(
        (_id: unknown, _storage: unknown) => new (class ForeignAccount {})()
      ),
    }),
    ForeignAccountArray: class ForeignAccountArray {
      // Records pushes: a test asserting a target was declared needs to read
      // back what went in, not just that the array was constructed.
      pushed: unknown[] = [];
      constructor(accounts?: unknown[]) {
        if (Array.isArray(accounts)) this.pushed = [...accounts];
      }
      push(account: unknown) {
        this.pushed.push(account);
      }
    },
    AccountStorageRequirements: class AccountStorageRequirements {},
    NoteFilter: vi.fn().mockImplementation((_type: unknown, ids?: unknown) => {
      if (Array.isArray(ids)) {
        for (const id of ids) {
          if (id && typeof id === "object") {
            (id as { _live?: boolean })._live = false;
          }
        }
      }
      return { free: vi.fn() };
    }),
    NoteFilterTypes: {
      All: 0,
      Consumed: 1,
      Committed: 2,
      Expected: 3,
      Processing: 4,
      List: 5,
      Unique: 6,
      Nullifiers: 7,
      Unverified: 8,
    },
    TransactionId: {
      fromHex: vi.fn((hex: string) => {
        const handle = {
          _live: true,
          toString: vi.fn(() => hex),
          toHex: vi.fn(() => {
            if (!handle._live) throw new Error("null pointer passed to rust");
            return hex;
          }),
          free: vi.fn(),
        };
        return handle;
      }),
    },
    TransactionFilter: {
      all: vi.fn(() => ({})),
      uncommitted: vi.fn(() => ({})),
      // `ids` takes `Vec<TransactionId>`, which moves every handle out of its JS
      // wrapper: a handle passed once is dead, and passing it again fails.
      ids: vi.fn((ids: unknown[]) => {
        const handles = ids.filter(
          (id): id is { _live?: boolean } => !!id && typeof id === "object"
        );
        if (handles.some((id) => id._live === false)) {
          throw new Error("null pointer passed to rust");
        }
        for (const id of handles) id._live = false;
        return { ids };
      }),
    },
    AccountFile: class AccountFile {
      account() {
        return {};
      }
      accountId() {
        return createMockAccountId("0ximported");
      }
      authSecretKeyCount() {
        return 1;
      }
      serialize() {
        return new Uint8Array();
      }
      static deserialize() {
        return new AccountFile();
      }
    },
    AccountType: {
      RegularAccountImmutableCode: 0,
      RegularAccountUpdatableCode: 1,
      FungibleFaucet: 2,
      NonFungibleFaucet: 3,
    },
    AccountBuilder: class AccountBuilder {
      _seed: Uint8Array;
      constructor(seed: Uint8Array) {
        this._seed = seed;
      }
      withAuthComponent() {
        return this;
      }
      accountType() {
        return this;
      }
      storageMode() {
        return this;
      }
      withBasicWalletComponent() {
        return this;
      }
      withComponent() {
        return this;
      }
      build() {
        const mockAccount = {
          id: vi.fn(() => createMockAccountId("0xsigner_account")),
        };
        return { account: mockAccount };
      }
    },
    AccountComponent: {
      createAuthComponentFromCommitment: vi.fn(() => ({})),
    },
  };
});

// Cleanup after each test
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

// Reset modules before each test
beforeEach(() => {
  vi.resetModules();
});

// Mock ResizeObserver for jsdom
(globalThis as typeof globalThis & { ResizeObserver: unknown }).ResizeObserver =
  vi.fn().mockImplementation(() => ({
    observe: vi.fn(),
    unobserve: vi.fn(),
    disconnect: vi.fn(),
  }));
