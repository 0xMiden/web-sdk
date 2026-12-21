/**
 * Shared utility functions for the MidenClient resource classes.
 * Each function accepts a `wasm` parameter (the WASM module) for constructing typed objects.
 */

/**
 * Frees a wasm handle unless it has already been consumed (`__wbg_ptr === 0`)
 * or has no `free` method (as on Node.js napi objects or mocks).
 *
 * @param {unknown} handle - The handle to release.
 */
export function freeLive(handle) {
  if (typeof handle?.free !== "function") return;
  if ("__wbg_ptr" in handle && handle.__wbg_ptr === 0) return;
  try {
    handle.free();
  } catch {
    // Cleanup must never mask the call's own outcome.
  }
}

/**
 * Resolves an AccountRef (string | Account | AccountId) to an AccountId.
 *
 * - Strings starting with `0x`/`0X` are parsed as hex via `AccountId.fromHex()`.
 * - Other strings are parsed as bech32 via `AccountId.fromBech32()`.
 * - Objects with an `.id()` method (Account) are resolved by calling `.id()`.
 * - Otherwise, the value is assumed to be an AccountId pass-through.
 *
 * @param {string | Account | AccountId} ref - The account reference to resolve.
 * @param {object} wasm - The WASM module.
 * @returns {AccountId} The resolved AccountId.
 */
export function resolveAccountRef(ref, wasm) {
  if (ref == null) {
    throw new Error("Account reference cannot be null or undefined");
  }
  if (typeof ref === "string") {
    if (ref.startsWith("0x") || ref.startsWith("0X")) {
      return wasm.AccountId.fromHex(ref);
    }
    return wasm.AccountId.fromBech32(ref);
  }
  if (ref && typeof ref.id === "function") {
    return ref.id();
  }
  return ref;
}

/**
 * Resolves an AccountRef to an AccountId the SDK owns, so it can be handed to a
 * WASM method that takes `AccountId` by value (and frees it).
 *
 * Strings and Account/AccountHeader references already resolve to a fresh
 * handle, which is returned as is. An AccountId the caller passed in is copied
 * so the caller's handle is not freed.
 *
 * @param {string | Account | AccountId} ref - The account reference to resolve.
 * @param {object} wasm - The WASM module.
 * @returns {AccountId} An AccountId safe to move into WASM.
 */
export function resolveOwnedAccountId(ref, wasm) {
  const id = resolveAccountRef(ref, wasm);
  if (typeof ref === "string" || (ref && typeof ref.id === "function")) {
    return id;
  }
  return wasm.AccountId.fromHex(id.toString());
}

/**
 * Resolves an AccountRef to a WASM Address object.
 *
 * - Strings starting with bech32 prefixes (`m`) are parsed via `Address.fromBech32()`.
 * - Strings starting with `0x`/`0X` are parsed as hex AccountId, then wrapped in Address.
 * - Account objects are resolved via `.id()` then wrapped in Address.
 * - AccountId objects are wrapped in Address directly.
 *
 * @param {string | Account | AccountId} ref - The account reference to resolve.
 * @param {object} wasm - The WASM module.
 * @returns {Address} The resolved Address.
 */
export function resolveAddress(ref, wasm) {
  if (ref == null) {
    throw new Error("Address reference cannot be null or undefined");
  }
  if (typeof ref === "string") {
    if (ref.startsWith("0x") || ref.startsWith("0X")) {
      const accountId = wasm.AccountId.fromHex(ref);
      return wasm.Address.fromAccountId(accountId, undefined);
    }
    return wasm.Address.fromBech32(ref);
  }
  if (ref && typeof ref.id === "function") {
    const accountId = ref.id();
    return wasm.Address.fromAccountId(accountId, undefined);
  }
  return wasm.Address.fromAccountId(ref, undefined);
}

