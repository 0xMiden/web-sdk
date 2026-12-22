---
name: frontend-pitfalls
description: Critical pitfalls and safety rules for Miden frontend development. Covers per-hook readiness, non-atomic client sequences, COOP/COEP headers, BigInt boundaries, Bech32 network inference, IndexedDB state loss including the one-time 0.17 store clear and the refusal of a newer client's store, auto-sync side effects, Vite configuration, React rendering race conditions, the Web Worker shim and callback-prover downgrade, structured error codes, eager vs lazy entry points, the fee note now included in outputNotes(), the removed expiredBefore filter, sendPrivate inclusion proofs, block-pinned foreign-account inputs, and transaction preview authorization. Use when reviewing, debugging, or writing Miden frontend code, or when upgrading from 0.15 to 0.16.
---

# Miden Frontend Pitfalls

## FP1: Readiness Is Per Hook, and `loadingComponent` Is Not a Gate (CRITICAL)

Three different things happen before WASM is ready, and only one of them is a crash:

- **Query hooks are safe and self-heal.** `useAccounts()` and friends return empty and
  refetch themselves once readiness flips, because their effects are keyed on `isReady`.
  Rendering one early is not a bug, and a test asserting "empty forever" asserts something
  the hook does not do.
- **Mutation hooks are safe to render** and throw only when you invoke the action.
- **`useMidenClient()` throws on render** with "Miden client is not ready". This is the
  only one that breaks a first paint.

**`loadingComponent` does not hold children back.** It renders only while
`isInitializing` is true, and the store's initial state is `isInitializing: false`, so the
very first render reaches your children even when you pass one. Treat it as presentation,
not as a readiness boundary.

```tsx
// WRONG - loadingComponent is not a gate; App still renders on the first pass
<MidenProvider config={{ rpcUrl: "testnet" }} loadingComponent={<p>Loading…</p>}>
  <App />
</MidenProvider>

// CORRECT - gate on isReady wherever you need the client
function App() {
  const { isReady } = useMiden();
  if (!isReady) return <p>Loading…</p>;
  return <WalletView />;   // safe to call useMidenClient() below here
}
```

## FP2: Sequences Are Not Atomic (the client already serializes single calls) (HIGH)

**A single concurrent call is safe.** Every method except the documented `SYNC_METHODS`
is forwarded through a per-instance promise chain, so two overlapping calls queue rather
than racing. The source is explicit that an unserialized fallback "panics with 'RefCell
already borrowed' and poisons the instance", which is precisely why the chain exists. So
`sync(); await send({...})` does not crash.

What actually breaks is a **sequence you intended to be atomic**. The chain serializes each
call, not your group of them, so another caller can interleave between your steps and act
on state you were midway through changing.

```tsx
// FINE - each call queues behind the other, no crash
sync();
await send({ ... });

// WRONG - read-then-write with a gap another caller can slip into
const height = await client.getSyncHeight();
await doSomethingThatAssumes(height);   // height may be stale by now

// CORRECT - take the lock around the whole sequence
const { runExclusive } = useMiden();
await runExclusive(async () => {
  const height = await client.getSyncHeight();
  await doSomethingThatAssumes(height);
});
```

Built-in hooks already wrap their own sequences. Reach for `runExclusive` when you compose
several raw `useMidenClient()` calls that depend on each other, or mix manual client calls
with hook mutations.

**Build WASM objects inside the lock, and read primitives out before the block ends.** A
WASM handle is a pointer into the instance, and an exclusive operation running between the
moment you create one and the moment you use it can leave you holding a stale one.
`useSend` does both halves of this deliberately: it re-parses `options.to` into an
`AccountId` inside its exclusive block rather than passing one in, and it copies the
transaction id to a hex string *before* `applyTransaction`, which consumes the pointer
inside the result along with any child objects such as `TransactionId`. Carry values
across the boundary, not handles.

```tsx
await runExclusive(async () => {
  const id = AccountId.fromBech32(toAddress);   // build it in here
  const result = await client.newTransaction(id, request);
  const txId = result.executedTransaction().id().toHex(); // read it out
  await client.applyTransaction(result);        // pointer is gone after this
  return txId;                                  // a string survives; the handle would not
});
```

(Inside the SDK's own hooks the helper is `runExclusiveSafe`, which is
`runExclusive ?? runExclusiveDirect` - it keeps them serialized even with no
provider-supplied lock. From application code, `runExclusive` from `useMiden()` is the
one you want.)

**Three layers protect the client, and only the first covers every method.** Knowing
which one you are relying on tells you what a second browser tab can still do to you:

1. **In-process call chain.** The `WebClient` proxy queues WASM calls on a per-instance
   promise chain (`_serializeWasmCall`), including methods it does not wrap explicitly.
   The raw-bound `SYNC_METHODS` are the only exceptions. This is what stops
   "recursive use of an object detected".
