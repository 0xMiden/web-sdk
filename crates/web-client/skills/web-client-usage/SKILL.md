---
name: web-client-usage
description: Conventions for writing JavaScript/TypeScript code that uses the Miden web SDK (`@miden-sdk/miden-sdk`). Use when building apps on Miden, writing integration tests, or calling MidenClient or RpcClient methods - covers initialization, the resource-based API (accounts, transactions, notes, tags, chain, settings, compile, keystore, pswap, contracts), stateless RPC queries and submission, sync ordering, type conversions, transaction flows, fees, batching, named storage slots, custom contracts, foreign accounts, private note transport, mock-chain testing, observability, and pitfalls.
---

# Web SDK Usage Patterns

This skill targets the `@miden-sdk/miden-sdk` npm package published from
[`0xMiden/web-sdk`](https://github.com/0xMiden/web-sdk) (the JS web client; at
0.16.1 it builds on the `miden-client` 0.16.1 Rust crate). For React-hook usage,
prefer the `react-sdk-patterns` skill - only fall through to the raw client when
a hook does not cover what you need. For flows where a proposer, its co-signers
and the executor must all derive the same transaction summary, see the sibling
`multi-party-signing` skill; do not re-derive that flow here.

## API Overview

The SDK exposes a top-level `MidenClient` whose state is split across typed
**resources**:

| Resource             | What it covers                                                                                                                                                                 |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `client.accounts`    | Wallets, faucets, custom contracts, listing, import/export, addresses                                                                                                          |
| `client.contracts`   | `deploy`: a contract from compiled components with a generated seed and auth                                                                                                   |
| `client.transactions` | `send` / `mint` / `bridge` / `withdrawUsdcx` / `claimAggLayerDeposit` / `consume` / `consumeAll` / `swap` / `pswapCreate` / `pswapConsume` / `pswapCancel` / `createNetworkNote` / `execute` / `executeProgram` / `batch` / `submitBatch` / `retryProvenBatch` / `preview` / `executeRequest` / `submit` / `submitProven` / `list` / `logs` / `waitFor` |
| `client.notes`       | Listing, fetching, importing/exporting, private-note transport                                                                                                                 |
| `client.tags`        | Note-tag subscriptions                                                                                                                                                         |
| `client.chain`       | Block headers with MMR proofs and nullifier commit heights, read from the node                                                                                                 |
| `client.settings`    | Persistent client settings                                                                                                                                                     |
| `client.compile`     | Compiling MASM into account components, tx scripts, note scripts                                                                                                               |
| `client.keystore`    | Inserting / fetching / removing secret keys                                                                                                                                    |
| `client.pswap`       | Partial-swap lineages: `lineages` / `lineagesFor` / `lineage` / `cancelByOrder`                                                                                                |

`MidenClient` is the main public surface. The underlying WASM-bound class is
exported as `WasmWebClient` (an alias for `WebClient`) for low-level operations
the resource API does not yet wrap. The client's own handle on it is the
private field `#inner`, which is **not reachable from outside the class** -
the supported escape hatch is `client._withInnerWebClient(fn)`:

```typescript
const summary = await client._withInnerWebClient(async (inner) => {
  const request = await inner.newConsumeTransactionRequest(notes, accountId);
  return inner.executeForSummary(accountId, request);
});
```

The call chain serializes the callback against every other queued call: such a
call that an unrelated task makes during one of `fn`'s `await`s queues behind
`fn`. Local reads (`getAccounts`, `getInputNotes`, `getTransactions`,
`getSyncHeight` and the like) take no turn, so they run without waiting. `inner` is a trusted handle, and only calls made through it run inline in
the slot `fn` holds - that is what stops `fn` deadlocking against itself. So
inside `fn`, call the SDK only through `inner`: a queued call through `client` or
any other reference queues behind `fn` and never settles while `fn` awaits it.
Calls through `inner` run inline, so await them one at a time. The raw-bound
accessors (`lastAuthError()`, the `keystore` getter, and on mock clients
`proveBlock()` and `serializeMock*()`) never queue, so do not call them from
another task while `fn` runs.

Do not let the `inner` reference escape the callback either - once `fn` settles,
calls through it queue like any other call.

It is marked `@internal`: pin the SDK version if you depend on it, and re-test
the low-level surface on every upgrade.

## Client Initialization

### Stateless RPC

Use `new RpcClient(new Endpoint(rpcUrl))` for an application that manages its
own account and note state. It opens no local store. On a lazy entry, await
`MidenClient.ready()` before constructing WASM objects.

`rpc.syncNullifiers(prefixes: Uint16Array, blockFrom, blockTo)` returns
`NullifierUpdate[]` for the inclusive range, handling request chunking
internally. Each update exposes `nullifier(): Word` and
`blockNum(): number`. Compute a prefix as
`Number(nullifier.toU64s()[3] >> 48n)`; filter returned matches by the full
nullifier because unrelated notes can share a prefix. An empty prefix array
returns `[]`; a reversed block range rejects. Keep `blockTo` at or below the
node's chain tip, available with
`(await rpc.getBlockHeaderByNumber()).blockNum()`.

Prefixes are copied before asynchronous work and duplicates are scanned once;
the caller's array is unchanged. Node.js requires an `ArrayBuffer`-backed
`Uint16Array` and rejects `SharedArrayBuffer` backing during argument conversion.

`rpc.syncTransactions(blockFrom, blockTo, accountIds: AccountId[])` returns
`RpcTransactionRecord[]` for an inclusive range. Each record exposes
`id(): TransactionId`, `accountId(): AccountId` and `blockNum(): number`.
This is a node result, distinct from a locally tracked `TransactionRecord`.
The SDK collects every account chunk and verifies that returned
accounts were requested. Duplicate account IDs are scanned once. An empty account
list returns `[]` without RPC calls; a reversed range rejects. Keep `blockTo` at
or below the node's chain tip. In the browser, create a fresh `AccountId` wrapper
for each array entry because the call consumes them.

```typescript
const blockTo = (await rpc.getBlockHeaderByNumber()).blockNum();
if (cursor <= blockTo) {
  const records = await rpc.syncTransactions(
    cursor, blockTo, [AccountId.fromHex(accountIdHex)],
  );
  const included = records.find((record) => record.id().toHex() === txIdHex);
  if (included) console.log("Included in block", included.blockNum());
  cursor = blockTo + 1;
}
```

Import `AccountId` from `@miden-sdk/miden-sdk`. Initialize `cursor` to the
admission tip returned by submission and retain it between polls. Advance it
only after a successful scan. In the browser, the call consumes the account ID
wrappers even on rejection, so construct fresh wrappers from saved strings on
each poll or retry. Match the exact transaction ID, not merely any transaction
for the account. Confirmation assumes trust in the configured RPC node; these
records do not independently prove canonical inclusion. A polling timeout means
unconfirmed, not failed. `syncTransactions` does not poll or update local state.

For externally proved transactions:

```typescript
import {
  BlockHeader, ProvenTransaction, RpcClient, TransactionInputs, Word,
} from "@miden-sdk/miden-sdk";

async function submitProvedTransaction(
  rpc: RpcClient,
  proof: ProvenTransaction,
  inputs: TransactionInputs,
  genesisCommitment: Word,
  trustedBlockHeader: BlockHeader,
): Promise<number> {
  const key = await rpc.getTransactionEncryptionKey(
    genesisCommitment, trustedBlockHeader,
  );
  return rpc.submitProvenTx(proof, inputs, key);
}
```

The genesis commitment and header must already be trusted. Fetching a header
from the same untrusted RPC without independent validation does not establish
that trust. The SDK verifies the encryption key's validator attestation and
seals the complete inputs before submission; the proof alone is insufficient.
`TransactionInputs.fromTransactionResult(result)` extracts inputs from an SDK
execution result.

`rpc.submitProvenTxBatch(provenBatch, proposedBatch, transactionInputs, key)`
requires an actual `ProvenBatch`, its matching `ProposedBatch`, and inputs in
exact proposal order. Do not pass an array of transaction proofs as a batch.
`ProvenTransaction`, `TransactionInputs`, `ProposedBatch` and `ProvenBatch`
expose `serialize()` / `deserialize(bytes)` using their corresponding
`miden_objects::proto::transaction` protobuf encodings. These are not native
`to_bytes()` payloads. `ProvenTransaction.deserialize` does not verify the proof.
`ProposedBatch.deserialize` verifies transaction proofs and consistency.
In the browser, the batch call consumes each `TransactionInputs` wrapper even
if submission fails. Serialize the inputs first and deserialize fresh wrappers
for a retry. The batch proof, proposal and key remain reusable, as do all
arguments of `submitProvenTx`.

Both submission methods return the node's chain tip at submission, not a
commitment receipt. They do not execute, prove, apply local state, track
confirmation or deliver private notes. `RpcClient` does not cache keys or
automatically retry a retired-key rejection; fetch and verify a current key
before retrying.

### Convenience constructors (recommended)

```typescript
import { MidenClient } from "@miden-sdk/miden-sdk";

// Testnet - autoSync on, testnet RPC + prover + note transport
const client = await MidenClient.createTestnet();

// Devnet equivalent
const client = await MidenClient.createDevnet();
```

`feeFaucetId` is deprecated and not needed. Since 0.17 the chain's fee asset
lives in the protocol configuration, and creating the client stores the
configuration the chain commits to, so `client.feeFaucetId()` reports the
chain's own faucet from the start.

`client.protocolConfig()` returns that configuration as a `ProtocolConfig`: its
`feeFaucetId()` is the faucet `client.feeFaucetId()` reports, and its
`commitment()` is what block headers carry as `protocolConfigCommitment()`.
Creating the client stores the configuration the genesis block commits to, and
syncs store the one later blocks commit to, so it resolves from creation on.

Both accept the same `ClientOptions` for overrides:

```typescript
const client = await MidenClient.createTestnet({
  storeName: "my-app-tests", // isolates the IndexedDB store
  proverUrl: "local", // prove locally instead of remote
  autoSync: false, // disable initial sync
});
```

### Generic constructor

```typescript
const client = await MidenClient.create({
  rpcUrl: "https://rpc.testnet.miden.io", // string URL or "mainnet"/"testnet"/"devnet"/"localhost"/"local"
  noteTransportUrl: "https://transport.miden.io",
  noteTransportMaxRetries: 3, // optional - in-call retries of a private note send; see below
  noteTransportRetryIntervalMs: 250, // optional - delay before the first retry, in ms
  storeName: "my-store",
  exclusive: false, // optional - true refuses a store another live client has open; see below
  seed: new Uint8Array(32), // optional - string or Uint8Array; see below
  proverUrl: "testnet", // optional - sets a default prover
  autoSync: true, // optional - call sync() after init
  useWorker: true, // optional - default true; see below
  keystore: {
    // optional - external HSM/keystore
    getKey: async (pubKey) => {
      /* return secretKey or null */
    },
    insertKey: async (pubKey, secretKey) => {
      /* persist */
    },
    sign: async (pubKey, signingInputs) => {
      /* return signature */
    },
  },
});
```

If `rpcUrl` is omitted, `create()` delegates to `createTestnet()`.