/**
 * True when `record` can be consumed right now, as of the client's last sync.
 *
 * Reads each entry's status rather than inferring it: a missing
 * `consumableAfterBlock()` alone would also match a note that is never
 * consumable. With `accountIdHex`, only that account's entry counts, so a note
 * locked for it is excluded even when another tracked account could spend it;
 * without one (a listing that spans accounts), any account's entry counts.
 *
 * @param {ConsumableNoteRecord} record - A record from `getConsumableNotes`.
 * @param {string} [accountIdHex] - The account the record was screened for.
 * @returns {boolean} True when a counted entry reports a consumable-now status.
 */
export function isConsumableNow(record, accountIdHex) {
  return record
    .noteConsumability()
    .some(
      (nc) =>
        (accountIdHex == null || nc.accountId().toString() === accountIdHex) &&
        nc.consumptionStatus().isConsumableNow()
    );
}

const standardPaymentRoots = new WeakMap();

/**
 * True when `record`'s note runs the standard P2ID or P2IDE script.
 *
 * Consuming such a note only moves its assets into the consuming account, and
 * the screener reports it consumable only for the account it pays, or for its
 * sender once a P2IDE note can be reclaimed. Any other script can also spend
 * from the consumer: anyone holding the requested asset can consume another
 * trader's public PSWAP order, and doing so fills it from their vault at the
 * creator's price. A record whose script cannot be read is not a payment.
 *
 * @param {ConsumableNoteRecord | InputNoteRecord} record - The note to check.
 * @param {object} wasm - The WASM module.
 * @returns {boolean} True for a P2ID or P2IDE note.
 */
export function isStandardPaymentNote(record, wasm) {
  let roots = standardPaymentRoots.get(wasm);
  if (!roots) {
    roots = new Set([
      wasm.NoteScript.p2id().root().toHex(),
      wasm.NoteScript.p2ide().root().toHex(),
    ]);
    standardPaymentRoots.set(wasm, roots);
  }
  try {
    const input =
      typeof record.inputNoteRecord === "function"
        ? record.inputNoteRecord()
        : record;
    return roots.has(input.details().recipient().script().root().toHex());
  } catch {
    return false;
  }
}

/**
 * Resolves a NoteVisibility string to a WASM NoteType value.
 *
 * @param {string | undefined} type - "public" or "private". Defaults to "public".
 * @param {object} wasm - The WASM module.
 * @returns {number} The NoteType enum value.
 */
export function resolveNoteType(type, wasm) {
  if (type === "private") {
    return wasm.NoteType.Private;
  }
  if (type === "public" || type == null) {
    return wasm.NoteType.Public;
  }
  throw new Error(
    `Unknown note type: "${type}". Expected "public" or "private".`
  );
}

/**
 * Resolves a storage mode string to a WASM AccountStorageMode instance.
 *
 * @param {string | undefined} mode - "private" or "public". Defaults to "private".
 * @param {object} wasm - The WASM module.
 * @returns {AccountStorageMode} The storage mode instance.
 */
export function resolveStorageMode(mode, wasm) {
  switch (mode) {
    case "public":
      return wasm.AccountStorageMode.public();
    case "private":
    case undefined:
    case null:
      return wasm.AccountStorageMode.private();
    default:
      throw new Error(
        `Unknown storage mode: "${mode}". Expected "private" or "public".`
      );
  }
}

/**
 * Resolves an auth scheme string to a WASM AuthScheme enum value.
 *
 * A number passes through unchanged only when it is one of
 * `wasm.AuthScheme`'s values, so callers that receive a pre-resolved value
 * (e.g. `AccountsResource.create`, which resolves before forwarding to the
 * low-level `newWallet`/`newFaucet`) don't get double-processed, while any
 * other number is rejected here rather than at the WASM boundary. Members are
 * read by name because the napi-rs enum on the Node entry defines them
 * non-enumerable, so `Object.values` sees none of them there.
 *
 * @param {string | number | undefined} scheme - "falcon" or "ecdsa" (or an
 *   already-resolved numeric enum value). Defaults to "falcon".
 * @param {object} wasm - The WASM module.
 * @returns {number} The AuthScheme enum value.
 */