2. **Web Locks.** Every call that writes the chain MMR or its tracked block headers holds
   one per-database Web Lock, **across tabs** and clients: the syncs (`syncState`,
   `syncChain`, `syncNoteTransport`), `importNoteFile` (`notes.import`),
   `fetchPrivateNotes` (`notes.fetchPrivate`) and `syncBeforeAccountCreation`, the sync
   of a store still at genesis that account creation (`newWallet`, `newFaucet`,
   `newAccount`, `newAccountWithSecretKey`) runs first. `syncBeforeAccountCreation` and
   account creation request and wait for the lock only on a store still at genesis, the
   only state in which that sync writes; past genesis they neither sync nor request it.
   A creation holds the lock only for that sync and releases it before it generates a
   key, stores the account or calls an external keystore's `insertKey`, so no callback
   of yours runs under the lock. Two clients interleaving those writes leave a store
   that fails every later sync and import with
   `inconsistent partial mmr: missing sibling for tracked leaf`.
   The lock is per store opened: a client that omits `storeName` opens
   `MidenClientDB_<network id>` for its node URL and takes the same lock as one that names
   that store, and clients on different default stores do not block each other. Such a
   call takes its place on the layer 1 chain when it is made and requests the lock
   when its turn comes (chain, then lock), so call order, `waitForIdle()` and
   `terminate()` treat it like any other call. While it waits for another client's lock,
   later calls on its own client wait behind it. Such a call waits at most 10 minutes
   from when it is made, then rejects with `Timed out after <ms> ms waiting for the sync lock of <store>`
   and its work never runs. A call of a sync joins its client's
   pending run of the *same* sync only while no other call has been queued on that client
   since the run; after one has, it starts a run of its own behind that call, so it never
   settles ahead of a call made before it. Every other call, the same sync on another
   client included, queues for the lock in turn. The exported `withSyncLock` takes this
   same lock and is not reentrant: its callback must not wait, directly or through any
   lock or queue, for anything that waits for a call on a client of the same store. That
   is any call on such a client, not only the calls above: one of them already queued on
   that client, an auto-sync for example, holds the client's chain while it waits for the
   lock the callback holds, and every later queued call on that client waits behind it. It is
   also any lock whose holder is waiting on such a call, such as `@miden-sdk/react`'s
   `runExclusive`, which `MidenProvider` holds across its init sync, or an application
   mutex around `_withInnerWebClient`. Every client on the store stalls until the
   waiting store-locked call's bound runs out and it rejects. With no Web
   Locks API it degrades to an in-process per-database chain. Two writes take no lock:
   the free `importStore` function, which replaces a whole store, so run it only while no
   client uses that store; and the genesis block header `createClient` stores in a store
   that has none.
3. **Cross-tab state change.** `client.onStateChanged(cb)` fires when another tab mutates
   the store, where `BroadcastChannel` exists. `MidenProvider` subscribes and refreshes the
   Zustand store so the UI re-renders; the client has already synced its own Rust state by
   then.

## FP3: COOP/COEP Headers - Only for the Multi-Threaded (MT) Build (HIGH)

COOP/COEP cross-origin-isolation is **not** a universal requirement. The web SDK ships four entry points along two axes (eager/lazy × ST/MT), and the isolation requirement depends entirely on the threading model:

- The **default** `@miden-sdk/react` (and `@miden-sdk/react/lazy`) and the **default** `@miden-sdk/miden-sdk` (and `/lazy`) are **single-threaded (ST)**. They ship single-threaded WASM that "loads in any browser context" with **no COOP/COEP requirement**. This is why the SDK's shipped example wallet runs full Miden client code (`MidenProvider`) importing the default `@miden-sdk/react` while using the bare `midenVitePlugin()` with no cross-origin isolation - ST simply does not need it.
- Only the **multi-threaded (MT)** variants - `@miden-sdk/react/mt`, `@miden-sdk/react/mt/lazy`, `@miden-sdk/miden-sdk/mt`, `@miden-sdk/miden-sdk/mt/lazy` (wasm-bindgen-rayon, ~3-5× faster local proving) - **require** the page to be cross-origin-isolated (`self.crossOriginIsolated === true`). Without `Cross-Origin-Opener-Policy: same-origin` + `Cross-Origin-Embedder-Policy: require-corp`, the browser refuses to construct `WebAssembly.Memory({ shared: true })` and the MT WASM fails to instantiate at module load.

So: pick ST (the default) and you need no headers at all; opt into MT only if you do local proving on a host whose headers you control.

If you DO opt into the MT build, enable isolation via the Vite plugin explicitly on any route that runs the MT client:

```ts
// in your app's vite.config.ts - only needed for the MT build
import { midenVitePlugin } from "@miden-sdk/vite-plugin";

export default defineConfig({
  plugins: [react(), midenVitePlugin({ crossOriginIsolation: true })],
});
```

Do not rely on the plugin's own default - `@miden-sdk/vite-plugin` defaults `crossOriginIsolation` to `false`. For MT you must pass `true` explicitly. For ST (the default build) leaving it `false` is correct - the example wallet uses bare `midenVitePlugin()` precisely because it is ST, and because `same-origin` COOP would nullify `window.opener` in the Para OAuth popups it pairs with via `paraVitePlugin()`.

For MT, COOP/COEP must also be set on the production server - the plugin covers only the Vite dev and preview servers, not your real production host. See `vite-wasm-setup` for per-host configs (Nginx, Vercel, Cloudflare).

**Gotcha (when isolation is on)**: Cross-origin-isolation breaks third-party iframes, external scripts without CORS, and OAuth popups. If a route must host those and cannot satisfy isolation, stay on the default ST subpaths (they need no isolation) or, if you genuinely need MT elsewhere, use `Cross-Origin-Embedder-Policy: credentialless` for weaker isolation that still allows most cross-origin resources, or scope the headers to only the MT routes. Do not enable isolation globally as a convenience.

## FP4: BigInt at the Low-Level WASM Boundary (HIGH)

The React SDK hooks (`useSend`, `useCreateFaucet`, `useMultiSend`, …) accept `bigint | number` for amounts and coerce to `bigint` internally - `SendOptions.amount` and `CreateFaucetOptions.maxSupply` are both typed `bigint | number`, and `useCreateFaucet` calls `BigInt(options.maxSupply)` before forwarding. So `number` does NOT fail at the hook layer.

**Nor does it fail at the high-level `MidenClient` resource API.** `SendOptions.amount` and `MintOptions.amount` on `client.transactions`, `FaucetCreateOptions.maxSupply` on `client.accounts.create`, and the swap / PSWAP amounts are all declared `number | bigint` in `api-types.d.ts`, and the resource impls coerce with `BigInt(...)` before crossing into WASM.

Strict `bigint` applies only at the **low-level request constructors** on `WasmWebClient` - `newSendTransactionRequest`, `newMintTransactionRequest`, `newSwapTransactionRequest`, … - whose Rust signatures take a `JsU64` with no coercion.