Keep one live client per store: two clients on the same store do not
coordinate. Opening a store another live client in the realm has open warns
(`console.warn`, naming the owner as `client #N`); with `exclusive: true` the
open throws an error naming the owner instead, and while an exclusive client
lives every other open of its store throws. `terminate()` releases the store.

`client.endpoint()` returns the resolved node URL synchronously, e.g.
`"https://rpc.testnet.miden.io"` when `rpcUrl` was omitted; a `createMock()`
client returns `undefined`. Build a standalone `RpcClient` against the same node
with `new RpcClient(new Endpoint(client.endpoint()!))`.

`await client.checkHealth()` reports the node's health without throwing:
`{ reachable: true, version, chainTip, genesisCommitment?, blockProducer? }`,
where `blockProducer` has `version`, `status`, `chainTip` and `mempoolStats`
(`unbatchedTransactions`, `proposedBatches`, `provenBatches`, as numbers), or
`{ reachable: false, error }` for an unreachable node or a mock client. It does
not queue behind a sync. For a connection indicator use
`const stop = client.monitorHealth({ intervalMs, onChange })` (`intervalMs` at most 2147483647): checks never
overlap, `onChange` fires for the first result and then only when reachability
or the block producer's `status` changes (not on every new chain tip), and
`stop()` or `terminate()` ends it. `rpc.getStatus()` on a standalone
`RpcClient` returns the raw `RpcStatusInfo` and rejects when the node is
unreachable.

`noteTransportMaxRetries` (an integer from 0 to 10, default 3) and
`noteTransportRetryIntervalMs` (0 to 60000, default 250, doubling for each
later retry) set how a private note send retries a transient transport failure
**within the same call**: a failed connection, `Unavailable`,
`DeadlineExceeded`, or `ResourceExhausted` with a `retry-after` value. In the
browser a failed `fetch` reaches the client as `Unknown` and is not retried.
Together the two may not exceed 120000 ms of total computed backoff,
`interval * (2^retries - 1)` with an omitted value taken at its default. The
retries run inside the client's serialized call, so a slow or rate-limiting
transport blocks every other call on the client until the send finishes. A
non-zero service `retry-after` replaces the computed delay with no upper bound
(a zero one falls back to it), so pass `noteTransportMaxRetries: 0` to bound a
send to one attempt; that suits a latency-sensitive UI. Anything outside the
ranges or the total throws a `TypeError` before the client is built.
`createMock()` ignores both.

`seed` is `string | Uint8Array`. A string is legal: `hashSeed()` SHA-256s it to
32 bytes before it reaches WASM, and a `Uint8Array` passes through unchanged.
The same two forms work for `MidenClient.createMock({ seed })` and for the
wallet path of `accounts.create({ seed })`. The **contract** path of
`accounts.create` is the exception - its seed goes straight into
`new AccountBuilder(seed)`, so it must be a raw 32-byte `Uint8Array`.

`useWorker` defaults to `true` and runs WASM calls off the main thread. Set it
to `false` when you pass a `CallbackProver` from
`TransactionProver.newCallbackProver(jsFn)` (the worker boundary serializes the
prover and silently downgrades the callback variant to `"local"`), or when
embedding in a single-WebView native shell. `client.lastAuthError()` - which
returns the raw sign rejection or a readable external `getKey` failure string -
is only meaningful with `useWorker: false`. `executeTransaction` clears the stored
detail when it starts, as does a successful sign or `getKey` callback. On both worker and direct
paths, failed `executeTransaction` calls include any missing readable callback detail.