export function resolveAuthScheme(scheme, wasm) {
  if (
    typeof scheme === "number" &&
    Object.getOwnPropertyNames(wasm.AuthScheme).some(
      (name) => wasm.AuthScheme[name] === scheme
    )
  ) {
    return scheme;
  }
  if (scheme === "ecdsa") {
    return wasm.AuthScheme.AuthEcdsaK256Keccak;
  }
  if (scheme === "falcon" || scheme == null) {
    return wasm.AuthScheme.AuthRpoFalcon512;
  }
  throw new Error(
    `Unknown auth scheme: "${scheme}". Expected "falcon" or "ecdsa".`
  );
}

/**
 * Resolves the auth scheme of a wasm binding that requires one, such as the
 * `AuthGuardedMultisigConfig` constructor.
 *
 * Unlike {@link resolveAuthScheme}, a missing scheme is an error, not Falcon.
 * In the browser the package's `AuthScheme.AuthEcdsaK256Keccak` reads as
 * `undefined` (the export is the friendly string const), so defaulting would
 * turn a caller's ECDSA request into a Falcon key.
 *
 * @param {string | number} scheme - "falcon", "ecdsa" or a numeric enum value.
 * @param {object} wasm - An object whose `AuthScheme` is the native enum.
 * @param {string} binding - The binding's name, for the error message.
 * @returns {number} The AuthScheme enum value.
 */
export function resolveRequiredAuthScheme(scheme, wasm, binding) {
  if (scheme == null) {
    throw new TypeError(
      `${binding} requires an auth scheme: AuthScheme.ECDSA ("ecdsa") or AuthScheme.Falcon ("falcon").`
    );
  }
  return resolveAuthScheme(scheme, wasm);
}

/**
 * Wraps a wasm `AuthGuardedMultisigConfig` class so its constructor accepts
 * the friendly `AuthScheme` strings as well as the numeric enum.
 *
 * Instances are built by the wasm class itself, so they pass the wasm
 * bindings' class checks, and `instanceof` against the wrapper defers to it.
 * The wasm class and enum are read through getters at construction time, not
 * when the wrapper is created.
 *
 * @param {() => Function} getClass - Returns the wasm class.
 * @param {() => object} getWasm - Returns an object whose `AuthScheme` is the
 *   native enum.
 * @returns {Function} The wrapper constructor.
 */
export function wrapAuthGuardedMultisigConfig(getClass, getWasm) {
  function AuthGuardedMultisigConfig(
    approvers,
    defaultThreshold,
    guardian,
    authScheme
  ) {
    if (!new.target) {
      throw new TypeError(
        "Class constructor AuthGuardedMultisigConfig cannot be invoked without 'new'"
      );
    }
    const scheme = resolveRequiredAuthScheme(
      authScheme,
      getWasm(),
      "AuthGuardedMultisigConfig"
    );
    const Cls = getClass();
    return new Cls(approvers, defaultThreshold, guardian, scheme);
  }
  Object.defineProperty(AuthGuardedMultisigConfig, Symbol.hasInstance, {
    value: (value) => value instanceof getClass(),
  });
  return AuthGuardedMultisigConfig;
}

const AUTH_FROM_COMMITMENT = "createAuthComponentFromCommitment";

/**
 * Makes `cls.createAuthComponentFromCommitment` accept the friendly
 * `AuthScheme` strings as well as the numeric enum, in place. Does nothing if
 * the static is missing, already wrapped, or cannot be redefined.
 *
 * @param {Function | undefined} cls - The `AccountComponent` class.
 * @param {object} wasm - An object whose `AuthScheme` is the native enum.
 */
