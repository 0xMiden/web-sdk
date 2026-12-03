# @miden-sdk/react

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

React hooks library for the Miden Web Client. Provides a simple, ergonomic interface for building React applications on the Miden rollup.

The [React SDK docs](https://docs.miden.xyz/builder/tools/clients/react-sdk/) cover provider setup, hooks, and signer integration.

## Features

- **Easy Setup** - Single provider component handles WASM initialization and client setup
- **Sensible Defaults** - Privacy-first defaults that work out of the box
- **Auto-Sync** - Automatic background synchronization with the network
- **TypeScript First** - Full type safety with comprehensive type exports
- **Consistent Patterns** - All hooks follow predictable patterns for loading, errors, and state
- **Note Attachments** - Send and read arbitrary data payloads on notes via `useSend()` and `readNoteAttachment()`
- **Temporal Note Tracking** - `useNoteStream()` tracks when notes first appear, with built-in filtering, handled-note exclusion, and phase snapshots
- **Session Wallets** - `useSessionAccount()` manages the create-fund-consume lifecycle for temporary wallets
- **AggLayer Bridge-Out** - `useBridge()` emits a B2AGG note to bridge a fungible asset out to another network via the AggLayer
- **USDCx Withdrawal** - `useWithdrawUsdcx()` emits a Circle xReserve burn note that releases USDC on the destination chain
- **AggLayer Claim** - `useClaimAggLayerDeposit()` emits the CLAIM note that asks the bridge to mint an inbound deposit
- **Network Notes** - `useCreateNetworkNote()` creates custom-script network notes
- **Concurrency Safety** - Transaction hooks prevent double-sends with built-in concurrency guards
- **Auto Pre-Sync** - Transaction hooks sync before executing by default (opt out with `skipSync`)
- **WASM Error Wrapping** - Cryptic WASM errors are intercepted and replaced with actionable messages
- **Private Note Delivery Reports** - `useSend`, `useMultiSend` and `useTransaction` reject with a `PrivateNoteDeliveryError` that keeps the transaction id when a private note is not delivered, and `useResendPrivateNotes()` sends it again
- **Account Update Subscription** - `useWaitForAccountUpdate()` watches commitment or storage changes driven by external consumers with clean unmount cancellation

## Installation

```bash
npm install @miden-sdk/react @miden-sdk/miden-sdk
# or
pnpm add @miden-sdk/react @miden-sdk/miden-sdk
```

## For AI coding agents

This package ships agent-facing documentation inside the tarball, so it is
always version-matched to the code you have installed:

- `node_modules/@miden-sdk/react/AGENTS.md` — hook-by-hook usage guide
- `node_modules/@miden-sdk/react/skills/` — React patterns and testing patterns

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

## Testing

From `packages/react-sdk`:

```bash
# Unit tests
pnpm test:unit

# Integration tests (Playwright) in test/
# Build the web-client dist first:
cd ../../crates/web-client && pnpm build
cd ../../packages/react-sdk
pnpm exec playwright install --with-deps
pnpm test:integration
```

## Quick Start

Wrap your app with `MidenProvider` and start using hooks:

```tsx
import { MidenProvider, useMiden, useCreateWallet, useAccounts } from '@miden-sdk/react';

function App() {
  return (
    <MidenProvider>
      <Wallet />
    </MidenProvider>
  );
}

function Wallet() {
  const { isReady } = useMiden();
  const { wallets, isLoading } = useAccounts();
  const { createWallet, isCreating } = useCreateWallet();

  if (!isReady) return <div>Initializing Miden...</div>;
  if (isLoading) return <div>Loading accounts...</div>;

  return (
    <div>
      <h2>My Wallets ({wallets.length})</h2>
      <ul>
        {wallets.map(wallet => (
          <li key={wallet.id().toString()}>
            {wallet.id().toString()}
          </li>
        ))}
      </ul>

      <button onClick={() => createWallet()} disabled={isCreating}>
        {isCreating ? 'Creating...' : 'Create Wallet'}
      </button>
    </div>
  );
}
```

## Provider Configuration

The `MidenProvider` handles WASM initialization and client setup:

```tsx
import { MidenProvider } from '@miden-sdk/react';

function App() {
  return (
    <MidenProvider
      config={{
        // RPC endpoint (defaults to testnet). You can also use 'mainnet', 'devnet' or 'testnet'.
        rpcUrl: 'devnet',

        // Optional: 'mainnet' | 'testnet' | 'devnet', the address prefix. Wins over the
        // network inferred from rpcUrl; a custom URL naming no network is mainnet.
        // network: 'mainnet',

        // Optional: the faucet the chain mints its fee asset from, bech32 or hex.
        // The client receives the chain's protocol configuration, which names the
        // fee asset, from the node when it syncs; this only sets what
        // `client.feeFaucetId()` reports before that first sync.
        feeFaucetId: FEE_FAUCET,

        // Auto-sync interval in milliseconds (default: 15000)
        // Set to 0 to disable auto-sync
        autoSyncInterval: 15000,

        // Optional: in-call retries of a private note send after a transient
        // note transport failure (0 to 10, default 3) and the delay before the
        // first one in ms, doubling for each later retry (0 to 60000, default 250),
        // with at most 120000 ms of total backoff, interval * (2^retries - 1).
        // The retries run under the provider lock, so a slow or rate-limiting
        // transport blocks other client calls until the send finishes; a
        // non-zero service retry-after replaces the delay with no upper bound
        // (a zero one falls back to it). 0 retries suits a latency-sensitive UI.
        // noteTransportMaxRetries: 3,
        // noteTransportRetryIntervalMs: 250,

        // Optional: connected-signer callback wait in ms. Unset leaves sign unlimited.
        // See "Keystore Callback Timeouts" below.
        callbackTimeoutMs: 120000,

        // Optional: prover selection ('local' | 'mainnet' | 'devnet' | 'testnet' | URL)
        // prover: 'local',
      }}
      // Optional: Custom loading component
      loadingComponent={<div>Loading Miden...</div>}

      // Optional: Custom error component
      errorComponent={(error) => (
        <div>Failed to initialize: {error.message}</div>
      )}
    >
      <YourApp />
    </MidenProvider>
  );
}
```

Keep the `config` object's identity stable: define it outside the component, or memoize it with `useMemo` when the component that renders `MidenProvider` re-renders. Without a signer provider, each new `config` object makes `MidenProvider` re-create its client and leave the replaced one running.

### Local Workspace Stores

Pass `config={{ storeName: "workspace-alice" }}` to open a named local store.
Changing the name creates a new client, and `useSessionAccount` keeps separate
sessions for named stores. Omitting `storeName` uses the default store.
A connected signer selects its own store.

When leaving a workspace, stop work that uses its client, unmount its provider,
and call `terminate()` on that client before reopening or deleting the workspace
store. The provider keeps a client it handed to the app alive so in-flight work
can finish.

### Keystore Callback Timeouts

Under the Web Worker, a connected signer's callbacks run on the main thread and
the worker waits for each one. `config.callbackTimeoutMs` sets that wait. A
callback that outlasts it fails the call that needed it with
`Callback <id> timed out after <n>ms`.

| `callbackTimeoutMs` | `sign` | `getKey` and `insertKey` |
| --- | --- | --- |
| Unset | No limit | 30 seconds |
| `0` | No limit | No limit |
| Positive | That value | That value |

A positive value applies to all three callbacks, and a fraction rounds up to a
whole millisecond. A negative, non-finite or non-number value, or one above
`2147483647`, throws `TypeError` at creation, with or without a signer, and
`MidenProvider` passes that error to `errorComponent`. Callbacks use this
timeout only through the Web Worker: with `useWorker: false`, or without
`Worker` support, it sets no limit on them.

`sign` has no limit by default because it can wait on a person approving in a
wallet or on a hardware device. The cost is that a stalled `sign` never fails on
its own. The worker runs one call at a time, so it holds its batch or
transaction and leaves later worker calls in the queue. With `useBatch()`,
`isLoading` stays `true` and another `batch()` throws `BATCH_BUSY`. If a signer
can stall, set a finite timeout:

```tsx
<MidenProvider config={{ rpcUrl: 'testnet', callbackTimeoutMs: 120000 }}>
  <YourApp />
</MidenProvider>
```

A batch signs while it is built, so one failed or timed out `sign` fails the
whole batch.

## Subpaths: Eager / Lazy × ST / MT

The React SDK ships **four** bundle variants built from a single source tree. The two axes are independent:

- **WASM init timing** — _eager_ awaits at SDK load (TLA); _lazy_ leaves init to `MidenClient.ready()` or first awaiting method.
- **WASM threading model** — _ST_ (single-threaded) loads anywhere; _MT_ (multi-threaded via `wasm-bindgen-rayon`) parallelizes proving but **requires the page to be cross-origin-isolated**.

| Subpath                            | SDK variant                       | When to use                                                |
| ---------------------------------- | --------------------------------- | ---------------------------------------------------------- |
| `@miden-sdk/react`                 | eager + ST                        | Plain browser apps, Vite, CRA, esbuild — no host control needed. |
| `@miden-sdk/react/lazy`            | lazy + ST                         | Next.js / SSR, Capacitor (iOS/Android WKWebView).          |
| `@miden-sdk/react/mt`              | eager + MT                        | dApps with COOP/COEP set; want fast proving and tolerate TLA. |
| `@miden-sdk/react/mt/lazy`         | lazy + MT                         | dApps with COOP/COEP set, on Next.js or anywhere TLA can't run. |

All four exports have identical APIs. The choice affects which `@miden-sdk/miden-sdk` variant your bundler resolves and therefore the underlying WASM behavior.

### Next.js / SSR

The lazy variants (`/lazy`, `/mt/lazy`) do not run a top-level `await` at module evaluation. Server-side rendering never hangs on WASM init. Use these in any Next.js app or Capacitor host:

```tsx
// Next.js: app/providers.tsx
"use client";

import { MidenProvider } from "@miden-sdk/react/lazy";

export function Providers({ children }: { children: React.ReactNode }) {
  return <MidenProvider config={{ rpcUrl: "testnet" }}>{children}</MidenProvider>;
}
```

`MidenProvider` gates child rendering on `isReady`, so you don't have to await anything manually in components — hooks already fire only after WASM is initialized.

### Multi-threaded proving (`/mt`, `/mt/lazy`)

The MT variants enable `wasm-bindgen-rayon` for ~3–5× faster local proving on commodity laptops. Same API surface as the ST variants. Two extra requirements compared to ST:

**1. The page must be cross-origin-isolated.** Set the host response headers:

```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

Without those, the browser refuses to construct `WebAssembly.Memory({ shared: true })` and the MT WASM fails to instantiate at SDK load. See the underlying [`@miden-sdk/miden-sdk` README](https://github.com/0xMiden/web-sdk/blob/main/crates/web-client/README.md#setting-cross-origin-isolation-headers) for snippets per host (Vite, Next.js, Express, browser-extension manifests). COEP also blocks cross-origin resources unless they carry CORP / proper CORS — opt in deliberately.

**2. Bring up the rayon thread pool once at startup.** Re-exported as `initThreadPool(n)`. The React SDK does NOT call this for you — consumers must `await` it before the first transaction:

```tsx
"use client";
import { useEffect } from "react";
import { MidenProvider, useMiden } from "@miden-sdk/react/mt/lazy";
import { initThreadPool } from "@miden-sdk/miden-sdk/mt/lazy";

function ThreadPoolBoot() {
  const { isReady } = useMiden();
  useEffect(() => {
    if (!isReady) return;
    void initThreadPool(navigator.hardwareConcurrency);
  }, [isReady]);
  return null;
}

export function Providers({ children }: { children: React.ReactNode }) {
  return (
    <MidenProvider config={{ rpcUrl: "testnet" }}>
      <ThreadPoolBoot />
      {children}
    </MidenProvider>
  );
}
```

`initThreadPool` is idempotent — calling it multiple times resolves with the existing pool. Without this call, the rayon global thread pool spawns zero workers on `wasm32` and every `par_iter(...)` falls through to a sequential loop. You'd be shipping multi-threaded WASM that runs single-threaded.

If you can't satisfy the COI requirement (third-party host, CDN that won't set headers), stay on the default `@miden-sdk/react` / `/lazy` subpaths — they ship the ST WASM and load anywhere.

### Constructing wasm-bindgen types directly in Next.js

Hooks accept strings for account IDs, asset IDs, and note IDs (auto-detecting hex vs. bech32) and parse them internally inside async callbacks, so **most apps never touch wasm-bindgen types directly**. If you do need to (e.g. to inspect an ID's prefix/suffix, validate a pasted string, or use a low-level API like `new Felt(…)`), import from `@miden-sdk/miden-sdk/lazy` and gate the call on `isReady`:

```tsx
import { useEffect, useState } from "react";
import { useMiden } from "@miden-sdk/react/lazy";
import { AccountId } from "@miden-sdk/miden-sdk/lazy";

function IdInspector({ idString }: { idString: string }) {
  const { isReady } = useMiden();
  const [isPublic, setIsPublic] = useState<boolean | null>(null);

  useEffect(() => {
    if (!isReady) return;
    // AccountId.fromBech32/fromHex is synchronous but touches WASM — run it
    // only after the provider reports ready.
    const id = idString.startsWith("0x")
      ? AccountId.fromHex(idString)
      : AccountId.fromBech32(idString);
    setIsPublic(id.isPublic());
  }, [isReady, idString]);

  return <span>{isPublic === null ? "…" : isPublic ? "public" : "private"}</span>;
}
```

Alternatively, await `MidenClient.ready()` directly — it's idempotent and shares its in-flight promise with `MidenProvider`, so calling it from tutorial helpers or ad-hoc code has no cost:

```ts
import { MidenClient, AccountId } from "@miden-sdk/miden-sdk/lazy";

async function readAccountId(address: string) {
  await MidenClient.ready();
  return AccountId.fromBech32(address); // safe
}
```

## Hooks Reference

### Core Hooks

**ID formats:** All hooks that accept account IDs or asset IDs accept both
bech32 and hex strings (auto-detected).

#### `useMiden()`

Access the Miden client instance and initialization state. This is your entry
point for low-level control (syncing, direct client access, and prover-aware
transactions) while still playing nicely with the provider lifecycle. It
centralizes readiness and error handling so you avoid sprinkling guards across
components. You also get a single place to hook sync and exclusive access
without wiring your own locks.

```tsx
import { useMiden } from '@miden-sdk/react';

function MyComponent() {
  const {
    client,      // WebClient instance (null if not ready)
    isReady,     // true when client is initialized
    error,       // Initialization error if any
    sync,        // Function to trigger manual sync
  } = useMiden();

  if (error) {
    return <div>Error: {error.message}</div>;
  }

  if (!isReady) {
    return <div>Initializing...</div>;
  }

  return <div>Connected! Block height: {/* ... */}</div>;
}
```

#### `useMidenClient()`

Get the ready `WebClient` instance directly. It’s a convenience for advanced
flows where you want to call SDK methods yourself without re-checking readiness
every time; it throws if the client isn't ready yet. This keeps your component
logic clean by avoiding boilerplate null checks. You still benefit from the
provider lifecycle while opting into raw SDK control.

```tsx
import { useMidenClient } from '@miden-sdk/react';

function MyComponent() {
  const client = useMidenClient();
  // Safe to use client here (initialized)
  return <div>Client ready</div>;
}
```

#### `useSyncState()`

Monitor network sync status and trigger manual syncs. Useful for UI indicators,
pull-to-refresh, or forcing a sync before running a transaction pipeline. It
wraps the shared sync lock so multiple components don't stampede the node. You
get consistent timestamps and error state without wiring your own timers.

```tsx
import { useSyncState } from '@miden-sdk/react';

function SyncStatus() {
  const {
    syncHeight,    // Current synced block height
    isSyncing,     // true during sync operation
    lastSyncTime,  // Timestamp of last successful sync
    error,         // Sync error if any
    sync,          // Function to trigger manual sync
  } = useSyncState();

  return (
    <div>
      <p>Block Height: {syncHeight}</p>
      <p>Last Sync: {lastSyncTime ? new Date(lastSyncTime).toLocaleString() : 'Never'}</p>
      <button onClick={sync} disabled={isSyncing}>
        {isSyncing ? 'Syncing...' : 'Sync Now'}
      </button>
    </div>
  );
}
```

### Account Hooks

#### `useAccounts()`

List all accounts tracked by the local client, automatically categorized into
wallets and faucets. Great for dashboards, account pickers, and quick summaries
without extra filtering logic. It hides the bit twiddling needed to recognize
faucet IDs. Refetch runs through the same sync-safe path so you avoid stale
caches or double fetches.

```tsx
import { useAccounts } from '@miden-sdk/react';

function AccountList() {
  const {
    accounts,   // All accounts
    wallets,    // Regular wallet accounts
    faucets,    // Faucet accounts
    isLoading,  // Loading state
    error,      // Error if fetch failed
    refetch,    // Function to refresh the list
  } = useAccounts();

  if (isLoading) return <div>Loading...</div>;

  return (
    <div>
      <h2>Wallets ({wallets.length})</h2>
      {wallets.map(w => (
        <div key={w.id().toString()}>
          {w.id().toString()}
        </div>
      ))}

      <h2>Faucets ({faucets.length})</h2>
      {faucets.map(f => (
        <div key={f.id().toString()}>
          {f.id().toString()}
        </div>
      ))}

      <button onClick={refetch}>Refresh</button>
    </div>
  );
}
```

#### `useAccount(accountId)`

Get detailed information for a single account, including assets. The hook
hydrates balances with token metadata (symbol/decimals) and keeps data fresh
after syncs. It spares you from manual vault parsing and metadata joins.
Balances update automatically with sync so UI stays in step.

```tsx
import { useAccount } from '@miden-sdk/react';

function AccountDetails({ accountId }: { accountId: string }) {
  const {
    account,     // Full account object
    assets,      // Array of { assetId, amount, symbol?, decimals? } balances
    isLoading,
    error,
    refetch,
    getBalance,  // Helper to get balance for specific asset
  } = useAccount(accountId);

  if (isLoading) return <div>Loading...</div>;
  if (!account) return <div>Account not found</div>;

  // Get balance for a specific token
  const usdcBalance = getBalance('0xasset123...');

  return (
    <div>
      <h2>Account: {account.id().toString()}</h2>
      <p>Nonce: {account.nonce().toString()}</p>

      <h3>Assets</h3>
      {assets.map(asset => (
        <div key={asset.assetId}>
          {asset.symbol ?? asset.assetId}: {asset.amount.toString()}
        </div>
      ))}

      <p>USDC Balance: {usdcBalance.toString()}</p>
    </div>
  );
}
```

#### `useCreateWallet()`

Create new wallet accounts. Supports storage mode, mutability, and auth scheme
so you can quickly spin up accounts for demos or customize for production needs.
It wraps ID parsing and defaults so you can start with a one-liner. The hook
also tracks creation state so you can wire UI without extra reducers.

```tsx
import { AuthScheme, useCreateWallet } from '@miden-sdk/react';

function CreateWalletButton() {
  const {
    createWallet,  // Function to create wallet
    wallet,        // Created wallet (after success)
    isCreating,    // Loading state
    error,         // Error if creation failed
    reset,         // Reset state for new creation
  } = useCreateWallet();

  const handleCreate = async () => {
    try {
      // With defaults (private storage, mutable, Falcon auth)
      const newWallet = await createWallet();
      console.log('Created wallet:', newWallet.id().toString());

      // Or with custom options
      const customWallet = await createWallet({
        storageMode: 'private',  // 'private' | 'public'
        authScheme: AuthScheme.Falcon, // Default; AuthScheme.ECDSA for ECDSA
      });
    } catch (err) {
      console.error('Failed to create wallet:', err);
    }
  };

  return (
    <div>
      {error && (
        <div>
          Error: {error.message}
          <button onClick={reset}>Try Again</button>
        </div>
      )}

      <button onClick={handleCreate} disabled={isCreating}>
        {isCreating ? 'Creating...' : 'Create Wallet'}
      </button>

      {wallet && <div>Created: {wallet.id().toString()}</div>}
    </div>
  );
}
```

#### `useCreateFaucet()`

Create new faucets for minting tokens. Ideal for dev/test flows where you need
a controlled token source and quick bootstrap of balances.
It handles storage/auth defaults and returns a ready faucet object. That
removes the usual setup friction when you just want tokens to exist.

```tsx
import { AuthScheme, useCreateFaucet } from '@miden-sdk/react';

function CreateFaucetForm() {
  const { createFaucet, faucet, isCreating, error, reset } = useCreateFaucet();

  const handleCreate = async () => {
    try {
      const newFaucet = await createFaucet({
        tokenSymbol: 'USDC',              // 1-4 character symbol
        decimals: 6,                       // Token decimals (default: 8)
        maxSupply: 1000000000n * 10n**6n, // Max supply in smallest units
        storageMode: 'private',            // Optional (default: 'private')
        authScheme: AuthScheme.Falcon,     // Optional (default: AuthScheme.Falcon)
      });
      console.log('Created faucet:', newFaucet.id().toString());
    } catch (err) {
      console.error('Failed:', err);
    }
  };

  return (
    <div>
      {error && <div>Error: {error.message}</div>}
      <button onClick={handleCreate} disabled={isCreating}>
        {isCreating ? 'Creating...' : 'Create USDC Faucet'}
      </button>
    </div>
  );
}
```

#### `useImportAccount()`

Import an existing account into the client. This lets you start tracking an
on-chain account by ID, or restore a private account from a file/seed.
The hook normalizes ID formats and hides SDK branching. It also exposes the
imported account so you can update UI immediately.

```tsx
import { useImportAccount } from '@miden-sdk/react';

function ImportAccountButton({ accountId }: { accountId: string }) {
  const { importAccount, account, isImporting, error, reset } = useImportAccount();

  const handleImport = async () => {
    await importAccount({ type: 'id', accountId });
  };

  return (
    <button onClick={handleImport} disabled={isImporting}>
      {isImporting ? 'Importing...' : 'Import Account'}
    </button>
  );
}
```

### Note Hooks

#### `useNotes(options?)`

List and filter notes (incoming transactions). Includes consumable notes and
optional summaries that bundle asset metadata so you can render balances and
labels without extra lookups. It syncs notes after successful syncs so you
don't have to wire listeners. Summaries reduce boilerplate around asset
metadata and formatting.

```tsx
import { useNotes } from '@miden-sdk/react';

function NotesList() {
  const {
    notes,            // All notes matching filter
    consumableNotes,  // Payments (P2ID and P2IDE notes) ready to be consumed
    noteSummaries,    // Summary objects with asset metadata
    isLoading,
    error,
    refetch,
  } = useNotes();

  // With filtering options
  const { notes: committedNotes } = useNotes({
    status: 'committed',  // 'all' | 'consumed' | 'committed' | 'expected' | 'processing'
    accountId: '0x...',   // Filter by account
    sender: '0x...',      // Filter by sender (any format, normalized internally)
    excludeIds: ['0xnote1...'], // Exclude specific note IDs
  });

  return (
    <div>
      <h2>Consumable Notes ({consumableNotes.length})</h2>
      {consumableNotes.map(note => (
        <div key={note.inputNoteRecord().id()?.toString()}>
          {note.inputNoteRecord().id()?.toString()}
        </div>
      ))}

      <h2>Note Summaries</h2>
      {noteSummaries.map(summary => (
        <div key={summary.id}>
          {summary.id} — {summary.assets.map(a => `${a.amount} ${a.symbol ?? a.assetId}`).join(', ')}
        </div>
      ))}
    </div>
  );
}
```

#### `useNoteConsumability(note, options?)`

Show whether a note can be consumed: now, after a block height, or never. The
hook screens the note, imported or not, with the screener sync uses, and
screens it again after each sync. Pass `accountId` to screen for one account;
omit it to screen every tracked account. An empty screen of
tracked accounts reads as `never`; with no tracked account, `status` stays
`null` because nothing was screened.

```tsx
import { useNoteConsumability } from '@miden-sdk/react';

function NoteStatus({ note, accountId }) {
  const {
    status,         // null until screened, then one of the kinds below
    consumability,  // the screener's NoteConsumability entries
    isLoading,
    error,
    refetch,
  } = useNoteConsumability(note, { accountId });

  if (!status) return <span>Checking...</span>;
  if (status.kind === 'immediately') return <span>Claimable now</span>;
  if (status.kind === 'afterBlock')
    return <span>Unlocks at block {status.blockHeight}</span>;
  return <span>Not claimable</span>; // status.kind === 'never'
}
```

The hook only presents the screen. What to claim still comes from
`useNotes().consumableNotes`, which holds payments consumable now: a note this
hook reports `immediately` may be another trader's PSWAP order, which
consuming would fill from your vault. `getNoteConsumabilityStatus(entries,
accountIdHex?)` derives the same status from any `NoteConsumability[]`, such
as `ConsumableNoteRecord.noteConsumability()`.

#### `useNoteStream(options?)`

Temporal note tracking with a unified model. Replaces the common pattern of
`handledNoteIds` refs, deferred baselines, and dual-track note decoding.
Returns `StreamedNote` objects that merge summary data with the underlying
record and pre-decode attachments.

A streamed note is any input note in the status, not necessarily a payment.
Check `note.standardPayment` (true only for a P2ID or P2IDE payment) before
treating it as incoming funds or consuming it.

Features:
- **Unified `StreamedNote` type** with sender (bech32), amount, assets, attachment, `standardPayment`, and `firstSeenAt` timestamp
- **Built-in filtering** by sender, status, `since` timestamp, `excludeIds`, and custom `amountFilter`
- **`markHandled` / `markAllHandled`** to exclude processed notes without removing them from the store
- **`snapshot()`** to capture current note IDs and timestamp for passing to the next phase

```tsx
import { useNoteStream } from '@miden-sdk/react';

function IncomingNotes({ opponentId }: { opponentId: string }) {
  const { notes, latest, markHandled, snapshot } = useNoteStream({
    sender: opponentId,       // Only notes from this sender
    status: 'committed',      // 'all' | 'consumed' | 'committed' | 'expected' | 'processing'
    // since: phaseStartTime, // Only notes after this timestamp
    // excludeIds: staleIds,  // Exclude specific note IDs
    // amountFilter: (a) => a >= 100n,
  });

  useEffect(() => {
    if (latest) {
      console.log('New note!', latest.attachment);
      markHandled(latest.id);
    }
  }, [latest, markHandled]);

  // Capture state for next phase
  const handlePhaseEnd = () => {
    const snap = snapshot(); // { ids: Set<string>, timestamp: number }
    // Pass snap.ids as excludeIds or snap.timestamp as since to next phase
  };

  return <div>{notes.length} unhandled notes</div>;
}
```

The `StreamedNote` type provides:
```typescript
interface StreamedNote {
  id: string;              // Note ID (hex)
  sender: string;          // Sender account ID (bech32 for the client's network, hex before a client exists)
  amount: bigint;          // First fungible asset amount (0n if none)
  assets: NoteAsset[];     // All assets on the note
  record: InputNoteRecord; // Underlying record for escape-hatch access
  firstSeenAt: number;     // Timestamp (ms) when first observed
  attachment: bigint[] | null; // Pre-decoded attachment values
}
```

#### `useAssetMetadata(assetIds)`

Fetch asset symbols/decimals for a list of asset IDs. This is the lightweight
way to enrich balances and note lists with human-friendly token info.
It batches lookups and caches results for reuse across components. That avoids
repeated RPC calls and inconsistent labels. Lookups go to the node the
provider's client was created against (`client.endpoint()`), so nothing is
fetched until `MidenProvider` is ready.

```tsx
import { useAssetMetadata } from '@miden-sdk/react';

function AssetLabels({ assetIds }: { assetIds: string[] }) {
  const { assetMetadata } = useAssetMetadata(assetIds);
  return (
    <ul>
      {assetIds.map((id) => {
        const meta = assetMetadata.get(id);
        return (
          <li key={id}>
            {id} — {meta?.symbol ?? 'UNKNOWN'} ({meta?.decimals ?? 0})
          </li>
        );
      })}
    </ul>
  );
}
```

### Transaction Hooks

All transaction hooks follow a consistent pattern with `stage` tracking:

| Stage | Description |
|-------|-------------|
| `'idle'` | Not started |
| `'executing'` | Building/executing request |
| `'proving'` | Generating ZK proof |
| `'submitting'` | Submitting to network |
| `'complete'` | Transaction confirmed |

#### `useSend()`

Send tokens from one account to another. Handles the full lifecycle (execute,
prove, submit, apply) and delivers private notes automatically when needed.
It collapses the multi-step transaction pipeline into a single call with stage
tracking. You get private note delivery without having to remember the extra
send step.

Built-in features:
- **Auto pre-sync** before executing (disable with `skipSync: true`)
- **Concurrency guard** prevents double-sends while a transaction is in-flight
- **Attachment support** for sending arbitrary data with notes
- **`sendAll`** to send the full balance of an asset

```tsx
import { useSend } from '@miden-sdk/react';

function SendForm() {
  const {
    send,       // Function to execute send
    result,     // { txId, note } after success; note is set only with returnNote
    isLoading,  // true during transaction
    stage,      // Current stage
    error,
    reset,
  } = useSend();

  const handleSend = async () => {
    try {
      const { txId } = await send({
        from: '0xsender...',      // Sender account ID
        to: '0xrecipient...',     // Recipient account ID
        assetId: '0xtoken...',    // Asset ID (token id)
        amount: 100n,             // Amount in smallest units

        // Optional parameters
        noteType: 'private',      // 'private' | 'public' (default: 'private')
        attachment: [1n, 2n, 3n], // Arbitrary data payload
        skipSync: false,          // Skip auto-sync before send (default: false)
        sendAll: false,           // Send full balance (ignores amount)
      });

      console.log('Sent! TX:', txId);
    } catch (err) {
      console.error('Send failed:', err);
    }
  };

  return (
    <div>
      {error && <div>Error: {error.message}</div>}

      <button onClick={handleSend} disabled={isLoading}>
        {isLoading ? `Sending (${stage})...` : 'Send Tokens'}
      </button>

      {result && <div>Success! TX: {result.txId}</div>}
    </div>
  );
}
```

A private send waits for the transaction to commit and then relays the note to
the recipient. If the note is not delivered after the transaction was submitted,
`send` rejects with a `PrivateNoteDeliveryError` (code
`PRIVATE_NOTE_DELIVERY_FAILED`) carrying `transactionId` and the undelivered
note; the transaction itself is not undone. See
[`useResendPrivateNotes()`](#useresendprivatenotes) to try again.

#### `useMultiSend()`

Create multiple P2ID output notes in a single transaction. This is ideal for
batched payouts or airdrops; with `noteType: 'private'`, the hook also delivers
each note to recipients via `sendPrivateOutputNote`. Every recipient is
attempted even if an earlier relay fails; any note not delivered rejects the call
with a `PrivateNoteDeliveryError` listing the `delivered` and `undelivered`
notes, which [`useResendPrivateNotes()`](#useresendprivatenotes) takes.
It builds the request and executes the full pipeline in one go. That means
fewer chances to handle batching incorrectly or forget private note delivery.

Built-in features:
- **Auto pre-sync** before executing (disable with `skipSync: true`)
- **Concurrency guard** prevents double-sends while a transaction is in-flight
- **Per-recipient note type and attachment overrides**

```tsx
import { useMultiSend } from '@miden-sdk/react';

function MultiSendButton() {
  const { sendMany, isLoading, stage } = useMultiSend();

  const handleSend = async () => {
    await sendMany({
      from: '0xsender...',
      assetId: '0xtoken...',
      recipients: [
        { to: '0xrec1...', amount: 100n },
        { to: '0xrec2...', amount: 250n, attachment: [42n] },
      ],
      noteType: 'public',  // Default for all recipients
      skipSync: false,      // Optional: skip auto-sync (default: false)
    });
  };

  return (
    <button onClick={handleSend} disabled={isLoading}>
      {isLoading ? `Sending (${stage})...` : 'Multi-Send'}
    </button>
  );
}
```

#### `useBatch()`

Submit multiple transactions across one or more tracked accounts as one atomic
batch — every tx lands together or none does. Each item pairs a local account
with a pre-built `TransactionRequest`. Later items may consume notes produced by
earlier ones (even across accounts); push order must respect
producer-before-consumer. The underlying primitive returns a block number
rather than per-tx ids, so the hook's result is `{ blockNumber }`.
Each tx is proven inside that primitive by the client's built-in local prover,
so `MidenProvider`'s `prover` setting and its fallback do not apply to batches.
In the browser the batch runs in the client's Web Worker, so the page stays
responsive while it proves; with `useWorker: false`, or without `Worker`
support, it proves on the calling thread and blocks the page until it settles,
so keep batches small there. Through the worker, `sign` waits without a limit
unless `callbackTimeoutMs` sets one, so a stalled signer holds the batch and
later worker calls; see
[Keystore Callback Timeouts](#keystore-callback-timeouts) to set a finite
timeout.

Built-in features:
- **Auto pre-sync** before submit (disable with `skipSync: true`)
- **Concurrency guard** rejects a second `batch()` while the first is still
  in flight (`BATCH_BUSY`)
- **Atomicity** — the batch path uses the same proven-batch RPC the underlying
  `submitNewTransactionBatch` exposes; the store applies all per-tx updates
  in one IndexedDB transaction

```tsx
import { useBatch, useMidenClient } from '@miden-sdk/react';
import { BatchItem, NoteType } from '@miden-sdk/miden-sdk';

function BatchButton() {
  const { batch, isLoading, stage } = useBatch();
  const client = useMidenClient();

  const handleBatch = async () => {
    const sendReq = await client.newSendTransactionRequest(
      alice, bob, token, NoteType.Private, 50n, null, null,
    );
    const consumeReq = await client.newConsumeTransactionRequest([incomingNote], bob);

    const { blockNumber } = await batch({
      items: [
        { account: alice, request: sendReq },
        { account: bob,   request: consumeReq },  // can consume notes from earlier items
      ],
    });
    console.log('Batch submitted at chain tip', blockNumber);
  };

  return (
    <button onClick={handleBatch} disabled={isLoading}>
      {isLoading ? `Submitting (${stage})...` : 'Submit batch'}
    </button>
  );
}
```

Pass `skipSync: true` if you've already synced and want to avoid the pre-submit
round-trip. The hook itself never serializes the requests: the WASM `BatchItem`
constructor takes the `TransactionRequest` by reference. A client running a
Web Worker serializes each request once to hand the batch to the worker.

#### `useWaitForCommit()`

Wait for a transaction to be committed. Useful for gating UI transitions,
follow-up actions, or polling-driven workflows that depend on finality.
It handles sync + polling loops and the discarded/timeout edge cases. So you
can keep UI logic simple and avoid bespoke timers.

```tsx
import { useWaitForCommit } from '@miden-sdk/react';

function WaitForTx({ txId }: { txId: string }) {
  const { waitForCommit } = useWaitForCommit();

  const handleWait = async () => {
    await waitForCommit(txId, { timeoutMs: 10_000, intervalMs: 1_000 });
  };

  return <button onClick={handleWait}>Wait for Commit</button>;
}
```

#### `useTransactionHistory()`

Query transaction history and get live state for a single transaction. You can
pass a single ID, multiple IDs, or a custom filter. Results refresh
after each successful sync by default. Pass a custom filter as a factory, e.g.
`filter: () => TransactionFilter.uncommitted()` defined at module scope: a
`TransactionFilter` instance is consumed by the first fetch, so a refetch with
it fails.
It hides the filter plumbing and provides a single-record convenience view.
The hook keeps lists fresh on sync so you don't wire manual refreshes.

```tsx
import { useTransactionHistory } from '@miden-sdk/react';

function TxHistory() {
  const { records, isLoading, refetch } = useTransactionHistory();

  if (isLoading) return <div>Loading...</div>;

  return (
    <div>
      <button onClick={refetch}>Refresh</button>
      <ul>
        {records.map((record) => (
          <li key={record.id().toHex()}>{record.id().toHex()}</li>
        ))}
      </ul>
    </div>
  );
}
```

```tsx
import { useTransactionHistory } from '@miden-sdk/react';

function TxStatus({ txId }: { txId: string }) {
  const { record, status } = useTransactionHistory({ id: txId });

  if (!record) return <div>Not found</div>;

  return (
    <div>
      {record.id().toHex()} → {status}
    </div>
  );
}
```

#### `useWaitForNotes()`

Wait until an account has consumable notes. Great for mint → consume pipelines
and other flows where you want to proceed only when notes are ready.
It wraps the poll/sync loop and returns notes once the threshold is met. That
keeps workflows linear without ad-hoc sleeps.

```tsx
import { useWaitForNotes } from '@miden-sdk/react';

function WaitForNotes({ accountId }: { accountId: string }) {
  const { waitForConsumableNotes } = useWaitForNotes();

  const handleWait = async () => {
    const notes = await waitForConsumableNotes({
      accountId,
      minCount: 1,
      timeoutMs: 10_000,
      intervalMs: 1_000,
    });
    // Payments only (P2ID and P2IDE notes), as in useNotes().consumableNotes.
    console.log('Notes ready:', notes.length);
  };

  return <button onClick={handleWait}>Wait for Notes</button>;
}
```

#### `useWaitForAccountUpdate()`

Wait for an externally driven account-state update (for example, a note
consumed by a network operator or another client). Watches either the full
account commitment (`account.to_commitment()`) or a specific storage `slot` /
`mapKey`, and exposes `unsubscribe()` plus automatic cleanup on unmount.

```tsx
import { useWaitForAccountUpdate } from '@miden-sdk/react';

function WaitForAccountUpdate({ accountId }: { accountId: string }) {
  const { waitForAccountUpdate, unsubscribe, isWaiting, error } =
    useWaitForAccountUpdate();

  const handleWait = async () => {
    try {
      const updated = await waitForAccountUpdate(accountId, {
        slot: 'counter::value',
        timeoutMs: 30_000,
        intervalMs: 1_000,
      });
      console.log('Account updated:', updated.to_commitment().toHex());
    } catch {
      // Wait errors are exposed on `error` state.
    }
  };

  return (
    <div>
      <button onClick={handleWait} disabled={isWaiting}>
        {isWaiting ? 'Waiting...' : 'Wait for Update'}
      </button>
      {isWaiting && <button onClick={unsubscribe}>Cancel</button>}
      {error && <p>{error.message}</p>}
    </div>
  );
}
```

#### `useMint()`

Mint new tokens from a faucet you control. The hook handles the full tx pipeline
and is perfect for quickly funding accounts in dev/test environments.
Defaults and ID parsing keep the call small while still letting you tune note
type. It also tracks stages so you can surface progress without extra state.

```tsx
import { useMint } from '@miden-sdk/react';

function MintForm() {
  const { mint, result, isLoading, stage, error, reset } = useMint();

  const handleMint = async () => {
    try {
      const { transactionId } = await mint({
        faucetId: '0xmyfaucet...',      // Your faucet ID
        targetAccountId: '0xwallet...', // Recipient wallet
        amount: 1000n * 10n**8n,        // Amount to mint
        noteType: 'private',            // Optional: 'private' | 'public'
      });

      console.log('Minted! TX:', transactionId);
    } catch (err) {
      console.error('Mint failed:', err);
    }
  };

  return (
    <button onClick={handleMint} disabled={isLoading}>
      {isLoading ? `Minting (${stage})...` : 'Mint 1000 Tokens'}
    </button>
  );
}
```

Every transaction hook takes an amount as a `bigint` or a `number`. A `number`
must be a safe integer: anything else (`2 ** 53`, `1.5`, `NaN`) throws
`<method>: amount must be a safe integer when given as a number` before the
amount reaches a transaction builder, so pass a `bigint` above `2 ** 53 - 1`.

#### `useWithdrawUsdcx()`

Withdraw USDCx through Circle xReserve. The hook emits one public burn note
that the USDCx faucet (a public account) consumes and burns, and Circle then
releases USDC to the recipient on the destination domain. It syncs afterwards
unless `skipSync` is set.

```tsx
const { withdrawUsdcx, isLoading, stage } = useWithdrawUsdcx();

await withdrawUsdcx({
  from: senderAccountId,
  faucetId: usdcxFaucetId,
  amount: 1_000_000n,
  destinationDomain: 6, // Circle domain, for example 6 for Arbitrum
  // Circle's 32-byte recipient: an EVM address left-padded with zeros
  destinationRecipient: '0x' + evmAddress.slice(2).padStart(64, '0'),
});
```

A `destinationRecipient` that is not a 0x-prefixed 32-byte hex string throws
before the note is built.

#### `useClaimAggLayerDeposit()`

Claim an inbound AggLayer deposit. The hook builds the public CLAIM note with
`Note.createClaimNote(...)`, submits it as the sender with the bridge account
declared as a foreign account, and resolves to `{ txId, note }`. The bridge
consumes the note and mints the deposit.

```tsx
const { claimAggLayerDeposit, isLoading, stage } = useClaimAggLayerDeposit();

const { txId, note } = await claimAggLayerDeposit({
  from: senderAccountId,
  bridgeAccount: bridgeAccountId,
  proof, // ClaimProofData from the AggLayer claimAsset data
  leaf, // ClaimLeafData from the same data
  scale: 10, // the faucet's decimal scale
});
```

A `scale` that is not an integer from 0 to 18 throws before the note is built;
the Miden amount is `floor(leaf amount / 10^scale)`.

#### `useConsume()`

Consume notes with your account. Supports multiple note IDs and handles proof
generation and submission automatically. Consuming runs each note's script: a
P2ID or P2IDE payment moves its assets in, and a note running another script
can also move assets out, so check `isStandardPayment(record)` first.
It wraps the multi-step consume pipeline so you don't have to string calls
together. That prevents common snags like forgetting to sync or submit.

```tsx
import { useConsume } from '@miden-sdk/react';

function ConsumeNotes() {
  const { consume, result, isLoading, stage, error, reset } = useConsume();

  const handleConsume = async (notes: string[]) => {
    try {
      const { transactionId } = await consume({
        accountId: '0xmywallet...',  // Your wallet ID
        notes,                        // Note IDs, InputNoteRecords, or Note objects
      });

      console.log('Consumed! TX:', transactionId);
    } catch (err) {
      console.error('Consume failed:', err);
    }
  };

  return (
    <button
      onClick={() => handleConsume(['0xnote1...', '0xnote2...'])}
      disabled={isLoading}
    >
      {isLoading ? `Consuming (${stage})...` : 'Claim Tokens'}
    </button>
  );
}
```

#### `useSwap()`

Create atomic swap offers. Use it to build escrow-style swaps with configurable
note types for both the swap note and the payback note.
The hook hides request construction and lets you focus on trade parameters.
Stage tracking helps you provide clear UX during proof/submission.

```tsx
import { useSwap } from '@miden-sdk/react';

function SwapForm() {
  const { swap, result, isLoading, stage, error, reset } = useSwap();

  const handleSwap = async () => {
    try {
      const { transactionId } = await swap({
        accountId: '0xmywallet...',

        // What you're offering
        offeredFaucetId: '0xtokenA...',
        offeredAmount: 100n,

        // What you want in return
        requestedFaucetId: '0xtokenB...',
        requestedAmount: 50n,

        // Optional
        noteType: 'private',        // Note type for swap note
        paybackNoteType: 'private', // Note type for payback note
      });

      console.log('Swap created! TX:', transactionId);
    } catch (err) {
      console.error('Swap failed:', err);
    }
  };

  return (
    <button onClick={handleSwap} disabled={isLoading}>
      {isLoading ? `Creating Swap (${stage})...` : 'Create Swap Offer'}
    </button>
  );
}
```

#### `usePswapCreate()`

Create a partial-swap (PSWAP) note. Unlike `useSwap`, a PSWAP can be filled by
multiple consumers — each fill emits a payback note to the creator and, on a
partial fill, a remainder PSWAP note carrying the unfilled portion. Use this
when you want an offer that lives on-chain and can be matched piecemeal.

```tsx
import { usePswapCreate } from '@miden-sdk/react';

function CreatePswapForm() {
  const { pswapCreate, isLoading, stage } = usePswapCreate();

  const handleCreate = async () => {
    await pswapCreate({
      accountId: '0xmywallet...',
      offeredFaucetId: '0xtokenA...',
      offeredAmount: 100n,
      requestedFaucetId: '0xtokenB...',
      requestedAmount: 50n,
      // noteType, paybackNoteType — default 'private'
    });
  };

  return (
    <button onClick={handleCreate} disabled={isLoading}>
      {isLoading ? `Creating PSWAP (${stage})...` : 'Create PSWAP'}
    </button>
  );
}
```

#### `usePswapConsume()`

Fill an existing PSWAP note in whole or in part. The consumer supplies
`fillAmount` of the requested asset and receives a proportional share of the
offered asset. The `note` field accepts a hex string ID, a `NoteId` object,
an `InputNoteRecord`, or a `Note` — strings and `NoteId`s are looked up from
the local store; records and `Note`s are used directly.

```tsx
import { usePswapConsume } from '@miden-sdk/react';

function FillPswapButton({ accountId, note }: Props) {
  const { pswapConsume, isLoading, stage } = usePswapConsume();

  const handleFill = async () => {
    await pswapConsume({
      accountId,
      note, // string | NoteId | InputNoteRecord | Note
      fillAmount: 25n,
    });
  };

  return (
    <button onClick={handleFill} disabled={isLoading}>
      {isLoading ? stage : 'Fill PSWAP'}
    </button>
  );
}
```

#### `usePswapCancel()`

Cancel a PSWAP note as its creator and reclaim the unfilled offered asset.
The submitting account must be the original creator; the WASM builder
enforces this at request-build time.

```tsx
import { usePswapCancel } from '@miden-sdk/react';

function CancelPswapButton({ accountId, note }: Props) {
  const { pswapCancel, isLoading, stage } = usePswapCancel();

  const handleCancel = async () => {
    await pswapCancel({ accountId, note });
  };

  return (
    <button onClick={handleCancel} disabled={isLoading}>
      {isLoading ? stage : 'Cancel PSWAP'}
    </button>
  );
}
```

#### `usePswapLineages()` / `usePswapLineagesFor()` / `usePswapLineage()`

Read the partial-swap orders this client is tracking. As a PSWAP note is filled
round by round, the client follows the chain — original note → remainder →
remainder — and records each step as a **lineage** keyed by a stable `orderId`.
These query hooks expose that tracked state and refresh after every successful
sync. They return `{ lineages | lineage, isLoading, error, refetch }`.

```tsx
import {
  usePswapLineages,
  usePswapLineagesFor,
  usePswapLineage,
} from '@miden-sdk/react';

// Every lineage tracked by this client
const { lineages } = usePswapLineages();

// Only the lineages created by one account
const { lineages: mine } = usePswapLineagesFor('0xmywallet...');

// A single order by its stable id
const { lineage } = usePswapLineage(orderId);

function OrderRow({ orderId }: { orderId: string }) {
  const { lineage, isLoading } = usePswapLineage(orderId);
  if (isLoading) return <span>Loading…</span>;
  if (!lineage) return <span>Not tracked</span>;
  return (
    <span>
      {lineage.orderId()} — {lineage.remainingOffered().toString()} left,
      state {lineage.state()}
    </span>
  );
}
```

#### `usePswapCancelByOrder()`

Cancel a tracked PSWAP by its stable `orderId` and reclaim the unfilled offered
asset on the lineage's current tip. Unlike `usePswapCancel`, you don't need to
hold the tip note — the creator account and tip are resolved from the locally
tracked lineage, so only the order id is required.

```tsx
import { usePswapCancelByOrder } from '@miden-sdk/react';

function CancelOrderButton({ orderId }: { orderId: string }) {
  const { pswapCancelByOrder, isLoading, stage } = usePswapCancelByOrder();

  return (
    <button onClick={() => pswapCancelByOrder({ orderId })} disabled={isLoading}>
      {isLoading ? stage : 'Cancel order'}
    </button>
  );
}
```

#### `useTransaction()`

Execute a custom `TransactionRequest` or build one with the client. This is the
escape hatch for advanced flows not covered by higher-level hooks.
It standardizes the execute/prove/submit flow while still letting you craft the
request. You get progress and error handling without wrapping every call
yourself.

Built-in features:
- **Auto pre-sync** before executing (disable with `skipSync: true`)
- **Concurrency guard** prevents double-executions while a transaction is in-flight
- **Anchored execution** via `anchor` — pins the reference block so a summary signed at that block reproduces exactly (see [`useChainAnchor()`](#usechainanchor--usepreview))
- **Private note delivery** via `privateNoteTarget`: after the transaction commits, every private output note is relayed to that account. The target is checked before anything executes; a note not delivered once the transaction is submitted rejects with a `PrivateNoteDeliveryError`, as in `useSend()`

```tsx
import { useTransaction } from '@miden-sdk/react';
import { AccountId, NoteType } from '@miden-sdk/miden-sdk';

function CustomTransactionButton({ accountId }: { accountId: string }) {
  const { execute, isLoading, stage } = useTransaction();

  const handleRun = async () => {
    await execute({
      accountId,
      request: (client) =>
        client.newSwapTransactionRequest(
          AccountId.fromHex(accountId),
          AccountId.fromHex('0xassetA'),
          10n,
          AccountId.fromHex('0xassetB'),
          5n,
          NoteType.Private,
          NoteType.Private
        ),
      skipSync: false, // Optional: skip auto-sync (default: false)
    });
  };

  return (
    <button onClick={handleRun} disabled={isLoading}>
      {isLoading ? stage : 'Run Transaction'}
    </button>
  );
}
```

#### `useResendPrivateNotes()`

Relay private notes that a transaction hook could not deliver. The SDK keeps no
queue and never re-sends a note on its own, so a `PrivateNoteDeliveryError` is
the only record of what is still owed. `resend` syncs once, so a note whose
transaction has committed since then has the proof the relay needs, and
attempts every note through the provider's `runExclusive` lock. Delivery is
idempotent by note id, so repeating a resend is safe; a note that still fails
comes back in a new `PrivateNoteDeliveryError` with `commitment: 'unknown'`.

```tsx
import { useState } from 'react';
import {
  PrivateNoteDeliveryError,
  useResendPrivateNotes,
  useSend,
} from '@miden-sdk/react';

function PrivateSend({ from, to, assetId }) {
  const { send } = useSend();
  const { resend, isLoading, error } = useResendPrivateNotes();
  const [owed, setOwed] = useState(null);

  const handleSend = async () => {
    try {
      await send({ from, to, assetId, amount: 100n, noteType: 'private' });
    } catch (err) {
      if (err instanceof PrivateNoteDeliveryError) {
        // The transaction went through; only the delivery is outstanding.
        setOwed({ transactionId: err.transactionId, notes: err.undelivered });
      }
    }
  };

  return (
    <div>
      <button onClick={handleSend}>Send</button>
      {owed && (
        <button onClick={() => resend(owed).then(() => setOwed(null))} disabled={isLoading}>
          Retry delivery
        </button>
      )}
      {error && <div>Still not delivered: {error.message}</div>}
    </div>
  );
}
```

A note whose transaction this client could not apply is not in its store, so it
cannot be resent from this client.

#### `useChainAnchor()` / `usePreview()`

`usePreview()` derives the summary pending authorization without submitting.
`useChainAnchor()` pins the reference block that summary is derived at, for
flows whose summary binds that block, such as single-signature co-signing.

**Multisig proposals need no anchor.** Since protocol 0.17 a multisig summary
binds a bound block named in its auth args, and miden-client tracks that block
when it executes the request. Build the request with
`client.feeAwareTransactionRequestBuilder(accountId)`, which also declares that
block with `withBlockNumbers`, ship the request bytes, and let every party
preview and execute at its own tip once its client has synced to at least the
bound block (the largest of `request.blockNumbers()`); below it the call fails
with `requested block N is after transaction reference block M`. `usePreview`
does not sync, and `useTransaction` syncs through the provider's `sync()`, which
returns early while another sync runs, so sync and then check the height before
verifying or executing. A finished request that another party built gets its
multisig auth args from `client.withFeeAwareAuth(request, accountId)`; that
copy does not declare the bound block, so the height check below cannot read
it, and a co-signer syncs before previewing it. Re-executing an older multisig
proposal at an anchor fails once the node prunes that block's account state
(50 blocks).

```tsx
import { useMiden, usePreview } from '@miden-sdk/react';
import { TransactionRequest } from '@miden-sdk/miden-sdk';

// Multisig co-signer: re-derive at the local tip from the proposer's bytes.
function VerifyMultisig({ accountId, requestBytes, proposed }) {
  const { client, sync } = useMiden();
  const { preview } = usePreview();

  return (
    <button
      onClick={async () => {
        const request = TransactionRequest.deserialize(requestBytes);
        await sync();
        // sync() returns early while another sync runs; confirm the height.
        const bound = Math.max(0, ...request.blockNumbers());
        if ((await client.getSyncHeight()) < bound) {
          throw new Error("not synced to the proposal's bound block yet; retry");
        }
        const derived = await preview({ accountId, request });
        if (derived.toCommitment().toHex() === proposed.toCommitment().toHex()) {
          await sign(derived);
        }
      }}
    >
      Verify and sign
    </button>
  );
}
```

A summary that binds the reference block only authorizes an execution at that
exact block. In a flow that collects such signatures and executes later, the
signer, co-signers and executor are all at different sync heights, and a
`ChainAnchor` is what makes them agree on one summary.

```tsx
import { useChainAnchor, useMiden, usePreview, useTransaction } from '@miden-sdk/react';
import { ChainAnchor } from '@miden-sdk/miden-sdk';

// Signer: capture the anchor, derive the summary at it, ship both.
function Propose({ accountId, buildRequest }) {
  const { client } = useMiden();
  const { captureAnchor } = useChainAnchor();
  const { preview } = usePreview();

  return (
    <button
      onClick={async () => {
        // Resolve the factory once and pass that object to both calls. A
        // factory builds a new request per call, and anchoredRequest is state,
        // so inside this handler it still holds the previous value.
        const request = await buildRequest(client);
        const anchor = await captureAnchor({ request });
        const summary = await preview({ accountId, request, anchor });
        await shipToCosigners(
          request.serialize(),
          anchor.serialize(),
          summary.serialize()
        );
      }}
    >
      Propose
    </button>
  );
}

// Co-signer: re-derive at the signer's anchor and compare before signing.
// Deriving such a summary at the local sync height yields a different one.
function Verify({ accountId, request, anchorBytes, proposed }) {
  const { preview } = usePreview();

  return (
    <button
      onClick={async () => {
        const anchor = ChainAnchor.deserialize(anchorBytes);
        const derived = await preview({ accountId, request, anchor });
        if (derived.toCommitment().toHex() === proposed.toCommitment().toHex()) {
          await sign(derived);
        }
      }}
    >
      Verify and sign
    </button>
  );
}

// Executor: replay at the same anchor, whatever the local height is by now.
function Execute({ accountId, request, anchor }) {
  const { execute } = useTransaction();
  return (
    <button onClick={() => execute({ accountId, request, anchor })}>
      Execute
    </button>
  );
}
```

`useChainAnchor()` returns
`{ captureAnchor, anchor, anchoredRequest, isCapturing, error, reset }` and
`usePreview()` returns `{ preview, summary, isPreviewing, error, reset }`.
`anchoredRequest` is the exact request the anchor was captured for; on a later
interaction, preview and execute against it rather than re-resolving a factory,
which would build a different transaction than the one the anchor pins. Inside
the handler that captured, it still holds the previous value, so pass the object
you resolved there, as `Propose` does.
`preview` rejects with `code: "TRANSACTION_ALREADY_AUTHORIZED"` when the
transaction needs no further signatures — submit it with `useTransaction`
instead. Both reject with `code: "OPERATION_BUSY"` if called while a previous
call is in flight. Codes originating in the client rather than this package
(`TRANSACTION_ALREADY_AUTHORIZED`, `INVALID_CHAIN_ANCHOR`) prefix the message on
Node instead of appearing as a property. An anchor and a summary are both bound to one chain, so
changing clients clears `anchor`, `summary` and `error`, and a call in flight
across the swap rejects instead of resolving — with `code: "STALE_CLIENT"` if
it would otherwise have succeeded. Those rejections never reach `error` state,
so handle them at the call site.

An anchor validates its own internal consistency on `deserialize`, so it can
never be malformed — but it can be pinned to the wrong block, or to a block that
never existed. When it came from an untrusted party, re-derive the summary at
the received anchor with `usePreview` and compare `toCommitment()` against the
summary you were asked to sign, and fetch the header for `anchor.blockNum()`
with `RpcClient.getBlockHeaderByNumber` to confirm the block is real — the
anchor's own invariants are computable over an invented chain.

A match proves the request, anchor and summary agree with each other. It does
not prove intent, and it does not cover the transaction script: the commitment
is built from the account delta, the note commitments, the reference block, the
expiration delta and the user params, so two requests with identical effects
share one commitment. Inspect the effects before signing.

An anchor pins chain data, not account state — account records and
authenticated input notes still come from each participant's local store. If the
account moved in a way that changes the transaction's effects, the re-derived
summary will not match even though the anchor is correct. The converse does not
hold: because the summary binds the *delta* rather than the state it applies to,
an unrelated nonce bump, arriving assets, or a change to a multisig's signer set
or threshold leaves the commitment identical and passes verification. Check the
state you care about directly.

Note that `usePreview` and `useChainAnchor` run their VM execution on the main
thread — only `useTransaction().execute` is worker-backed.

#### `useCompile()`

Compile MASM source into an `AccountComponent`, `TransactionScript`, or
`NoteScript`. Mirrors `MidenClient.compile` from `@miden-sdk/miden-sdk`, so the
shape is identical whether you're in a React app or calling the SDK directly.

Returns three async methods, one per output type:

| Method | Input | Output |
|---|---|---|
| `component(options)` | `{ code, slots?, supportAllTypes? }` or `{ package, slots?, supportAllTypes? }` | `AccountComponent` |
| `txScript(options)`  | `{ code, libraries? }` or `{ package }` | `TransactionScript` |
| `noteScript(options)` | `{ code, libraries? }` or `{ package }` | `NoteScript` |

`package` is a compiled `Package` or its serialized `.masp` bytes, passed in place of `code`; `namespace` and `libraries` apply to source only. A component built from a package has the fixed metadata name `"custom"`.

Each `libraries` entry takes `{ namespace, code, linking? }`. `linking` accepts
the `Linking` enum (`Linking.Dynamic`, `Linking.Static`) or the raw strings
`"dynamic"` / `"static"`. Dynamic is the default and matches the FPI pattern
used in the tutorials: it is for procedures installed on an account the
transaction reaches. A helper library installed on no account, like the one
below, needs `Linking.Static`, which copies it into the script; linked
dynamically, the script compiles and then fails at execution.

```tsx
import { useCompile } from '@miden-sdk/react';
import { Linking } from '@miden-sdk/miden-sdk';

function ScriptBuilder({ libSource, noteSource }: { libSource: string; noteSource: string }) {
  const { noteScript, isReady } = useCompile();

  const handleBuild = async () => {
    const script = await noteScript({
      code: noteSource,
      libraries: [
        { namespace: 'my_lib::module', code: libSource, linking: Linking.Static },
      ],
    });
    // pass `script` to useTransaction, useExecuteProgram, or your own flow
  };

  return <button onClick={handleBuild} disabled={!isReady}>Compile</button>;
}
```

Compile is local and synchronous in practice — the hook doesn't expose
`isLoading` / `stage` / `error` state. Errors from the underlying compiler
(bad MASM, unresolved imports) throw from the returned promise; handle them
with regular `try`/`catch`.

#### `useExecuteProgram()`

Execute a program (view call) against an account and read the resulting stack
output. This runs locally and does not submit anything to the network. Useful
for reading on-chain state like storage maps or computed values.

Built-in features:
- **Auto pre-sync** before executing (disable with `skipSync: true`)
- **Concurrency guard** prevents double-executions while a call is in-flight
- **Ergonomic output** converts the raw `FeltArray` to a `bigint[]` array

```tsx
import { useExecuteProgram } from '@miden-sdk/react';

function ReadCountButton({ accountId, script }: { accountId: string; script: TransactionScript }) {
  const { execute, result, isLoading, error } = useExecuteProgram();

  const handleRead = async () => {
    const { stack } = await execute({
      accountId,
      script,
      // Optional:
      // adviceInputs: myAdviceInputs,
      // foreignAccounts: [otherAccountId],
      // skipSync: true,
    });
    console.log('Stack output:', stack); // bigint[]
  };

  return (
    <div>
      <button onClick={handleRead} disabled={isLoading}>
        {isLoading ? 'Executing...' : 'Read Count'}
      </button>
      {result && <p>Count: {result.stack[0].toString()}</p>}
      {error && <p>Error: {error.message}</p>}
    </div>
  );
}
```

#### `useSessionAccount(options)`

Manage a session wallet lifecycle: create, fund, and consume in a single flow.
Replaces the common 300+ line pattern of creating a temporary wallet, waiting
for funding, and consuming the funding note. Persists the session wallet ID
to localStorage for page reloads.

```tsx
import { useSessionAccount, useSend } from '@miden-sdk/react';

function SessionWallet({ mainWalletId, assetId }: { mainWalletId: string; assetId: string }) {
  const { send } = useSend();
  const { initialize, sessionAccountId, isReady, step, error, reset } =
    useSessionAccount({
      fund: async (sessionId) => {
        // Send tokens from main wallet to session wallet
        await send({ from: mainWalletId, to: sessionId, assetId, amount: 100n });
      },
      assetId,
      // Optional:
      // walletOptions: { storageMode: 'public' },
      // pollIntervalMs: 3000,
      // storagePrefix: 'miden-session',
    });

  if (error) return <div>Error: {error.message} <button onClick={reset}>Retry</button></div>;
  if (isReady) return <div>Session ready: {sessionAccountId}</div>;

  return (
    <button onClick={initialize} disabled={step !== 'idle'}>
      {step === 'idle' ? 'Start Session' : `${step}...`}
    </button>
  );
}
```

Steps: `idle` -> `creating` -> `funding` -> `consuming` -> `ready`

## Utilities

The SDK exports standalone utility functions for common tasks.

### Note Attachments

Read and write arbitrary data payloads on notes:

```typescript
import { readNoteAttachment, createNoteAttachment } from '@miden-sdk/react';

// Read attachment from a note record
const data = readNoteAttachment(noteRecord);
if (data) {
  console.log(data.values); // bigint[]
  console.log(data.kind);   // 'word' (<=4 values) or 'array' (>4 values)
}

// Create attachment for sending
const attachment = createNoteAttachment([1n, 2n, 3n]);
// <= 4 values -> Word (auto-padded to 4)
// > 4 values -> Array (auto-padded to multiple of 4)
```

### Account ID Normalization

Compare and normalize account IDs across hex and bech32 formats:

```typescript
import { normalizeAccountId, accountIdsEqual } from '@miden-sdk/react';

function compareAccountIds(accountId: string, otherId: string) {
  const normalizedId = normalizeAccountId(accountId); // bech32 for the client's network (raw id before a client exists)
  const equal = accountIdsEqual(accountId, otherId); // true when both inputs represent the same account
  return { normalizedId, equal };
}
```

### Byte Conversion

Utilities for bigint/byte conversions useful in cryptographic note data:

```typescript
import { bytesToBigInt, bigIntToBytes, concatBytes } from '@miden-sdk/react';

const n = bytesToBigInt(new Uint8Array([0x01, 0x00])); // 256n
const bytes = bigIntToBytes(256n, 2);                   // Uint8Array([0x01, 0x00])
const combined = concatBytes(bytes1, bytes2);            // Concatenated Uint8Array
```

### Storage Helpers

IndexedDB migration and namespaced localStorage persistence:

```typescript
import { migrateStorage, clearMidenStorage, createMidenStorage } from '@miden-sdk/react';

// When the stored version differs, target every IndexedDB database with the
// case-sensitive prefix `MidenClientDB_` for deletion, regardless of owner.
// Custom store names outside the prefix are excluded.
// Reserve the prefix for SDK stores.
await migrateStorage({
  version: '0.13.1',
  // versionKey: 'miden:storageVersion',  // default
  // reloadOnClear: true,                 // default
  // onBeforeClear: () => { /* save data */ },
});

// Namespaced localStorage for app state
const store = createMidenStorage('myapp');
store.set('lastOpponent', '0x1234...');
const opponent = store.get<string>('lastOpponent');
store.remove('lastOpponent');
store.clear(); // Clears only keys under 'myapp:' prefix
```

### Wallet Detection

Wait for a browser extension wallet to be detected before connecting:

```typescript
import { waitForWalletDetection } from '@miden-sdk/react';

const adapter = wallets[0].adapter;

// Default 5s timeout
await waitForWalletDetection(adapter);

// Custom timeout
await waitForWalletDetection(adapter, 10000);

// Returns immediately if already installed, otherwise
// listens for readyStateChange events with a timeout.
```

This replaces the common 30-line polling+timeout pattern needed when the wallet extension loads slowly. The adapter is duck-typed — any object with `readyState`, `on("readyStateChange", ...)`, and `off("readyStateChange", ...)` will work.

### Error Handling Utilities

WASM errors are cryptic. The SDK wraps common patterns with actionable messages:

```typescript
import { MidenError, wrapWasmError } from '@miden-sdk/react';

try {
  await client.someMethod(accountId);
} catch (e) {
  const wrapped = wrapWasmError(e);
  // MidenError with code: 'WASM_CLASS_MISMATCH' | 'WASM_POINTER_CONSUMED' |
  //   'WASM_NOT_INITIALIZED' | 'WASM_SYNC_REQUIRED' | 'SEND_BUSY' |
  //   'OPERATION_BUSY' | 'BATCH_BUSY' | 'STALE_CLIENT' | 'UNKNOWN'
  console.log(wrapped.message); // Human-readable with fix suggestions
}
```

See [the WASM troubleshooting guide](https://github.com/0xMiden/web-sdk/blob/next/docs/external/src/web-client/library/wasm-troubleshooting.md).

`PrivateNoteDeliveryError` is the `MidenError` with code
`PRIVATE_NOTE_DELIVERY_FAILED` that `useSend`, `useMultiSend` and
`useTransaction` reject with when a private note is not delivered after the
transaction was submitted. It carries `transactionId`, `commitment`
(`'committed'` or `'unknown'`), `delivered`, `undelivered` and `cause`; see
[`useResendPrivateNotes()`](#useresendprivatenotes).

## Common Patterns

### Error Handling

All hooks that can fail provide an `error` state and `reset` function:

```tsx
function MyComponent() {
  const { createWallet, error, reset } = useCreateWallet();

  if (error) {
    return (
      <div>
        <p>Error: {error.message}</p>
        <button onClick={reset}>Try Again</button>
      </div>
    );
  }

  // ...
}
```

### Loading States

Query hooks provide `isLoading`, mutation hooks provide both `isLoading` and `stage`:

```tsx
function TransactionButton() {
  const { send, isLoading, stage } = useSend();

  // Show detailed progress
  const buttonText = isLoading
    ? `${stage === 'proving' ? 'Generating proof' : 'Submitting'}...`
    : 'Send';

  return <button disabled={isLoading}>{buttonText}</button>;
}
```

### Refreshing Data

All query hooks provide a `refetch` function:

```tsx
function AccountBalance({ accountId }) {
  const { assets, refetch } = useAccount(accountId);

  // Refresh after a transaction
  const handleSendComplete = async () => {
    await refetch();
  };

  return (
    <div>
      {/* ... */}
      <button onClick={refetch}>Refresh Balance</button>
    </div>
  );
}
```

### Waiting for Client Ready

Always check `isReady` before using hooks that require the client:

```tsx
function MyFeature() {
  const { isReady } = useMiden();
  const { createWallet } = useCreateWallet();

  if (!isReady) {
    return <div>Please wait...</div>;
  }

  return <button onClick={() => createWallet()}>Create Wallet</button>;
}
```

## External Signer Integration

For wallets using external key management, wrap your app with a signer provider **above** `MidenProvider`. The signer provider populates a `SignerContext` with a `signCb` and an `accountConfig`; `MidenProvider` picks these up automatically to create the client and initialize the account.

The React bindings ship in their own packages, separate from each integration's core package. Import the provider from the `-react` one:

| Provider | Import from | Core package (not the provider) |
| --- | --- | --- |
| Para | `@miden-sdk/para-react` | `@miden-sdk/para` |
| Turnkey | `@miden-sdk/turnkey-react` | `@miden-sdk/turnkey` |
| MidenFi wallet | `@miden-sdk/miden-wallet-adapter-react` | `@miden-sdk/miden-wallet-adapter-base` |

### Para (EVM Wallets)

```tsx
import { ParaSignerProvider } from '@miden-sdk/para-react';

function App() {
  return (
    <ParaSignerProvider apiKey="your-api-key" environment="PRODUCTION">
      <MidenProvider config={{ rpcUrl: 'testnet' }}>
        <YourApp />
      </MidenProvider>
    </ParaSignerProvider>
  );
}

// Access Para-specific data
const { para, wallet, isConnected } = useParaSigner();
```

### Turnkey

```tsx
import { TurnkeySignerProvider } from '@miden-sdk/turnkey-react';

function App() {
  return (
    // `config` is REQUIRED and must carry `defaultOrganizationId`.
    // Only `apiBaseUrl` has a default (https://api.turnkey.com).
    // The provider does NOT read VITE_TURNKEY_ORG_ID or any other env var -
    // read it yourself and pass it in.
    <TurnkeySignerProvider
      config={{ defaultOrganizationId: import.meta.env.VITE_TURNKEY_ORG_ID }}
    >
      <MidenProvider config={{ rpcUrl: 'testnet' }}>
        <YourApp />
      </MidenProvider>
    </TurnkeySignerProvider>
  );
}

// Or with the base URL set explicitly:
<TurnkeySignerProvider config={{
  apiBaseUrl: 'https://api.turnkey.com',
  defaultOrganizationId: 'your-org-id',
}}>
  ...
</TurnkeySignerProvider>
```

Connect via passkey authentication:

```tsx
import { useSigner } from '@miden-sdk/react';
import { useTurnkeySigner } from '@miden-sdk/turnkey-react';

const { isConnected, connect, disconnect } = useSigner();
await connect(); // triggers passkey flow

const { client, account, setAccount } = useTurnkeySigner();
```

### MidenFi Wallet Adapter

```tsx
import { MidenFiSignerProvider } from '@miden-sdk/miden-wallet-adapter-react';

function App() {
  return (
    <MidenFiSignerProvider network="testnet">
      <MidenProvider config={{ rpcUrl: 'testnet' }}>
        <YourApp />
      </MidenProvider>
    </MidenFiSignerProvider>
  );
}
```

### Unified Signer Hook

`useSigner()` works with any signer provider:

```tsx
import { useSigner } from '@miden-sdk/react';

function ConnectButton() {
  const signer = useSigner();
  if (!signer) return null; // local keystore mode

  const { isConnected, connect, disconnect, name } = signer;
  return isConnected
    ? <button onClick={disconnect}>Disconnect {name}</button>
    : <button onClick={connect}>Connect with {name}</button>;
}
```

### Multi-Signer Setup

For apps that support multiple signer providers (e.g. Para + Turnkey + MidenFi), use `MultiSignerProvider` and `SignerSlot` to let users choose which signer to connect:

```tsx
import {
  MidenProvider,
  MultiSignerProvider,
  SignerSlot,
  useMultiSigner,
} from '@miden-sdk/react';
import { ParaSignerProvider } from '@miden-sdk/para-react';
import { TurnkeySignerProvider } from '@miden-sdk/turnkey-react';
import { MidenFiSignerProvider } from '@miden-sdk/miden-wallet-adapter-react';

function App() {
  return (
    <MultiSignerProvider>
      <ParaSignerProvider apiKey="your-api-key" environment="BETA">
        <SignerSlot />
      </ParaSignerProvider>
      <TurnkeySignerProvider
        config={{ defaultOrganizationId: import.meta.env.VITE_TURNKEY_ORG_ID }}
      >
        <SignerSlot />
      </TurnkeySignerProvider>
      <MidenFiSignerProvider network="testnet">
        <SignerSlot />
      </MidenFiSignerProvider>
      <MidenProvider config={{ rpcUrl: 'testnet', prover: 'testnet' }}>
        <YourApp />
      </MidenProvider>
    </MultiSignerProvider>
  );
}
```

Each `SignerSlot` captures its nearest ancestor signer provider's context and registers it with `MultiSignerProvider`. The `MidenProvider` sees whichever signer is currently active (or `null` for local keystore mode).

Use `useMultiSigner()` to list available signers and switch between them:

```tsx
function SignerSelector() {
  const multiSigner = useMultiSigner();

  return (
    <div>
      {multiSigner?.signers.map((s) => (
        <button key={s.name} onClick={() => multiSigner.connectSigner(s.name)}>
          {s.name}
        </button>
      ))}
      <button onClick={() => multiSigner?.disconnectSigner()}>
        Use Local Keystore
      </button>
    </div>
  );
}
```

The `useMultiSigner()` hook returns:

| Field | Type | Description |
|-------|------|-------------|
| `signers` | `SignerContextValue[]` | All registered signer providers |
| `activeSigner` | `SignerContextValue \| null` | Currently active signer |
| `connectSigner(name)` | `(name: string) => Promise<void>` | Switch to a signer by name |
| `disconnectSigner()` | `() => Promise<void>` | Disconnect active signer (falls back to local keystore) |

### Custom Account Components

Signer providers can include custom `AccountComponent` instances in the account via the `customComponents` field on `SignerAccountConfig`. This is useful for attaching application-specific logic compiled from `.masp` packages (e.g. a DEX component or custom smart contract) alongside the default auth and basic wallet components.

Pre-built signer providers (Para, Turnkey, MidenFi) accept `customComponents` as a prop and forward it into `accountConfig`:

```tsx
import { ParaSignerProvider } from '@miden-sdk/para-react';
import type { AccountComponent } from '@miden-sdk/miden-sdk';

const dexComponent: AccountComponent = await loadCompiledComponent();

<ParaSignerProvider
  apiKey="your-api-key"
  environment="PRODUCTION"
  customComponents={[dexComponent]}
>
  <MidenProvider config={{ rpcUrl: 'testnet' }}>
    <YourApp />
  </MidenProvider>
</ParaSignerProvider>
```

When building a custom signer provider, pass `customComponents` through the `SignerContext` directly:

```tsx
import { SignerContext } from '@miden-sdk/react';
import type { AccountComponent } from '@miden-sdk/miden-sdk';

function MySignerProvider({ children, customComponents }: {
  children: React.ReactNode;
  customComponents?: AccountComponent[];
}) {
  return (
    <SignerContext.Provider value={{
      name: 'MySigner',
      storeName: `mysigner_${userId}`,
      isConnected: true,
      accountConfig: {
        publicKeyCommitment: userPublicKeyCommitment,
        accountType: 'RegularAccountUpdatableCode',
        storageMode: myStorageMode,
        customComponents,
      },
      signCb: async (pubKey, signingInputs) => signature,
      connect: async () => { /* ... */ },
      disconnect: async () => { /* ... */ },
    }}>
      {children}
    </SignerContext.Provider>
  );
}
```

Components are appended to the `AccountBuilder` after the default basic wallet component and before `build()` is called, so the account always includes wallet functionality plus any extras you provide. The field is optional — omitting it or passing an empty array preserves the default behavior.

## Default Values

The SDK uses privacy-first defaults:

| Setting | Default | Description |
|---------|---------|-------------|
| `storageMode` | `'private'` | Account data stored off-chain |
| `mutable` | `true` | Wallet code can be updated |
| `authScheme` | `AuthScheme.Falcon` | Post-quantum secure signatures |
| `noteType` | `'private'` | Note contents are private |
| `skipSync` | `false` | Auto-sync before transactions |
| `decimals` | `8` | Token decimal places |
| `autoSyncInterval` | `15000` | Sync every 15 seconds |

## TypeScript

Full TypeScript support with exported types:

```tsx
import type {
  // Configuration
  MidenConfig,

  // Hook options
  CreateWalletOptions,
  CreateFaucetOptions,
  ImportAccountOptions,
  SendOptions,
  MultiSendRecipient,
  MultiSendOptions,
  BatchItemInput,
  BatchOptions,
  BatchResult,
  WaitForCommitOptions,
  WaitForNotesOptions,
  WaitForAccountUpdateOptions,
  UseWaitForAccountUpdateOptions,
  UseWaitForAccountUpdateResult,
  MintOptions,
  ConsumeOptions,
  SwapOptions,
  ExecuteTransactionOptions,
  NotesFilter,

  // Note stream types
  StreamedNote,
  UseNoteStreamOptions,
  UseNoteStreamReturn,

  // Session account types
  UseSessionAccountOptions,
  UseSessionAccountReturn,
  SessionAccountStep,

  // Hook results
  AccountResult,
  AccountsResult,
  NotesResult,
  TransactionResult,

  // State types
  TransactionStage,
  AssetBalance,
  SyncState,

  // Utility types
  NoteAttachmentData,
  MidenErrorCode,
  MigrateStorageOptions,
  PrivateNoteDelivery,
  PrivateNoteResendRequest,
} from '@miden-sdk/react';
```

## Examples

One runnable Vite example lives in `examples/`:

- `examples/wallet` - Minimal wallet: create account, view balances, claim notes, send tokens.

```bash
cd examples/wallet
pnpm install
pnpm dev
```

## Requirements

- React 18.0 or higher
- `@miden-sdk/miden-sdk` ^0.13.1

## Browser Support

Requires browsers with WebAssembly support:
- Chrome 57+
- Firefox 52+
- Safari 11+
- Edge 16+

## License

MIT