Under the worker, `keystore` callbacks run on the main thread and the worker
waits for each one. `callbackTimeoutMs` sets that wait: left unset, `sign` has
no limit (a wallet or hardware approval can take minutes) and `getKey` and
`insertKey` fail after 30 seconds; a positive value applies to all three,
rounded up to a whole millisecond, and `0` removes all three limits. A negative,
non-finite or non-number value, or one greater than 2147483647, throws
`TypeError` at creation. Without a limit, a stalled `sign` holds its batch or
transaction and leaves later worker calls in the queue, so pass a finite value
such as `callbackTimeoutMs: 120000` if a signer can stall. See the
[complete contract](https://github.com/0xMiden/web-sdk/blob/main/crates/web-client/README.md#keystore-callback-timeouts).
Whatever a callback throws counts as a failure, including a
bare string, `{ code: 4001 }` or `null`; cyclic causes and unreadable thrown
properties are converted to finite, safe error replies. A failed `sign` fails
the call with an error that includes the thrown value's message.

There is no `debugMode` option. It was removed in 0.16 along with upstream
transaction debug mode.

### Observability

`ClientOptions.observer` is called once per underlying client operation with a
`MidenObservation` carrying `op`, `outcome` (`"ok"` / `"error"`) and
`durationMs`. The SDK never transports an observation and has no telemetry
dependency; a throwing observer can never fail an operation. `op` names the
wrapped client method, not the high-level call, so one `transactions.send(...)`
reports five observations (`newSendTransactionRequest`, `executeTransaction`,
`proveTransaction`, `submitProvenTransaction`, `applyTransaction`) - the request
is built through the client too. Registration is process-wide: a second client
constructed with an `observer` replaces the first one's. `skills/observability/`
has the full contract, the exclusions and the two shipped bindings.

```typescript
const client = await MidenClient.create({
  rpcUrl: "testnet",
  observer: (o) => console.log(o.op, o.outcome, Math.round(o.durationMs)),
});
```

`observeSensitive: true` adds a `sensitive` channel with the verbatim error
message and stack. It defaults to off, and when off the `sensitive` key is
**absent** rather than `undefined`, so `"sensitive" in observation`
distinguishes the two. Only the literal boolean `true` enables it, it is sealed
onto the client at construction, and it logs a one-time console warning. Ready
made bindings live in `@miden-sdk/telemetry-sentry` (`createSentryObserver`)
and `@miden-sdk/telemetry-otel` (`createOtelObserver`); both require
`includeSensitive: true` a second time before they forward that channel.

### Lazy / SSR-safe init

Some bundles (Next.js, Capacitor, raw `/lazy` entry) cannot await WASM at
import time. Use `MidenClient.ready()` to wait for WASM in-band - it is
idempotent and shared across callers:

```typescript
await MidenClient.ready();
const client = await MidenClient.createTestnet();
```

### Testing without a node

`MidenClient.createMock()` builds a client backed by an in-process mock chain,
so a test suite needs no node, no faucet and no block time:

```typescript
const client = await MidenClient.createMock({
  seed,
  serializedMockChain,
  storeName: "mock-app-tests", // optional IndexedDB name (defaults to "mock_client_db")
});
await client.proveBlock(); // advance the mock chain by one block
const dump = await client.serializeMockChain(); // snapshot for restore
client.usesMockChain(); // boolean - true only for a mock client
```

`serializedMockChain` restores a previous `serializeMockChain()` dump;
`serializedNoteTransport` does the same for the mock note-transport node
(`serializeMockNoteTransportNode()`). `storeName` sets the browser IndexedDB
name (default `"mock_client_db"`): pass a distinct `storeName` when a second
independent mock runs in the same origin so it does not share store state with
another live mock. `proveBlock`, `serializeMockChain` and
`serializeMockNoteTransportNode` throw on a non-mock client.

### Termination

```typescript
client.terminate(); // free WASM resources, close the store handle
```

After `terminate()`, nearly every method throws `Client terminated` - guard
against late callbacks on unmount. The exceptions are `usesMockChain()`, the
`defaultProver` getter and `terminate()` itself, which is idempotent.
`MidenClient` also implements `[Symbol.dispose]`, which calls `terminate()`,
so `using client = ...` works, and `[Symbol.asyncDispose]`, which calls it and
then waits until the wasm client is freed and its store connection released.
The release waits for calls already queued or running to settle. Use
`await using client = ...` when the code after the block deletes or reopens
the same store. The release is browser-only: on the Node.js binding
`terminate()` releases only the store's ownership claim (see
`MidenClient.create`'s `exclusive`) and `[Symbol.asyncDispose]` resolves at
once.

## Sync - Always Sync First

The client's view of the chain is only as fresh as its last sync. **Always
call `sync()` before reading account state or building a transaction that
depends on freshly received notes.**

```typescript
const summary = await client.sync(); // returns SyncSummary
const height = await client.getSyncHeight(); // current local block number
```

`sync()` fetches private notes from the note-transport layer and then syncs
on-chain state, failing fast on either. The halves are separately available as
`client.syncChain()` (chain only) and `client.syncNoteTransport()` (transport
only).

Common patterns:

- Sync before consuming notes (notes must be committed on-chain)
- Sync after submitting a transaction to observe the result
- Pass `waitForConfirmation: true` to a `transactions.send/mint/consume/swap`
  call to let the SDK wait for the tx commit instead of polling manually
- Use `client.waitForIdle()` to flush all queued WASM calls before doing a
  side-effect that must not race with a kernel callback (e.g. clearing an
  in-memory unlock token after a wallet "lock")

`autoSync: true` (default for `createTestnet`/`createDevnet`/`createMainnet`) only triggers a
single sync at construction time - it is not a polling loop. Use the React
SDK's `useSyncState` or `MidenProvider` `autoSyncInterval` for periodic sync.

Clients sharing a browser database read coherent persisted account state.
Account witnesses refresh when another client changes that state, preserving
untouched vault assets and storage maps. This does not fetch new chain state;
continue to sync before relying on on-chain balances.

For browser stores, `apply` requires the stored account to match the
transaction's execution input. A mismatch rejects before changing account state
or transaction history. A submitted transaction is already accepted by the node when
local apply fails, so `apply` and the single-transaction `transactions.*` helpers
(which apply after submitting) reject with `code: "ApplyTransactionAfterSubmitFailed"`,
`transactionId`, `submissionHeight` and the original error as `cause`. A batch whose
local update fails after the node accepted it rejects with the same `code` and the
accepted block in its message, without those fields. Do not submit it again.

## Type Conversions

Type confusion across the WASM boundary is the leading source of bugs.

### `AccountId`

```typescript
const id = AccountId.fromHex("0xabc123..."); // throws on invalid hex
const id = Address.fromBech32("mtst1abc...").accountId();
const hex = id.toString(); // "0x..."
```

Pass `AccountId` (or any account ref the resource accepts: a hex/bech32
`string`, `Account`, `AccountHeader`, or `AccountId`) to resource methods -
never raw strings to methods that ask for `AccountId` directly. Note that an
`Address` object is **not** an account ref: `AccountRef = string | Account | AccountHeader | AccountId`, and the resolver only special-cases objects with an
`.id()` method (`Address` exposes `accountId()`, not `id()`), so call
`address.accountId()` first.

`AccountId.fromHex` throws on malformed input; wrap in `try/catch` when
accepting user input.

### Amounts - Always `BigInt`

```typescript
BigInt(1000);
1000n; // numeric literal
BigInt("1000");
```

Amount fields accept `number | bigint` (`SendOptions`/`MintOptions.amount`,
`FaucetOptions.maxSupply`) and are coerced internally with `BigInt(...)`, so
an integer `number` works and does **not** throw. The hazard is pre-conversion
precision loss: a numeric literal above `Number.MAX_SAFE_INTEGER` (2^53) loses
precision before it ever reaches `BigInt()`. Use `bigint` for any value that
might exceed 2^53.

### Visibility & Account Types

```typescript
import {
  NoteVisibility,
  AccountType,
  FaucetType,
  AuthScheme,
  StorageMode,
} from "@miden-sdk/miden-sdk";

NoteVisibility.Public; // "public"
NoteVisibility.Private; // "private"

// AccountBuilder.accountType() selects visibility:
AccountType.Private; // 0
AccountType.Public; // 1

// accounts.create({ type }) selects a faucet:
FaucetType.FungibleFaucet; // "FungibleFaucet"

AuthScheme.Falcon; // default - Falcon-512 over Eidos
AuthScheme.ECDSA; // EcdsaK256Keccak

StorageMode.Public;
StorageMode.Private;
```

Use `NoteVisibility` strings with the high-level resource APIs - `NoteType` is a
separate enum exported for the low-level WASM APIs and is easy to confuse with
`NoteVisibility`, so do not pass it where a `NoteVisibility` is expected. Use
`AuthScheme.Falcon` for the Eidos-based Falcon-512 scheme.

`AccountType.Private` / `AccountType.Public` select visibility in
`AccountBuilder.accountType()`. `FaucetType.FungibleFaucet` selects a fungible
faucet in `accounts.create({ type })`; its value is a string, so it cannot be
mistaken for an `AccountType` value. Replace older `AccountType.FungibleFaucet`
references with `FaucetType.FungibleFaucet`: `create()` throws a `TypeError`
for any unrecognised `type`, for faucet fields (`name`, `symbol`, `decimals`,
`maxSupply`) without a faucet type, for `components` on a faucet, and for a
faucet missing `symbol`, `decimals` or `maxSupply`. The legacy `0`, `1` and
`"NonFungibleFaucet"` are still read as faucet types, and `0` / `1` are also
`AccountType.Private` / `Public`, so never pass a visibility value as `type`.

Neither enum has wallet or contract members. Omit `type` for a wallet, or pass
`components` for a contract (the strings `"MutableContract"` / `"ImmutableContract"`
are also accepted). Use `storage` to select visibility in `accounts.create()`.
A contract also needs a raw 32-byte `seed` and `auth`. `auth` is an
`AuthSecretKey` stored with the account, or `"none"` for a NoAuth contract that
anyone can call and that stores no key. Omitting `auth` is rejected and does
not default to NoAuth. `"none"` is only valid on a contract; wallet and faucet
`auth` stays `AuthScheme.Falcon` or `AuthScheme.ECDSA`.

`StorageMode` has only `Public`/`Private`. There is no `StorageMode.Network`
(accessing it yields `undefined`, which silently resolves to private).

Non-fungible faucets are not supported yet, so `FaucetType` has no
non-fungible member.

## Read Non-Fungible Assets

```typescript
await client.sync();
const { vault } = await client.accounts.getDetails(wallet);
const assets = vault.nonFungibleAssets().map((asset) => ({
  issuer: asset.faucetId().toString(),
  key: asset.vaultKey().toHex(),
  value: Array.from(asset.intoWord().toU64s()),
}));
```

`nonFungibleAssets()` returns only non-fungible assets from the local vault
snapshot. It returns an empty array when none are present. The order is not
specified. `faucetId()` identifies the issuer, `vaultKey()` returns the complete
asset key, and `intoWord().toU64s()` returns all four value limbs as `bigint`
values. Keep these values as `bigint` or strings to prevent precision loss.

Compare both the complete key and all four value limbs to verify an asset.
The key alone does not contain the complete value. To reconstruct an asset,
use `VaultAsset.nonFungible({ key, value })` with the two `Word` objects.

## Build Notes with Either Asset Type

```typescript
const token = VaultAsset.fungible(faucetId, 100n);
const name = VaultAsset.nonFungible({ key, value });
const assets = new NoteAssets([name]);
assets.push(token);
```

`NoteAssets` accepts one list of 0 to 16 assets. Existing `FungibleAsset`
constructor and `push()` calls remain valid. Duplicate IDs and excess assets
throw catchable errors; a failed push leaves the list unchanged. Inputs remain
usable. `vault.assets()` and `note.assets().assets()` return both variants;
use `kind()`, `asFungible()`, or `asNonFungible()` to inspect them.

For registry publishing, use `Note.withAttachments()` with a single name asset,
public metadata, the registry's approved script and inputs, and
`[new NetworkAccountTarget(registryId).toAttachment()]`. The registry account
must be public. A tag alone does not make a network note. Consume the returned P2ID note to put
the asset back in the vault. The amount-based `send` helper remains fungible-only.

## Fee Sponsorship Notes

Use standalone `createFeeSponsorshipNote` (or `Note.createFeeSponsorshipNote`)
to build a fee-sponsorship note bound to `featureNoteId` and routed to a
**public** `to` account (`to` must be public for network routing). `reclaimer`
defaults to the sponsor (`from`). Omit `reclaimAfter` / `reclaimHeight` to
disable reclaim; when set, it must be a positive 32-bit integer (`0` is
rejected). Prefer `createFeeSponsorshipNote` when passing an `AccountId`
`reclaimer` because standalone clones it, whereas `Note.createFeeSponsorshipNote`
consumes a passed `reclaimer` `AccountId` in browser WASM even on error.

```typescript
const sponsorship = createFeeSponsorshipNote({
  from: sponsorId,
  to: publicTargetId,
  featureNoteId: featureNote.id(),
  asset: new FungibleAsset(feeFaucetId, 1_000n),
  reclaimer: reclaimerId, // optional; defaults to `from`
  reclaimAfter: 100, // optional positive 32-bit integer (> 0; 0 is rejected)
});

const decoded = FeeSponsorshipNote.tryFromNote(sponsorship);
decoded.featureNoteId();
decoded.sender();
decoded.reclaimer();
decoded.reclaimHeight(); // number | undefined
decoded.asset();
decoded.tag();
decoded.serialNumber();
decoded.intoNote();
```

## Browser Storage and Note Recovery

The browser-only `indexedDb` option accepts `durability` (`"default"`,
`"strict"` or `"relaxed"`) and `onFailure`, which receives failure phase,
kind and error name without database names, messages or note data. Node.js
rejects this option.

Use `notes.listPage({ after, limit })` for a bounded browser-only input-note
scan. `limit` is an integer from 1 to 256; pass the previous page's last
`detailsCommitment().toHex()` as the exclusive `after` cursor. Each page
reflects the store at the time of its own read. To look up retained notes by
commitment, use `notes.list({ detailsCommitments })`. An
`InputNoteRecord.recoveryNoteFile()` returns an unspent note file with its
stored scan hint or inclusion proof, or no file when the record cannot provide
either.

## Decode Standard Notes

`P2idNote`, `P2ideNote` and `SwapNote` decode a standard note into its typed
fields, so an inbox can show who a note pays, when it unlocks and what a swap
exchanges without reading raw storage:

```typescript
import { NoteScript, P2idNote, P2ideNote, SwapNote } from "@miden-sdk/miden-sdk";

const note = record.toNote();
const root = note.script().root().toHex();

if (root === NoteScript.p2id().root().toHex()) {
  const p2id = P2idNote.tryFromNote(note);
  p2id.target(); // who it pays
  p2id.assets();
} else if (root === NoteScript.p2ide().root().toHex()) {
  const p2ide = P2ideNote.tryFromNote(note);
  p2ide.target();
  p2ide.timelockHeight(); // number | undefined: not consumable before this block
  p2ide.reclaimer();
  p2ide.reclaimHeight(); // number | undefined: the reclaimer may take it back from here
} else if (root === NoteScript.swap().root().toHex()) {
  const swap = SwapNote.tryFromNote(note);
  swap.offeredAsset(); // what the consumer receives
  swap.requestedAsset(); // what the consumer pays back to swap.sender()
  swap.paybackNoteType();
  swap.paybackTarget(); // AccountId | undefined (public P2ID payback only)
  swap.paybackRecipient(); // Word (recipient digest of the payback note)
}
```

Each decoder also exposes `sender()`, `serialNumber()`, `noteType()` and
`intoNote()`. `tryFromNote` throws when the note runs another script
(`not a P2ID note`), when its storage does not decode, or, for `SwapNote`, when
it does not carry exactly one asset.

`PswapNote` and `BurnNote` decode a partial-fill swap order and a burn the same
way:

```typescript
import { BurnNote, NoteScript, PswapNote } from "@miden-sdk/miden-sdk";

if (root === NoteScript.pswap().root().toHex()) {
  const pswap = PswapNote.tryFromNote(note);
  pswap.offeredAsset(); // FungibleAsset on offer
  pswap.requestedAsset(); // FungibleAsset asked for the whole offer
  pswap.minFillStep(); // smallest fill, 0 when unbounded
  pswap.creatorAccountId(); // receives every payback
  pswap.orderId(); // decimal string, as PswapLineageRecord.orderId()
  pswap.parentDepth(); // 0 for the original order, +1 per remainder
} else if (root === NoteScript.burn().root().toHex()) {
  const burn = BurnNote.tryFromNote(note);
  burn.asset(); // what the faucet burns
  burn.faucetId(); // the faucet that consumes the note
}
```

A BURN note whose storage does not hold exactly the asset it carries is
rejected, as the BURN script rejects it at consume time. A PSWAP note with more than one
attachment is rejected too.

`MintNote` decodes a MINT note, which asks a network faucet to mint an asset
into a new note:

```typescript
import { MintNote, NoteScript } from "@miden-sdk/miden-sdk";

if (root === NoteScript.mint().root().toHex()) {
  const mint = MintNote.tryFromNote(note);
  mint.asset(); // what the faucet mints
  mint.faucetId(); // the faucet that consumes the note
  mint.tag(); // tag of the minted note
  mint.recipientDigest(); // private minted note: its recipient, else undefined
  mint.recipientScriptRoot(); // public minted note: its script root,
  mint.recipientSerialNumber(); // serial number
  mint.recipientStorage(); // and storage, else undefined
}
```

To screen a note before importing it, pass it to `client.notes.screen`. Each
entry is a `NoteConsumability`, as `ConsumableNoteRecord.noteConsumability()`
lists them:

```typescript
const all = await client.notes.screen(note); // every tracked account
const mine = await client.notes.screen(note, { account: wallet });
for (const entry of mine) {
  const status = entry.consumptionStatus();
  status.isConsumableNow(); // consumable at the last synced block
  status.consumableAfterBlock(); // unlock height when locked, else undefined
}
```

The screener leaves out accounts that can never consume the note, and accounts
that cannot consume it under the current conditions, so an empty array means
no screened account can consume it now. It is also empty when the client
tracks no accounts, so do not read it as never consumable. Screening does
not import the note. The low-level `WebClient` exposes the same screen as
`getNoteConsumability(note)` and `getNoteConsumabilityForAccount(note, accountId)`.

## Account Creation

```typescript
// Wallet - the default when no `type` is given (private, Falcon)
const wallet = await client.accounts.create();

// Wallet with explicit options - omit `type` (there is no
// AccountType.*Wallet member; passing one would be undefined -> default wallet)
const wallet = await client.accounts.create({
  storage: "private",
  auth: AuthScheme.Falcon,
});

// Faucet - selected via FaucetType.FungibleFaucet
const faucet = await client.accounts.create({
  type: FaucetType.FungibleFaucet,
  storage: "public",
  symbol: "DAG",
  decimals: 8,
  maxSupply: 10_000_000n,
});

// Custom contract - selected by passing `components` (NOT by an AccountType
// member). A contract also needs a raw 32-byte `seed` and `auth`. `auth` is an
// `AuthSecretKey` stored with the account, or `"none"` for a NoAuth contract
// that anyone can call and that stores no key. Omitting `auth` is rejected and
// does not default to NoAuth. `"none"` is only valid on a contract; wallet and
// faucet `auth` stays `AuthScheme.Falcon` or `AuthScheme.ECDSA`.
const component = await client.compile.component({
  code: contractMasm,
  slots: [],
});
const contract = await client.accounts.create({
  seed: new Uint8Array(32),
  auth: secretKey, // AuthSecretKey, not the AuthScheme enum
  components: [component], // presence of `components` routes to a contract
});
const noAuthContract = await client.accounts.create({
  seed: new Uint8Array(32),
  auth: "none",
  components: [component],
});
```

`client.contracts.deploy({ components })` does the same without the boilerplate:
it generates the `seed` and a Falcon `auth` key when omitted, keeps
`accounts.create`'s `public` storage default, and resolves to
`{ account, seed, auth }`. It throws without `components`.

`compile.component` only turns exports marked `@account_procedure` or
`@auth_script` into account procedures. A component with none logs a
`[miden-sdk]` console warning but is still returned, because a storage-only
component is legitimate beside one that has procedures; nothing can call into
it on its own.

A component, transaction script or note script can also come from a compiled
package (`.masp`) instead of MASM source: pass `package` (a `Package` or its
serialized bytes) in place of `code`, for example
`client.compile.component({ package: bytes, slots })`, then pass the result to
`accounts.create({ components })` as usual. `compile.txScript` and
`compile.noteScript` take `{ package }` the same way. `namespace` and
`libraries` apply to source only, and a package must be the right kind for what
you build. A component built from a package always gets the fixed metadata name
`"custom"`, whatever name the package declares, and `supportAllTypes` still
defaults to `true`. The `Package` you pass stays usable afterward.

A contract is whatever `accounts.create()` call carries `components` - the
string forms `type: "MutableContract"` / `"ImmutableContract"` also route to a
contract, but the canonical selector is `components`, and `components` none of
which exports a non-auth (`@account_procedure`) procedure is rejected, an empty
array included. `components` selects the contract, and `seed` plus `auth` are
still required. There is **no** `AccountType.MutableContract`;
`type: AccountType.MutableContract` is `undefined` and, without `components`,
would silently create a wallet.

**`storage` defaults per kind, not globally**: a wallet defaults to `private`, a
faucet and a contract to `public`. Pass `storage` explicitly whenever the
visibility matters.

### Standard auth components

Build these two auth components with the SDK's factories, the supported way to
install them. The client identifies an auth component by its procedure root and
declines to attach fee conversion info to one it cannot classify, and a factory
builds exactly the code the Rust client builds:

- `createAuthGuardedMultisig(config)` builds the standard guarded multisig.
  Configure it with
  `new AuthGuardedMultisigConfig(approvers, defaultThreshold, guardian, authScheme)`
  (optionally `.withProcThresholds([...])`), where `authScheme` is
  `AuthScheme.ECDSA` or `AuthScheme.Falcon`.
- `AccountComponent.createNetworkAuthComponents(allowedNoteScriptFees, feeFaucetId, allowedTxScriptRoots?)`
  builds a network account's auth. Each `new NoteScriptFee(noteScript.root(), amount)`
  pairs an allowlisted note script root with the fee the account charges to
  consume notes running it (zero is valid). `feeFaucetId` must be the chain's
  own fee faucet, `client.feeFaucetId()` (the faucet `client.protocolConfig()`
  names): the node never runs network transactions for an account whose fee
  asset differs from the chain's protocol configuration, and the client is not
  told - the notes just sit unconsumed.
  It returns an **array**; add every element to the builder:

  ```typescript
  const feeFaucetId = await client.feeFaucetId();
  const components = AccountComponent.createNetworkAuthComponents(
    [new NoteScriptFee(noteScript.root(), 0n)],
    feeFaucetId
  );
  const builder = new AccountBuilder(seed)
    .storageMode(AccountStorageMode.public())
    .withComponent(myComponent);
  for (const component of components) builder.withComponent(component);
  ```

  The older `AccountComponent.createNetworkAuth` no longer exists.

### Check an invitation before registration

```typescript
if (await client.accounts.isInvitationCodeValid(invitationCode)) {
  await client.accounts.register({ account: wallet, invitationCode });
}
```

The check requires a non-empty string and does not consume or reserve the
code. Unknown or already registered codes return `false`. A node without an
allowlist returns `true`. Handle registration errors even after a successful
check, because another registration can consume the code between calls.

## Fees

Since protocol 0.16 the verification fee is paid inside the account's auth
procedure, which reads it from the transaction's auth argument. Fees settle in
the chain's native fee asset (the one `client.protocolConfig()` names) at rate
1/1, so there is nothing for a caller to convert - `miden-client` builds and
commits the conversion info. The one thing it will not invent is the salt the
commitment is made under, because every multisig flavour reuses that salt as
its transaction summary's replay guard.

Every `client.transactions` operation that builds its own request already
declares a salt. The paths that take a **request from you** do not:
`submit`, `executeRequest`, `submitBatch`, and the `custom` operation of
`batch` / `preview`. For those, build the request from
`client.feeAwareTransactionRequestBuilder(account)` instead of a bare
`new TransactionRequestBuilder()`:

```typescript
const builder = await client.feeAwareTransactionRequestBuilder(wallet);
const request = builder.withCustomScript(script).build();
await client.transactions.submit(wallet, request);
```

`account` is the account that **executes** the request, not the recipient. The
method is a safe drop-in: for a single-sig, no-auth or network account the
builder comes back untouched and the request is byte-identical to one from a
bare builder. A zero base fee is not a second condition: since 0.17 a multisig
resolves its auth args whatever the chain charges, so a multisig gets them on a
fee-free chain too.

What happens if you skip it:

- Multisig / smart multisig / guarded multisig: `FeeConversionInfoRequired`,
  naming the component.
- A custom auth procedure that reads conversion info: the transaction aborts in
  the VM with `ERR_FEE_CONVERSION_INFO_MISSING`. Attach the auth args yourself
  with `TransactionRequestBuilder.withAuthArgs`, which sets the commitment and
  adds its advice-map preimage, or on a finished request with
  `request.withAuthArgs(preimage)`.

`withAuthArgs` and `withFeeConversionSalt` are mutually exclusive - `build()`
throws `cannot set both explicit auth args and a fee conversion salt` when a builder sets both. Never call either on a builder from `feeAwareTransactionRequestBuilder` for a multisig: that builder already carries the three-word auth args, so `withFeeConversionSalt` makes `build()` throw and `withAuthArgs` replaces them. Pass `feeConversionSalt` to `feeAwareTransactionRequestBuilder` instead - and build a fresh `Word` for every call, because the parameter is moved across the WASM boundary and a spent handle arrives as "no salt given".

A request you did not build, such as a finished one a dApp hands to a wallet,
cannot go back through the builder. Add the multisig auth args to it instead:

```typescript
const request = await client.withFeeAwareAuth(dappRequest, multisig);
await client.transactions.submit(multisig, request);
```

`withFeeAwareAuth` returns a copy with the auth args the builder would set and
takes the builder's `options` (`approvalExpirationDelta`, `feeConversionSalt`,
`boundBlockNum`, `maxFee`). Any other account's request comes back
unchanged, auth argument and all; for a multisig it refuses a request that
already has an auth argument (`AUTH_ALREADY_SET`). The copy does not declare
the bound block among its block numbers: it executes at the tip, but a
co-signer cannot read that block from `request.blockNumbers()`, so it syncs
before previewing the copy.