export function installAuthSchemeResolution(cls, wasm) {
  const descriptor =
    cls && Object.getOwnPropertyDescriptor(cls, AUTH_FROM_COMMITMENT);
  if (
    typeof descriptor?.value !== "function" ||
    !(descriptor.writable || descriptor.configurable) ||
    descriptor.value.__resolvesAuthScheme
  ) {
    return;
  }
  const original = descriptor.value;
  const resolving = function (commitment, authScheme) {
    return original.call(
      this,
      commitment,
      resolveRequiredAuthScheme(
        authScheme,
        wasm,
        `AccountComponent.${AUTH_FROM_COMMITMENT}`
      )
    );
  };
  resolving.__resolvesAuthScheme = true;
  Object.defineProperty(cls, AUTH_FROM_COMMITMENT, {
    value: resolving,
    writable: true,
    configurable: true,
  });
}

/**
 * Resolves a NoteInput (string | NoteId | InputNoteRecord | Note) to a hex string.
 *
 * - Strings are passed through unchanged.
 * - NoteId WASM objects are converted via `.toString()`.
 * - InputNoteRecord and Note objects (with an `.id()` method) are resolved via `.id().toString()`.
 *
 * @param {string | object} input - The note reference to resolve.
 * @returns {string} The hex note ID string.
 */
export function resolveNoteIdHex(input) {
  if (input == null) {
    throw new Error("Note ID cannot be null or undefined");
  }
  if (typeof input === "string") {
    return input;
  }
  // NoteId WASM object — has toString() but not id() (unlike InputNoteRecord/Note).
  // Check for constructor.fromHex to distinguish from plain objects (which also inherit toString).
  if (
    typeof input.toString === "function" &&
    typeof input.id !== "function" &&
    input.constructor?.fromHex !== undefined
  ) {
    return input.toString();
  }
  // InputNoteRecord, Note, or other object with id() returning NoteId
  if (typeof input.id === "function") {
    return input.id().toString();
  }
  throw new TypeError(
    `Cannot resolve note ID: expected string, NoteId, InputNoteRecord, or Note, got ${typeof input}`
  );
}

/**
 * Resolves a TransactionId reference (string | TransactionId) to a hex string.
 *
 * - Strings are passed through unchanged.
 * - TransactionId WASM objects are converted via `.toHex()`.
 *
 * @param {string | object} input - The transaction ID reference to resolve.
 * @returns {string} The hex transaction ID string.
 */
export function resolveTransactionIdHex(input) {
  if (input == null) {
    throw new Error("Transaction ID cannot be null or undefined");
  }
  if (typeof input === "string") {
    return input;
  }
  // TransactionId WASM object — toHex() returns hex
  if (typeof input.toHex === "function") {
    return input.toHex();
  }
  throw new TypeError(
    `Cannot resolve transaction ID: expected string or TransactionId, got ${typeof input}`
  );
}

/**
 * Hashes a seed value. Strings are hashed via SHA-256 to produce a 32-byte Uint8Array.
 * Uint8Array values are passed through unchanged.
 *
 * @param {string | Uint8Array} seed - The seed to hash.
 * @returns {Promise<Uint8Array>} The hashed seed.
 */
export async function hashSeed(seed) {
  if (seed instanceof Uint8Array) {
    return seed;
  }
  if (typeof seed === "string") {
    const encoded = new TextEncoder().encode(seed);
    const hash = await crypto.subtle.digest("SHA-256", encoded);
    return new Uint8Array(hash);
  }
  throw new TypeError(
    `Invalid seed type: expected string or Uint8Array, got ${typeof seed}`
  );
}

/**
 * Check that `items` is an array of `BatchItem`s before a batch is routed.
 *
 * Shared by `WebClient` and `MockWebClient`, and applied before the worker
 * branch, so a given input fails the same way whether or not a worker exists.
 * In-thread, wasm-bindgen would reject a wrong element itself, but with a
 * generic "array contains a value of the wrong type" naming no index; on the
 * worker path the element would fail later, while being serialized.
 *
 * @param {unknown} items
 * @param {Function} BatchItem - The `BatchItem` class of this thread's WASM
 *   module, the same `instanceof` check wasm-bindgen applies.
 */