```tsx
// FINE at the React-SDK hook layer - number is coerced
await send({ from, to, assetId, amount: 1000 });
await createFaucet({ maxSupply: 1000000, ... });

// ALSO FINE - pass bigint directly (preferred; avoids precision loss above 2^53)
await send({ from, to, assetId, amount: 1000n });
await createFaucet({ maxSupply: BigInt(1000000), ... });

// REQUIRED at the low-level WasmWebClient request constructors - bigint only.
// (sender, target, faucetId, noteType, amount, recallHeight?, timelockHeight?)
await client.newSendTransactionRequest(fromId, toId, faucetId, noteType, 1000n);

// CORRECT - use parseAssetAmount for user input (decimal string → bigint)
import { parseAssetAmount } from "@miden-sdk/react";
const amount = parseAssetAmount(inputValue, 8);           // string → bigint
```

Prefer `bigint` everywhere anyway: a `number` above `2^53` loses precision before it ever reaches the coercion, so large supplies/amounts must be `bigint` or a decimal string parsed via `parseAssetAmount`.

**Gotcha**: `JSON.stringify` cannot serialize `bigint`. Use a custom replacer or convert to string first.

## FP5: Bech32 Network Mismatch (HIGH)

Bech32-encoded account IDs include the network. A devnet address on testnet points to a different or nonexistent account.

```tsx
// WRONG - hardcoding a bech32 address used across networks
const ADMIN = "mtst1qy35..."; // this is network-specific! (mtst testnet, mdev devnet, mm mainnet)

// CORRECT - use hex format for cross-network compatibility
const ADMIN = "0x1234567890abcdef";

// CORRECT (React SDK) - derive bech32 per network
account.bech32id();          // installed on Account.prototype by @miden-sdk/react
toBech32AccountId(hexOrId);  // exported helper, same network inference

// CORRECT (raw SDK) - @miden-sdk/miden-sdk has no bech32id
accountId.toBech32(NetworkId.testnet(), AccountInterface.BasicWallet);
AccountId.fromBech32("mtst1...");
```

`bech32id()` is **not** SDK API: `@miden-sdk/react` patches it onto `Account.prototype` at startup. Calling it on an `Account` obtained straight from `@miden-sdk/miden-sdk`, without the React SDK loaded, is a `TypeError`.

Both hex and bech32 formats work in all hooks. Prefer hex for constants, bech32 for display.

**Gotcha: the HRP is inferred from the endpoint URL, not from the chain.** `bech32id()` (and `toBech32AccountId()`) read `client.endpoint()` from the provider's client, the URL of the node it was created against, lowercase it, and look for substrings in this order: `devnet` or `mdev` -> devnet, `mainnet` -> mainnet, `testnet` or `mtst` -> testnet, `localhost` or `127.0.0.1` -> devnet. An unset `rpcUrl` is not a gap here: the client defaulted to testnet and reports that endpoint.

**Anything matching none of them is mainnet (`mm`)**, and every call made before `MidenProvider` has a client renders the hex ID. `MidenConfig.rpcUrl` resolves only the shorthands `"mainnet"`, `"testnet"`, `"devnet"` and `"localhost"` / `"local"` to concrete URLs and passes any other value through verbatim, so a private or self-hosted RPC endpoint whose hostname names no network formats mainnet (`mm`) addresses; set `MidenConfig.network` when that host is not mainnet.

If you run a custom network, set `MidenConfig.network` or render bech32 yourself with `AccountId.toBech32(networkId, ...)` where you control the network mapping. An unnamed host is mainnet, not hex.

The three real HRPs are `mtst` (testnet), `mdev` (devnet) and `mm` (mainnet); a custom
network supplies its own through `NetworkId::custom`. **There is no `miden1` prefix** -
it is the plausible-looking guess an agent reaches for when it has not checked, and
nothing in the SDK produces it. `packages/react-sdk/test/accountBech32.test.ts` pins all
three real prefixes.

## FP6: Auto-Sync Side Effects (MEDIUM)

Default `autoSyncInterval` is 15000ms (15 seconds). Each sync triggers re-renders in useAccounts, useAccount, useNotes, etc.

```tsx
// PROBLEM - form resets every 15 seconds because parent re-renders
<MidenProvider config={{ rpcUrl: "testnet" }}>
  <SendForm />  {/* re-renders on every sync */}
</MidenProvider>

// SOLUTION 1 - preferred: use stable keys and memoization
const MemoizedForm = React.memo(SendForm);

// SOLUTION 2 - pause sync for the duration of a sensitive interaction
const { pauseSync, resumeSync, isPaused } = useSyncControl();

// SOLUTION 3 - last resort: disable auto-sync entirely and drive it yourself
<MidenProvider config={{ rpcUrl: "testnet", autoSyncInterval: 0 }}>
```

**Prefer `useSyncControl()` over `autoSyncInterval: 0` for transient stability.** It flips a store flag that only the auto-sync interval consults, so **manual `useSyncState().sync()` still works while paused** and you do not have to rebuild your own sync loop. It is also the right lever during long local proving, where a sync would otherwise compete for the WASM queue. `autoSyncInterval: 0` is a construction-time decision you cannot undo without remounting the provider (any value `<= 0` disables the interval).

## FP7: IndexedDB State Loss, Including From Your Own SDK Upgrade (HIGH)

The client persists accounts, keys, notes and transaction history in IndexedDB. There are **three** distinct ways to lose all of it, and the last two are under your control:

1. **The user or the browser deletes it** - "Clear site data", private browsing, storage pressure.
2. **The one-time clear when upgrading from an SDK older than 0.17.0.** From 0.17.4 the store is kept across SDK upgrades, and a schema change migrates the existing data in place. The first open by 0.17.4 or later clears, once, a store last written by a client older than 0.17.0 (a 0.17.0 release candidate included) or carrying no client version; a store any 0.17.0 or later client wrote is kept. Earlier SDKs reset the store on every minor or major version bump.
3. **The one-time clear when upgrading to protocol 1.0 (SDK 0.19).** The first open by 0.19 clears every store an earlier SDK wrote, whatever its client version, because protocol 1.0 runs on new networks and changed the encoding of the block headers. The secret keys in the store are cleared with everything else.

**Upgrading a userbase from a pre-0.17.0 SDK, or from any SDK before 0.19 to 0.19, destroys every locally-stored account, key and note on every user's device.** Nothing prompts, nothing warns, and the user's wallet is simply gone on next load.