The summary of a multisig binds a max fee. Without `maxFee` the auth procedure
estimates the fee on each execution, so on a chain that charges a fee a
proposal should carry a cap:
`await client.withEstimatedMaxFee(request, summary, { feeMarginPercent: 150 })`
takes a request and the summary from its preview, and returns
`{ request, summary, maxFee }` with the scaled estimate as the max fee. Ship the
returned request and summary. The `multi-party-signing` skill has the flow.

To set auth args you build yourself on a finished request, for example for a
custom auth procedure, use `request.withAuthArgs(preimage)`. It sets the auth
argument to the Eidos hash of `preimage`, puts `preimage` in the advice map
under it, and replaces an existing auth argument and a declared salt without a
check. In the browser build it consumes the `Felt`s it is given: read what you
need from them first and pass fresh ones to another call, because a spent
`Felt` fails with `null pointer passed to rust`.

## Transactions

**A note carries at most 16 assets** (`MAX_ASSETS_PER_NOTE` in `miden-protocol`).
`new NoteAssets(...)` and `push()` throw a catchable error when the list would go over the
cap or repeat an asset, and a failed `push()` leaves the list unchanged. Note assets keep
their input order.

Per-asset callbacks are read off `FungibleAsset.callbacks()`. There is no `withCallbacks`
builder - do not reach for one.

The transactions API is option-bag-based and accepts any account ref
(`Account`, `AccountHeader`, hex string, `AccountId`).

Browser transaction assertion errors can carry `error.masm` with a decimal
`errorCode` string, optional `assertionMessage`, and an optional source `file`
URI with `span: { start, end }` byte offsets. Worker errors carry the same fields.
Handle missing fields because production builds can strip text and locations.

### Send

```typescript
const { txId } = await client.transactions.send({
  account: wallet, // sender
  to: "0xrecipient...", // any account ref
  token: faucet, // faucet account ref - identifies the asset
  amount: 100n,
  type: NoteVisibility.Public, // optional, but defaults to "public" - see note below
  reclaimAfter: 100, // optional - sender can reclaim after this block
  timelockUntil: 50, // optional - recipient can consume after this block
  waitForConfirmation: true,
  timeout: 30_000,
});
```

**`type` defaults to PUBLIC, not private** - for both `send` and `mint`, the
note-type resolver treats an omitted/`undefined` `type` as
`NoteVisibility.Public`. Omitting `type` therefore creates a **public** note (a
privacy hazard). Always pass `type: NoteVisibility.Private` explicitly when a
private note is required.

For private sends where you also need to deliver the note out-of-band, set
`returnNote: true` and the call returns the constructed `Note` object -
incompatible with `reclaimAfter`/`timelockUntil`.