export function assertBatchItems(items, BatchItem) {
  if (!Array.isArray(items)) {
    throw new TypeError("expected an array of BatchItem");
  }

  // Indexed rather than `.every`, which skips holes: a sparse array would
  // otherwise pass and reach WASM with `undefined` entries.
  for (let index = 0; index < items.length; index++) {
    if (!(items[index] instanceof BatchItem)) {
      throw new TypeError(`batch item at index ${index} is not a BatchItem`);
    }
  }
}

/**
 * Bounds for the note transport send-retry options. A retry waits
 * `noteTransportRetryIntervalMs * 2^n` before attempt `n + 1`, so a send can
 * spend `interval * (2^maxRetries - 1)` ms in backoff. Each value has its own
 * cap, and the two together may not exceed a 120000 ms total: a send's retries
 * run inside the client's serialized call, so every other call on the client
 * waits for them. That also keeps each single delay far below the `2^31 - 1` ms
 * at which the browser timer throws inside WASM. The defaults are the transport's
 * own, used for an omitted value.
 */
const NOTE_TRANSPORT_MAX_RETRIES_CAP = 10;
const NOTE_TRANSPORT_RETRY_INTERVAL_MS_CAP = 60_000;
const NOTE_TRANSPORT_TOTAL_BACKOFF_MS_CAP = 120_000;
const NOTE_TRANSPORT_DEFAULT_MAX_RETRIES = 3;
const NOTE_TRANSPORT_DEFAULT_RETRY_INTERVAL_MS = 250;

/**
 * Whether `limit` is a usable bound for a list query: a positive integer that
 * survives wasm-bindgen's `>>> 0` conversion to `u32` unchanged.
 *
 * @param {unknown} limit
 * @returns {boolean}
 */
export function isQueryLimit(limit) {
  return Number.isInteger(limit) && limit >= 1 && limit <= 0xffffffff;
}

/**
 * Sleeps one polling interval, cut short at a finite `timeout` measured from
 * `start`, so a polling loop gives up at its deadline rather than up to one
 * interval after it. `timeout: 0` (poll indefinitely) sleeps the full interval.
 *
 * @param {number} start - `Date.now()` when polling began.
 * @param {number} timeout - The polling timeout in ms, or 0 for none.
 * @param {number} interval - The polling interval in ms.
 * @param {(cancel: (error: Error) => void) => () => void} [arm] - Notes polling
 * registers cancellation with the client. Without it the timer runs to expiry.
 * @returns {Promise<void>}
 */
export function waitBeforeNextPoll(start, timeout, interval, arm) {
  const sleepMs =
    timeout > 0
      ? Math.max(0, Math.min(interval, timeout - (Date.now() - start)))
      : interval;
  if (!arm) return new Promise((resolve) => setTimeout(resolve, sleepMs));

  return new Promise((resolve, reject) => {
    let settled = false;
    let unregister = () => {};
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      unregister();
      resolve();
    }, sleepMs);
    unregister = arm((error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unregister();
      reject(error);
    });
  });
}

/**
 * Validates the note transport send-retry options before any worker or WASM
 * call sees them. Validation lives here because wasm-bindgen converts a JS
 * number to `u32` with `>>> 0` (so `-1` silently becomes `4294967295`), while
 * the napi binding throws; checking first makes both builds agree.
 *
 * `undefined` means "use the default" (3 retries, 250 ms) and is accepted.
 *
 * @param {unknown} noteTransportMaxRetries - Integer from 0 to 10, or undefined.
 * @param {unknown} noteTransportRetryIntervalMs - Integer from 0 to 60000, or undefined.
 * @throws {TypeError} Naming the option that is out of range, or the total
 *   backoff `interval * (2^maxRetries - 1)` when it exceeds 120000 ms.
 */