From 0.17.4 the SDK does not open a store a newer SDK wrote (one with a newer store schema): client creation fails with `Failed to initialize IdxdbStore: IndexedDB store "..." was written by a newer Miden client ...`, and nothing in the store is deleted. Rolling an app back to a 0.17.4 or later SDK with an older store schema therefore fails for every user who already ran the newer one, until you roll forward again or they clear the site's data.

Mitigations:

- **A store written before 0.19 cannot be carried across.** Its data belongs to networks that no longer exist, and `importStore` refuses a dump exported before 0.19, as it refuses one from a newer SDK. Export/import is for backups and moving a store between devices on 0.19 or later, but it is deprecated: create the client with the right `storeName` and manage store instances, or export only the state you need through the typed APIs. The surface is `useExportStore()` / `useImportStore()` in `@miden-sdk/react`, backed by the standalone `exportStore(storeName)` / `importStore(storeName, dump)` from `@miden-sdk/miden-sdk`. Per-object export/import also exists on the high-level client (`accounts.export` / `accounts.import`, `notes.export` / `notes.import`).
- Warn users that clearing browser data deletes their wallet.
- Consider external signers (Para, Turnkey, wallet adapters) for production - the key material lives outside the browser store, so only cached chain state is lost.
- Each signer identity gets its own database (`MidenClientDB_<storeName>`), so `SignerContextValue.storeName` must be unique per user.

Verify before relying on this: `crates/idxdb-store/src/ts/schema.ts`, the `version(8)` and `version(17)` cutovers and `MIGRATION_BASELINE`, and `refuseUnkeptDump` in `import.ts`.

## FP8: Vite Configuration Requirements (MEDIUM)

The `@miden-sdk/vite-plugin` package handles all Miden-specific Vite config. The recommended pattern for any new Miden app is:

```ts
import { midenVitePlugin } from "@miden-sdk/vite-plugin";

export default defineConfig({
  // ST (default build): bare plugin is enough - no isolation needed
  plugins: [react(), midenVitePlugin()],

  // MT build only: opt into cross-origin isolation
  // plugins: [react(), midenVitePlugin({ crossOriginIsolation: true })],
});
```

`midenVitePlugin()` handles WASM loading (esnext build target, top-level await), pre-bundling exclusion (`optimizeDeps.exclude`), package deduplication, a gRPC-web RPC proxy, and - when `crossOriginIsolation: true` is passed - emits the COOP `same-origin` + COEP `require-corp` headers the **MT** build requires for `SharedArrayBuffer` on both the dev `server` and the `preview` server.

It accepts **five** options, all with source defaults that work for the ST build:

| Option | Source default | Purpose |
|--------|----------------|---------|
| `wasmPackages` | `["@miden-sdk/miden-sdk"]` | Packages to alias, dedupe, and exclude from pre-bundling |
| `crossOriginIsolation` | `false` | Emit COOP `same-origin` + COEP `require-corp` on the dev **and** preview servers. Set `true` only when importing the MT variants (`/mt`, `/mt/lazy`) |
| `rpcProxyTarget` | `"https://rpc.testnet.miden.io"` | gRPC-web dev-proxy target; `false` disables the proxy. Only applied when `command === "serve"` |
| `rpcProxyPath` | `"/rpc.Api"` | Path prefix the proxy intercepts |
| `preserveSymlinks` | `false` | Set Vite's `resolve.preserveSymlinks`; leave `false` for pnpm's default layout and enable only for linked local checkouts (`file:` / `link:`) that require symlinked paths kept |

For the **default single-threaded build**, leave `crossOriginIsolation` at its `false` default - the ST WASM loads in any browser context and needs no headers. Pass `crossOriginIsolation: true` **only** when you opt into the multi-threaded variants for local proving; without the headers the MT WASM can't construct shared memory and fails to instantiate. The shipped example wallet uses bare `midenVitePlugin()` because it is ST (and because isolation would break the Para OAuth popups it pairs with via `paraVitePlugin()`) - see FP3. For an MT production deployment, set the same COOP/COEP headers at your real production host - the plugin only injects them into the Vite dev and preview servers. See `vite-wasm-setup` for host-specific configs.

## FP9: React StrictMode Double-Init (LOW)