```typescript
const { txId, note } = await client.transactions.send({
  account: wallet,
  to: "mtst1...", // account ref: hex/bech32 string, Account,
  // AccountHeader, or AccountId (not an Address)
  token: faucet,
  amount: 100n,
  type: NoteVisibility.Private,
  returnNote: true,
  waitForConfirmation: true,
});

// Stream the note via the note-transport service. sendPrivateOutput reads the
// inclusion proof sync stored once the note has committed. A rejection is final
// (nothing re-sends it); call it again with the same note id to retry.
await client.notes.sendPrivateOutput({ noteId: note.id(), to: "mtst1..." });
```

### Mint

```typescript
const { txId } = await client.transactions.mint({
  account: faucet, // faucet executes the mint
  to: targetAccountId, // recipient
  amount: 1000n,
  type: NoteVisibility.Public,
  waitForConfirmation: true,
});
```

The transaction executes on the **faucet** - a frequent bug is passing the
recipient as `account`. On a fee-charging chain the faucet pays the fee from
its own vault, so fund it first.

### Bridge

`bridge` emits a single public B2AGG (Bridge-to-AggLayer) note that the bridge
account consumes, burning the asset so it can be claimed at the destination
address on the destination network.

```typescript
const { txId } = await client.transactions.bridge({
  account: wallet, // sender - the executing account
  bridgeAccount: bridgeAccountId, // consumes the note and burns the asset
  token: faucet, // faucet ref of the fungible asset to bridge
  amount: 100n,
  destinationNetwork: 1, // AggLayer-assigned network id
  destinationAddress: "0xabc...", // 0x-prefixed Ethereum hex
});
```

### Claim an inbound AggLayer deposit

`Note.createClaimNote(...)` builds the public CLAIM note that asks the AggLayer bridge to mint an inbound deposit. The proof and leaf come from the AggLayer `claimAsset` data; the Miden amount is derived from the leaf's uint256 amount and the faucet's decimal scale, `floor(amount / 10^scale)`, which is what the bridge verifies.

```typescript
const proof = new ClaimProofData(
  smtProofLocalExitRoot, // 32 hex nodes
  smtProofRollupExitRoot, // 32 hex nodes
  globalIndex,
  mainnetExitRoot,
  rollupExitRoot
);
const leaf = new ClaimLeafData(
  originNetwork,
  EthAddress.fromHex(originTokenAddress),
  destinationNetwork,
  EthAddress.fromHex(destinationAddress),
  "100000000000000000000", // uint256 amount as a decimal string
  metadataHash
);
const note = Note.createClaimNote(proof, leaf, 10, bridgeAccountId, senderId);
```

A scale above 18, or a scaled amount above the maximum fungible amount, throws. Submit it with `client.transactions.claimAggLayerDeposit(...)`, which builds the same note, sends it as an own output note of the sender and declares the bridge account as a foreign account. It returns `{ txId, note, result }`; a `scale` that is not an integer from 0 to 18 throws before any WASM call.

```typescript
const { txId, note } = await client.transactions.claimAggLayerDeposit({
  account: wallet, // sender, the executing account
  bridgeAccount: bridgeAccountId, // public bridge; consumes the note and mints the deposit
  proof,
  leaf,
  scale: 10, // the faucet's decimal scale
});
```

### Withdraw USDCx (Circle xReserve)

`withdrawUsdcx` emits a single public burn note with the fixed `BURN` tag. The
USDCx faucet consumes it and Circle releases USDC to the recipient on the
destination domain.

```typescript
const { txId } = await client.transactions.withdrawUsdcx({
  account: wallet, // sender - the executing account
  token: usdcxFaucet, // public USDCx faucet; consumes and burns the note
  amount: 1_000_000n,
  destinationDomain: 6, // Circle domain id
  destinationRecipient: "0x0000000000000000000000001111111111111111111111111111111111111111", // 32-byte hex
});
```

### Network notes

`transactions.createNetworkNote(options)` builds a **public** custom-script note
carrying a `NetworkAccountTarget` attachment, submits it as one of the sender's
output notes, and returns `{ txId, note, result }`. The attachment is what makes
`note.isNetworkNote()` true and what gets the note auto-consumed by a public
network account.

```typescript
const { note } = await client.transactions.createNetworkNote({
  account: wallet,
  target: networkAccountId, // an account ref, or a built NetworkAccountTarget
  script: noteScript, // or `recipient` - exactly one of the two
  inputs: [1n, 2n], // optional note storage the script reads
  assets: [asset], // optional - a network note may carry none
});
```

Provide **exactly one** of `recipient` (a pre-built `NoteRecipient`) or `script`
(a `NoteScript`, from which the recipient is built with a fresh serial number).
Passing both, or neither, throws a descriptive error naming the two fields.