export function validateNoteTransportRetryOptions(
  noteTransportMaxRetries,
  noteTransportRetryIntervalMs
) {
  checkRetryOption(
    "noteTransportMaxRetries",
    noteTransportMaxRetries,
    NOTE_TRANSPORT_MAX_RETRIES_CAP
  );
  checkRetryOption(
    "noteTransportRetryIntervalMs",
    noteTransportRetryIntervalMs,
    NOTE_TRANSPORT_RETRY_INTERVAL_MS_CAP
  );
  const maxRetries =
    noteTransportMaxRetries ?? NOTE_TRANSPORT_DEFAULT_MAX_RETRIES;
  const intervalMs =
    noteTransportRetryIntervalMs ?? NOTE_TRANSPORT_DEFAULT_RETRY_INTERVAL_MS;
  const totalMs = intervalMs * (2 ** maxRetries - 1);
  if (totalMs > NOTE_TRANSPORT_TOTAL_BACKOFF_MS_CAP) {
    throw new TypeError(
      `noteTransportMaxRetries ${maxRetries} with noteTransportRetryIntervalMs ` +
        `${intervalMs} allows ${totalMs} ms of retry backoff in total; the most ` +
        `is ${NOTE_TRANSPORT_TOTAL_BACKOFF_MS_CAP} ms`
    );
  }
}

function checkRetryOption(name, value, cap) {
  if (value === undefined) return;
  if (!Number.isInteger(value) || value < 0 || value > cap) {
    throw new TypeError(
      `${name} must be an integer from 0 to ${cap}, got ${String(value)}`
    );
  }
}

// BigInt() rounds an unsafe number silently, so reject one before any WASM call.
export function toAmount(amount, method) {
  if (typeof amount === "number" && !Number.isSafeInteger(amount)) {
    throw new Error(
      `${method}: amount must be a safe integer when given as a number; pass a bigint above 2^53 - 1`
    );
  }
  return BigInt(amount);
}

// The live clients on each store, keyed by the id the store lock uses, and how
// many clients have opened each store while it has a live one, which numbers
// them. Kept on the realm, not the module: the ST and MT builds, and any
// duplicate copy of the package, each evaluate this file but share one store.
const registry = (globalThis[Symbol.for("miden.web-sdk.storeOwnership")] ??= {
  clients: new Map(),
  counts: new Map(),
});
const storeClients = registry.clients;
const storeOpenCounts = registry.counts;

/**
 * Records a client opening `storeId` and returns the function that releases
 * it; releasing twice is harmless. When a live client already has the store
 * open this warns naming it, or throws when either client asked for
 * exclusive use, recording nothing.
 * @param {string} storeId - The store lock id of the store being opened.
 * @param {boolean} [exclusive] - Refuse a store that is already open, and
 *   make later opens of it refuse while this client lives.
 * @returns {() => void} Releases the store.
 */
export function claimStore(storeId, exclusive = false) {
  const live = storeClients.get(storeId) ?? [];
  const owner = live.find((client) => client.exclusive) ?? live[0];
  if (owner) {
    const held = `Store "${storeId}" is already open in client #${owner.number} of that store (numbered in the order clients opened it)`;
    if (exclusive || owner.exclusive) {
      throw new Error(
        owner.exclusive
          ? `${held}, which holds it exclusively; terminate it first`
          : `${held}; terminate it before opening the store exclusively`
      );
    }
    console.warn(
      `${held}. The two clients do not coordinate; terminate one, or pass exclusive: true to refuse the second open.`
    );
  }
  const number = (storeOpenCounts.get(storeId) ?? 0) + 1;
  storeOpenCounts.set(storeId, number);
  const entry = { number, exclusive: exclusive === true };
  storeClients.set(storeId, [...live, entry]);
  return () => {
    const rest = (storeClients.get(storeId) ?? []).filter((c) => c !== entry);
    if (rest.length > 0) {
      storeClients.set(storeId, rest);
    } else {
      storeClients.delete(storeId);
      storeOpenCounts.delete(storeId);
    }
  };
}
