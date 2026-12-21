# @miden-sdk/miden-sdk

## Start here

```bash
npm create @miden-sdk@latest
```

Run that once in your project. Miden is pre-1.0 and its API moves between minor
versions, so an AI coding agent working from training data will write code for a
version you are not on. Every `@miden-sdk/*` package ships an `AGENTS.md` and
task-scoped `skills/` inside its tarball, matched to the exact version in your
lockfile - this command is what points your agent at them, by writing the
pointers into your own `AGENTS.md` and `CLAUDE.md`. It is idempotent, so re-run
it after an upgrade.

Prefer to wire it up by hand? The block to paste is [below](#for-ai-coding-agents).

Starting from nothing rather than adding to an existing app?
[`0xMiden/agentic-template`](https://github.com/0xMiden/agentic-template)
scaffolds the whole stack with this already done.

## Overview

The `@miden-sdk/miden-sdk` is a comprehensive software development toolkit (SDK) for interacting with the Miden blockchain and virtual machine from within a web application. It provides developers with everything needed to:

- Interact with the Miden chain (e.g. syncing accounts, submitting transactions)
- Create and manage Miden transactions
- Run the Miden VM to execute programs
- Generate zero-knowledge proofs using the Miden Prover (with support for delegated proving)
- Integrate Miden capabilities seamlessly into browser-based environments

Whether you're building a wallet, dApp, or other blockchain-integrated application, this SDK provides the core functionality to bridge your frontend with Miden's powerful ZK architecture.

> **Note:** This README provides a high-level overview of the web client SDK.
> For more detailed documentation, API references, and usage examples, see <https://docs.miden.xyz/builder/tools/clients/web-client/>.

### SDK Structure and Build Process

This SDK is published as an NPM package, built from the `web-client` crate. The `web-client` crate is a Rust crate targeting WebAssembly (WASM), and it uses `wasm-bindgen` to generate JavaScript bindings. It depends on the lower-level `rust-client` crate, which implements the core functionality for interacting with the Miden chain.

Both a `Cargo.toml` and a `package.json` are present in the `web-client` directory to support Rust compilation and NPM packaging respectively.

The build process is powered by a custom `rollup.config.js` file, which orchestrates three main steps:

1. **WASM Module Build**: Compiles the `web-client` Rust crate into a WASM module using `@wasm-tool/rollup-plugin-rust`, enabling WebAssembly features such as atomics and bulk memory operations.

2. **Worker Build**: Bundles a dedicated web worker file that enables off-main-thread execution for computationally intensive functions.

3. **Main Entry Point Build**: Bundles the top-level JavaScript module (`index.js`) which serves as the main API surface for consumers of the SDK. This module also imports `wasm.js`, which
   provides a function to load the wasm module in an async way. Since there's a [known issue](https://github.com/wasm-tool/rollup-plugin-rust?tab=readme-ov-file#usage-with-vite)
   with vite, there's a check to avoid loading the wasm module when SSR is enabled.

This setup allows the SDK to be seamlessly consumed in JavaScript environments, particularly in web applications.

## Installation

### Stable Version

The stable release tracks the `main` branch and is what most applications want:

```bash
npm i @miden-sdk/miden-sdk
```

Or with pnpm:

```bash
pnpm add @miden-sdk/miden-sdk
```

### Pre-release ("next") Version

A non-stable version is also maintained, tracking the `next` branch of the Miden client repository (essentially the development branch). To install the pre-release version, run:

```bash
npm i @miden-sdk/miden-sdk@next
```

Or with pnpm:

```bash
pnpm add @miden-sdk/miden-sdk@next
```

> **Note:** The `next` version of the SDK must be used in conjunction with a locally running Miden node built from the `next` branch of the `miden-node` repository. This is necessary because the public testnet runs the stable `main` branch, which may not be compatible with the latest development features in `next`. Instructions to run a local node can be found [here](https://github.com/0xMiden/miden-node/tree/next) on the `next` branch of the `miden-node` repository. Additionally, if you plan to leverage delegated proving in your application, you may need to run a local prover (see [Remote prover instructions](https://github.com/0xMiden/miden-node/tree/next/bin/remote-prover)).

## For AI coding agents

This package ships agent-facing documentation inside the tarball, so it is
always version-matched to the code you have installed:

- `node_modules/@miden-sdk/miden-sdk/AGENTS.md` - start here
- `node_modules/@miden-sdk/miden-sdk/skills/` - task-scoped guides: client
  usage, production pitfalls, signer integration, chain-anchored execution
  (multisig and offline co-signing), and a source map of the SDK itself

Agents do not look inside `node_modules` on their own. To make yours read these
automatically, paste this block into the `AGENTS.md` or `CLAUDE.md` at the root
of your project:

```markdown
<!-- BEGIN:miden-agent-rules -->
## Miden

This project uses the Miden web SDK. Your training data is likely out of date:
Miden is pre-1.0 and its API changes between minor versions.

Before writing or reviewing Miden code, read the version-matched guide that
ships inside the package you are touching:

- `node_modules/@miden-sdk/<package>/AGENTS.md`, for any `@miden-sdk/*` package
  you import. Start with `miden-sdk` (core client), `react` (hooks) and
  `vite-plugin` (bundler setup).

Each guide indexes task-specific skills in that package's `skills/` directory.
Read the relevant skill before implementing, not after.

These files ship in the published tarball, so they describe the exact version
you have installed. The version is in the same directory's `package.json`; if a
guide disagrees with what you expected, the guide is right and your assumption
is stale.
<!-- END:miden-agent-rules -->
```

## Entry Points: Eager / Lazy × ST / MT

The SDK ships **four** entry points with an identical public API. They vary along two orthogonal axes:

- **WASM init timing** — _eager_ awaits at module load (top-level `await`); _lazy_ leaves init to an explicit `MidenClient.ready()` or first awaiting SDK method.
- **WASM threading model** — _ST_ (single-threaded) loads in any browser context; _MT_ (multi-threaded, `wasm-bindgen-rayon`) parallelizes proving across hardware threads but **requires the page to be cross-origin-isolated**.

| Import path                         | Timing | Threading | When WASM initializes                | Hosting requirement                    |
| ----------------------------------- | ------ | --------- | ------------------------------------ | -------------------------------------- |
| `@miden-sdk/miden-sdk`              | eager  | ST        | At module evaluation (TLA)           | None — works anywhere                  |
| `@miden-sdk/miden-sdk/lazy`         | lazy   | ST        | On `ready()` / first `await`         | None — works anywhere                  |
| `@miden-sdk/miden-sdk/mt`           | eager  | **MT**    | At module evaluation (TLA)           | Cross-origin isolation (see below)     |
| `@miden-sdk/miden-sdk/mt/lazy`      | lazy   | **MT**    | On `ready()` / first `await`         | Cross-origin isolation (see below)     |

The default subpaths (`/`, `/lazy`) ship the single-threaded WASM and load in any browser context. The `/mt` family enables wasm-bindgen-rayon, which gives ~3–5× faster `proveTransactionWithProver` on commodity laptops at the cost of a hard hosting requirement.

### Threading model — when to pick `/mt`

The MT build can ONLY load on a page where `self.crossOriginIsolated === true`, i.e. the host has set:

```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

Without those response headers, the browser refuses to construct `WebAssembly.Memory({ shared: true })` and the `/mt` WASM fails to instantiate at module load. The default ST subpaths don't depend on shared memory and have no such requirement.

Pick MT when:

- Your dApp does local (non-delegated) proving and you control the hosting headers.
- You're shipping the SDK inside a Chrome extension or other host whose manifest already sets COOP/COEP.

Pick ST when:

- You don't control the response headers (third-party host, CDN that won't set them).
- You're using delegated proving exclusively — the network round-trip dwarfs any local-prove speedup.
- You're targeting Capacitor / native WebViews — they don't expose cross-origin isolation by default.

### Setting cross-origin isolation headers

If you import `/mt` or `/mt/lazy`, the page hosting the SDK must respond with the COOP/COEP headers above. Common setups:

**Vite dev server**

```ts
// vite.config.ts
export default {
  server: {
    headers: {
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp",
    },
  },
};
```

**Next.js**

```js
// next.config.mjs
export default {
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: [
          { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
          { key: "Cross-Origin-Embedder-Policy", value: "require-corp" },
        ],
      },
    ];
  },
};
```

**Express / generic Node**

```js
app.use((_, res, next) => {
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
  next();
});
```

**Chrome / Firefox extension manifests (MV3)**

```json
{
  "cross_origin_opener_policy": { "value": "same-origin" },
  "cross_origin_embedder_policy": { "value": "require-corp" }
}
```

**Caveat — COEP side effects.** `require-corp` blocks any cross-origin resource (images, fonts, iframes, scripts) that doesn't carry `Cross-Origin-Resource-Policy: cross-origin` or appropriate CORS. If your page loads remote avatars, embeds YouTube, pulls fonts from Google, etc., those break unless you serve them from same-origin or add the right headers. This is a deployment decision; opt in only when you understand the resource graph.

If you cannot set these headers (CDN, hosting provider that doesn't allow header injection), the COI service-worker shim pattern (`gzuidhof/coi-serviceworker`) lets a small same-origin SW intercept fetches and re-inject the headers on the way back. We don't bundle this with the SDK because installing a service worker into a consumer's app is intrusive — adopt it deliberately if you need it.

### `initThreadPool(n)` - only for a direct MT client

Every MT entry re-exports `initThreadPool` from wasm-bindgen-rayon, but on the default
worker-backed path you do not call it. The SDK runs every prove inside its own Worker, and
that Worker initializes its own pool: the client forwards `navigator.hardwareConcurrency`
when the page is cross-origin-isolated, and the Worker calls `initThreadPool` before it
constructs its `WebClient`. rayon's global pool is per WASM instance, so a pool you bring
up on the main thread is a different instance from the one that proves, and the call is
inert rather than wrong.

Call it yourself only for a direct MT client on the current thread (`useWorker: false`, or
no Worker support), in that client's own realm:

```ts
import { MidenClient, initThreadPool } from "@miden-sdk/miden-sdk/mt/lazy";

await MidenClient.ready();
await initThreadPool(navigator.hardwareConcurrency); // size to physical threads
const client = await MidenClient.create({ useWorker: false });
```

The ST entries don't expose `initThreadPool` (no thread pool to bring up).

### Timing model — eager vs lazy

The eager entries await WASM at module top level via a small shim, so once an `import` statement resolves, any wasm-bindgen constructor (`new Felt(…)`, `AccountId.fromHex(…)`, `TransactionProver.newLocalProver()`, etc.) is safe to call synchronously on the next line. No `await MidenClient.ready()` is required.

The lazy entries do not run any top-level await. This matters in two environments that hang on TLA:

- **Next.js / SSR** — TLA blocks server-side module evaluation.
- **Capacitor WKWebView hosts (Miden Wallet iOS/Android)** — the custom `capacitor://localhost` scheme handler interacts poorly with TLA in the main WebView. Verified empirically: the same TLA in a dApp WebView (vanilla HTTPS) resolves in <100ms, but hangs indefinitely in the Capacitor host.

On a lazy entry, callers are responsible for awaiting initialization before calling any bare wasm-bindgen constructor. Every async SDK method (`client.accounts.create()`, `client.transactions.send()`, etc.) awaits internally, so you only need to gate on readiness when you're constructing wasm-bindgen types yourself.

### Eager usage (default)

```typescript
// Bundlers resolve `@miden-sdk/miden-sdk` to `./dist/eager.js`.
// The `import` statement awaits WASM; everything below is safe to call sync.
import { MidenClient, AccountId, Felt } from "@miden-sdk/miden-sdk";

const id = AccountId.fromHex("0x…"); // sync, WASM is already initialized
const felt = new Felt(42n); // sync

const client = await MidenClient.createTestnet();
```

`feeFaucetId` is optional. Since 0.17 the chain's fee asset lives in the
protocol configuration, which the client receives from the node when it syncs,
so execution never needs the option: it only sets what `client.feeFaucetId()`
reports before the first sync. Snippets below leave it out.

`client.protocolConfig()` returns that configuration as a `ProtocolConfig`: its
`feeFaucetId()` is the faucet `client.feeFaucetId()` reports after a sync, and
its `commitment()` is what block headers carry as `protocolConfigCommitment()`.
It rejects with "the network's protocol configuration is not known yet" until
the first sync stores the configuration; a mock client is seeded with its
chain's.

`noteTransportMaxRetries` (0 to 10, default 3) and
`noteTransportRetryIntervalMs` (0 to 60000, default 250), with a total computed
backoff `interval * (2^retries - 1)` of at most 120000 ms, set how
`notes.sendPrivate` / `notes.sendPrivateOutput` retry a transient note
transport failure within the call. The retries run inside the client's
serialized call, so a slow or rate-limiting transport blocks other client calls
until the send finishes; a non-zero service `retry-after` replaces the computed
delay with no upper bound, and a zero one falls back to it. Pass
`noteTransportMaxRetries: 0` to bound a send to one attempt in a
latency-sensitive UI. A send that still fails rejects, and the rejection is
final: the client keeps no queue and no sync sends the note again, so send the
same note again to retry (delivery is idempotent by note id).

### Lazy usage (`/lazy`)

```typescript
import { MidenClient, AccountId, Felt } from "@miden-sdk/miden-sdk/lazy";

// Gate any bare wasm-bindgen constructor behind ready():
await MidenClient.ready();
const id = AccountId.fromHex("0x…"); // safe after ready()
const felt = new Felt(42n);

// SDK methods that are already async await internally — no ready() needed:
const client = await MidenClient.createTestnet(); // implicitly initializes WASM
await client.sync();
```

`MidenClient.ready()` is idempotent and safe to call from multiple places — concurrent callers share the same in-flight promise, and post-init callers resolve immediately from a cached module. `MidenProvider`, tutorial helpers, and application code can all call it without any coordination.

### Multi-threaded usage (`/mt` or `/mt/lazy`)

The MT entries enable wasm-bindgen-rayon for ~3–5× faster `proveTransactionWithProver` on hardware-multi-threaded machines. Same shape as ST, plus `initThreadPool` once at startup:

```typescript
// Use the lazy MT entry for environments that hang on TLA (Next.js, Capacitor):
import { MidenClient, initThreadPool } from "@miden-sdk/miden-sdk/mt/lazy";

await MidenClient.ready();
await initThreadPool(navigator.hardwareConcurrency); // bring up the rayon pool ONCE

const client = await MidenClient.createTestnet();
// All subsequent prove calls dispatch across threads automatically.
```

Or eager:

```typescript
import { MidenClient, initThreadPool } from "@miden-sdk/miden-sdk/mt";

await initThreadPool(navigator.hardwareConcurrency);
const client = await MidenClient.createTestnet();
```

Reminder: the `/mt` entries fail to load on pages without cross-origin isolation. See "Setting cross-origin isolation headers" above. If `self.crossOriginIsolated === false` at the time of import, you'll see a `WebAssembly.Memory: shared memory requires crossOriginIsolated` (or similar) thrown out of `__wbg_init`.

### Next.js example

```tsx
// app/page.tsx
"use client";

import { useEffect, useState } from "react";
import { MidenClient } from "@miden-sdk/miden-sdk/lazy";

export default function Page() {
  const [height, setHeight] = useState<number | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      await MidenClient.ready(); // optional here — createTestnet awaits internally
      const client = await MidenClient.createTestnet();
      const syncHeight = await client.getSyncHeight();
      if (!cancelled) setHeight(syncHeight);
      client.terminate();
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  return <div>Height: {height ?? "…"}</div>;
}
```

### Capacitor / React Native WebView

Use `/lazy` from anywhere inside a Capacitor iOS/Android host (the main WKWebView). TLA hangs the custom scheme handler; the `MidenClient.ready()` gate is the replacement.

### Framework adapters

`@miden-sdk/react` imports from `/lazy` internally and manages readiness via `isReady`. You can still import wasm-bindgen types from either entry in your own code; see the React SDK README for the recommended pattern.

## Building and Testing the Web Client

If you're interested in contributing to the web client and need to build it locally, you can do so via:

```
pnpm install
pnpm build
```

This will:

- Install all JavaScript dependencies,
- Compile the Rust code to WebAssembly,
- Generate the JavaScript bindings via wasm-bindgen,
- And bundle the SDK into the dist/ directory using Rollup.

To run integration tests after building, use:

```
pnpm test
```

This runs a suite of integration tests to verify the SDK’s functionality in a web context.

### Building the npm package

Follow the steps below to produce the contents that get published to npm (`dist/` plus the license file). All commands are executed from `crates/web-client`.

1. **Install prerequisites**
   - Install the Rust toolchain specified in `rust-toolchain.toml`. Both the pinned nightly and stable are needed: the MT variant uses `-Z build-std` and atomics, and the ST variant is built with stable.
   - Install Node.js >= 20 (see `.nvmrc`) and pnpm 9 (`corepack enable`).
2. **Install dependencies**
   ```bash
   pnpm install
   ```
   This installs both the JavaScript tooling and the `@wasm-tool/rollup-plugin-rust` dependency that compiles the Rust crate.
3. **Build the package**
   ```bash
   pnpm build
   ```
   The `build` script (see `package.json`) performs the following:
   - Removes the previous `dist/` directory (`rimraf dist`).
   - Runs `build-rust-client-js`, which builds the `web_store` TypeScript helper (`crates/idxdb-store/src`) that the SDK imports.
   - Runs Rollup **twice**, once per threading variant: `build-st` (`MIDEN_BUILD_VARIANT=st`, stable toolchain) produces `dist/st/`, and `build-mt` (`MIDEN_BUILD_VARIANT=mt`, pinned nightly plus `build-std` and atomics) produces `dist/mt/`. Both set `RUSTFLAGS="--cfg getrandom_backend=\"wasm_js\""` so the Rust `getrandom` crate targets browser entropy.
   - Runs `build-types`, which copies the generated TypeScript declarations from `js/types` into each dist subdirectory and then runs `node clean.js` to strip the `wasm.js` entry stub.
   - Runs `node ./scripts/post-build.js`.
4. **Inspect the artifacts**
   - `dist/st/eager.js` is the ESM entry point referenced by `"main"`, `"browser"` and `exports["."].import`. `exports["."].node` resolves to `js/node-index.js` instead, so Node gets the napi binding rather than the WASM bundle.
   - `dist/st/index.d.ts` is the TypeScript surface (`"types"`).
   - The `/lazy`, `/mt` and `/mt/lazy` subpaths resolve into `dist/st/` and `dist/mt/` the same way. See [Entry Points](#entry-points-eager--lazy--st--mt) below.
   Use `npm pack --dry-run` if you want to preview the exact file list that would be published.

> Tip: during development you can set `MIDEN_WEB_DEV=true` before running `pnpm build` (or run `npm run build-dev`) to skip the clean step and keep extra debugging metadata in the bundled output. This debugging metadata also includes debug symbols for the generated wasm binary

### Checking the generated TypeScript bindings

The script at `crates/web-client/scripts/check-bindgen-types.js` verifies that every type exported by the generated wasm bindings (`dist/crates/miden_client_web.d.ts`) is re-exported from the public declarations (`js/types/index.d.ts`). Run it after a build with:

```
pnpm check:wasm-types
```

`scripts/check-asset-types.js` type-checks a consumer fixture (with `skipLibCheck`) that imports `VaultAsset` and the `Asset` option type from all four entry points and `NoteAssets` from the root entry. It fails if an entry point stops exporting `VaultAsset`, or if `Asset` stops resolving to the `{ token, amount }` option type, for example because a generated class takes its name:

```
pnpm check:asset-types
```

`WebClient` is intentionally excluded because the wrapper defines its own implementation. If the check reports missing exports, update `js/types/index.d.ts` so consumers get the full generated surface.

## Usage

The following are just a few simple examples to get started. For more details, see the [API Reference](https://docs.miden.xyz/builder/tools/clients/web-client/).

### Quick Start

```typescript
import { MidenClient, FaucetType } from "@miden-sdk/miden-sdk";

// 1. Create client (defaults to testnet, or use createTestnet()/createDevnet()/createMainnet())
const client = await MidenClient.createDevnet();

// 2. Create a wallet and a token (faucet account)
const wallet = await client.accounts.create();
const dagToken = await client.accounts.create({
  type: FaucetType.FungibleFaucet, symbol: "DAG", decimals: 8, maxSupply: 10_000_000n
});

// 3. Mint tokens
const { txId: mintTxId } = await client.transactions.mint({ account: dagToken, to: wallet, amount: 1000n });
await client.transactions.waitFor(mintTxId.toHex());

// 4. Consume the minted note
await client.transactions.consumeAll({ account: wallet });

// 5. Send tokens to another address
await client.transactions.send({
  account: wallet,
  to: "0xBOB",
  token: dagToken,
  amount: 100n
});

// 6. Check balance
const balance = await client.accounts.getBalance(wallet, dagToken);
console.log(`Balance: ${balance}`); // 900n

// 7. Cleanup
client.terminate();
```

### Transaction cycle counts

`ExecutedTransaction.measurements()` reports the VM cycles of each execution phase (`prologue`, `notesProcessing`, `noteExecution`, `txScriptProcessing`, `epilogue`, `authProcedure` and `totalCycles`). See the [transactions guide](https://docs.miden.xyz/builder/tools/clients/web-client/) for details.

### Stateless RPC queries and submission

Use `RpcClient` when your application keeps its own state or submits
transactions proved elsewhere. It opens no local store:

```typescript
import { Endpoint, RpcClient } from "@miden-sdk/miden-sdk";

const rpc = new RpcClient(Endpoint.testnet());
const updates = await rpc.syncNullifiers(new Uint16Array([0x1234]), 100, 200);

for (const update of updates) {
  console.log(update.nullifier().toHex(), update.blockNum());
}
```

`Endpoint.mainnet()`, `Endpoint.devnet()` and `Endpoint.localhost()` name the
other networks; `new Endpoint(rpcUrl)` takes any node URL.

`syncNullifiers(prefixes, blockFrom, blockTo)` includes both range bounds and
handles chunking and pagination internally. It returns prefix matches, so
filter by the full nullifier when tracking particular notes. Keep `blockTo`
at or below the node's chain tip, available through
`(await rpc.getBlockHeaderByNumber()).blockNum()`.

Prefixes are copied before asynchronous work, and duplicates are scanned once
without modifying your array. On Node.js, pass an `ArrayBuffer`-backed
`Uint16Array`; `SharedArrayBuffer` backing is rejected during argument conversion.

For full block data, call `rpc.getBlockByNumber(blockNum, includeProof?)`.
The `BlockWithProof` holds a header, signed block bytes, and optional execution
proof bytes. `rpc.syncChainMmr(currentBlockHeight, proven?)` returns
`ChainMmrInfo` with the delta, target header, and validator signatures.
It targets the committed tip by default or the proven tip when `proven` is
`true`. These are node-reported results. Verify them against trusted chain state
when you need independent authentication.

`rpc.syncAccountVault(blockFrom, blockTo, accountId)` returns
`AccountVaultInfo` with the absolute vault changes merged across all pages in
the inclusive range. The patch relies on trusting the connected node.
`rpc.getRpcLimits()` returns the node's `RpcLimits`.
See the [stateless RPC guide](https://github.com/0xMiden/web-sdk/blob/main/docs/external/src/web-client/library/rpc-client.md#read-block-bodies-and-synchronize-chain-data)
for the result accessors.

To find included transactions, use
`rpc.syncTransactions(blockFrom, blockTo, accountIds)`. It returns
`RpcTransactionRecord[]` with `id(): TransactionId`, `accountId(): AccountId`
and `blockNum(): number`, collecting every page and account chunk in the
inclusive range. Duplicate account IDs are scanned once. An empty account list
returns `[]`; a reversed range rejects.
Keep `blockTo` at or below the node's tip.

```typescript
import { AccountId } from "@miden-sdk/miden-sdk";

const tip = (await rpc.getBlockHeaderByNumber()).blockNum();
const records = await rpc.syncTransactions(
  admissionTip, tip, [AccountId.fromHex(accountIdHex)],
);
const included = records.find((record) => record.id().toHex() === txIdHex);
if (included) console.log("Included in block", included.blockNum());
```

Start a confirmation scan at the admission tip returned by submission and match
the exact transaction ID. Keep your own cursor, advancing to `blockTo + 1` after
a successful scan and waiting for the tip to reach that cursor before scanning
again. In the browser, each call consumes its `AccountId` wrappers even on
rejection; construct fresh wrappers from saved strings for each array entry,
poll or retry.
Confirmation assumes trust in the configured RPC node's report of inclusion.
A polling timeout means unconfirmed, not failed. See the
[stateless RPC guide](https://github.com/0xMiden/web-sdk/blob/main/docs/external/src/web-client/library/rpc-client.md#find-included-transactions)
for a polling example.

For submission, supply the proof and its complete execution inputs, plus a
key verified against your trusted network and block header:

```typescript
import {
  BlockHeader, ProvenTransaction, RpcClient, TransactionInputs, Word
} from "@miden-sdk/miden-sdk";

async function submitProvedTransaction(
  rpc: RpcClient,
  proof: ProvenTransaction,
  inputs: TransactionInputs,
  genesisCommitment: Word,
  trustedBlockHeader: BlockHeader,
): Promise<number> {
  const key = await rpc.getTransactionEncryptionKey(
    genesisCommitment, trustedBlockHeader
  );
  return rpc.submitProvenTx(proof, inputs, key);
}
```

The SDK seals the inputs before sending them. A proof alone is insufficient.
Use `TransactionInputs.fromTransactionResult(result)` for an SDK execution
result, or `TransactionInputs.deserialize(bytes)` for the canonical
`miden_objects` protobuf payload from an external executor. Independently
validate a header obtained from an untrusted RPC before using it as a trust
anchor.

`rpc.submitProvenTxBatch(provenBatch, proposedBatch, transactionInputs, key)`
submits a proved batch, with inputs in the proposal's transaction order.
Both submission methods return the node's chain tip at submission, not a
commitment receipt. They do not execute, prove, apply local state updates or
send private notes. In the browser the batch call consumes its input wrappers;
keep serialized inputs to construct fresh wrappers for a retry.
See the [stateless RPC guide](https://github.com/0xMiden/web-sdk/blob/main/docs/external/src/web-client/library/rpc-client.md)
for serialization formats, key rotation and complete examples.

### Account Visibility and Faucet Types

`AccountType.Private` and `AccountType.Public` are the native visibility enum
accepted by `AccountBuilder.accountType()` in both browser and Node.js:

```typescript
import { AccountBuilder, AccountType } from "@miden-sdk/miden-sdk";

const builder = new AccountBuilder(new Uint8Array(32))
  .accountType(AccountType.Public);
```

For `client.accounts.create()`, select visibility with `storage: "public"` or
`"private"`, and create a fungible faucet with `type: FaucetType.FungibleFaucet`.
Migrate previous `AccountType.FungibleFaucet` uses to `FaucetType.FungibleFaucet`.
Omit `type` to create a wallet, or pass `components` to create a contract.
A contract also needs a raw 32-byte `seed` and `auth`. `auth` is an
`AuthSecretKey` stored with the account, or `"none"` for a NoAuth contract that
anyone can call and that stores no key. Omitting `auth` is rejected and does
not default to NoAuth. `"none"` is only valid on a contract; wallet and faucet
`auth` stays `AuthScheme.Falcon` or `AuthScheme.ECDSA`.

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

The legacy selectors `0`, `1` and `"NonFungibleFaucet"` are still read as
faucet types (non-fungible faucets are not supported yet and are rejected);
`0` and `1` are also `AccountType.Private` / `AccountType.Public`, so never pass
a visibility value as `type`. `create()` throws a `TypeError` for any other
`type`, for faucet fields (`name`, `symbol`, `decimals`, `maxSupply`) without a
faucet type, for `components` on a faucet, and for a faucet missing `symbol`,
`decimals` or `maxSupply`, so a missed migration fails instead of creating a
wallet.

`client.contracts.deploy({ components, seed?, auth?, storage? })` is
`accounts.create` for a contract with the missing inputs filled in: a random
32-byte `seed` and a freshly generated Falcon `AuthSecretKey` (stored with the
account) when you omit them, and `"public"` storage unless you pass `storage`.
It resolves to `{ account, seed, auth }`, the values it used, and shares
`accounts.create`'s validation. It throws a `TypeError` without `components`
rather than creating a wallet.

### Create a New Wallet

```typescript
import { MidenClient, AuthScheme } from "@miden-sdk/miden-sdk";

const client = await MidenClient.create();

// Default wallet (private storage, Falcon auth)
const wallet = await client.accounts.create();

// Wallet with options
const wallet2 = await client.accounts.create({
  storage: "public",
  auth: AuthScheme.ECDSA,
  seed: "deterministic"
});

console.log(wallet.id().toString()); // account id as hex
console.log(wallet.isPublic()); // false
console.log(wallet.isPrivate()); // true
```

### Register on an Allowlisted Network

A network that enforces an account allowlist creates an account on chain only once the account is registered with an invitation code from the network operator. Register a new account before its first transaction:

```typescript
const wallet = await client.accounts.create();

if (!(await client.accounts.isAllowed(wallet))) {
  // Optional: check the code first. The check does not consume the code.
  if (!(await client.accounts.isInvitationCodeValid(invitationCode))) {
    throw new Error("The invitation code cannot be used.");
  }
  await client.accounts.register({ account: wallet, invitationCode });
}

// When the network funds registered accounts, the funding note arrives on the
// next sync; consuming it is the transaction that creates the account on chain.
await client.sync();
await client.transactions.consumeAll({ account: wallet });
```

`register` fails with code `ACCOUNT_ALREADY_ALLOWED` for an account the node already allows, keeping the code, and a submission that would create an unregistered account fails with `ACCOUNT_NOT_ALLOWLISTED`. `accounts.isInvitationCodeValid` answers `false` for an unknown or registered code, and `true` when the node does not enforce an allowlist. `RpcClient.registerAccount`, `RpcClient.isAccountAllowed` and `RpcClient.isInvitationCodeValid` expose the node endpoints directly for flows that hold no account state. See [the allowlist guide](https://github.com/0xMiden/web-sdk/blob/main/docs/external/src/web-client/library/allowlist.md) for the full flow.

### Fund from a Development Faucet

On testnet and devnet, request the native fee asset and consume it so a fresh
wallet can pay its first transaction fee:

```typescript
const client = await MidenClient.createTestnet();
const wallet = await client.accounts.create();

// Full flow: faucet → wait for note → consume → wait for confirmation
const { noteId, transactionId, balance } =
  await client.accounts.fundAccount(wallet);

// Or request only and resume later:
const receipt = await client.accounts.requestFundingNote(wallet);
```

The request-only receipt reports a mint `transactionId` of `null` on faucets
that omit it. `fundAccount` verifies the committed payment note contains the
chain's fee asset. It rejects the note when its fee asset is below the requested
amount recorded in the receipt and returns the consumption transaction ID on
success.

Defaults use `https://faucet-api.testnet.miden.io` /
`https://faucet-api.devnet.miden.io` from the RPC endpoint. Other networks need
`faucetUrl`. The mint request is never retried: after a failure that retains a
`noteId`, resume that note instead of calling the faucet again. See
[the funding guide](https://github.com/0xMiden/web-sdk/blob/next/docs/external/src/web-client/library/funding.md).

### Create a Faucet

```typescript
const faucet = await client.accounts.create({
  type: FaucetType.FungibleFaucet,
  symbol: "DAG",
  decimals: 8,
  maxSupply: 10_000_000n
});

console.log(faucet.id().toString());
```

### Read Faucet Metadata

`BasicFungibleFaucetComponent` extracts the on-chain token metadata from a faucet account. The same
component backs both basic and network-style faucets, so it works for either:

```typescript
import { BasicFungibleFaucetComponent } from "@miden-sdk/miden-sdk";

const faucet = BasicFungibleFaucetComponent.fromAccount(account);

faucet.symbol().toString();       // "DAG"
faucet.tokenName();               // "DAG Token"
faucet.decimals();                // 8
faucet.maxSupply().toString();    // "10000000"
faucet.tokenSupply().toString();  // amount minted so far, e.g. "0"
faucet.description();             // string | undefined
faucet.logoUri();                 // string | undefined
faucet.externalLink();            // string | undefined
```

### Send Tokens

```typescript
const txId = await client.transactions.send({
  account: wallet,
  to: "0xBOB",
  token: dagToken,
  amount: 100n
});
```

### Wait for Payments

`notes.waitFor` runs full sync before each check and returns all currently
consumable P2ID and P2IDE payments once the account reaches the requested count.
Payments already available count toward the minimum.

`terminate()` rejects an idle wait with `Client terminated` and clears its
timer. An in-flight sync or query still finishes, and a count that already
meets `minCount` still resolves.

```typescript
const payments = await client.notes.waitFor({ account: wallet, minCount: 2 });
```

The defaults are one payment, a 60-second timeout, and a 5-second polling
interval. Set `timeout: 0` to keep waiting or pass `onProgress` to receive the
count after each check.

### Consume Notes

```typescript
import { isStandardPayment } from "@miden-sdk/miden-sdk";

// Sync state to discover new notes
await client.sync();

// Consume the payments (P2ID and P2IDE notes) this account can consume right
// now. Notes that unlock at a later block, and notes running any other script,
// are left alone and counted in neither number below.
const result = await client.transactions.consumeAll({ account: wallet });
console.log(`Consumed ${result.consumed} notes, ${result.remaining} remaining`);

// `remaining === 0` therefore means "no payment consumable now", not "no notes".
// Filter by nullifier; see the notes guide.
// To see block-locked notes and other scripts too, with their unlock block:
const walletId = wallet.id().toString();
const all = await client.notes.listConsumable({ account: wallet });
for (const record of all) {
  // Not every note here is a payment. Another trader's public PSWAP order is
  // listed for any account holding the asset it requests, and consuming it
  // fills the order from this account's vault. Consume such a note only on
  // purpose, by name, with `transactions.consume`.
  if (!isStandardPayment(record)) continue;
  // Match the entry to the account you asked about rather than taking the
  // first: a record can carry one status per account.
  const entry = record
    .noteConsumability()
    .find((nc) => nc.accountId().toString() === walletId);
  const status = entry?.consumptionStatus();
  if (status && !status.isConsumableNow()) {
    console.log(`locked until block ${status.consumableAfterBlock()}`);
  }
}
```

### Browser Storage and Note Recovery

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

### Decode Standard Notes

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
  swap.paybackTarget(); // AccountId | undefined (public payback only)
  swap.paybackRecipient(); // Word | undefined (private payback only)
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

### Check Balance

```typescript
const balance = await client.accounts.getBalance(wallet, dagToken);
console.log(`Balance: ${balance}`);
```

### Read Non-Fungible Assets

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

### Build Notes with Either Asset Type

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
the asset back in the vault. See the [non-fungible asset guide](../../docs/external/src/web-client/library/non-fungible-assets.md).

### Batch Operations

Submit multiple operations across one or more local accounts as one atomic batch — every transaction in the batch lands together or none does. Each operation builds its own `TransactionRequest` internally; you don't have to assemble or serialize them yourself.

The guarantee comes from the node's `SubmitProvenTxBatch` RPC contract: "All transactions in this batch will be considered atomic, and be committed together or not all." Two things it does *not* mean. The transactions still have to build on the current mempool state under the normal submission rules — `miden-client`'s RPC trait spells that out on the same endpoint — so atomicity governs how the batch commits, not whether the node accepts it. And locally, the batch's store updates are applied in one step whose failure is reported separately (see below).

```typescript
const { blockNumber } = await client.transactions.batch({
  operations: [
    { kind: "send", account: alice, to: bob, token: dagToken, amount: 50n, type: "public" },
    { kind: "send", account: alice, to: carol, token: dagToken, amount: 30n, type: "public" },
    { kind: "consume", account: bob, notes: pendingNotes },
  ],
});
// The node's chain tip as of submission, not the block the batch commits in.
console.log(`Batch submitted at chain tip ${blockNumber}`);
```

Operations are discriminated by `kind`: `"send"`, `"mint"`, `"consume"`, `"swap"`, `"execute"`, and `"custom"` (escape hatch for a pre-built `TransactionRequest`). Each operation specifies its executing `account`; a batch may mix any combination of tracked local accounts, and a later transaction may consume a note produced by an earlier one in the same batch. Beyond `account`, each operation carries the request-building fields of its singular options object (`SendOptions`, `MintOptions`, …) and none of the per-submission ones: neither `prover`, `waitForConfirmation` and `timeout` nor `returnNote`, which selects a different request shape, has any per-operation meaning.

A batch runs in the client's Web Worker where it has one, so the page keeps painting while every transaction and the batch itself are proven; with `useWorker: false`, or where no `Worker` exists, it proves on the calling thread and blocks it. Through the worker, a batch with an external keystore signs with no time limit unless `callbackTimeoutMs` sets one, so a stalled `sign` holds the batch and later worker calls in the queue; see [Keystore Callback Timeouts](#keystore-callback-timeouts). Mock clients always batch on the main thread. On a mock client, call `proveBlock()` after a batch and before submitting anything else: a submitted batch is not part of the serialized mock chain, so a later mock submit that round-trips through the worker would adopt a chain that never saw it. A mock batch also proves for real whether you ask it to or not: the mock client's dummy-prover shortcut applies only when no prover was passed, and the batch builder bypasses it entirely, so budget more time for a mock batch than for other mock submits. A batch is also always proven locally: the batch API takes no prover, so `ClientOptions.proverUrl` applies to `submit()` but not here. The batch proof itself is always local; the per-transaction proofs use the Rust client's configured prover, which this crate never sets.

For callers that already hold pre-built `TransactionRequest`s, `submitBatch` skips the high-level builders. Pass an array of `{ account, request }` pairs:

```typescript
const { blockNumber } = await client.transactions.submitBatch([
  { account: alice, request: request1 },
  { account: bob, request: request2 },
]);
```

The batch primitive returns only a block number. There are no per-tx ids in the result, and the number is the node's chain tip as of submission, not the block the batch commits in. The batch's own effects are already in the local store when the call returns, so what is left to wait for is chain inclusion. Pass `waitForConfirmation: true` to have the call resolve only once every transaction of the batch is committed; it rejects if the node discards one, or when `timeout` (default 60 seconds) runs out first:

```typescript
await client.transactions.submitBatch(items, { waitForConfirmation: true });
```

To check later instead, sync and read the transactions:

```typescript
await client.sync();
const txs = await client.transactions.list();
```

Two failure modes worth handling after a batch submit:

1. The node can accept a batch and the local store update still fail (`code: "ApplyTransactionAfterSubmitFailed"`, or a message containing `batch was accepted at block N but building store updates failed` / `applying to the store failed`). Do not submit again; sync instead.
2. The submission can come back without a definite outcome (`code: "BATCH_SUBMISSION_OUTCOME_UNKNOWN"` with `submission` in browser in-thread and Node.js builds, or `submissionId` under a Web Worker, plus `transactionIds`). Resend with `client.transactions.retryProvenBatch(error.submission ?? { submissionId: error.submissionId })` without calling `batch` / `submitBatch` again. After a successful retry, confirm with `waitFor` / `list` for those ids. A conflict on retry usually means the original attempt landed, but a rejected retry records nothing locally and a sync does not insert the missing records, so look the ids up on the node, not in the local store.

### MASM assertion diagnostics

When browser transaction execution fails on a VM assertion, the error can carry a `masm` diagnostic alongside its existing message. The diagnostic includes `errorCode` as a decimal string and may include `assertionMessage` and a source `file` URI with a byte `span` (`start` inclusive, `end` exclusive). This works in-thread and through the Web Worker. Production builds can strip assertion text and source locations from protocol and standard scripts. Node.js keeps its existing error message.

### Manual Transaction Lifecycle

`client.transactions.submit(account, request)` runs execute → prove → submit → apply in one call. To drive the stages yourself — benchmarking each step or handling errors per stage — `executeRequest` returns a staged handle you advance one step at a time. Each stage carries its own context, so you never re-thread the result or block number:

```typescript
const executed = await client.transactions.executeRequest(wallet, request); // local only
const proven = await executed.prove(); // optional { prover } override
const submitted = await proven.submit(); // network; submitted.blockNumber
await submitted.apply(); // persist + fire observers
```

Nothing is persisted until `apply` runs — stopping after `submit()` leaves the local store unaware of the transaction until the next sync. `submitted.waitForConfirmation()` blocks until the transaction commits on-chain.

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

To submit a proof produced somewhere that shares nothing with this client (a detached prover), pass it back in with `client.transactions.submitProven(proof, result)`, which returns the same submitted handle.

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

`extendMerkleStore(nodes)` adds Merkle tree nodes to the store the transaction executes with, so its scripts can read Merkle paths through them. Each `InnerNodeInfo(value, left, right)` is stored as given: `value` must be the Poseidon2 merge of `left` and `right`, and it is not checked. `request.merkleStoreInnerNodes()` returns the added nodes, without the empty-subtree nodes every store starts with.

```typescript
const nodes = new InnerNodeInfoArray([new InnerNodeInfo(value, left, right)]);
const request = new TransactionRequestBuilder().extendMerkleStore(nodes).build();
```

### Paying Transaction Fees

Since protocol 0.16 a chain can charge a verification fee, paid from inside the account's auth procedure rather than by the kernel. `fee::pay_fee` reads the asset and rate out of the transaction's auth argument, which has to be `hash(CONVERSION_INFO || SALT)` with the preimage in the advice map; a procedure that reaches `pay_fee` without that commitment aborts with `ERR_FEE_CONVERSION_INFO_MISSING`.

Fees always settle in the chain's own fee asset at rate 1/1, so there is no conversion info to choose — miden-client builds it and commits it for you while preparing the transaction. The one thing it will not invent is the **salt** the commitment is computed under, because every multisig flavour reuses that salt as its transaction summary's replay guard. So single-sig, no-auth and network accounts need nothing at any base fee (the client commits under a fixed default salt, fixed so a signed summary stays reproducible), while a multisig that declares none fails with `FeeConversionInfoRequired` naming the component. A custom auth procedure that reads conversion info is not recognised, gets nothing committed, and hits the VM abort.

Every `new*TransactionRequest` constructor declares a salt where the executing account needs one, and so does every `client.transactions` operation that builds its own request, so the common cases need no changes. The operations that take a finished request from you — `submit`, `executeRequest`, `submitBatch`, and the `custom` operation of `batch` / `preview` — never do. When you assemble a request from a builder for a multisig, get one that already declares it:

```typescript
const builder = await client.feeAwareTransactionRequestBuilder(wallet);
const request = builder.withCustomScript(script).build();
```

The argument is the account that will **execute** the request — the one whose auth procedure pays. It is a safe drop-in for `new TransactionRequestBuilder()`: for an account that is not a multisig the builder comes back untouched. A zero base fee is not a second condition: since 0.17 a multisig resolves its auth args whatever the chain charges, so a multisig gets them on a fee-free chain too.

To set the salt yourself — which co-signers must do when they need to agree on it without transporting the proposer's bytes — pass it to `feeAwareTransactionRequestBuilder`, together with the block the summary binds: `client.feeAwareTransactionRequestBuilder(multisig, { feeConversionSalt: salt, boundBlockNum: block })`. Both are bound by the summary, so two parties who disagree on either can never derive the same one. Each call consumes the `Word`: it is moved across the WASM boundary, so a second build needs a freshly constructed one, and a spent handle arrives as "no salt given" rather than as an error. A co-signer who has the proposer's serialized request needs neither — it carries the auth argument and its advice-map preimage.

Do **not** reach for `builder.withFeeConversionSalt(salt)` on that builder. `withAuthArgs` and `withFeeConversionSalt` are mutually exclusive, and miden-client enforces that by having each setter clear the other, so calling it discards the three-word multisig auth args the builder already carries and the transaction aborts in the auth procedure. On a bare `new TransactionRequestBuilder()` the setter is still a declaration rather than a commitment — `request.feeConversionSalt()` reports it back, `request.authArg()` stays empty, and it survives serialization — which is what a single-sig or custom-auth caller wants. For a custom auth procedure that reads `AUTH_ARGS` as conversion info, attach the auth args yourself with `withAuthArgs`, which sets the commitment and adds its advice-map preimage — setting an auth argument opts the request out of the client's fee machinery, which commits only when the request carries none. Declaring a salt against such an account instead is rejected with `FeeConversionInfoUnsupported`.

When another party built the request, such as a dApp that gives a finished request to a wallet, set the multisig auth args on it with `client.withFeeAwareAuth(request, multisig, options?)`. A request that declares a salt executes on a multisig as it is, because miden-client derives the auth args from the salt, but it binds them to the reference block of each execution and sets no approval expiration. `withFeeAwareAuth` returns a copy with the same auth argument and advice-map preimage that `feeAwareTransactionRequestBuilder` declares, keeps every other field, and returns the request unchanged, auth argument and all, for an account that is not a multisig. When `feeConversionSalt` is omitted, it uses the salt that the request declares, or draws one. miden-client tracks the bound block when it executes the request, so the request executes at the tip with no anchor; an anchor from `chainAnchorForRequest` does not track the bound block, and a co-signer cannot read it from `request.blockNumbers()`, so it syncs before previewing the copy. For a multisig it refuses a request that already has an auth argument (`AUTH_ALREADY_SET`).

To set auth args that you build yourself on a finished request, use `request.withAuthArgs(preimage)`. It mirrors miden-client's `TransactionRequest::with_auth_args`: it returns a copy whose auth argument is the Poseidon2 hash of `preimage`, with `preimage` in the advice map under it, so the two always agree. It replaces an existing auth argument and a declared salt without a check, and keeps every other field. In the browser build the `Felt`s in `preimage` are consumed by the call, so read what you need from them first and pass fresh ones to another call. `withFeeAwareAuth` is built on it.

One path the SDK cannot declare a salt on: `client.pswap.cancelByOrder` builds its request inside miden-client, so there is no builder. An ordinary creator has its conversion info committed and pays normally; a multisig creator fails with `FeeConversionInfoRequired`, so cancel by note with `client.transactions.pswapCancel` there. See the [transactions guide](https://docs.miden.xyz/builder/tools/clients/web-client/library/transactions) for the full narrative.

### Multisig Proposals: Execute at the Tip

Since protocol 0.17 a multisig summary binds a **bound block** named in the multisig auth args, not the reference block the transaction executes at. `feeAwareTransactionRequestBuilder` binds the current sync height, and miden-client tracks that block when it executes the request, so the proposer, every co-signer and the executor can all run the proposal at their own current tip and derive the same summary. The builder also adds the bound block to the request with `withBlockNumbers`, which only `captureAnchor` and the height check below read. Each party's client must first have synced to at least the bound block (the largest of `request.blockNumbers()`, by default the proposer's sync height when it built the request); a client below it fails with `requested block N is after transaction reference block M` until it syncs. A request from `withFeeAwareAuth` does not declare the bound block, so sync before previewing it. Do not re-execute a multisig proposal at an anchor: a node keeps account state for only 50 blocks and every fee-paying transaction loads the fee faucet as a foreign account, so anchored re-execution of an older proposal fails with `block N has been pruned`, and a transaction executed at an older reference block expires 20 blocks after it anyway.

```typescript
// Proposer
const request = (await client.feeAwareTransactionRequestBuilder(multisig))
  .withCustomScript(script)
  .build();
const summary = await client.transactions.preview({ operation: "custom", account: multisig, request });
// Co-signer: `await client.sync()`, then preview the proposer's request bytes at
// the local tip and compare `toCommitment()`. Executor:
await client.transactions.submit(multisig, request);
```

Available from `0.17.0-rc.4`. See [the transactions guide](https://github.com/0xMiden/web-sdk/blob/main/docs/external/src/web-client/library/transactions.md#multisig-proposals-bind-a-block-execute-at-the-tip) for verification details.

### Transactions Another Party Executes

A guarded multisig proposal can be executed and submitted by another party, such as Guardian, instead of by one of its co-signers. Record it in the local store first with `client.transactions.insertPending(summary)`, passing the signed `TransactionSummary`. It returns the transaction's ID. The account and its notes, private output notes included, reflect the transaction right away, and a later sync commits it once it lands, as for a transaction the client submitted itself.

```typescript
const txId = await client.transactions.insertPending(summary);
try {
  await requestExecution(summary);
} catch (error) {
  await client.transactions.discardPending(txId);
  throw error;
}
```

- **Call it first.** The local account must be at the state the summary was built against, and the transaction must not be able to land before the call.
- **Guarded multisig only.** After it computes the summary, the guarded multisig auth procedure marks the transaction as executed. The summary does not include that change, so the client applies it itself, which gives the wrong final state for any other auth component. The summary must also set an approval expiration: a pending transaction that never lands expires at that block. It is never discarded as stale, however long the executing party takes to submit it.
- **Signatures are not checked.** The summary carries none, so only record a summary that has been sent to be executed.
- **Rolling back.** When the execution fails before the transaction can land, `client.transactions.discardPending(txId)` restores the account and releases its input notes. It returns `false` when no pending transaction has that ID.

Available from `0.19.1`.

### Chain-Anchored Execution

For a multisig, use the tip flow above. This section applies when the summary binds the **reference block**, as a single-signature (`signature.masm`) account's does: signatures collected over it only authorize an execution at that exact block, which breaks any flow that collects signatures and executes later.

A `ChainAnchor` pins the reference block so the same summary reproduces on a client at a different sync height:

```typescript
import {
  ChainAnchor,
  TransactionRequest,
  TransactionSummary,
} from "@miden-sdk/miden-sdk";

// Proposer: capture, derive the summary at the anchor, ship all three.
const anchor = await client.transactions.captureAnchor(request);
const summary = await client.transactions.preview({
  operation: "custom",
  account,
  request,
  anchor,
});
await shipToCosigners(
  request.serialize(),
  anchor.serialize(),
  summary.serialize()
);

// Co-signer: re-derive at the proposer's anchor and compare before signing.
// Re-derive from the proposer's request bytes, never from a locally rebuilt
// request: on a fee-charging chain its fee conversion info carries a salt drawn
// fresh on every build, and output notes draw fresh serial numbers, so a rebuilt
// request yields a different summary and the check below fails as if the
// proposal had been tampered with.
const received = ChainAnchor.deserialize(anchorBytes);
const proposed = TransactionSummary.deserialize(summaryBytes);
const proposedRequest = TransactionRequest.deserialize(requestBytes);
const derived = await client.transactions.preview({
  operation: "custom",
  account,
  request: proposedRequest,
  anchor: received,
});
if (derived.toCommitment().toHex() !== proposed.toCommitment().toHex()) {
  throw new Error("proposal does not match the summary presented for signing");
}

// Executor: replay at the same anchor, whatever the local height is by now.
await client.transactions.submit(account, request, { anchor: received });
```

The `anchor` option is available on `preview({ operation: "custom" })`, `executeRequest`, and `submit` — the methods that take a caller-built request.

The re-derivation above proves the request, anchor and summary agree with each other. It does not prove the transaction does what you want — all three came from the proposer, so they agree by construction for any request the proposer chose. A cheap consistency check on top:

```typescript
// A summary that binds the reference block signs that block, so a mismatched
// anchor is detectable without paying for an execution. (A multisig summary
// binds its bound block instead and takes no anchor.)
if (received.commitment().toHex() !== proposed.blockCommitment().toHex()) {
  throw new Error("anchor is not the block this summary was built at");
}
```

Before signing, inspect what the transaction actually does — `summary.accountDelta()`, `summary.inputNotes()`, `summary.outputNotes()`, and `summary.expirationDelta()` for how long the authorization stays live (`0` means no expiration was set, not that it has already expired) — and confirm it matches what you agreed to. For storage, `summary.accountDelta().storage()` names each changed slot: `valueSlots()` gives a value slot's `slotName`, `operation` and final `value`, and `mapSlots()` gives a map slot's `slotName`, `operation` and changed `entries()` (`key`, `value`), so a change to a multisig's signer set or threshold is visible before you sign. `ChainAnchor` enforces only that its header and partial blockchain are consistent with each other, which is computable over an invented chain; fetch the header for `anchor.blockNum()` with `RpcClient.getBlockHeaderByNumber` and compare commitments to confirm the block is real (a `MidenClient` reads it with `client.chain.getBlockHeader(anchor.blockNum())`).

An anchor pins the **reference block and chain data only**. Account state and authenticated input-note records still come from each participant's own local store, so every party must also agree on the account state. If the account moved in a way that changes the transaction's effects, the re-derived summary will not match even though the anchor is correct - the most common reason a co-signing flow fails.

A match, however, does not prove the two parties agree on account state. The summary binds the account *delta*, not the state it applies to, so divergence that leaves the delta and note sets unchanged — an unrelated nonce bump, assets arriving, or a change to a multisig's signer set or threshold — yields an identical commitment and passes verification. Signatures gathered under one threshold stay valid after it is lowered. Check the state you care about directly.

See [the transactions guide](https://github.com/0xMiden/web-sdk/blob/main/docs/external/src/web-client/library/transactions.md#chain-anchored-execution) for the full flow.

### MASM Failure Codes

MASM that does not assemble or link rejects with `code: "MASM_COMPILE_FAILED"`, and a
transaction program that fails in the VM (for example a failing `assert`) rejects with
`code: "TRANSACTION_EXECUTION_FAILED"`. The message carries the compiler or VM diagnostic.
Node.js errors prefix the message with `"<CODE>: "` instead of setting `code`.

```ts
try {
  await client.transactions.execute({ account, script });
} catch (e) {
  if (e.code === "TRANSACTION_EXECUTION_FAILED") showScriptFailure(e.message);
  else throw e;
}
```

### Foreign Accounts

A transaction that invokes a procedure on another account declares it as a `ForeignAccount`. Two kinds:

```typescript
import { ForeignAccount, AccountStorageRequirements } from "@miden-sdk/miden-sdk";

// Public — state and code fetched from the network at execution time.
ForeignAccount.public(oracleAccountId, new AccountStorageRequirements());

// Private — the caller supplies the state; only an inclusion proof is fetched.
ForeignAccount.private(account);
```

A public entry's inputs are fetched against the transaction's reference block, and the vault and storage maps the foreign code actually reads are resolved during execution as per-asset and per-key witnesses rather than up front. A transaction pinned to a block the node no longer serves account state for therefore cannot execute: pin it to a recent block instead.

### Watch-Only Accounts and Witnesses

A watch-only account is a public on-chain account the client follows without subscribing to its note tag. Sync keeps its commitment, nonce and storage current, but notes addressed to it are not pulled.

```typescript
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

### Partial-Swap (PSWAP) Orders

A partial-swap note offers one asset for another and can be filled by multiple
counterparties over time — each partial fill pays the creator and leaves a
remainder note carrying the unfilled balance. The client tracks that chain as a
**lineage** keyed by a stable `orderId`, advancing it round by round as fills
are discovered on sync.

```typescript
// Offer 100 of token A for 25 of token B.
await client.transactions.pswapCreate({
  account: wallet,
  offer: { token: aToken, amount: 100n },
  request: { token: bToken, amount: 25n }
});
await client.sync();

// The order is tracked as a lineage keyed by a stable order id.
const [lineage] = await client.pswap.lineagesFor(wallet);
const orderId = lineage.orderId();
console.log(lineage.remainingOffered().toString()); // unfilled offered balance

// A counterparty fills part of the order:
//   client.transactions.pswapConsume({ account, note, fillAmount });
// On the next sync the lineage advances, and `remainingOffered()` shrinks.

// Reclaim the unfilled remainder on the current tip, by stable order id.
// `waitForConfirmation` blocks until the cancel commits AND a sync brings
// the consumed-note update down; without it, the call resolves at submit
// time and `pswap.lineage(orderId)` still reads `Active` until the next
// sync. The lineage only transitions to `Reclaimed` once the chain sees
// the cancel land.
await client.pswap.cancelByOrder({ orderId, waitForConfirmation: true });
```

`client.pswap.lineages()` returns every order this client created;
`client.pswap.lineage(orderId)` returns one order's lineage, or `null` if it is
not tracked.

### Bridge out (AggLayer)

`client.transactions.bridge(...)` bridges a fungible asset out to another network via the AggLayer. It emits a single public B2AGG note that the bridge account consumes, burning the asset so it can be claimed at the destination Ethereum address on the AggLayer-assigned network.

```typescript
await client.transactions.bridge({
  account: wallet, // sender (executes the transaction)
  bridgeAccount: bridge, // consumes the note and burns the asset
  token: dagToken, // faucet of the asset being bridged
  amount: 100n,
  destinationNetwork: 1, // AggLayer-assigned network id
  destinationAddress: "0x000000000000000000000000000000000000dEaD"
});
```

The 20-byte destination is also available as an `EthAddress` (`EthAddress.fromHex("0x…")`) for the lower-level builders `Note.createB2AggNote(...)` and `client.newB2AggTransactionRequest(...)`.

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

A scale above 18, or a scaled amount above the maximum fungible amount, throws. Submit it with `client.transactions.claimAggLayerDeposit(...)`, which builds the same note, sends it as an own output note of the sender and declares the bridge account as a foreign account, as for any network note. It returns `{ txId, note, result }`. A `scale` that is not an integer from 0 to 18 throws before any WASM call.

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

`client.transactions.withdrawUsdcx(...)` emits a single public burn note with the fixed `BURN` tag. The USDCx faucet (a public account) consumes and burns it, and Circle releases USDC to the recipient on the destination domain.

```typescript
await client.transactions.withdrawUsdcx({
  account: wallet, // sender (executes the transaction)
  token: usdcxFaucet, // consumes the note and burns the asset
  amount: 1_000_000n,
  destinationDomain: 6, // Circle domain id
  destinationRecipient: "0x0000000000000000000000001111111111111111111111111111111111111111" // 32 bytes
});
```

`destinationDomain` must be an integer from 0 to 4294967295, inclusive.

The lower-level builders are `Note.createXReserveBurnNote(...)` and `client.newXReserveBurnTransactionRequest(...)`, which take the recipient as a 32-byte `Uint8Array`.

### Network Notes

A network note is a Public note carrying a `NetworkAccountTarget` attachment; a public network account auto-consumes it once the note lands on-chain — no manual `consume` call needed on the target side.

```typescript
const { txId, note } = await client.transactions.createNetworkNote({
  account: senderId,
  target: networkAccountId,
  script: myNoteScript, // or: recipient: myRecipient
  waitForConfirmation: true,
});
console.log(note.isNetworkNote()); // true
```

Provide exactly one of `script` or `recipient`. Notes are always Public - the attachment, not the tag, is what a network account matches on. The standalone `buildNetworkNote(opts)` builds the same note without submitting; the transaction that emits it must then declare the target as a foreign account (`withForeignAccounts`), which `createNetworkNote` does for you (see the network notes guide for the full request).

To create the receiving account, build a **public** account carrying the network-account auth component — its note-script allowlist tells the node which notes the account may auto-consume:

```typescript
// Each allowed note script carries the fee charged to consume it, in the
// chain's fee asset. Zero is a valid price. The fee faucet must be the chain's
// own, the one `client.protocolConfig()` names: the node never runs network
// transactions for an account whose fee asset differs from the chain's
// protocol configuration, and says nothing to the client - the account's notes
// are simply never consumed.
const feeFaucetId = await client.feeFaucetId();
const components = AccountComponent.createNetworkAuthComponents(
  [new NoteScriptFee(myNoteScript.root(), 0n)],
  feeFaucetId
);

const builder = new AccountBuilder(seed)
  .storageMode(AccountStorageMode.public())
  .withComponent(myComponent);
// The call returns the auth component plus the components backing its fee
// policy; the account needs all of them.
for (const component of components) builder.withComponent(component);
const { account } = builder.build();
```

The allowlist must be non-empty. The canonical expiration transaction script is always allowlisted, since the node attaches it to every network transaction; any other transaction script is forbidden unless allowlisted via the optional third argument (`TransactionScript.root()`). Deploying the account needs an effect: since 0.17 the auth component asserts the transaction consumed an input note, created an output note, or changed account state before it pays the fee, so an empty transaction aborts. Consume a note the account allowlists, or run an allowlisted transaction script that changes its state. Readback: `account.isNetworkAccount()` and `account.networkNoteAllowlist()`.

#### Fee Sponsorship Notes

Use `createFeeSponsorshipNote` (or `Note.createFeeSponsorshipNote`) to attach a fee-sponsorship note to a feature note (`featureNoteId`) targeted at a **public** account (`to` must be public for network note routing). `reclaimer` defaults to the sponsor (`from`). Omit `reclaimAfter` / `reclaimHeight` to disable reclaim, or pass a positive 32-bit integer (`0` is rejected). Standalone `createFeeSponsorshipNote` clones an `AccountId` passed as `reclaimer`, while `Note.createFeeSponsorshipNote` consumes a passed `reclaimer` `AccountId` in browser WASM. Decode an existing note with `FeeSponsorshipNote.tryFromNote`:

```typescript
import {
  FeeSponsorshipNote,
  FungibleAsset,
  createFeeSponsorshipNote,
} from "@miden-sdk/miden-sdk";

const note = createFeeSponsorshipNote({
  from: sponsorAccountId,
  to: targetNetworkAccountId,
  featureNoteId: featureNote.id(),
  asset: new FungibleAsset(feeFaucetId, 1_000n),
  reclaimer: reclaimerAccountId, // optional; defaults to `from`
  reclaimAfter: 100, // optional positive 32-bit integer (> 0; 0 is rejected)
});

const decoded = FeeSponsorshipNote.tryFromNote(note);
decoded.featureNoteId();
decoded.sender();
decoded.reclaimer();
decoded.reclaimHeight(); // number | undefined
decoded.asset();
decoded.tag();
decoded.serialNumber();
decoded.intoNote();
```

### Read the Client's Node URL

`client.endpoint()` returns the URL of the node the client was created against, synchronously. Shorthands are resolved, a client created without `rpcUrl` reports the testnet endpoint, and a mock client returns `undefined`. Use it to aim a standalone `RpcClient` at the same node; `rpc.endpoint()` reports the URL an `RpcClient` was built with:

```typescript
import { Endpoint, RpcClient } from "@miden-sdk/miden-sdk";

const client = await MidenClient.createDevnet();
client.endpoint(); // "https://rpc.devnet.miden.io"

const rpc = new RpcClient(new Endpoint(client.endpoint()!));
const header = await rpc.getBlockHeaderByNumber(100, false);

// A MidenClient reads the same header, and an MMR proof, through client.chain:
const sameHeader = await client.chain.getBlockHeader(100);
const { header: proven, mmrProof } = await client.chain.getBlockHeaderWithProof(100);
for (const wrapper of [header, sameHeader, proven, mmrProof]) wrapper.free();

// Which block consumed each nullifier (null when none did), by full nullifier:
const heights = await client.chain.getNullifierCommitHeights([nullifierHex]);
// RpcClient.getNullifierCommitHeights(words, blockFrom) is the standalone form
// and returns NullifierUpdates for the consumed ones. Free headers, proofs and
// updates yourself; passed Words are consumed on the browser entries.
```

### Check the Node's Health

`client.checkHealth()` asks the node for its status and never rejects for a node problem: it resolves to `{ reachable: true, version, chainTip, genesisCommitment?, blockProducer? }`, where `blockProducer` carries the block producer's `version`, `status`, `chainTip` and `mempoolStats` (`unbatchedTransactions`, `proposedBatches`, `provenBatches`), or to `{ reachable: false, error }`. A mock client reports unreachable. The request runs outside the client's call queue, so it answers during a sync. `client.monitorHealth({ intervalMs, onChange })` checks every `intervalMs` (at most 2147483647) after the previous check settles, calls `onChange` with the first result and then only when reachability or the block producer's `status` changes, and returns a function that stops it; `terminate()` stops it too. `RpcClient.getStatus()` returns the same status as a `RpcStatusInfo` and rejects when the node cannot be reached.

```typescript
const health = await client.checkHealth();
if (!health.reachable) console.warn(health.error);

const stop = client.monitorHealth({
  intervalMs: 15_000,
  onChange: (health) => setOnline(health.reachable),
});
stop();
```

### Check the Node's Health

`client.checkHealth()` asks the node for its status and never rejects for a node problem: it resolves to `{ reachable: true, version, chainTip, genesisCommitment?, blockProducer? }`, where `blockProducer` carries the block producer's `version`, `status`, `chainTip` and `mempoolStats` (`unbatchedTransactions`, `proposedBatches`, `provenBatches`), or to `{ reachable: false, error }`. A mock client reports unreachable. The request runs outside the client's call queue, so it answers during a sync. `client.monitorHealth({ intervalMs, onChange })` checks every `intervalMs` (at most 2147483647) after the previous check settles, calls `onChange` with the first result and then only when reachability or the block producer's `status` changes, and returns a function that stops it; `terminate()` stops it too. `RpcClient.getStatus()` returns the same status as a `RpcStatusInfo` and rejects when the node cannot be reached.

```typescript
const health = await client.checkHealth();
if (!health.reachable) console.warn(health.error);

const stop = client.monitorHealth({
  intervalMs: 15_000,
  onChange: (health) => setOnline(health.reachable),
});
stop();
```

### Verify a signBytes signature

`domainSeparatedSignCommitment` computes the commitment a wallet signs for a
dApp's `signBytes` request. Verify the returned signature with
`publicKey.verify(domainSeparatedSignCommitment(data, kind), signature)`.

The wallet signs under the domain tag `miden-wallet/sign-bytes/v1`, the
Poseidon2 hash of that string, one field element per UTF-8 byte. `"word"`:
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

### Keystore Callback Timeouts

Under the Web Worker, `keystore` callbacks run on the main thread and the worker waits for each one. `ClientOptions.callbackTimeoutMs` sets that wait. A callback that outlasts it fails the call that needed it with `Callback <id> timed out after <n>ms`.

| `callbackTimeoutMs` | `sign` | `getKey` and `insertKey` |
|---|---|---|
| Unset | No limit | 30 seconds |
| `0` | No limit | No limit |
| Positive | That value | That value |

A positive value applies to all three callbacks, and a fraction rounds up to a whole millisecond. A negative, non-finite or non-number value, or one above `2147483647`, throws `TypeError` at creation. Callbacks use this timeout only through the Web Worker: with `useWorker: false`, or where no `Worker` exists, it sets no limit on them.

`sign` has no limit by default because it can wait on a person approving in a wallet or on a hardware device. The cost is that a stalled `sign` never fails on its own. The worker runs one call at a time, so it holds its batch or transaction and leaves later worker calls in the queue. If a signer can stall, set a finite timeout:

```typescript
const client = await MidenClient.create({
  rpcUrl: "testnet",
  keystore: { getKey, insertKey, sign },
  callbackTimeoutMs: 120000, // Fail any callback that takes over two minutes.
});
```

A batch signs while it is built, so one failed or timed out `sign` fails the whole batch.

### One Client per Store

Two live clients on one store do not coordinate with each other. Opening a store that another live client in the same realm has open (the same IndexedDB database in the browser, the same SQLite file on Node.js) logs a `console.warn` naming that client, `client #N` in the order clients opened the store. Pass `exclusive: true` to refuse instead: the open throws an error naming the owner, and while an exclusive client lives every other open of its store throws too.

```typescript
const owner = await MidenClient.create({ rpcUrl: "testnet", storeName: "app", exclusive: true });
await MidenClient.create({ rpcUrl: "testnet", storeName: "app" }); // throws: Store "app" is already open in client #1 ...
owner.terminate(); // releases the store; the next open succeeds without a warning
```

### Cleanup

When you're finished using a MidenClient instance, call `terminate()`. In the browser it stops the client's Web Worker if there is one, and releases its main-realm wasm client and, through it, its IndexedDB connection once the calls already queued or running have settled. On the Node.js binding it releases only the store's ownership claim (see [One Client per Store](#one-client-per-store)).

```typescript
client.terminate();

// Or use explicit resource management:
{
  using client = await MidenClient.create();
  // ... use client ...
} // client.terminate() called automatically

// To wait for the release, e.g. before deleting or reopening the store:
{
  await using client = await MidenClient.create();
  // ... use client ...
} // terminates, then resolves once the wasm client is freed and its store released
```

A store that several clients share stays open until the last of them is terminated. A store handle you obtain yourself, such as an `AccountReader` from `accountReader`, keeps the connection open until you call its `free()`.

## Observability

The client reports every operation it runs — name, outcome, how long it took — to a callback you register when you construct it:

```typescript
import { MidenClient, type MidenObservation } from "@miden-sdk/miden-sdk";

const client = await MidenClient.create({
  rpcUrl: "testnet",
  observer: (o: MidenObservation) => {
    console.log(o.op, o.outcome, Math.round(o.durationMs));
  },
});
```

`observer` is a field on `ClientOptions`, so it works on `create`, `createTestnet`, `createDevnet`, and `createMainnet` alike.

**The SDK never transports an observation.** It hands the object to your callback and forgets about it. There is no telemetry dependency in `@miden-sdk/miden-sdk` — not a direct one, not a peer, not an optional one — and the module that delivers observations has no egress primitive in it and imports nothing at all. Both halves are enforced on every CI run by `js/__tests__/no-telemetry-dependency.test.js`, which parses the module rather than grepping it: it asserts the module reaches for no global object, builds no code at runtime, constructs nothing, and calls nothing but your observer. Where the observations go is entirely your decision, made in your code.

If you'd rather not write that forwarding yourself, two opt-in binding packages do it for a vendor you already run — and they hand data to a client or tracer **you** construct and configure, so they are not a transport the SDK owns either:

| Package | Turns observations into |
|---|---|
| [`@miden-sdk/telemetry-sentry`](https://github.com/0xMiden/web-sdk/tree/main/packages/telemetry-sentry) | `captureMessage` calls on a Sentry client you own |
| [`@miden-sdk/telemetry-otel`](https://github.com/0xMiden/web-sdk/tree/main/packages/telemetry-otel) | spans on an OpenTelemetry tracer you own |

Neither package depends on its vendor, not even as a peer — both are typed against the shape they call, so you keep control of the version, the configuration and the lifecycle.

### What an observation contains

```typescript
interface MidenObservation {
  op: string;                             // "syncState", "proveTransaction", …
  outcome: "ok" | "error";
  durationMs: number;                     // from the call's turn on its queue
  sensitive?: MidenObservationSensitive;  // absent by default — see below
}
```

`op` is the name of the underlying client method, not the name of the high-level call you made. One call into a resource API usually produces **several** observations: `client.transactions.send(...)` builds the request and then runs execute → prove → submit → apply, so it reports `newSendTransactionRequest`, `executeTransaction`, `proveTransaction`, `submitProvenTransaction`, and `applyTransaction` as five separate observations. Aggregate by `op` rather than assuming a one-to-one mapping with your own call sites.

`durationMs` is measured with `performance.now()` from when the call's turn on its client's queue starts until the call settles, so time spent queued behind the same client's earlier calls is not in it. A store-locked call that times out before its turn starts has no turn, so it reports 0, delivered when it rejects, and the wait it spent queued is not counted. It is a fractional millisecond value, not an integer. Round it yourself if your backend wants integers.

Two properties are worth relying on:

- **Your observer cannot fail an operation.** It is invoked inside a `try`/`catch` that swallows everything it throws. A broken observer degrades to silence, never to a failed transaction.
- **Your observer cannot slow an operation down or change its shape.** It is called synchronously, after the operation has already settled, on the path that was going to resolve or reject anyway. Nothing is queued, batched, or deferred. Keep the callback cheap — it runs on the caller's critical path.

A mock client (`MidenClient.createMock()`) can neither register an observer nor enable the sensitive channel — `MockOptions` carries neither field, so nothing you pass to `createMock` reaches the sink. It is not silent, though: registration is process-wide (see below), so if a real client registered an observer earlier in the same process, a mock client's operations report to it as well. The three sync methods the mock overrides — `syncState`, `syncChain`, and `syncNoteTransport` — are the exception and emit nothing.

### The sink is process-wide, and there is one of it

Registration is global to the module, not scoped to the client instance. Constructing a second client with an `observer` **replaces** the first one's — both clients then report to the newest callback. If you need to fan out to more than one destination, do it inside your own callback.

There is no public way to unregister: `observer` is a construction-time option, and passing a non-function (including `null`) leaves any previously registered observer in place rather than clearing it. Register the sink you want for the life of the process.

### Sensitive detail — read this before enabling it

By default, the `sensitive` key is **absent from the observation object entirely**. Not `undefined`, not an empty object — absent, so `"sensitive" in observation` is a truthful test of whether the channel is on, and a consumer can distinguish "not enabled" from "enabled but nothing to report".

Passing `observeSensitive: true` at construction turns it on:

```typescript
const client = await MidenClient.create({
  rpcUrl: "testnet",
  observeSensitive: true, // discloses raw error text — read on before setting
  observer: (o) => myErrorReporter(o),
});
```

What that actually exposes:

```typescript
interface MidenObservationSensitive {
  errorMessage?: string; // verbatim error message, exactly as thrown
  errorStack?: string;   // verbatim stack trace
  accountId?: string;    // declared; not currently populated by the SDK
}
```

Be clear-eyed about what "verbatim" means. `errorMessage` is the untouched `error.message` coming out of the client and, below it, the Rust core — it is not classified, redacted, allow-listed, or truncated, and no filter stands between it and your observer. Whatever a failure happens to say about the account, note, or asset it was working on is what you receive, and error text is not a stable interface: a client upgrade can widen it without warning. `errorStack` is the untouched stack. Anything you would be uncomfortable seeing in your telemetry vendor's UI, in its search index, and in its retention window is something you should assume will end up there.

The rest of the shape, so you can plan around it:

- The channel is populated **only on failure**. A successful operation has no `sensitive` key even with the flag on, so this is not a way to see which accounts a user touched — only which ones produced errors.
- `accountId` is declared in the type but the SDK does not currently populate it. Do not write code that depends on it being present; treat it as reserved. (The OTel binding already reads it defensively, so it will start working if a later version fills it in.)
- The safe fields never carry any of this. `op` and `outcome` are drawn from a fixed vocabulary and `durationMs` is a number, so an observation with the channel off is fit to send anywhere.

The flag is deliberately hard to switch on by accident:

- **Only the literal boolean `true` enables it.** A truthy `"true"` from an environment variable, a query string, or a JSON round-trip reads as *off*. An ambiguous value is far likelier to be a wiring mistake than a decision to disclose user data, so it is read the safe way.
- **It is sealed at construction.** The resolved value is written once with `Object.defineProperty` as non-writable and non-configurable, so no later assignment — by your code, by a plugin, or by ours — can turn disclosure on for a client that was built without it. Enabling it has to be a deliberate, greppable act at one call site.
- **It is per-client, while the observer is global.** If you run one client with the flag and one without, observations from both arrive at the same callback and whether `sensitive` is present depends on which client ran that operation.
- **Enabling it logs a console warning**, once per process.

Leave it unset in any application with confidentiality obligations to its users. A wallet, for example, must never enable it.

Both binding packages then require the disclosure a *second* time — `includeSensitive: true` — and drop the channel by default even when the SDK supplies it. Leaving either end alone is enough to keep it out of your vendor.

## License

This project is licensed under the MIT License - see the LICENSE file for details.