`target` must genuinely be a network account: one built from
`AccountComponent.createNetworkAuthComponents(...)` (see "Standard auth
components") with the chain's fee faucet, already committed on-chain at the
transaction's reference block, whose allowlist prices the note's script root.
The fee faucet requirement fails silently: the note is emitted, and the node
simply never consumes it. The note is priced by calling
`estimate_note_fee` on the target even on a chain that charges no fees, so
targeting a plain wallet fails with
`account procedure ... is not in the account procedure index map`, and targeting
an account that has not been committed yet fails to resolve the account at all.

That pricing call also caps the transaction: `estimate_note_fee` applies the
standards' default expiration delta, so the emitting transaction must be
included within **20 blocks** of its reference block, roughly a minute at a
three-second block interval. An expiration can only be lowered, never raised,
so neither the SDK nor the caller can widen it. If proving is slow enough that
the node rejects the submission as expired, sync first and then call
`createNetworkNote` again: without a sync it rebuilds against the same
reference block and expires the same way.

### Consume

```typescript
// Specific notes
await client.transactions.consume({
  account: wallet,
  notes: [noteId1, noteRecord, "0xnote..."], // any of: hex, NoteId, InputNoteRecord, Note
  waitForConfirmation: true,
});

// Drain the payments (P2ID and P2IDE notes) consumable for the account
const { txId, consumed, remaining } = await client.transactions.consumeAll({
  account: wallet,
  maxNotes: 50, // optional cap
});
```

`consumeAll` and `notes.listAvailable` take only P2ID and P2IDE notes. Any
other script can spend from the consuming account: the screener lists another
trader's public PSWAP order for every account holding the asset it requests,
and consuming it fills the order from that vault. `notes.listConsumable` and the
low-level `getConsumableNotes` list those notes too, so filter with
`isStandardPayment(record)` before consuming from them, and consume any other
script only by name with `transactions.consume`.

`ConsumeAllResult.txId` is `TransactionId | null`: when the account has no
payment consumable, `consumeAll` submits no transaction and resolves to
`{ txId: null, consumed: 0, remaining: 0 }`. Check `txId` before dereferencing
it. (With `maxNotes: 0` it also returns a null `txId`, but `remaining` then
carries the full count.)

Both pass the consuming account through for you. If you build the request
yourself, `newConsumeTransactionRequest` is now **async and takes the consuming
account as a second argument**: `await inner.newConsumeTransactionRequest(notes, accountId)`.
The account is what decides whether fee conversion info is attached, so there
is no safe default. `newPswapConsumeTransactionRequest` and
`newPswapCancelTransactionRequest` became async for the same reason; their
parameters are unchanged, so adding `await` is the whole migration.

### Swap

```typescript
await client.transactions.swap({
  account: wallet,
  offer: { token: tokenA, amount: 100n }, // field is `offer`, not `offered`
  request: { token: tokenB, amount: 50n }, // field is `request`, not `requested`
  type: NoteVisibility.Public, // swap-note visibility
  paybackType: NoteVisibility.Private, // payback-note visibility
});
```

**`paybackType` falls back to `type`, not to public.** Both `swap` and
`pswapCreate` resolve it as `opts.paybackType ?? opts.type`, so a private swap
emits a private payback note unless you say otherwise. This is the one place the
note-type default differs from `send` / `mint`.

Partial swaps use `transactions.pswapCreate` / `pswapConsume` / `pswapCancel`,
and `client.pswap` reads the resulting lineages: `lineages()`,
`lineagesFor(account)`, `lineage(orderId)` (the order id is `u64`-shaped, so
pass a decimal string or `bigint`, never a `number`), and
`cancelByOrder({ orderId })`. `cancelByOrder` is the one path that cannot
declare a fee conversion salt, so cancel a **multisig** creator's order with
`transactions.pswapCancel` instead.

A `PswapLineageRecord` exposes `orderId()`, `status()`, `creator()`, `offered()`,
`requested()`, `filled()` and `remaining()`; `status()` is one of `Active`,
`FullyFilled` or `Reclaimed`. `cancelByOrder` throws **before submitting** in two
cases - when no lineage exists for the order, and when the lineage is already
terminal - so a failure there has cost you nothing on chain. Note that its read,
build and submit are three separate awaits with no lock across them, so a
concurrent fill can still land between them and the submit then fails on the
nullified note.

### Execute (custom scripts)

```typescript
const script = await client.compile.txScript({
  code: scriptMasm,
  libraries: [{ component }], // the component `contract` was created with
});

await client.transactions.execute({
  account: contract,
  script,
  foreignAccounts: [
    publicAccountId, // fetched from the network at execution time
    { id: otherPublicId, storage: storageRequirements }, // same, plus storage requirements
  ],
  waitForConfirmation: true,
});
```

**Every entry in `foreignAccounts` is built as a _public_ foreign account.**
The resource maps both the bare-ref form and the `{ id, storage }` wrapper
through `ForeignAccount.public(...)`, which rejects a non-public account id with
`InvalidForeignAccountId`. The wrapper supplies storage requirements; it does
not make the account private. For a private foreign account, build the request
yourself (see below) and submit it with
`transactions.submit`. The same applies to `transactions.executeProgram`.

### Execute a program (read-only view call)

```typescript
const stack = await client.transactions.executeProgram({
  account: contract,
  script, // a compiled TransactionScript
  adviceInputs, // optional - defaults to empty
  foreignAccounts: [publicAccountId], // optional, same public-only rule as above
});
```

`executeProgram` runs the script against the account and returns a `FeltArray`
of the resulting stack. Nothing is proven, submitted or persisted, so this is
the call to reach for when you only want to read a value a MASM procedure
computes.

### Foreign accounts (FPI)

`ForeignAccount` has two constructors:

- `ForeignAccount.public(accountId, storageRequirements)` - state is fetched
  from the network at execution time.
- `ForeignAccount.private(account)` - you supply the account's state; only its
  inclusion proof is fetched.

The account's state and witness are read against the transaction's reference
block, and the vault entries and storage-map keys the foreign code touches are
resolved during execution as per-asset and per-key witnesses rather than up
front. The reference block is the sync height of the client, so sync until the
client is at a block the node still serves account state for; prefetching the
state is not possible (`foreignAccountInputs` and `ForeignAccount.prefetched`
were removed in 0.17).

```typescript
const foreign = ForeignAccount.public(foreignAccountId, storageRequirements);

const builder = await client.feeAwareTransactionRequestBuilder(account);
const request = builder
  .withCustomScript(script)
  .withForeignAccounts(new ForeignAccountArray([foreign]))
  .build();
await client.transactions.submit(account, request);
```

Only the accounts you name are fetched; this does not discover accounts the
transaction loads on its own, such as faucets whose asset callbacks it triggers.

### Watch-only accounts and witnesses

A watch-only account is a public on-chain account the client follows without subscribing to its note tag. Sync keeps its commitment, nonce and storage current, but notes addressed to it are not pulled.

```typescript
// Network imports fetch at the client's sync height, so sync first.
await client.sync();
const account = await client.accounts.importWatched(oracleId);
```

Tracking an account's witness keeps it current: the first sync fetches it and every sync that advances the chain refreshes it, so a transaction that uses the account as a foreign account resolves its witness locally instead of asking the node:

```typescript
await client.accounts.trackWitness(oracleId); // true if it was not tracked before
await client.sync(); // fetches the witness
await client.accounts.trackedWitnesses(); // [oracleId]
await client.accounts.untrackWitness(oracleId); // true if it was tracked
```

The tracked set persists across client reopens. `trackWitness` does not validate the account: sync fails while a tracked account has no witness the node can return, so an account that is not in the account tree blocks sync until `untrackWitness` removes it.

`getStorageMapWitness(account, slotName, key)` reads the stored witness for a key of a storage map slot. The result has `get(key)` for the value and `root()` for the map root.

### Multi-party requests

When several clients must execute the *same* request and agree on the resulting
`TransactionSummary`, pin the parts that would otherwise be re-derived:

- `TransactionRequestBuilder.withExplicitInputNote(note, args?)` pins whether
  each input note is consumed authenticated or unauthenticated, in the mode its
  `InputNote` carries. Repeated calls add more notes, and the note stays usable
  by the caller. `withInputNotes` leaves that choice to each executor.
- Nothing pins the reference block or the foreign-account state: a transaction
  executes at the sync height of the client and reads foreign accounts there.
  A multisig summary binds the block its auth args name instead; see the
  `multi-party-signing` skill.

### Skipping Invalid Notes, Network Scripts and Code Upgrades

`ignoreInvalidInputNotes()` makes execution drop an input note the account can no longer consume, without an error, and consume the rest. `request.ignoresInvalidInputNotes()` reports the flag. Execution screens at most 20 input notes this way and fails with `invalid input note count` above that, so split a larger batch across requests.

```typescript
const request = new TransactionRequestBuilder()
  .withInputNotes(notes)
  .ignoreInvalidInputNotes()
  .build();
```

`withExpectedNtxScripts(scripts)` declares the note scripts the network will run for the request, and `request.expectedNtxScripts()` reads the declared list back, standard scripts included. The web client submits exactly the request it is given and registers nothing, so register each custom script the node does not know yet first. `client.newRegisterNoteScriptsTransactionRequest(sender, scripts)` builds a request that emits one public note per script, with no assets and no storage; submit it from `sender` before the network transaction that needs the scripts. The node resolves standard scripts itself.

```typescript
const scripts = new NoteScriptArray([customScript]);
const register = await client.newRegisterNoteScriptsTransactionRequest(
  sender,
  scripts
);
await client.submitNewTransaction(sender, register);
```

`buildAccountCodeUpgrade(code)` finalizes a request that upgrades the executing account to `code`. The account needs the `UpgradeManager` component with `AuthControlled` authority, and `code` must keep the storage layout. It replaces any custom script and script argument, and fails when own output notes or an expiration delta are set. `withAccountCodeUpgrade(code)` only places the code in the advice map, and `request.accountCodeUpgrade()` returns it.

`extendMerkleStore(nodes)` adds Merkle tree nodes to the store the transaction executes with, so its scripts can read Merkle paths through them. Each `InnerNodeInfo(value, left, right)` is stored as given: `value` must be the Eidos merge of `left` and `right`, and it is not checked. `request.merkleStoreInnerNodes()` returns the added nodes, without the empty-subtree nodes every store starts with.

```typescript
const nodes = new InnerNodeInfoArray([new InnerNodeInfo(value, left, right)]);
const request = new TransactionRequestBuilder().extendMerkleStore(nodes).build();
```

### Staged transaction lifecycle

`transactions.submit(account, request, options?)` runs execute, prove, submit
and apply in one call. Split it when you want to time, retry or relocate a
single stage - proving in a `chrome.offscreen` document while the service worker
executes and submits, for example:

```typescript
const executed = await client.transactions.executeRequest(account, request);
const proven = await executed.prove({ prover });
const submitted = await proven.submit();
await submitted.apply();
```

- `executeRequest` returns a `TransactionExecution` (`.result`, `.id`,
  `.prove(options?)`). Nothing is proven, submitted or persisted yet. It
  executes at the current sync height.
- `.prove()` returns a `TransactionProof` (`.proof`, `.result`, `.submit()`).
  Pure computation: it touches neither the network nor the local store, and
  `.proof` is the `ProvenTransaction` to ship elsewhere.
- `.submit()` returns a `TransactionSubmission` (`.blockNumber`, `.result`,
  `.apply()`, `.waitForConfirmation(options?)`). Submitting does **not** persist
  anything locally; until `.apply()` runs the store is unaware of the
  transaction and observers (PSWAP lineage tracking, for one) never fire.
- `submitProven(proof, result)` enters at the last stage with a proof produced
  somewhere that never saw this client's store.

**The stages are not atomic as a group.** Awaiting other mutating calls on the
same account between them can interleave state - drive the chain as an
uninterrupted sequence per account.

**A prover is consumed by `prove()`.** Build or clone a fresh
`TransactionProver` for each call. Passing an already-used one does not throw -
it silently falls back to the built-in local prover, so the symptom is a second
proof that runs locally (and slowly) when you configured a remote one.

### Batching

`transactions.batch` builds each operation itself; `submitBatch(items, options?)`
is the pre-built-request counterpart, taking `{ account, request }` pairs. Both
submit atomically - every transaction in the batch lands or none does.

```typescript
const { blockNumber } = await client.transactions.batch({
  operations: [
    { kind: "consume", account: wallet, notes: [noteId] },
    { kind: "send", account: wallet, to: other, token: faucet, amount: 10n },
    { kind: "custom", account: other, request: prebuiltRequest },
  ],
  waitForConfirmation: true,
});
```

`BatchOperation` kinds are `send`, `mint`, `consume`, `swap`, `execute` and
`custom`; each mirrors the singular options, **including `account`**, which every
operation must carry.

**Each operation names the account that executes it.** One batch may mix any
tracked local accounts, so minting on a faucet and spending from a wallet can
share a batch: put `account: faucet` on the `mint` and `account: wallet` on the
`send`. A later transaction may consume a note an earlier one produced, even
across accounts, so order the producer first. Every account must be tracked by
this client, and no note may be consumed twice in one batch.

The result is `{ blockNumber }` only - the Rust V1 batch API returns no
per-transaction ids, and the number is the node's chain tip as of submission,
not the block the batch commits in. `waitForConfirmation: true` resolves the
call once every transaction of the batch is committed, and rejects if the node
discards one or `timeout` (default 60 s) runs out.

If submit fails with `code: "BATCH_SUBMISSION_OUTCOME_UNKNOWN"`, do not call
`batch` / `submitBatch` again. Pass `error.submission` (browser in-thread or
Node.js) or `{ submissionId: error.submissionId }` (browser worker) to
`transactions.retryProvenBatch(...)` so the same proven bytes go out without a
new prove. Confirm with `waitFor` / `list` for `error.transactionIds`. A conflict on retry usually means the original attempt landed, but a rejected retry records nothing locally and a sync does not insert the missing records, so look the ids up on the node, not in the local store.
`ApplyTransactionAfterSubmitFailed` means the node already accepted the batch:
sync, do not resubmit or retry.

A
`custom` operation carries a request you built, so the fee rules above apply to
it: use `client.feeAwareTransactionRequestBuilder(account)`, or
`client.withFeeAwareAuth(request, account)` for a finished request you did not
build. Every transaction is proven inside the batch primitive by the client's
built-in local prover, so `proverUrl` does not apply, and the V1 batch API has
no per-call prover override. In the browser the batch runs in the client's Web
Worker, so the page stays responsive while it proves; with `useWorker: false`,
without `Worker` support, or on a mock client it proves on the calling thread
and blocks it until it settles, so keep batches small there.
With an external keystore, `sign` waits without a limit unless
`callbackTimeoutMs` sets one, so a stalled signer holds the batch and later
worker calls. Set a finite timeout if a signer can stall; see the
[complete callback timeout contract](https://github.com/0xMiden/web-sdk/blob/main/crates/web-client/README.md#keystore-callback-timeouts).

### Preview (dry run)

`transactions.preview({ operation, ... })` runs the same kernel as the real
call without proving or submitting. `operation` is one of `"send"`, `"mint"`,
`"bridge"`, `"consume"`, `"swap"`, `"pswapCreate"`, `"pswapConsume"`,
`"pswapCancel"`, `"custom"`.

**It is not a general confirmation-screen helper.** The summary only exists
while authorization is pending - it is returned when the account's auth
procedure aborts with the unauthorized event (a multisig below its signing
threshold, for example), which is the payload out-of-band signing flows need. If
the transaction is already fully authorized it executes successfully, produces
no summary, and the call **rejects** with an error carrying
`code: "TRANSACTION_ALREADY_AUTHORIZED"` (on Node.js the code prefixes the
message). Submit it with `transactions.execute` / `submit` instead.

To collect signatures and submit afterwards, preview with `operation: "custom"`
and pass the **same** `TransactionRequest` object to both calls. Every other
operation rebuilds its request from the options, and two builds are not
identical: output-note serial numbers and the fee conversion salt are drawn from
the client's RNG, so the summary you signed would not be the one the submitted
transaction produces.

`TransactionSummary` exposes `userParams()` (six caller-defined field
elements; this replaces the removed `salt()`, and the protocol assigns them no
meaning), `blockNum()`, `blockCommitment()`, `expirationDelta()`, `logs()` (the
`TransactionLogs` the summary commitment binds) and `toCommitment()`. Its
`accountDelta()` is still **relative**, unlike the absolute
`ExecutedTransaction.accountPatch()` below. Its `storage()` is the same
absolute `AccountStoragePatch` in both: `valueSlots()` and `mapSlots()` name
each changed slot with its `StoragePatchOperation` (`Create`, `Update`,
`Remove`), its final `value` or, for a map, its changed `entries()`; `values()`
returns only the bare final values. Every slot of a new account reads as
`Create`.

### Reading output notes

**`outputNotes()` includes the kernel's fee note** on any chain whose
verification base fee is non-zero, so a transaction that created one note
returns two. Nothing throws; the list is simply longer, which makes this the
change most likely to pass unnoticed.

- `ExecutedTransaction` (returned at execution time) offers the split directly:
  `userOutputNotes()` is the list without the fee note, `feeNote()` is the fee
  note alone (or `undefined`).
- `TransactionRecord` and `TransactionSummary` have **no** split accessor. A
  record is read back from the store and the fee script root is not exposed to
  JS, so if you read `outputNotes()` on either, account for the extra note
  yourself.
- The `TransactionSummary` of a multisig has no fee note. A multisig pays the
  fee after it has checked the signatures, so its summary binds a max fee
  instead (`summary.userParams()[1]`); see the `multi-party-signing` skill.

`ExecutedTransaction.accountPatch()` and `TransactionStoreUpdate.accountPatch()`
replaced `accountDelta()` and return the absolute-valued `AccountPatch` /
`AccountStoragePatch` / `AccountVaultPatch` models.

To fold a patch into a copy of the account you already hold, call
`account.applyPatch(patch)`. It returns a new `Account` and leaves the
receiver unchanged; it throws for a patch of another account, a nonce that does
not increase, or changes that do not apply to the account's state.

### Cycle counts

`ExecutedTransaction.measurements()` returns a `TransactionMeasurements` with the VM
cycles of each phase: `prologue`, `notesProcessing`, `noteExecution` (an array of
`{ noteId, cycles }`), `txScriptProcessing`, `epilogue`, `authProcedure` and
`totalCycles` (prologue, notes, script and epilogue; `authProcedure` is reported
separately and is not added in). Cycle counts only; there are no wall-clock timings.

### Listing transactions

```typescript
await client.transactions.list(); // every stored transaction
await client.transactions.list({ status: "uncommitted" });
await client.transactions.list({ ids: [txId, "0xabc..."] });
// Newest first; only `limit` records reach JavaScript. Not combinable with `ids`.
await client.transactions.list({ account: wallet, status: "committed", limit: 20 });
```

`TransactionFilter.expiredBefore()` and the `{ expiredBefore }` query were
removed - expiry is now decided during state sync.
`transactions.list({ expiredBefore })` **throws** rather than silently falling
back to the unfiltered query. Use `{ status: "uncommitted" }` and compare
`TransactionRecord.expirationBlockNum()` against the height you care about.

### Reading transaction logs

An account procedure can emit logs while a transaction executes. The client
stores the logs of every transaction that it applies, so this reads the store
and does not contact the node.

```typescript
const logs = await client.transactions.logs(txId); // hex string or TransactionId

if (logs === null) {
  // The client does not track this transaction.
} else {
  for (const log of logs.logs()) {
    log.emitter(); // AccountId; can be a foreign account
    log.topicPrefix(); // Felt
    log.topicSuffix(); // Felt
    log.content(); // Word[]
  }
}
```

- The result is `null` for a transaction that the client does not track, and an
  empty collection (`logs.isEmpty()`) for a transaction that emitted no logs.
  Do not treat `null` and empty as the same case.
- The logs are in emission order. `logs.commitment()` commits to the logs and
  to their order. `logs.numLogs()` and `logs.numContentWords()` give the sizes.
- The logs are stored when the transaction is applied, so they are available
  before it is committed. The store also keeps the logs of a discarded
  transaction, which the network did not apply. Check
  `transactionStatus()` on the record from `transactions.list({ ids: [txId] })`
  when that matters.
- `result.executedTransaction().logs()` returns the same collection before the
  transaction is submitted, and `summary.logs()` returns the logs that a
  transaction summary binds.

For a transaction that the client does not track, ask the node with the
stateless `RpcClient`:

```typescript
const info = await rpc.getTransactionLogs(
  AccountId.fromHex(accountIdHex),
  TransactionId.fromHex(txIdHex),
);
if (info !== undefined) {
  info.blockNum(); // number
  info.transactionIndex(); // number, the position in the block
  info.logsCommitment(); // Word, set for public and private accounts
  info.logs(); // TransactionLogs, or undefined for a private account
}
```

`getTransactionLogs` resolves to `undefined` when the node has no committed
transaction with this ID for this account, which includes a pending
transaction and a transaction of another account. The node holds the logs of a
public account, and only their commitment for a private account. The result
relies on trusting the node.

### Waiting for a transaction

```typescript
await client.transactions.waitFor(txId, {
  timeout: 60_000, // default; 0 polls indefinitely
  interval: 5_000, // default
  onProgress: (status) => {}, // "pending" | "submitted" | "committed"
});
```

`timeout` is wall clock in milliseconds, not a block count. The loop polls
`syncChain()` rather than `sync()`, so an unreachable note-transport endpoint
does not stall it, and a transient sync failure is swallowed and retried. It
throws on timeout, and throws `Transaction rejected: <id>` as soon as the
record comes back discarded. `waitForConfirmation: true` on any transaction
call runs this same loop.

## Notes

```typescript
await client.notes.list(); // all input notes
await client.notes.list({ status: "committed" }); // "consumed" | "committed" | "expected" | "processing" | "unverified"
await client.notes.list({ scriptRoots: [noteScript.root()] }); // hex strings or Word instances
await client.notes.list({ nullifiers: [record.nullifier()] }); // hex strings or Word instances; nullifier() is undefined for a partial note, so guard it
await client.notes.get(noteId); // single record
await client.notes.listSent(); // output notes
await client.notes.listAvailable({ account: wallet }); // payments the account can consume now

// Import/export
const idHex = await client.notes.import(noteFile); // hex string, NOT a NoteId
const file = await client.notes.export(noteId);
```

`notes.import` resolves to a **hex string**, not a `NoteId`: the note id when
the file carries metadata, or the note's details commitment for a details-only
file that cannot have an id yet. Pass it to `NoteId.fromHex` when a `NoteId`
instance is required.

`{ scriptRoots }` narrows at the store level, without loading and screening
unrelated notes. It is a received-note filter: `listSent` returns an empty list
for it.

### Private-note transport

```typescript
// Fetches incrementally from the stored pagination cursor. Historical notes for
// a newly tracked tag sit below that cursor and are back-filled by sync().
await client.notes.fetchPrivate();

// Relay one of this client's own output notes. The call reads the inclusion
// proof sync stored on the note and throws if this client has not synced past
// the commitment. Prefer this form, after the transaction has committed.
await client.notes.sendPrivateOutput({ noteId, to: "mtst1..." });

// Agnostic form for an arbitrary note. `inclusionProof` is required.
await client.notes.sendPrivate({
  note,
  to: "mtst1...",
  inclusionProof,
});
```

`sendPrivate` **throws** without an `inclusionProof`. The transport verifies that
`NoteInclusionProof` and the recipient scans from the block it names. The proof
exists once the creating transaction is committed and this client has synced past
that block. `NoteInclusionProof.mockAtBlock(blockNum)` builds an empty-path proof
the mock transport accepts; a real node rejects it, and the constructor is present
because the published build enables the `testing` feature. `to` accepts a
bech32 string, a 0x-hex string, an `Account`, or an `AccountId`; it does **not**
accept a pre-parsed `Address` object.

A rejected `sendPrivate` / `sendPrivateOutput` means the note did not reach the
transport or the outcome is not known, and it is final. The SDK keeps no queue,
and neither `sync()` nor `syncNoteTransport()` sends the note again. Transient
transport failures are retried inside the call (`noteTransportMaxRetries` and
`noteTransportRetryIntervalMs` on `ClientOptions`, at most 120000 ms of backoff
in total; in the browser a failed `fetch` is not one of them), and the retries
hold the client's serialized call, so other calls wait for them. To try again,
call it again with the same note:
delivery is idempotent by note id, so a repeat cannot duplicate it.

`fetchPrivate()` takes no arguments. The `{ mode: "all" }` full re-scan was
removed; after adding a tag, just `sync()`.

## Accounts (querying)

```typescript
await client.accounts.list(); // tracked accounts
await client.accounts.get(ref); // single (returns null if not tracked)
await client.accounts.getOrImport(ref); // tries get(), falls back to import()
await client.accounts.getDetails(ref); // { account, vault, storage, code, keys }
await client.accounts.insert({ account, overwrite }); // start tracking an existing account
await client.accounts.getBalance(account, token); // single-asset balance, returns bigint
await client.accounts.addAddress(ref, address); // track / untrack an address
await client.accounts.removeAddress(ref, address);

// Development faucets (testnet / devnet): native fee asset for a fresh wallet
await client.accounts.requestFundingNote(wallet); // { noteId, transactionId, faucetId, amount }
await client.accounts.fundAccount(wallet); // request → wait → consume → confirm → { noteId, transactionId, balance }
await client.accounts.fundAccount(wallet, { faucetUrl, amount, timeout, pollInterval });

await client.accounts.import(ref); // by id - fetches state from the network
await client.accounts.import({ file }); // from an exported AccountFile
await client.accounts.import({ seed, auth }); // rebuild a PUBLIC account from its seed
const file = await client.accounts.export(ref); // AccountFile
```

`accounts.import` takes three shapes, all resolving to the `Account`: an account
ref imports by id, fetching state from the network; `{ file }` imports a
previously exported `AccountFile` and works for public and private accounts
alike; `{ seed, auth? }` reconstructs the account from its init seed. **The seed
path is public-only** - a private account's state cannot be re-derived from a
seed, so use the account-file workflow for those.

`getDetails(ref)` returns `{ account, vault, storage, code, keys }` - the full
`Account`, its `AssetVault`, a `StorageView`, `AccountCode | null`, and the key
commitments (`Word[]`); there is no `status` field. `storage` is **not** the raw
WASM `AccountStorage`: `Account.prototype.storage()` is patched at load time to
return a `StorageView`, whose `getItem(name)` resolves both Value and StorageMap
slots to a `StorageResult`. Reach the protocol-level `AccountStorage` through
`storage.raw` if you need it. It throws if the account is
not tracked.

For a single asset balance without loading the full vault, prefer
`client.accounts.getBalance(account, token)` (returns `bigint`), which frees
the reader it uses. It wraps the WASM client's `accountReader(id)` lazy reader,
which lives on the low-level client: reach it through
`client._withInnerWebClient(async (inner) => inner.accountReader(id))`, not
through the private `#inner` field. A reader you obtain yourself holds the
client's store, so free it when you are done; an unfreed one keeps the store
open after `terminate()` and `await using`:

```typescript
const balance = await client._withInnerWebClient(async (inner) => {
  const reader = await inner.accountReader(accountId);
  try {
    return await reader.getBalance(faucetId);
  } finally {
    reader.free?.();
  }
});
```

## Storage - slots are named, not indexed

`StorageSlot` constructors take a slot **name**, never an index. Each rejects an
invalid name with `invalid storage slot name: ...`:

```typescript
StorageSlot.fromValue(name, word);
StorageSlot.emptyValue(name);
StorageSlot.map(name, storageMap);
```

MASM declares the matching name as a word constant and reads through it:

```masm
use miden::protocol::active_account
use miden::core::word

const COUNTER_SLOT = word("miden::tutorials::counter")
...
push.COUNTER_SLOT[0..2] exec.active_account::get_item
```

Read state back through `StorageView`, which the SDK installs over
`Account.prototype.storage()` when WASM loads - so `account.storage()` returns
the wrapper, not the raw `AccountStorage`:

- `getItem(slotName)` - a `StorageResult`, for a value slot or a map slot alike
- `getMapItem(slotName, key)` / `getMapEntries(slotName)` - map reads
- `getMapEntriesPage(slotName, offset, limit)` - at most `limit` map entries from
  `offset`, in `getMapEntries` order; `getMapEntries` copies the whole map on
  every call, so page large maps (`limit` of at least 1) and stop at the first page
  shorter than `limit`
- `getCommitment(slotName)` - the slot's raw protocol value, which for a map
  slot is its Merkle root (useful for proving state did not change)
- `getSlotNames()` - every slot name on the account
- `commitment()` - the commitment to the whole storage
- `.raw` - the underlying `AccountStorage`, for anything the view does not wrap

`StorageResult` carries `.isMap`, `.entries` (lazily parsed, `undefined` for a
value slot), `.word`, `toFelts()`, `toU64s()`, `felt()`, `toBigInt()`,
`toHex()`, `toString()` and `toJSON()`.

**Use `toBigInt()` for exact u64 values.** `valueOf()` - what `+result`, `result * 2`
and any other arithmetic coercion call - throws a `RangeError` above
`Number.MAX_SAFE_INTEGER` rather than silently losing precision. `toString()`
and template interpolation are lossless, so `` `count: ${result}` `` is safe.

## Keystore

```typescript
await client.keystore.insert(accountId, secretKey);
await client.keystore.get(pubKeyCommitment);
await client.keystore.remove(pubKeyCommitment);
await client.keystore.getCommitments(accountId);
await client.keystore.getAccountId(pubKeyCommitment);
```

`keystore.insert` is the single call that both stores the key and registers
its commitment with the account.

**`keystore.remove()` is not available on the browser/WASM path.** Every method
here forwards to a keystore handle on the inner client when one exists and falls
back to a WASM client method otherwise. `remove` is the one with no fallback, so
in the browser it throws `remove() is not supported on this platform`. The other
four work everywhere.

## Verify a signBytes signature

`domainSeparatedSignCommitment` computes the commitment a wallet signs for a
dApp's `signBytes` request. Verify the returned signature with
`publicKey.verify(domainSeparatedSignCommitment(data, kind), signature)`.

The wallet signs under the domain tag `miden-wallet/sign-bytes/v1`, the
Poseidon2 hash of that string, one field element per UTF-8 byte. The SDK
supplies the tag, so a dApp does not compute it; its four elements are
`0x38a8bcdddf30cacf`, `0x240d1b8455bc2c58`, `0x18162f6af29602dd` and
`0x5385955edcd341a4`. `"word"`:
`data` is a serialized `Word`; the signed commitment is that of
`SigningInputs.newArbitrary([...tag, ...word.toFelts()])`. `"signingInputs"`:
`data` is serialized `SigningInputs`. A Blind payload signs
`[...tag, ...word.toFelts()]` and an Arbitrary payload signs
`[...tag, ...payload]` (the tag alone when the payload is empty), both as
Arbitrary inputs. A TransactionSummary is signed unchanged, so its own
commitment is returned.

Any other kind or variant throws.
Wallets released before this change signed the raw value instead.

Needs the SDK's WASM to be loaded: with a lazy entry, await
`MidenClient.ready()` first.

```typescript
import {
  domainSeparatedSignCommitment,
  MidenClient,
} from "@miden-sdk/miden-sdk/lazy";

await MidenClient.ready();
publicKey.verify(domainSeparatedSignCommitment(data, kind), signature);
```

## Compile

```typescript
await client.compile.component({
  code,
  namespace,
  slots,
  supportAllTypes: true,
});
await client.compile.txScript({ code, libraries });
await client.compile.noteScript({ code, libraries });

// From a compiled package (a `Package` or its `.masp` bytes) instead of source:
await client.compile.component({ package, slots });
await client.compile.txScript({ package });
await client.compile.noteScript({ package });
```

`namespace` on `component()` is the module path procedure identities are derived
from; use the same namespace when linking that component into a script.

`libraries` entries take three forms:

- `{ namespace, code, linking? }` - built and linked inline. `code` is a
  library, not a program: it exports `pub proc`s and has no `begin ... end`
  block. A `begin ... end` block makes it a program, and compilation fails with
  `invalid program: procedure exports are not allowed` when it also has
  `pub proc`s, or with `found an executable entrypoint in a package declared
  with non-executable type` when it has none.
- `{ component, linking? }` - links the **exact** code an `AccountComponent`
  installed. Use this when a script calls procedures installed on an account, so
  procedure identities match.
- a pre-built `Library` object, always linked dynamically: this form takes no
  `linking`.

`linking` is `"dynamic"` (default) or `"static"`. Dynamic is for procedures that
are installed on an account the transaction reaches, its own or a foreign one. A
helper library whose procedures are not installed on any account has to be
`"static"`, which copies its code into the script, so pass it as
`{ namespace, code, linking: "static" }`, never as a pre-built `Library`. With
`"dynamic"` such a script still compiles, then fails at execution with
`procedure with root digest 0x...`.

### MASM failure codes

MASM that does not assemble or link rejects with `code: "MASM_COMPILE_FAILED"`
(from `compile.*` and `CodeBuilder`), and a transaction program that fails in the
VM, such as a failing `assert`, rejects with
`code: "TRANSACTION_EXECUTION_FAILED"`. The message carries the compiler or VM
diagnostic, so branch on `error.code` and show `error.message`. Browser builds
set `code` on the error; Node.js errors only prefix the message with
`"<CODE>: "`. Procedure and span fields are not structured yet.

### MASM shape

The annotations are not optional and changed in 0.16:

```masm
// Account component procedure
@account_procedure
pub proc increment_count
  ...
end

// Transaction script
use miden::core::sys
@transaction_script
pub proc main
  exec.sys::truncate_stack
end

// Note script - a MASM library with a single @note_script procedure,
// not a begin/end program
use miden::core::sys
@note_script
pub proc main
  exec.sys::truncate_stack
end
```

`basic_wallet::add_assets_to_account` was renamed to
`basic_wallet::move_note_assets_to_account`; a script still using the old name
fails to compile with `undefined item 'add_assets_to_account'`.

## Common Workflows

### Mint and consume (fund a fresh wallet)

```typescript
const wallet = await client.accounts.create();
const faucet = await client.accounts.create({
  type: FaucetType.FungibleFaucet,
  storage: "public",
  symbol: "TEST",
  decimals: 8,
  maxSupply: 1_000_000n,
});

await client.transactions.mint({
  account: faucet,
  to: wallet,
  amount: 10_000n,
  type: NoteVisibility.Public,
  waitForConfirmation: true,
});

await client.sync();
await client.transactions.consumeAll({
  account: wallet,
  waitForConfirmation: true,
});
```

### Wait for an external transfer

```typescript
await client.sync();
const available = await client.notes.listAvailable({ account: wallet });
const payments = await client.notes.waitFor({
  account: wallet,
  minCount: available.length + 1,
});
```

`waitFor` runs full sync before each check and returns every currently
consumable P2ID or P2IDE payment. Existing payments count toward `minCount`
(default 1), so use the last available count plus one when waiting for the
total to increase. The default timeout is 60,000 ms and the interval is
5,000 ms. Pass `timeout: 0` to keep waiting or `onProgress` to receive each
count.

`terminate()` rejects an idle wait with `Client terminated` and clears its
timer. An in-flight sync or query still finishes, and a count that already
meets `minCount` still resolves.

## Common Pitfalls

1. **Forgetting to sync.** Notes won't appear, balances will be stale, foreign
   accounts will be at the wrong block.
2. **Indexing `outputNotes()[0]`.** On a fee-charging chain the list carries the
   kernel's fee note too. Use `ExecutedTransaction.userOutputNotes()`, or filter
   it yourself on a `TransactionRecord` / `TransactionSummary`, which have no
   split accessor.
3. **Building a request from a bare `TransactionRequestBuilder`.** Use
   `client.feeAwareTransactionRequestBuilder(account)` for anything you hand to
   `submit` / `executeRequest` / `submitBatch` / a `custom` preview, or a
   multisig account fails with `FeeConversionInfoRequired`. A finished request
   you did not build gets the same auth args from
   `client.withFeeAwareAuth(request, account)`.
4. **`notes.sendPrivate()` without `inclusionProof`.** It throws. For your own
   output notes, wait until the transaction commits and call
   `notes.sendPrivateOutput({ noteId, to })`, which reads the stored proof.
   Either call's rejection is final: no `sync()` re-sends the note, so retry by
   sending the same note again.
5. **`number` literals above 2^53 for amounts.** Amount fields accept
   `number | bigint` and coerce via `BigInt()` (no `TypeError`), but a numeric
   literal above `Number.MAX_SAFE_INTEGER` loses precision _before_ coercion.
   Use `bigint` for large amounts.
6. **Omitting `type` and expecting a private note.** `send`/`mint` default
   `type` to **public** - pass `NoteVisibility.Private` explicitly for privacy.
7. **Expecting `transactions.preview` to summarize a valid transaction.** It
   rejects with `TRANSACTION_ALREADY_AUTHORIZED` unless authorization is pending.
8. **Passing a private account id in `execute({ foreignAccounts })`.** Every
   entry becomes a public foreign account; build the request yourself with
   `ForeignAccount.private`.
9. **`transactions.list({ expiredBefore })`.** The filter was removed and the
   query now throws. Use `{ status: "uncommitted" }`.
10. **Passing a low-level `AccountId`-only WASM method a raw string** - resource
    methods accept hex/bech32 strings, but pre-parse with `AccountId.fromHex()`
    (and catch its throw) when calling APIs that demand an `AccountId` directly.
11. **Consuming notes before they're committed** - sync first, check status.
12. **Submitting `mint` with the recipient as `account`** - mint executes on
    the faucet account, not the target.
13. **Private notes without transport** - must call `notes.sendPrivateOutput()`
    / `notes.sendPrivate()` (or pass `returnNote: true` to `transactions.send`
    and deliver out-of-band). A failed send is not queued and no `sync()`
    retries it; keep the note id and send it again.
14. **Holding WASM-owned objects across `terminate()`** - every `Account`,
    `Note`, `AccountId`, `NoteAndArgsArray` etc. owns Rust memory through the
    WASM ArrayBuffer. After `terminate()` they panic with "null pointer
    passed to rust" - drop references on unmount. A handle that holds the
    client's store, such as an `AccountReader`, must be freed, not just
    dropped: an unfreed one keeps the store open after `terminate()` and
    `await using`.
15. **Calling `accountReader(...)` in parallel with a write** - the readers
    share the WASM client. Wrap concurrent flows with `client.waitForIdle()`
    or rely on the React SDK's `runExclusive`, and release each reader in a
    `finally` (`try { ... } finally { reader.free?.() }`).
16. **Assuming `TransactionProver.newLocalProver()` is cheap.** It proves on
    this device with Eidos, the only proof hash the transaction verifier
    accepts, and proving is the slowest step of a transaction.
17. **Reusing a `TransactionProver` across `prove()` calls.** It is consumed by
    the first call; the second silently falls back to the built-in local prover
    instead of erroring. Build or clone a fresh one per call.
18. **Mixing account roles in one `batch()`.** V1 rewrites every operation's
    account to the batch-level one, so a `mint` alongside a wallet `send` builds
    the wrong request rather than failing. Split it into two calls.
19. **Dereferencing `consumeAll().txId` unconditionally.** It is `null`, with
    zero counts, when the account had nothing consumable.