React StrictMode double-invokes effects in development (since React 18; the React SDK's peer dep is `react >= 18.0.0`). MidenProvider guards against this, but direct low-level `createClient()` calls will initialize twice.

Naming: `@miden-sdk/miden-sdk` exposes a high-level `MidenClient` wrapper class (the recommended entry point) and a low-level client re-exported as `WasmWebClient` - an `@internal` export used mainly by integration tests, whose type declaration explicitly says "Use MidenClient instead." (The class is named `WebClient` in source and re-exported under the alias `WasmWebClient`.) The React SDK does its own low-level init by importing that internal client locally as `WebClient` (`import { WasmWebClient as WebClient } from "@miden-sdk/miden-sdk"`). For manual low-level setup you would call `WasmWebClient.createClient(...)`, but prefer `MidenProvider` (or the high-level `MidenClient`) so init is guarded.

```tsx
// WRONG - manual low-level client creation in useEffect
useEffect(() => {
  const client = await WasmWebClient.createClient(url); // called twice in dev
}, []);

// CORRECT - always use MidenProvider
<MidenProvider config={{ rpcUrl: "testnet" }}>
```

If you genuinely need the low-level constructors, these are the current signatures. Note the `observability` bag and the arguments after it, and that there is **no debug-mode argument** anywhere (nor a `ClientOptions.debugMode`):

```ts
WasmWebClient.createClient(
  rpcUrl, noteTransportUrl, seed, network,
  logLevel, useWorker = true, observability,
  feeFaucetId, noteTransportMaxRetries, noteTransportRetryIntervalMs
): Promise<WebClient>

WasmWebClient.createClientWithExternalKeystore(
  rpcUrl, noteTransportUrl, seed, storeName,
  getKeyCb, insertKeyCb, signCb,
  logLevel, useWorker = true, observability,
  feeFaucetId, noteTransportMaxRetries, noteTransportRetryIntervalMs
): Promise<WebClient>
```

`observability` is `{ observer?: (observation: object) => void, observeSensitive?: boolean }`. The fourth positional argument is the store name in both; `createClient` documents it as `network` and `createClientWithExternalKeystore` as `storeName`, but it is the same slot and the same meaning - set it when several clients share one browser. The last three mirror the `ClientOptions` fields of the same names; the two retry options throw a `TypeError` when out of range (0 to 10 and 0 to 60000, and at most 120000 ms of total computed backoff, `interval * (2^retries - 1)` with an omitted value at its default). The retries run inside the client's serialized call, so a slow or rate-limiting transport blocks other client calls until the send finishes; a non-zero service `retry-after` replaces the computed delay with no upper bound and a zero one falls back to it. `noteTransportMaxRetries: 0` bounds a send to one attempt, which suits a latency-sensitive UI.

## FP10: outputNotes() Includes the Fee Note (CRITICAL - fails silently)

On any chain whose verification base fee is non-zero, `outputNotes()` returns one more note than the transaction created: the fee note. Nothing throws. Code that reads `getNote(0)`, counts `numNotes()`, or iterates the list is looking at a list one longer than it expects. This is the one 0.16 change that fails silently rather than loudly.

```tsx
// WRONG - index 0 may be the fee note, and numNotes() is one too many
const note = executed.outputNotes().getNote(0);
const count = executed.outputNotes().numNotes();

// CORRECT on ExecutedTransaction - split accessors exist.
// userOutputNotes() returns a plain OutputNote[]; feeNote() returns
// OutputNote | undefined (undefined when the transaction paid no fee).
const note = executed.userOutputNotes()[0];
const count = executed.userOutputNotes().length;
const fee = executed.feeNote();
```

`TransactionRecord` and `TransactionSummary` have **no** split accessor: both expose only `outputNotes(): OutputNotes`. If you read it on either, filter or account for the extra note yourself. The summary of a multisig is the exception: a multisig pays the fee after it has checked the signatures, so its summary has no fee note and binds a max fee instead. The fee note is identified by its note script root, not by the `0xfee` note tag (which is a plain `u32` any caller-supplied note can carry).

## FP11: transactions.list({ expiredBefore }) Now Throws (HIGH)

`TransactionFilter.expiredBefore()` and the `{ expiredBefore: number }` query shape were removed in 0.16; expiry is decided during state sync instead. TypeScript callers get a type error, JavaScript callers get a throw.

It throws rather than falling through because the unrecognised-shape fallback is `TransactionFilter.all()` - a caller asking for the expired subset in order to discard or retry it would otherwise silently receive *every* stored transaction, which is the wrong direction to fail.

```tsx
// WRONG - throws
await client.transactions.list({ expiredBefore: height });

// CORRECT - list uncommitted, then compare expiry yourself
const txs = await client.transactions.list({ status: "uncommitted" });
const expired = txs.filter((t) => t.expirationBlockNum() < height);
```

It throws only where the filter was actually applied: a query that also carries `status` or `ids` is served by those, and an undefined `expiredBefore` still means "no filter".

## FP12: sendPrivate Requires an Inclusion Proof (HIGH)

`client.notes.sendPrivate({ note, to, inclusionProof })` requires a `NoteInclusionProof`. The transport verifies it and the recipient scans from the block the proof names. The proof exists once the creating transaction is committed and this client has synced past that block.

For one of this client's own output notes, `sendPrivateOutput({ noteId, to })` reads the stored proof and throws if sync has not produced it yet. Call it after the transaction commits.

`NoteInclusionProof.mockAtBlock(blockNum)` builds an empty-path proof. The published package includes it because that build enables the `testing` feature. The mock transport accepts it. A real node rejects it.

```tsx
await client.notes.sendPrivate({ note, to, inclusionProof });

await client.notes.sendPrivateOutput({ noteId, to });
```

A rejection from either is final. The SDK keeps no queue, and neither `sync()` nor `syncNoteTransport()` sends the note again; only transient transport failures are retried, inside the call (`noteTransportMaxRetries` / `noteTransportRetryIntervalMs` on `ClientOptions`, at most 120000 ms of backoff in total). Those retries hold the client's serialized call, and the React provider lock in the hooks, so other calls wait until the send finishes. Keep the note id and send the same note again: delivery is idempotent by note id. The React hooks report the same situation as a `PrivateNoteDeliveryError` and retry it with `useResendPrivateNotes`.

Related: `notes.fetchPrivate({ mode: "all" })` is gone. `fetchPrivate()` takes no arguments and always fetches incrementally from the stored cursor; historical notes for a newly tracked tag are backfilled by `sync()`, so after adding a tag just sync.

## FP13: Foreign-Account State Is Read at the Reference Block (HIGH)

A foreign account's state and witness are fetched against the transaction's own reference block, and the vault entries and storage-map keys the foreign code reads are resolved during execution as per-asset and per-key witnesses. Nothing is prefetched: `foreignAccountInputs` and `ForeignAccount.prefetched` were removed in 0.17 along with the upstream types behind them.

**The reference block must be one the node still serves account state for.** Nodes keep a bounded window of account history (50 blocks at the time of writing), and the reference block is the sync height of the client. A client that is far behind the tip therefore fails naming the account and the block, and there is no way to carry the state along with the request. Sync before executing. A multisig proposal executes at the tip too, where miden-client tracks the bound block of the auth args (multi-party-signing R0).

```tsx
const foreign = ForeignAccount.public(id, storageRequirements);
const request = builder
  .withCustomScript(script)
  .withForeignAccounts(new ForeignAccountArray([foreign]))
  .build();
```

Second trap: **only the accounts you name are declared.** This does not discover the accounts a transaction loads on its own, such as faucets whose asset callbacks it triggers.

## FP14: transactions.preview Rejects When Already Authorized (MEDIUM)

`transactions.preview(...)` returns a `TransactionSummary` **only while authorization is pending** - when the account's auth procedure aborts with the unauthorized event, for example a multisig below its signing threshold. That payload is what out-of-band signing flows need.

If the transaction is already fully authorized it executes successfully, no summary is produced, and the call rejects with an error carrying `code: "TRANSACTION_ALREADY_AUTHORIZED"` (on Node.js the code prefixes the error message). Submit it with `transactions.execute(...)` instead. Earlier versions synthesized a summary from the executed transaction on success, so this is a behavior change, not just a new error: `preview` is not a general dry run.

## FP15: useAccounts().faucets Is Always Empty (MEDIUM)

`useAccounts()` returns `{ accounts, wallets, faucets, isLoading, error, refetch }`, but `wallets` is an alias of `accounts` and `faucets` is a hardcoded empty array. Filtering faucets through that field silently yields nothing.

```tsx
// WRONG - always []
const { faucets } = useAccounts();

// CORRECT - classify from the account list yourself
const { accounts } = useAccounts();
const faucets = accounts.filter((a) => a.isFaucet());
```

## FP16: The Web Worker Shim Silently Downgrades Callback Provers (HIGH - fails silently)

`useWorker` defaults to **`true`**: the client spawns a Web Worker and dispatches WASM calls to it, keeping the main thread responsive. That is the right default in browsers and extensions - but the worker boundary serializes the prover argument via `TransactionProver.serialize()`, and **that format has no encoding for `newCallbackProver(jsFn)`, so it silently downgrades to the local prover.** Your callback never fires, the transaction still proves, and nothing errors.

```tsx
import { TransactionProver } from "@miden-sdk/miden-sdk";

// WRONG - the worker serializes this prover, loses the callback, proves locally
const prover = TransactionProver.newCallbackProver(nativeProveFn);
<MidenProvider config={{ rpcUrl: "testnet" }}>

// CORRECT - opt out of the worker so the prover handle reaches WASM intact
<MidenProvider config={{ rpcUrl: "testnet", useWorker: false }}>
```

Set `useWorker: false` when:

- You pass a prover built with `TransactionProver.newCallbackProver(jsFn)` - a native iOS/Android prover behind a Capacitor plugin, or any other JS-side prover bridge.
- You are embedding in a single-WebView native shell (Capacitor host, Tauri, Electron preload), where the UI thread is not competing with WASM anyway.

`MidenConfig.useWorker` is forwarded to both `createClient` and `createClientWithExternalKeystore`.

Four companions to the same boundary:

- **`lastAuthError()` returns `null` under the worker.** The sign callback still fires under the worker, because it is proxied back to the main thread, but signing runs in the worker's WASM keystore while the accessor reads the main-thread instance, which never signed. Only the accessor misses the error, so if you need the signal, set `useWorker: false`. On the Node binding it always returns `null`, because signing goes through the filesystem keystore rather than a JS callback. Read it under your own lock: it is one of the raw-bound `SYNC_METHODS`, so unlike a forwarded async method it does not join `_serializeWasmCall`, and it takes a shared WASM borrow that can still lose the race against an in-flight call. The `keystore` getter has the same shape.
- **Keystore callbacks wait on the main thread.** Under the worker, each `getKey`, `insertKey` and `sign` call is proxied to the main thread, and the worker gives `getKey` and `insertKey` 30 seconds by default while `sign` waits without a limit. Set `ClientOptions.callbackTimeoutMs` to put one limit on all three, rounded up to a whole millisecond (`0` removes them all). A negative, non-finite or non-number value, or one greater than 2147483647, throws `TypeError` at creation. A batch signs while it is built, so one failed or timed out `sign` fails the whole batch, and a stalled `sign` with no limit holds the batch and leaves later worker calls in the queue. If a signer can stall, set a finite value such as `callbackTimeoutMs: 120000`. See the [complete contract](https://github.com/0xMiden/web-sdk/blob/main/crates/web-client/README.md#keystore-callback-timeouts).
- **`usePreview()` runs the VM on the main thread regardless.** It is not offloaded to the worker (matching the client's `executeForSummary`), so it blocks the UI for its whole duration and queues other client calls behind it. Budget for that in a confirmation flow; do not assume the worker is absorbing it.
- **A batch in the worker still holds the client.** `submitNewTransactionBatch` is forwarded to the worker, so `transactions.batch`, `submitBatch` and `useBatch` leave the page's main thread free while every transaction is proven, but the whole batch occupies the client: other client calls queue behind it until it settles. A batch forwarded to the worker also does not surface its auth error through `lastAuthError()`, for the reason given above. With `useWorker: false`, without `Worker` support, or on a mock client, the batch proves on the main thread and blocks the UI, so keep batches small there.

**Config cannot carry a prover instance.** Neither `ClientOptions.proverUrl` nor the React
SDK's `ProverTarget` / `ProverConfig` has an arm that accepts a `TransactionProver`. The
raw client takes `proverUrl?: "local" | "mainnet" | "devnet" | "testnet" | (string & {})`, and
`ProverTarget` widens that to `"local" | "localhost" | "mainnet" | "devnet" | "testnet" | string |
{ url, timeoutMs? }`, with `ProverConfig` adding `{ primary, fallback }` around it - every
arm is a URL or a name, never a handle. So a callback prover cannot be supplied through
config at all; it has to be passed at the call that proves, which is why the
`useWorker: false` requirement above is unavoidable rather than a default worth changing.

Verify: `crates/web-client/js/index.js`, `crates/web-client/js/client.js`, `packages/react-sdk/src/hooks/usePreview.ts`.

## FP17: Branch on `error.code`, Never on Message Text (MEDIUM)

Errors carry machine-readable codes; message strings are not a stable API.

- Assigned by the React SDK (`MidenError`, the closed `MidenErrorCode` union): `WASM_CLASS_MISMATCH`, `WASM_POINTER_CONSUMED`, `WASM_NOT_INITIALIZED`, `WASM_SYNC_REQUIRED`, `SEND_BUSY`, `OPERATION_BUSY`, `BATCH_BUSY`, `STALE_CLIENT`, `UNKNOWN`.
- Assigned by the Rust client and thrown out of WASM (`WasmErrorCode`): `TRANSACTION_ALREADY_AUTHORIZED`. This list is deliberately **not** exhaustive of what the client can emit - `CodedError.code` carries a `(string & {})` arm so codes from a newer client stay assignable. Handle the ones you care about and fall through on the rest.

```tsx
import type { CodedError } from "@miden-sdk/react";

try {
  await preview({ ... });
} catch (e) {
  const err = e as CodedError;
  if (err.code === "TRANSACTION_ALREADY_AUTHORIZED") {
    await execute({ ... }); // nothing to authorize - just submit it
  }
}
```

**Gotcha - on Node the code prefixes the message** (`"TRANSACTION_ALREADY_AUTHORIZED: …"`) instead of being a property, because the napi bindings cannot attach one. Code written as `err.code === …` works in the browser and silently never matches under Node.

**`WASM_CLASS_MISMATCH` almost always means multiple copies of `@miden-sdk/miden-sdk` are bundled**, not that you passed the wrong type. The code is raised from a raw message matching `_assertClass` or `expected instance of`, which is what an object built by one copy looks like when handed to another. Its own message says so and names the fix: `resolve.dedupe` + `optimizeDeps.exclude` for the package - which `midenVitePlugin()` already does (FP8). Pin `@miden-sdk/miden-sdk` and `@miden-sdk/react` to the same exact version too, rather than to ranges that can drift apart.

## FP18: The Eager Entry Hangs Under Capacitor and SSR (MEDIUM)

The default browser entry (`@miden-sdk/miden-sdk`, `@miden-sdk/react`) awaits WASM at **module top level**, which is why any wasm-bindgen constructor is safe to call on the next line with no readiness gate. That top-level await is a liability in two hosts:

- **Capacitor / WKWebView**: the `capacitor://localhost` scheme handler hangs module evaluation on top-level await indefinitely. Verified empirically - the same TLA in a dApp-browser WKWebView over vanilla HTTPS resolves in under 100 ms, so it is the custom scheme, not WKWebView itself.
- **Next.js / SSR**: top-level await blocks server-side module evaluation.

Import `@miden-sdk/miden-sdk/lazy` (or `@miden-sdk/react/lazy`) there. Identical API surface, no top-level await; callers await `MidenClient.ready()` before touching wasm-bindgen types. Under `@miden-sdk/react` the provider's `isReady` already is that gate, so a lazy entry costs you nothing extra.

Verify: `crates/web-client/js/eager.js`.

## Removed or Changed in 0.19 (check these first when upgrading from 0.18)

- The SDK runs protocol 1.0 and works only with a node of the matching version.
- The protocol hashes with Eidos. `Rpo256` and `Poseidon2` are removed: compute auth arguments, note arguments and public key commitments with `Eidos.hashElements`, and an `InnerNodeInfo` value with `Eidos.merge(left, right)`.
- Falcon keys (`AuthScheme.Falcon`) sign with Falcon-512 over Eidos, and every public key commitment is an Eidos hash. The same Falcon or ECDSA key, including a seeded one, derives a different account than in 0.18, and an external signer must sign with Falcon-Eidos. A Falcon secret key serialized by 0.18 still deserializes, but as an Eidos key with a different public key commitment.
- `TransactionProver.newLocalProver()` proves with Eidos.
- The first open clears the IndexedDB store an earlier SDK wrote, secret keys included, and `importStore` refuses a dump an earlier SDK exported. See FP7.
- Bytes an earlier SDK serialized do not deserialize. `serialize()` / `deserialize()` use protobuf messages for `Account`, `Note`, `NoteScript`, `AccountPatch`, `AccountStoragePatch`, `AccountVaultPatch`, `TransactionRequest`, `SyncSummary`, `ProvenTransaction`, `TransactionSummary`, `SigningInputs`, `TransactionResult` and `TransactionStoreUpdate`, and so do the mock chain and mock note transport bytes. A wallet or external signer (Para, Turnkey) must decode with the same SDK version as the dApp: `SigningInputs` from a 0.18 dApp do not decode in 0.19.
- `TransactionProver.newCallbackProver(jsFn)` and the native `miden-mobile-prover` receive the protobuf message of a `TransactionWitness` and return the protobuf message of a `ProvenTransaction`. Rebuild a native prover from 0.19.
- `Signature.toPreparedSignature(message)` throws when the public key of an ECDSA signature cannot be recovered from the signature and `message`.
- `BasicFungibleFaucetComponent.externalLink()` is now `externalUri()`.
- `TransactionArgs.adviceInputs()` no longer holds the recipients of the expected output notes or the signatures. Read them with `outputNoteRecipients()` and `signatures()` (`BoundSignature[]`).
- Chain-anchored execution is removed: `ChainAnchor`, `transactions.captureAnchor`, `WebClient.chainAnchorForRequest` / `executeTransactionAt` / `executeForSummaryAt`, the `anchor` option of `preview` / `executeRequest` / `submit` / `usePreview` / `useTransaction`, `useChainAnchor` and the `INVALID_CHAIN_ANCHOR` code. A transaction always executes at the sync height of the client. A multisig proposal already executes at the tip; a summary that binds the reference block reproduces only at the sync height it was derived at. See the `multi-party-signing` skill, which replaces `chain-anchored-execution`.
- `client.accounts.import(id)`, `WebClient.importAccountById()` and `useImportAccount({ type: "id" })` read the account at the client's sync height. Call `syncState()` after the account is created and before importing it.
- A multisig summary binds a max fee, and it no longer includes the fee note; `userParams()` now has 6 elements instead of 7 (approval expiration at `[0]`, max fee at `[1]`, salt at `[2..6]`). Without a max fee in the auth args the auth procedure estimates it on each execution, and a proposal reproduces its summary at a later block only while the estimate comes out the same. Set one with `client.withEstimatedMaxFee(request, summary, { feeMarginPercent })` or the `maxFee` option of `feeAwareTransactionRequestBuilder` and `withFeeAwareAuth`. A multisig preview does not reach the fee payment. See the `multi-party-signing` skill.
- MASM: `fee::pay_fee` takes `[num_extra_cycles, CONVERSION_INFO, serial_number_block, initial_nonce]` and returns `[fee_amount, total_sponsored_fee_amount]`. A custom auth component that calls it must pass the account nonce from before the transaction and drop two values.
- The IndexedDB store has a new `transactionLogs` table. A store that this version opened cannot be opened by an earlier SDK.

## Removed or Changed in 0.16 (check these first when upgrading from 0.15)

- `ClientOptions.debugMode` removed; `WasmWebClient.createClient*` no longer take a trailing `debugMode` argument.
- `FungibleAsset.withCallbacks(flag)` removed. The flag is an immutable property of the issuing faucet's account id; `FungibleAsset.callbacks()` still reports it.
- `TransactionSummary.salt()` replaced by `userParams()` (the user-defined field elements the summary commitment binds).
- `ExecutedTransaction.accountDelta()` and `TransactionStoreUpdate.accountDelta()` replaced by `accountPatch()`, exposing the absolute-valued `AccountPatch` / `AccountStoragePatch` / `AccountVaultPatch`. `TransactionSummary.accountDelta()` remains relative. `AccountStorageDelta` was removed.
- `AccountComponent.createNetworkAuth` renamed to `createNetworkAuthComponents(NoteScriptFee[], feeFaucetId)`, which returns an **array**. Add every returned component to the builder with `AccountBuilder.withComponent`. Since 0.17 `feeFaucetId` must be the chain's own (`client.feeFaucetId()`, the faucet `client.protocolConfig()` names): the node never runs network transactions for an account whose fee asset differs from the chain's protocol configuration, and the notes sent to it silently go unconsumed.
- MASM: note scripts calling `basic_wallet::add_assets_to_account` must switch to `basic_wallet::move_note_assets_to_account` (a stale script fails to compile with `undefined item 'add_assets_to_account'`). Account-component procedures now require `@account_procedure`, and transaction scripts use `@transaction_script pub proc main`.
- `newConsumeTransactionRequest` is async and takes the consuming account as a second argument. `newPswapConsumeTransactionRequest` and `newPswapCancelTransactionRequest` are async too (parameters unchanged). Code going through `client.transactions.consume(...)` / `consumeAll(...)` or the `useConsume` hook is unaffected.
- `TransactionProver.newLocalProver()` now produces Poseidon2 proofs, matching the client's own default prover instead of the prover crate's Blake3 default. Expect local proving to take roughly 1.6-2.6x longer. This is an alignment, not a regression - do not go hunting for a performance bug.
- Transaction submissions encrypt their private inputs. Nodes that unseal them reject plaintext submissions and older nodes reject sealed ones, so **client and node must be upgraded together**.
- `ClientOptions.observer` / `observeSensitive` are new and construction-only. Only the literal boolean `true` enables `observeSensitive` (a truthy `"true"` from an env var reads as off), the resolved value is sealed non-writable, and enabling it logs a one-time console warning. When off, the `sensitive` key is **absent** from the observation, so `"sensitive" in observation` distinguishes "not enabled" from "enabled with nothing to report".

## Quick Reference

| # | Pitfall | Severity | One-Line Rule |
|---|---------|----------|---------------|
| FP1 | Readiness is per hook | CRITICAL | Query hooks self-heal when `isReady` flips; `useMidenClient()` throws on render, so gate that one. `loadingComponent` is not a gate |
| FP2 | Sequences are not atomic | HIGH | Forwarded async calls serialize themselves (raw-bound `SYNC_METHODS` do not); wrap multi-call sequences in `runExclusive()` |
| FP3 | COOP/COEP | HIGH | Default ST build needs no headers; required ONLY for the `/mt` build |
| FP4 | BigInt | HIGH | Hooks and the high-level `MidenClient` coerce `number`; strict `bigint` only at the low-level request constructors |
| FP5 | Bech32 mismatch | HIGH | Match network in rpcUrl and addresses; the HRP is inferred from `client.endpoint()`, and an unrecognised endpoint is mainnet (`mm`) |
| FP6 | Auto-sync | MEDIUM | Default 15000ms; prefer `useSyncControl()` over `autoSyncInterval: 0` |
| FP7 | IndexedDB loss | HIGH | Upgrading from a pre-0.17.0 SDK clears the store once and its export cannot be imported; a newer SDK's store and export are refused |
| FP8 | Vite config | MEDIUM | `midenVitePlugin()` has five options; bare call is right for ST, `crossOriginIsolation: true` only for `/mt` |
| FP9 | StrictMode | LOW | Use MidenProvider, not manual `WasmWebClient.createClient()`; there is no debug-mode argument |
| FP10 | Fee note in `outputNotes()` | CRITICAL | The list is one longer on a fee-charging chain; use `userOutputNotes()` / `feeNote()` on `ExecutedTransaction`, filter manually elsewhere |
| FP11 | `expiredBefore` removed | HIGH | `transactions.list({ expiredBefore })` throws; use `{ status: "uncommitted" }` + `expirationBlockNum()` |
| FP12 | `sendPrivate` inclusion proof | HIGH | Pass a `NoteInclusionProof`, or `sendPrivateOutput` after the note commits; a rejected send is final, so send it again yourself |
| FP13 | Foreign-account inputs | HIGH | Pinned to one block; do not sync between fetching and executing |
| FP14 | `preview` already authorized | MEDIUM | Summary only while auth is pending; otherwise rejects `TRANSACTION_ALREADY_AUTHORIZED` |
| FP15 | `useAccounts().faucets` | MEDIUM | Always empty; classify from `accounts` with `isFaucet()` |
| FP16 | Worker shim | HIGH | `useWorker` defaults `true` and silently downgrades a callback prover - set `false` when you supply one |
| FP17 | Error handling | MEDIUM | Branch on `error.code`, never message text; `WASM_CLASS_MISMATCH` means two copies of the core |
| FP18 | Eager entry | MEDIUM | Use `/lazy` under Capacitor and SSR - top-level await hangs there |
